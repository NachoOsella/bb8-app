"""Train the Phase 9A map completer (doc 18 §3) on CPU and export the app artifact.

Reads the dataset shards written by generate.ts (tools/ml/data/map-completion/<split>/shard-*.{json,bin}),
trains MapCompleterUNetV1 with a masked BCE loss on scored cells only, keeps the best checkpoint by
validation loss, and exports manifest.json + weights.bin + reference.json + training.json into
tools/ml/artifacts/map-completer/.

Examples:
  python tools/ml/map-completion/train.py --benchmark
  python tools/ml/map-completion/train.py --run-name smoke --epochs 1 --max-samples 512
  python tools/ml/map-completion/train.py --run-name v1 --epochs 30
  python tools/ml/map-completion/train.py --run-name v1 --epochs 30 --resume

The exported decisionThreshold is a 0.5 placeholder and both gates are 'pending': the evaluation
tool freezes the real threshold on validation and records the gate results.
"""
from __future__ import annotations

import argparse
import json
import math
import platform
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn.functional as F

ML_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = ML_DIR.parents[1]
sys.path.insert(0, str(ML_DIR / 'common'))

from export import export_model  # noqa: E402
from models import MapCompleterUNetV1  # noqa: E402

DATASET_FORMAT = 'bb8-ml-mapcomp-dataset'
DATASET_VERSION = 1
FEATURE_VERSION = 1
SIZE = 64
CHANNELS = 3
MODEL_ID = 'map-completer'
TARGET_PRECISION = 0.9
HIST_BINS = 1000  # threshold resolution for validation metrics
EXPECTED_ARRAYS = (
    ('inputs', 'float32', (SIZE, SIZE, CHANNELS)),
    ('targets', 'uint8', (SIZE, SIZE)),
    ('mask', 'uint8', (SIZE, SIZE)),
)


# ---------------------------------------------------------------------------------------------
# Dataset


@dataclass
class Shard:
    path: Path
    count: int
    inputs: np.ndarray  # memmap [N,64,64,3] float32 (NHWC)
    targets: np.ndarray  # memmap [N,64,64] uint8
    mask: np.ndarray  # memmap [N,64,64] uint8
    samples: list[dict[str, Any]]


