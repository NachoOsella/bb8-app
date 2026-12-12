"""Multitask Map Completer v2 dataset loader, geometric target derivation, and sparse augmentation.

Reads existing v1 map-completion shards (`bb8-ml-mapcomp-dataset` v1, written by
`tools/ml/map-completion/generate.ts`) via numpy memmaps without re-running the simulator,
derives multitask geometric ground-truth channels from the 64x64 truth solid grid, and applies
sparse-contact augmentation to bridge sparse probes and wall gaps.

Derived targets per 64x64 crop (all pure NumPy, deterministic):
  - wall:         binary truth solid (from v1 shard targets)
  - wall_cos2:    cos(2 * wall_tangent_angle) on truth wall surfaces
  - wall_sin2:    sin(2 * wall_tangent_angle) on truth wall surfaces
  - orient_mask:  1 on truth wall-surface cells with well-defined Sobel gradient
  - corner:       1 on wall-surface cells with strong 2D structure-tensor corner response
  - opening:      simulator passage cells for connected-v2, raster gap proxy on legacy data
  - isolated:     1 on solid components not touching crop border with bounded area (<= 196 cells)

CLI inspection (no training, read-only):
  python tools/ml/phase10/map_v2_data.py --data-dir tools/ml/data/map-completion --split val --inspect 64
"""
from __future__ import annotations

import argparse
import json
from collections import deque
from functools import lru_cache
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import torch

DATASET_FORMAT = 'bb8-ml-mapcomp-dataset'
DATASET_VERSION = 1
FEATURE_VERSION = 1
SIZE = 64
IN_CHANNELS = 3
EXPECTED_ARRAYS = (
    ('inputs', 'float32', (SIZE, SIZE, IN_CHANNELS)),
    ('targets', 'uint8', (SIZE, SIZE)),
    ('mask', 'uint8', (SIZE, SIZE)),
)


@dataclass
class Shard:
    path: Path
    count: int
    inputs: np.ndarray   # memmap [N, 64, 64, 3] float32 (NHWC)
    targets: np.ndarray  # memmap [N, 64, 64] uint8
    mask: np.ndarray     # memmap [N, 64, 64] uint8
    samples: list[dict[str, Any]]


@dataclass(frozen=True)
class MultitaskTargets:
    wall: np.ndarray         # float32 [H, W] in {0, 1}
    wall_cos2: np.ndarray    # float32 [H, W] in [-1, 1]
    wall_sin2: np.ndarray    # float32 [H, W] in [-1, 1]
    orient_mask: np.ndarray  # float32 [H, W] in {0, 1}
    corner: np.ndarray       # float32 [H, W] in {0, 1}
    opening: np.ndarray      # float32 [H, W] in {0, 1}
    isolated: np.ndarray     # float32 [H, W] in {0, 1}
    wall_surface: np.ndarray # bool [H, W]