class MapCompletionDataset:
    """All shards of one split, read through numpy memmaps (no full load into RAM)."""

    def __init__(self, split_dir: Path, max_samples: int | None = None):
        headers = sorted(split_dir.glob('shard-*.json'))
        if not headers:
            raise SystemExit(f'no shards found in {split_dir} (run generate.ts first)')
        self.split_dir = split_dir
        self.shards: list[Shard] = []
        for header_path in headers:
            self.shards.append(_open_shard(header_path))
        index: list[tuple[int, int]] = []
        for s, shard in enumerate(self.shards):
            index.extend((s, i) for i in range(shard.count))
        if max_samples is not None:
            index = index[:max_samples]
        if not index:
            raise SystemExit(f'split {split_dir} has no samples')
        self.shard_of = np.array([s for s, _ in index], dtype=np.int64)
        self.local_of = np.array([i for _, i in index], dtype=np.int64)

    def __len__(self) -> int:
        return len(self.shard_of)

    def batch(self, indices: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
        """Gather samples (in the given order) as NHWC inputs, targets and mask."""
        n = len(indices)
        inputs = np.empty((n, SIZE, SIZE, CHANNELS), dtype=np.float32)
        targets = np.empty((n, SIZE, SIZE), dtype=np.uint8)
        mask = np.empty((n, SIZE, SIZE), dtype=np.uint8)
        shard_ids = self.shard_of[indices]
        locals_ = self.local_of[indices]
        for s in np.unique(shard_ids):
            rows = np.nonzero(shard_ids == s)[0]
            local = locals_[rows]
            order = np.argsort(local, kind='stable')  # sequential reads within a shard
            shard = self.shards[int(s)]
            inputs[rows[order]] = shard.inputs[local[order]]
            targets[rows[order]] = shard.targets[local[order]]
            mask[rows[order]] = shard.mask[local[order]]
        return inputs, targets, mask

    def describe(self) -> dict[str, Any]:
        """Layout-seed range, categories and counts of the samples actually used."""
        seeds: list[int] = []
        categories: dict[str, int] = {}
        for s, i in zip(self.shard_of.tolist(), self.local_of.tolist()):
            meta = self.shards[s].samples[i] if i < len(self.shards[s].samples) else {}
            if 'layoutSeed' in meta:
                seeds.append(int(meta['layoutSeed']))
            cat = meta.get('category')
            if cat is not None:
                categories[str(cat)] = categories.get(str(cat), 0) + 1
        out: dict[str, Any] = {'samples': len(self), 'shards': len(self.shards),
                               'layouts': len(set(seeds)), 'categories': categories}
        if seeds:
            out['layoutSeedMin'] = min(seeds)
            out['layoutSeedMax'] = max(seeds)
        return out

    def scored_class_counts(self, chunk: int = 512) -> tuple[int, int]:
        """(solid, free) counts over scored cells, for --pos-weight auto."""
        pos = neg = 0
        for start in range(0, len(self), chunk):
            idx = np.arange(start, min(start + chunk, len(self)))
            _, t, m = self.batch(idx)
            scored = m.astype(bool)
            p = int(np.count_nonzero(t[scored]))
            pos += p
            neg += int(np.count_nonzero(scored)) - p
        return pos, neg


def _open_shard(header_path: Path) -> Shard:
    header = json.loads(header_path.read_text())
    where = str(header_path)
    if header.get('format') != DATASET_FORMAT or header.get('version') != DATASET_VERSION:
        raise SystemExit(f'{where}: unsupported dataset format/version')
    if header.get('featureVersion') != FEATURE_VERSION:
        raise SystemExit(f'{where}: featureVersion {header.get("featureVersion")} != {FEATURE_VERSION}')
    count = int(header['count'])
    arrays = header.get('arrays', [])
    if [a.get('name') for a in arrays] != [e[0] for e in EXPECTED_ARRAYS]:
        raise SystemExit(f'{where}: arrays must be {[e[0] for e in EXPECTED_ARRAYS]} in that order')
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
        views[name] = np.memmap(bin_path, dtype=np.dtype(dtype).newbyteorder('<'), mode='r',
                                offset=offset, shape=shape)
        offset += expected_len
    if size != offset:
        raise SystemExit(f'{where}: {bin_path.name} is {size} bytes, header describes {offset}')
    samples = header.get('samples', [])
    return Shard(header_path, count, views['inputs'], views['targets'], views['mask'], samples)


def to_tensors(inputs: np.ndarray, targets: np.ndarray, mask: np.ndarray):
    x = torch.from_numpy(inputs).permute(0, 3, 1, 2).contiguous()  # NHWC -> NCHW
    y = torch.from_numpy(targets).to(torch.float32).unsqueeze(1)
    m = torch.from_numpy(mask).to(torch.float32).unsqueeze(1)
    return x, y, m


def dihedral(t: torch.Tensor, k: int) -> torch.Tensor:
    """One of the 8 rotations/flips of the spatial dims (2,3); k in 0..7."""
    if k >= 4:
        t = torch.flip(t, dims=(3,))
    return torch.rot90(t, k % 4, dims=(2, 3)) if k % 4 else t


# ---------------------------------------------------------------------------------------------
# Loss and metrics


def masked_bce_sum(logits: torch.Tensor, target: torch.Tensor, mask: torch.Tensor,
                   pos_weight: torch.Tensor | None) -> torch.Tensor:
    loss = F.binary_cross_entropy_with_logits(logits, target, reduction='none', pos_weight=pos_weight)
    return (loss * mask).sum()


class ThresholdHistogram:
    """Per-class histograms of predicted probability on scored cells; metrics at any threshold."""

    def __init__(self, bins: int = HIST_BINS):
        self.bins = bins
        self.pos = np.zeros(bins, dtype=np.int64)
        self.neg = np.zeros(bins, dtype=np.int64)

    def add(self, prob: torch.Tensor, target: torch.Tensor, mask: torch.Tensor) -> None:
        scored = mask.reshape(-1) > 0.5
        p = prob.reshape(-1)[scored].numpy()
        t = target.reshape(-1)[scored].numpy() > 0.5
        b = np.clip((p * self.bins).astype(np.int64), 0, self.bins - 1)
        self.pos += np.bincount(b[t], minlength=self.bins)
        self.neg += np.bincount(b[~t], minlength=self.bins)

    def _counts(self):
        # predicted occupied at threshold i/bins  <=>  bin >= i
        tp = np.cumsum(self.pos[::-1])[::-1]
        fp = np.cumsum(self.neg[::-1])[::-1]
        return tp, fp, int(self.pos.sum()), int(self.neg.sum())

    def at(self, threshold: float) -> dict[str, Any]:
        tp, fp, positives, negatives = self._counts()
        i = min(max(int(round(threshold * self.bins)), 0), self.bins - 1)
        return _metrics(threshold, int(tp[i]), int(fp[i]), positives, negatives)

    def best_at_precision(self, min_precision: float) -> dict[str, Any] | None:
        """Highest-recall threshold whose precision is >= min_precision (None if none reaches it)."""
        tp, fp, positives, negatives = self._counts()
        best: dict[str, Any] | None = None
        for i in range(1, self.bins):
            pred = tp[i] + fp[i]
            if pred == 0 or tp[i] / pred < min_precision:
                continue
            if best is None or tp[i] > best['tp']:
                best = _metrics(i / self.bins, int(tp[i]), int(fp[i]), positives, negatives)
        return best


def _metrics(threshold: float, tp: int, fp: int, positives: int, negatives: int) -> dict[str, Any]:
    return {
        'threshold': round(threshold, 6),
        'precision': (tp / (tp + fp)) if tp + fp else None,
        'recall': (tp / positives) if positives else None,
        'fpr': (fp / negatives) if negatives else None,
        'tp': tp, 'fp': fp, 'positives': positives, 'negatives': negatives,
    }


# ---------------------------------------------------------------------------------------------
# Training


def lr_at(step: int, total: int, base: float, warmup: int, min_ratio: float) -> float:
    if warmup > 0 and step < warmup:
        return base * (step + 1) / warmup
    progress = min(1.0, (step - warmup) / max(1, total - warmup))
    return base * (min_ratio + (1 - min_ratio) * 0.5 * (1 + math.cos(math.pi * progress)))


def evaluate(model, data: MapCompletionDataset, batch_size: int, pos_weight) -> dict[str, Any]:
    model.eval()
    hist = ThresholdHistogram()
    loss_sum = 0.0
    cells = 0.0
    with torch.no_grad():
        for start in range(0, len(data), batch_size):
            idx = np.arange(start, min(start + batch_size, len(data)))
            x, y, m = to_tensors(*data.batch(idx))
            logits = model(x)
            loss_sum += float(masked_bce_sum(logits, y, m, pos_weight))
            cells += float(m.sum())
            hist.add(torch.sigmoid(logits), y, m)
    return {
        'loss': loss_sum / max(cells, 1.0),
        'scoredCells': int(cells),
        'at05': hist.at(0.5),
        'atPrecision90': hist.best_at_precision(TARGET_PRECISION),
    }


def train(args: argparse.Namespace) -> None:
    torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    data_dir = Path(args.data_dir)
    train_data = MapCompletionDataset(data_dir / args.train_split, args.max_samples)
    val_data = MapCompletionDataset(data_dir / args.val_split, args.max_val_samples)
    train_info, val_info = train_data.describe(), val_data.describe()
    print(f'train: {train_info}\nval:   {val_info}', flush=True)

    if args.pos_weight == 'auto':
        pos, neg = train_data.scored_class_counts()
        pos_weight_value = neg / max(pos, 1)
        print(f'pos-weight auto: {pos} solid / {neg} free scored cells -> {pos_weight_value:.3f}', flush=True)
    else:
        pos_weight_value = float(args.pos_weight)
    pos_weight = torch.tensor([pos_weight_value]) if pos_weight_value != 1.0 else None

    run_dir = Path(args.runs_dir) / args.run_name
    run_dir.mkdir(parents=True, exist_ok=True)
    model = MapCompleterUNetV1()
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
    steps_per_epoch = math.ceil(len(train_data) / args.batch_size)
    total_steps = steps_per_epoch * args.epochs
    history: list[dict[str, Any]] = []
    start_epoch, step, wall_before = 0, 0, 0.0
    best = {'epoch': None, 'valLoss': math.inf}

    if args.resume:
        ckpt_path = run_dir / 'last.pt' if args.resume == 'last' else Path(args.resume)
        ckpt = torch.load(ckpt_path, map_location='cpu', weights_only=False)
        model.load_state_dict(ckpt['model'])
        optimizer.load_state_dict(ckpt['optimizer'])
        start_epoch, step = ckpt['epoch'] + 1, ckpt['step']
        history, best, wall_before = ckpt['history'], ckpt['best'], ckpt['wallSeconds']
        print(f'resumed from {ckpt_path} at epoch {start_epoch}', flush=True)

    params = sum(p.numel() for p in model.parameters())
    print(f'model {MapCompleterUNetV1.architecture}: {params} parameters; {steps_per_epoch} steps/epoch; '
          f'threads {torch.get_num_threads()}', flush=True)
    t_run = time.perf_counter()

    for epoch in range(start_epoch, args.epochs):
        rng = np.random.default_rng([args.seed, epoch])  # per-epoch stream: resume stays reproducible
        order = rng.permutation(len(train_data))
        augment = rng.integers(0, 8, size=steps_per_epoch) if args.augment else np.zeros(steps_per_epoch, int)
        model.train()
        loss_sum, cells = 0.0, 0.0
        t0 = time.perf_counter()
        for b in range(steps_per_epoch):
            idx = order[b * args.batch_size:(b + 1) * args.batch_size]
            x, y, m = to_tensors(*train_data.batch(idx))
            k = int(augment[b])
            if k:
                x, y, m = dihedral(x, k), dihedral(y, k), dihedral(m, k)
            lr = lr_at(step, total_steps, args.lr, args.warmup_steps, args.min_lr_ratio)
            for group in optimizer.param_groups:
                group['lr'] = lr
            logits = model(x)
            batch_sum = masked_bce_sum(logits, y, m, pos_weight)
            batch_cells = float(m.sum())
            loss = batch_sum / max(batch_cells, 1.0)
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            if args.grad_clip > 0:
                torch.nn.utils.clip_grad_norm_(model.parameters(), args.grad_clip)
            optimizer.step()
            loss_sum += float(batch_sum.detach())
            cells += batch_cells
            step += 1
        train_seconds = time.perf_counter() - t0
        t1 = time.perf_counter()
        val = evaluate(model, val_data, args.eval_batch_size, pos_weight)
        val_seconds = time.perf_counter() - t1
        record = {
            'epoch': epoch, 'step': step, 'lr': lr,
            'trainLoss': loss_sum / max(cells, 1.0),
            'valLoss': val['loss'], 'val': val,
            'samplesPerSecond': len(train_data) / train_seconds,
            'trainSeconds': train_seconds, 'valSeconds': val_seconds,
        }
        history.append(record)
        improved = val['loss'] < best['valLoss']
        if improved:
            best = {'epoch': epoch, 'valLoss': val['loss'], 'val': val}
        wall = wall_before + (time.perf_counter() - t_run)
        ckpt = {'model': model.state_dict(), 'optimizer': optimizer.state_dict(), 'epoch': epoch, 'step': step,
                'history': history, 'best': best, 'wallSeconds': wall, 'args': vars(args)}
        torch.save(ckpt, run_dir / 'last.pt')
        if improved:
            torch.save(ckpt, run_dir / 'best.pt')
        _print_epoch(record, improved)
        _write_json(run_dir / 'log.json', {'args': vars(args), 'train': train_info, 'val': val_info,
                                            'posWeight': pos_weight_value, 'history': history, 'best': best})

    wall_seconds = wall_before + (time.perf_counter() - t_run)
    if best['epoch'] is None:
        raise SystemExit('no epoch completed; nothing to export')
    model.load_state_dict(torch.load(run_dir / 'best.pt', map_location='cpu', weights_only=False)['model'])
    summary = {
        'datasetSplitSeeds': {args.train_split: _seed_range(train_info), args.val_split: _seed_range(val_info)},
        'sampleCounts': {args.train_split: len(train_data), args.val_split: len(val_data)},
        'epochs': args.epochs, 'batchSize': args.batch_size, 'lr': args.lr,
        'weightDecay': args.weight_decay, 'posWeight': pos_weight_value, 'augment': bool(args.augment),
        'seed': args.seed, 'wallSeconds': round(wall_seconds, 1), 'bestEpoch': best['epoch'],
        'bestValLoss': best['valLoss'], 'torchVersion': torch.__version__,
        'numThreads': torch.get_num_threads(), 'cpu': cpu_name(),
    }
    full_summary = {**summary, 'runName': args.run_name, 'parameters': params,
                    'trainData': train_info, 'valData': val_info, 'bestVal': best.get('val')}
    _write_json(run_dir / 'summary.json', full_summary)
    if args.no_export:
        print(f'done; checkpoints in {run_dir} (export skipped)')
        return
    export_dir = Path(args.export_dir)
    metadata = {'gates': {'sim': 'pending', 'real': 'pending'}, 'decisionThreshold': 0.5, 'training': summary}
    manifest = export_model(model, export_dir, model_id=MODEL_ID, model_version=args.model_version,
                            feature_version=FEATURE_VERSION, metadata=metadata)
    _write_json(export_dir / 'training.json', full_summary)
    print(f'exported {MODEL_ID} {args.model_version} sha256 {manifest["weights"]["sha256"]} '
          f'({manifest["weights"]["byteLength"]} bytes) to {export_dir}', flush=True)
    regenerate_reference(export_dir)


def _seed_range(info: dict[str, Any]) -> dict[str, Any]:
    return {k: info[k] for k in ('layoutSeedMin', 'layoutSeedMax', 'layouts') if k in info}


def _print_epoch(r: dict[str, Any], improved: bool) -> None:
    a, p = r['val']['at05'], r['val']['atPrecision90']
    fmt = lambda v: '  n/a' if v is None else f'{v:.3f}'
    p90 = 'none reaches 0.90' if p is None else \
        f't={p["threshold"]:.3f} P {fmt(p["precision"])} R {fmt(p["recall"])} FPR {fmt(p["fpr"])}'
    print(f'epoch {r["epoch"]:3d}  train {r["trainLoss"]:.4f}  val {r["valLoss"]:.4f}'
          f'{" *" if improved else "  "}  @0.5 P {fmt(a["precision"])} R {fmt(a["recall"])} FPR {fmt(a["fpr"])}'
          f'  |  P>=0.9: {p90}  |  {r["samplesPerSecond"]:.0f} samples/s  {r["trainSeconds"]:.0f}+'
          f'{r["valSeconds"]:.0f} s', flush=True)


def regenerate_reference(export_dir: Path) -> None:
    script = ML_DIR / 'common' / 'reference.py'
    if not script.exists():
        raise SystemExit(f'{script} not found: reference.json was not regenerated')
    subprocess.run([sys.executable, str(script), str(export_dir)], check=True, cwd=REPO_ROOT)
    print(f'regenerated {export_dir / "reference.json"}', flush=True)


def _write_json(path: Path, value: Any) -> None:
    path.write_text(json.dumps(value, indent=2, default=_json_default) + '\n')


def _json_default(value: Any) -> Any:
    if isinstance(value, Path):
        return str(value)
    if isinstance(value, (np.integer, np.floating)):
        return value.item()
    raise TypeError(f'not JSON serializable: {type(value)}')


def cpu_name() -> str:
    try:
        for line in Path('/proc/cpuinfo').read_text().splitlines():
            if line.startswith('model name'):
                return line.split(':', 1)[1].strip()
    except OSError:
        pass
    return platform.processor() or platform.machine()


# ---------------------------------------------------------------------------------------------
# Benchmark


def benchmark(args: argparse.Namespace) -> None:
    """Time training steps (forward + backward + AdamW) on random data to size a full run."""
    torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    model = MapCompleterUNetV1()
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr)
    bs = args.batch_size
    x = torch.rand(bs, CHANNELS, SIZE, SIZE)
    y = (torch.rand(bs, 1, SIZE, SIZE) > 0.7).float()
    m = (torch.rand(bs, 1, SIZE, SIZE) > 0.5).float()

    def step() -> None:
        loss = masked_bce_sum(model(x), y, m, None) / m.sum()
        optimizer.zero_grad(set_to_none=True)
        loss.backward()
        optimizer.step()

    for _ in range(2):
        step()
    t0 = time.perf_counter()
    for _ in range(args.benchmark_steps):
        step()
    train_s = (time.perf_counter() - t0) / args.benchmark_steps
    model.eval()
    with torch.no_grad():
        model(x)
        t0 = time.perf_counter()
        for _ in range(args.benchmark_steps):
            model(x)
        infer_s = (time.perf_counter() - t0) / args.benchmark_steps
        one = x[:1]
        model(one)
        t0 = time.perf_counter()
        for _ in range(20):
            model(one)
        single_s = (time.perf_counter() - t0) / 20
    sps = bs / train_s
    result = {
        'threads': torch.get_num_threads(), 'batchSize': bs, 'cpu': cpu_name(), 'torch': torch.__version__,
        'trainStepSeconds': train_s, 'trainSamplesPerSecond': sps, 'trainMsPerSample': 1000 / sps,
        'inferSamplesPerSecond': bs / infer_s, 'inferBatch1Ms': single_s * 1000,
        'estimatedEpochSeconds30k': 30000 / sps,
    }
    print(json.dumps(result, indent=2))


# ---------------------------------------------------------------------------------------------


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--data-dir', default=str(ML_DIR / 'data' / 'map-completion'))
    p.add_argument('--train-split', default='train')
    p.add_argument('--val-split', default='val')
    p.add_argument('--runs-dir', default=str(ML_DIR / 'runs' / 'map-completion'))
    p.add_argument('--run-name', default='default', help='checkpoints go to <runs-dir>/<run-name>/')
    p.add_argument('--export-dir', default=str(ML_DIR / 'artifacts' / MODEL_ID))
    p.add_argument('--model-version', default='1.0.0')
    p.add_argument('--no-export', action='store_true', help='train only; do not write the artifact')
    p.add_argument('--epochs', type=int, default=30)
    p.add_argument('--batch-size', type=int, default=64)
    p.add_argument('--eval-batch-size', type=int, default=256)
    p.add_argument('--lr', type=float, default=2e-3)
    p.add_argument('--min-lr-ratio', type=float, default=0.02, help='cosine floor as a fraction of --lr')
    p.add_argument('--warmup-steps', type=int, default=100)
    p.add_argument('--weight-decay', type=float, default=1e-4)
    p.add_argument('--grad-clip', type=float, default=1.0, help='max grad norm; 0 disables')
    p.add_argument('--pos-weight', default='1.0',
                   help="BCE weight of the solid class: a number, or 'auto' (= free/solid scored-cell ratio)")
    p.add_argument('--no-augment', dest='augment', action='store_false', help='disable dihedral augmentation')
    p.add_argument('--seed', type=int, default=0)
    p.add_argument('--threads', type=int, default=4)
    p.add_argument('--max-samples', type=int, default=None, help='use only the first N train samples (smoke runs)')
    p.add_argument('--max-val-samples', type=int, default=None)
    p.add_argument('--resume', nargs='?', const='last', default=None,
                   help='continue from <run>/last.pt, or from the given checkpoint path')
    p.add_argument('--benchmark', action='store_true', help='time forward+backward on random data and exit')
    p.add_argument('--benchmark-steps', type=int, default=10)
    args = p.parse_args(argv)
    if args.pos_weight != 'auto':
        try:
            if float(args.pos_weight) <= 0:
                raise ValueError
        except ValueError:
            p.error("--pos-weight must be a positive number or 'auto'")
    return args


def main(argv: list[str] | None = None) -> None:
    args = parse_args(argv)
    if args.benchmark:
        benchmark(args)
    else:
        train(args)


if __name__ == '__main__':
    main()