def _open_shard(header_path: Path) -> Shard:
    header = json.loads(header_path.read_text())
    where = str(header_path)
    if header.get('format') != DATASET_FORMAT or header.get('version') != DATASET_VERSION:
        raise SystemExit(f'{where}: unsupported dataset format/version')
    if header.get('featureVersion') != FEATURE_VERSION:
        raise SystemExit(f'{where}: featureVersion {header.get("featureVersion")} != {FEATURE_VERSION}')
    split = header_path.parent.name
    base = {'train': 0, 'val': 1_000_000, 'test': 2_000_000}.get(split)
    if base is None or header.get('split') != split:
        raise SystemExit(f'{where}: split header does not match its directory')
    count = int(header['count'])
    samples = header.get('samples', [])
    if len(samples) != count or any(
        not isinstance(row.get('layoutSeed'), int) or not base <= row['layoutSeed'] < base + 1_000_000
        for row in samples
    ):
        raise SystemExit(f'{where}: missing or out-of-split layout seeds')
    exact = header.get('generator', {}).get('profile') == 'phase10-connected-v2'
    for row in samples:
        cells = row.get('passageCells')
        if exact != ('passageCells' in row) or (exact and (not isinstance(cells, list) or
                any(type(k) is not int or not 0 <= k < SIZE * SIZE for k in cells))):
            raise ValueError(f'{where}: corrupt passage labels')
    arrays = header.get('arrays', [])
    if [a.get('name') for a in arrays] != [e[0] for e in EXPECTED_ARRAYS]:
        raise SystemExit(f'{where}: unexpected array layout')
    bin_path = header_path.with_suffix('.bin')
    if not bin_path.exists():
        raise SystemExit(f'{where}: missing {bin_path.name}')
    size = bin_path.stat().st_size
    views: dict[str, np.ndarray] = {}
    offset = 0
    for desc, (name, dtype, cell_shape) in zip(arrays, EXPECTED_ARRAYS):
        shape = (count, *cell_shape)
        expected_len = int(np.prod(shape)) * np.dtype(dtype).itemsize
        if desc.get('dtype') != dtype or tuple(desc.get('shape', ())) != shape:
            raise SystemExit(f'{where}: {name} must be {dtype} {list(shape)}')
        if desc.get('offsetBytes') != offset or desc.get('byteLength') != expected_len:
            raise SystemExit(f'{where}: {name} offset/byteLength mismatch')
        views[name] = np.memmap(
            bin_path,
            dtype=np.dtype(dtype).newbyteorder('<'),
            mode='r',
            offset=offset,
            shape=shape,
        )
        offset += expected_len
    if size != offset:
        raise SystemExit(f'{where}: {bin_path.name} is {size} bytes, header describes {offset}')
    return Shard(header_path, count, views['inputs'], views['targets'], views['mask'], samples)


class MapV1ShardDataset:
    """Memory-mapped reader for v1 map-completion shards."""

    def __init__(self, split_dir: Path, max_samples: int | None = None) -> None:
        headers = sorted(split_dir.glob('shard-*.json'))
        if not headers:
            raise SystemExit(f'no shards found in {split_dir} (run tools/ml/map-completion/generate.ts first)')
        self.split_dir = split_dir
        self.shards = [_open_shard(h) for h in headers]
        modes = {'passageCells' in row for shard in self.shards for row in shard.samples}
        if len(modes) != 1:
            raise ValueError('Mixed or missing passage label schemas')
        self.exact_passages = modes.pop()
        index: list[tuple[int, int]] = []
        for s_idx, shard in enumerate(self.shards):
            index.extend((s_idx, i) for i in range(shard.count))
        if max_samples is not None:
            index = index[:max_samples]
        if not index:
            raise SystemExit(f'split {split_dir} has no samples')
        self.shard_of = np.array([s for s, _ in index], dtype=np.int64)
        self.local_of = np.array([i for _, i in index], dtype=np.int64)

    def __len__(self) -> int:
        return len(self.shard_of)

    def raw_batch(self, indices: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Return copies of (inputs [B,64,64,3], targets [B,64,64], mask [B,64,64])."""
        n = len(indices)
        inputs = np.empty((n, SIZE, SIZE, IN_CHANNELS), dtype=np.float32)
        targets = np.empty((n, SIZE, SIZE), dtype=np.uint8)
        mask = np.empty((n, SIZE, SIZE), dtype=np.uint8)
        shard_ids = self.shard_of[indices]
        locals_ = self.local_of[indices]
        for s in np.unique(shard_ids):
            rows = np.nonzero(shard_ids == s)[0]
            local = locals_[rows]
            order = np.argsort(local, kind='stable')
            shard = self.shards[int(s)]
            inputs[rows[order]] = shard.inputs[local[order]]
            targets[rows[order]] = shard.targets[local[order]]
            mask[rows[order]] = shard.mask[local[order]]
        return inputs, targets, mask

    def describe(self) -> dict[str, Any]:
        seeds: list[int] = []
        categories: dict[str, int] = {}
        for s, i in zip(self.shard_of.tolist(), self.local_of.tolist()):
            meta = self.shards[s].samples[i] if i < len(self.shards[s].samples) else {}
            if 'layoutSeed' in meta:
                seeds.append(int(meta['layoutSeed']))
            cat = meta.get('category')
            if cat is not None:
                categories[str(cat)] = categories.get(str(cat), 0) + 1
        out: dict[str, Any] = {
            'samples': len(self),
            'shards': len(self.shards),
            'exactPassages': self.exact_passages,
            'layouts': len(set(seeds)),
            'categories': categories,
        }
        if seeds:
            out['layoutSeedMin'] = min(seeds)
            out['layoutSeedMax'] = max(seeds)
        return out


# ---------------------------------------------------------------------------------------------
# Pure-NumPy geometric multitask label derivation


def _box3x3(arr: np.ndarray) -> np.ndarray:
    p = np.pad(arr, 1, mode='edge')
    return (
        p[:-2, :-2] + p[:-2, 1:-1] + p[:-2, 2:]
        + p[1:-1, :-2] + p[1:-1, 1:-1] + p[1:-1, 2:]
        + p[2:, :-2] + p[2:, 1:-1] + p[2:, 2:]
    ) / 9.0


def _dilate8(mask: np.ndarray) -> np.ndarray:
    p = np.pad(mask, 1, mode='constant', constant_values=False)
    return (
        p[:-2, :-2] | p[:-2, 1:-1] | p[:-2, 2:]
        | p[1:-1, :-2] | p[1:-1, 1:-1] | p[1:-1, 2:]
        | p[2:, :-2] | p[2:, 1:-1] | p[2:, 2:]
    )


def _sobel_xy(solid_f: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    p = np.pad(solid_f, 1, mode='edge')
    gx = (
        -p[:-2, :-2] + p[:-2, 2:]
        - 2.0 * p[1:-1, :-2] + 2.0 * p[1:-1, 2:]
        - p[2:, :-2] + p[2:, 2:]
    )
    gy = (
        -p[:-2, :-2] - 2.0 * p[:-2, 1:-1] - p[:-2, 2:]
        + p[2:, :-2] + 2.0 * p[2:, 1:-1] + p[2:, 2:]
    )
    return gx, gy


def _distance_to_solid_1d(solid: np.ndarray, axis: int, direction: int, max_dist: int) -> np.ndarray:
    """Distance in cells along `axis` (`direction` in {-1, +1}) to nearest solid cell, capped at max_dist + 1."""
    h, w = solid.shape
    dist = np.full((h, w), max_dist + 1, dtype=np.int16)
    for d in range(1, max_dist + 1):
        if axis == 1:  # horizontal (columns)
            if direction < 0:
                hit = np.zeros((h, w), dtype=bool)
                hit[:, d:] = solid[:, :-d]
            else:
                hit = np.zeros((h, w), dtype=bool)
                hit[:, :-d] = solid[:, d:]
        else:  # vertical (rows)
            if direction < 0:
                hit = np.zeros((h, w), dtype=bool)
                hit[d:, :] = solid[:-d, :]
            else:
                hit = np.zeros((h, w), dtype=bool)
                hit[:-d, :] = solid[d:, :]
        update = hit & (dist > d)
        dist[update] = d
    return dist


def _isolated_obstacles(solid: np.ndarray, max_area: int = 196) -> np.ndarray:
    """Label 8-connected solid components not touching the crop border with area <= max_area."""
    h, w = solid.shape
    visited = np.zeros((h, w), dtype=bool)
    out = np.zeros((h, w), dtype=np.float32)

    # First mark all solid components touching the outer border so we skip interior perimeter walls.
    q: deque[tuple[int, int]] = deque()
    for r in range(h):
        for c in (0, w - 1):
            if solid[r, c] and not visited[r, c]:
                visited[r, c] = True
                q.append((r, c))
    for c in range(w):
        for r in (0, h - 1):
            if solid[r, c] and not visited[r, c]:
                visited[r, c] = True
                q.append((r, c))
    while q:
        r, c = q.popleft()
        r0, r1 = max(0, r - 1), min(h - 1, r + 1)
        c0, c1 = max(0, c - 1), min(w - 1, c + 1)
        for nr in range(r0, r1 + 1):
            for nc in range(c0, c1 + 1):
                if solid[nr, nc] and not visited[nr, nc]:
                    visited[nr, nc] = True
                    q.append((nr, nc))

    # Remaining unvisited solid cells belong to interior components.
    rem = np.argwhere(solid & ~visited)
    for start_r, start_c in rem:
        sr, sc = int(start_r), int(start_c)
        if visited[sr, sc]:
            continue
        visited[sr, sc] = True
        comp = [(sr, sc)]
        q.append((sr, sc))
        while q:
            r, c = q.popleft()
            r0, r1 = max(0, r - 1), min(h - 1, r + 1)
            c0, c1 = max(0, c - 1), min(w - 1, c + 1)
            for nr in range(r0, r1 + 1):
                for nc in range(c0, c1 + 1):
                    if solid[nr, nc] and not visited[nr, nc]:
                        visited[nr, nc] = True
                        comp.append((nr, nc))
                        q.append((nr, nc))
        if len(comp) <= max_area:
            for r, c in comp:
                out[r, c] = 1.0
    return out


def derive_multitask_targets(solid_u8: np.ndarray) -> MultitaskTargets:
    """Derive all Map Completer v2 geometric targets from a single [64, 64] uint8 truth solid map."""
    solid = solid_u8 > 0
    free = ~solid
    solid_f = solid.astype(np.float32)
    wall_surface = solid & _dilate8(free)

    # 1. Wall tangent double-angle (cos 2*theta, sin 2*theta) from Sobel normal gradient.
    gx, gy = _sobel_xy(solid_f)
    mag2 = gx * gx + gy * gy
    valid_grad = wall_surface & (mag2 > 1e-4)
    safe_mag2 = np.where(valid_grad, mag2, 1.0)
    wall_cos2 = np.where(valid_grad, (gy * gy - gx * gx) / safe_mag2, 0.0).astype(np.float32)
    wall_sin2 = np.where(valid_grad, (-2.0 * gx * gy) / safe_mag2, 0.0).astype(np.float32)
    orient_mask = valid_grad.astype(np.float32)

    # 2. Corners via 3x3 smoothed structure tensor eigenvalues on wall surfaces.
    ixx = _box3x3(gx * gx)
    iyy = _box3x3(gy * gy)
    ixy = _box3x3(gx * gy)
    trace = ixx + iyy
    disc = np.sqrt(np.maximum(0.0, (ixx - iyy) ** 2 + 4.0 * ixy * ixy))
    lam_min = 0.5 * (trace - disc)
    lam_max = 0.5 * (trace + disc)
    corner = (wall_surface & (lam_min >= 0.15 * lam_max) & (lam_min >= 0.4)).astype(np.float32)

    # 3. Openings / doorways: truth-free cells inside narrow gaps (0.15-0.95 m) with open throat.
    max_span = 20
    d_left = _distance_to_solid_1d(solid, axis=1, direction=-1, max_dist=max_span)
    d_right = _distance_to_solid_1d(solid, axis=1, direction=1, max_dist=max_span)
    d_up = _distance_to_solid_1d(solid, axis=0, direction=-1, max_dist=max_span)
    d_down = _distance_to_solid_1d(solid, axis=0, direction=1, max_dist=max_span)
    h_span = d_left + d_right
    v_span = d_up + d_down
    h_opening = (d_left <= max_span) & (d_right <= max_span) & (h_span >= 4) & (h_span <= max_span) & (d_up >= 4) & (d_down >= 4)
    v_opening = (d_up <= max_span) & (d_down <= max_span) & (v_span >= 4) & (v_span <= max_span) & (d_left >= 4) & (d_right >= 4)
    opening = (free & (h_opening | v_opening)).astype(np.float32)

    # 4. Isolated interior obstacles (table legs, pillars, boxes).
    isolated = _isolated_obstacles(solid, max_area=196)

    return MultitaskTargets(
        wall=solid_f,
        wall_cos2=wall_cos2,
        wall_sin2=wall_sin2,
        orient_mask=orient_mask,
        corner=corner,
        opening=opening,
        isolated=isolated,
        wall_surface=wall_surface,
    )


# ---------------------------------------------------------------------------------------------
# Sparse contact augmentation and exact dihedral symmetries


def apply_sparse_contact_augmentation(
    inp: np.ndarray,
    mask: np.ndarray,
    wall_surface: np.ndarray,
    rng: np.random.Generator,
) -> tuple[np.ndarray, np.ndarray]:
    """Synthetically thin observed wall contacts and drop wall segments to train gap bridging.

    Dropped observed wall cells revert to unobserved (occ=0.5, free=0, obs=0) and, when they
    lie on a true wall surface, are added to the scored loss mask so the model is trained to
    reconstruct the missing wall from sparse contacts.
    """
    inp_aug = inp.copy()
    mask_aug = mask.copy()
    obs_occ = (inp_aug[..., 2] > 0.5) & (inp_aug[..., 0] > 0.5)
    if not np.any(obs_occ):
        return inp_aug, mask_aug

    keep = np.ones((SIZE, SIZE), dtype=bool)
    mode = int(rng.integers(0, 3))

    # Mode 0 or 2: spatial stride thinning (simulates sparse probing every 15-45 cm).
    if mode in (0, 2):
        stride = int(rng.integers(3, 10))
        r0 = int(rng.integers(0, stride))
        c0 = int(rng.integers(0, stride))
        rr, cc = np.mgrid[0:SIZE, 0:SIZE]
        grid_keep = (((rr + r0) % stride == 0) | ((cc + c0) % stride == 0)) & (rng.random((SIZE, SIZE)) < float(rng.uniform(0.35, 0.75)))
        keep &= grid_keep

    # Mode 1 or 2: contiguous rectangular wall-segment dropout (gap bridging).
    if mode in (1, 2):
        n_boxes = int(rng.integers(2, 6))
        for _ in range(n_boxes):
            bh = int(rng.integers(6, 19))
            bw = int(rng.integers(6, 19))
            r = int(rng.integers(0, SIZE - bh + 1))
            c = int(rng.integers(0, SIZE - bw + 1))
            keep[r:r + bh, c:c + bw] = False

    dropped = obs_occ & ~keep
    if np.any(dropped):
        inp_aug[dropped, 0] = 0.5
        inp_aug[dropped, 1] = 0.0
        inp_aug[dropped, 2] = 0.0
        # Supervise dropped truth wall surfaces so the completer learns to bridge sparse contacts.
        mask_aug[dropped & wall_surface] = 1
    return inp_aug, mask_aug


# Only truth geometry is cacheable. Passage cells, masks and random thinning remain sample-specific.
@lru_cache(maxsize=12288)
def _cached_targets(truth: bytes) -> MultitaskTargets:
    return derive_multitask_targets(np.frombuffer(truth, dtype=np.uint8).reshape(SIZE, SIZE))


def build_multitask_batch(
    dataset: MapV1ShardDataset,
    indices: np.ndarray,
    *,
    sparse_aug_prob: float = 0.0,
    rng: np.random.Generator | None = None,
) -> dict[str, torch.Tensor]:
    """Build NCHW PyTorch tensors for one batch with multitask targets and optional sparse aug."""
    inputs, raw_targets, masks = dataset.raw_batch(indices)
    b = len(indices)
    wall = np.empty((b, SIZE, SIZE), dtype=np.float32)
    cos2 = np.empty((b, SIZE, SIZE), dtype=np.float32)
    sin2 = np.empty((b, SIZE, SIZE), dtype=np.float32)
    orient_mask = np.empty((b, SIZE, SIZE), dtype=np.float32)
    corner = np.empty((b, SIZE, SIZE), dtype=np.float32)
    opening = np.empty((b, SIZE, SIZE), dtype=np.float32)
    isolated = np.empty((b, SIZE, SIZE), dtype=np.float32)

    for i in range(b):
        mt = _cached_targets(raw_targets[i].tobytes())
        if sparse_aug_prob > 0.0 and rng is not None and rng.random() < sparse_aug_prob:
            inputs[i], masks[i] = apply_sparse_contact_augmentation(inputs[i], masks[i], mt.wall_surface, rng)
        wall[i] = mt.wall
        cos2[i] = mt.wall_cos2
        sin2[i] = mt.wall_sin2
        orient_mask[i] = mt.orient_mask
        corner[i] = mt.corner
        if dataset.exact_passages:
            idx = indices[i]
            row = dataset.shards[dataset.shard_of[idx]].samples[dataset.local_of[idx]]
            opening[i].fill(0)
            opening[i].flat[row['passageCells']] = 1
        else:
            opening[i] = mt.opening
        isolated[i] = mt.isolated

    return {
        'x': torch.from_numpy(inputs).permute(0, 3, 1, 2).contiguous(),
        'mask': torch.from_numpy(masks).to(torch.float32).unsqueeze(1),
        'wall': torch.from_numpy(wall).unsqueeze(1),
        'cos2': torch.from_numpy(cos2).unsqueeze(1),
        'sin2': torch.from_numpy(sin2).unsqueeze(1),
        'orient_mask': torch.from_numpy(orient_mask).unsqueeze(1),
        'corner': torch.from_numpy(corner).unsqueeze(1),
        'opening': torch.from_numpy(opening).unsqueeze(1),
        'isolated': torch.from_numpy(isolated).unsqueeze(1),
    }


def dihedral_transform_batch(batch: dict[str, torch.Tensor], k: int) -> dict[str, torch.Tensor]:
    """Apply dihedral symmetry k in 0..7 to all spatial tensors AND transform (cos2, sin2) exactly.

    - Flip x -> -x (k >= 4): (cos2, sin2) -> (+cos2, -sin2).
    - Rotate by 90 deg * r (r = k % 4): odd r negates both (cos2, sin2); even r preserves both.
    """
    if k == 0:
        return batch
    flip_x = k >= 4
    rot_k = k % 4

    def _xform(t: torch.Tensor) -> torch.Tensor:
        out = torch.flip(t, dims=(3,)) if flip_x else t
        return torch.rot90(out, rot_k, dims=(2, 3)) if rot_k else out

    out = {name: _xform(tensor) for name, tensor in batch.items()}
    if flip_x:
        out['sin2'] = -out['sin2']
    if rot_k % 2 == 1:
        out['cos2'] = -out['cos2']
        out['sin2'] = -out['sin2']
    return out


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description='Inspect v1 shards with Map Completer v2 multitask targets.')
    p.add_argument('--data-dir', type=Path, default=Path('tools/ml/data/map-completion'))
    p.add_argument('--split', default='val')
    p.add_argument('--inspect', type=int, default=32)
    p.add_argument('--sparse-aug-prob', type=float, default=0.5)
    args = p.parse_args(argv)
    ds = MapV1ShardDataset(args.data_dir / args.split, max_samples=args.inspect)
    rng = np.random.default_rng(0)
    batch = build_multitask_batch(ds, np.arange(len(ds)), sparse_aug_prob=args.sparse_aug_prob, rng=rng)
    scored = batch['mask'] > 0.5
    scored_n = int(scored.sum().item())
    print(json.dumps({
        'split': args.split,
        'dataset': ds.describe(),
        'scoredCells': scored_n,
        'wallRate': float(batch['wall'][scored].mean().item()) if scored_n else 0.0,
        'orientRate': float(batch['orient_mask'][scored].mean().item()) if scored_n else 0.0,
        'cornerRate': float(batch['corner'][scored].mean().item()) if scored_n else 0.0,
        'openingRate': float(batch['opening'][scored].mean().item()) if scored_n else 0.0,
        'isolatedRate': float(batch['isolated'][scored].mean().item()) if scored_n else 0.0,
    }, indent=2))


if __name__ == '__main__':
    main()
