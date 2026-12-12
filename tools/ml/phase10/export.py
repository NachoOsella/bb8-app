"""Export, load, reference-vector generation, and verification for Phase 10 artifacts.

Produces bb8-ml-model v1 artifacts (manifest.json + weights.bin + reference.json) compatible with
app/src/brain/ml/phase10Bundle.ts, without modifying v1 tools or artifacts.

CLI usage (from repository root):
  python tools/ml/phase10/export.py export-policy --checkpoint <run/best.pt> --out tools/ml/artifacts/phase10-policy --model-version 2.0.0
  python tools/ml/phase10/export.py export-map-v2 --checkpoint <run/best.pt> --out tools/ml/artifacts/map-completer-v2 --model-version 2.0.0
  python tools/ml/phase10/export.py reference <artifact_dir>
  python tools/ml/phase10/export.py verify <artifact_dir>
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import sys
from pathlib import Path
from typing import Any

import numpy as np
import torch

PHASE10_DIR = Path(__file__).resolve().parent
if str(PHASE10_DIR) not in sys.path:
    sys.path.insert(0, str(PHASE10_DIR))

from models import (  # noqa: E402
    ACTION_COUNT,
    CANDIDATE_DIM,
    CANDIDATE_SLOTS,
    CANDIDATE_V2_DIM,
    FEATURE_DIM,
    GLOBAL_DIM,
    GRAPH_NEIGHBOR_DIM,
    GRAPH_NEIGHBORS,
    GRAPH_SUMMARY_DIM,
    MAP_V2_ARCHITECTURE,
    MAP_V2_FEATURE_VERSION,
    MAP_V2_IN_CHANNELS,
    MAP_V2_MODEL_ID,
    MAP_V2_SIZE,
    POLICY_ACTION_SET_VERSION,
    POLICY_ARCHITECTURE,
    POLICY_FEATURE_VERSION,
    POLICY_MODEL_ID,
    SPATIAL_CHANNELS,
    SPATIAL_GRID_SIZE,
    SPATIAL_PATCH_LEN,
    SPATIAL_POLICY_V2_ACTION_SET_VERSION,
    SPATIAL_POLICY_V2_ARCHITECTURE,
    SPATIAL_POLICY_V2_FEATURE_VERSION,
    SPATIAL_POLICY_V2_MODEL_ID,
    SPATIAL_V2_MAX_WEIGHT_BYTES,
    MapCompleterV2,
    Phase10PolicyGRU,
    SpatialPolicyNetV2,
    spatial_v2_preprocessing_hash,
)

FORMAT = 'bb8-ml-model'
FORMAT_VERSION = 1
SUPPORTED_ARCHITECTURES = {
    POLICY_ARCHITECTURE: Phase10PolicyGRU,
    MAP_V2_ARCHITECTURE: MapCompleterV2,
    SPATIAL_POLICY_V2_ARCHITECTURE: SpatialPolicyNetV2,
}
REFERENCE_SEED = 10_001


def _finite_json(value: Any) -> Any:
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError('metadata must be finite')
    if isinstance(value, (np.integer, np.floating)):
        v = value.item()
        if isinstance(v, float) and not math.isfinite(v):
            raise ValueError('metadata must be finite')
        return v
    if isinstance(value, dict):
        return {str(k): _finite_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_finite_json(v) for v in value]
    return value


def export_phase10_model(
    model: torch.nn.Module,
    out_dir: str | Path,
    *,
    model_id: str,
    model_version: str,
    feature_version: int,
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Write manifest.json and little-endian float32 weights.bin; returns manifest dict."""
    architecture = getattr(model, 'architecture', None)
    if architecture not in SUPPORTED_ARCHITECTURES:
        raise ValueError(f'unsupported Phase 10 architecture {architecture!r}')
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    chunks: list[bytes] = []
    tensors: list[dict[str, Any]] = []
    offset = 0
    with torch.no_grad():
        for name, tensor in model.export_tensors():
            array = tensor.detach().to(torch.float32).contiguous().cpu().numpy()
            if not np.all(np.isfinite(array)):
                raise ValueError(f'non-finite weights in {name}')
            raw = array.astype('<f4').tobytes(order='C')
            tensors.append({
                'name': name,
                'shape': list(array.shape),
                'dtype': 'float32',
                'offsetBytes': offset,
                'byteLength': len(raw),
            })
            chunks.append(raw)
            offset += len(raw)
    weights = b''.join(chunks)
    (out / 'weights.bin').write_bytes(weights)
    manifest: dict[str, Any] = {
        'format': FORMAT,
        'formatVersion': FORMAT_VERSION,
        'modelId': model_id,
        'modelVersion': model_version,
        'architecture': architecture,
        'featureVersion': int(feature_version),
        'weights': {
            'file': 'weights.bin',
            'byteOrder': 'little-endian',
            'byteLength': len(weights),
            'sha256': hashlib.sha256(weights).hexdigest(),
        },
        'tensors': tensors,
    }
    if metadata is not None:
        manifest['metadata'] = _finite_json(metadata)
    (out / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    return manifest


def export_spatial_policy_v2(
    model: SpatialPolicyNetV2,
    out_dir: str | Path,
    *,
    model_version: str,
    metadata: dict[str, Any] | None = None,
    write_reference: bool = True,
    max_weight_bytes: int = SPATIAL_V2_MAX_WEIGHT_BYTES,
) -> dict[str, Any]:
    """Export SpatialPolicyNetV2 with SHA-256 manifest, weight-budget guard, and multi-step reference.json.

    Produces artifacts directly loadable by `loadPhase10SpatialPolicy` in
    `app/src/brain/ml/phase10SpatialPolicy.ts`. Never activates sim/real gates automatically.
    """
    if not isinstance(model, SpatialPolicyNetV2):
        raise TypeError(f'expected SpatialPolicyNetV2, got {type(model).__name__}')
    if max_weight_bytes <= 0 or max_weight_bytes > SPATIAL_V2_MAX_WEIGHT_BYTES:
        raise ValueError(
            f'max_weight_bytes must be in (0, {SPATIAL_V2_MAX_WEIGHT_BYTES}], got {max_weight_bytes}'
        )

    # Pre-check weight byte budget before writing any files to disk.
    total_bytes = sum(4 * int(t.numel()) for _, t in model.export_tensors())
    if total_bytes > max_weight_bytes:
        raise ValueError(
            f'SpatialPolicyNetV2 weights ({total_bytes} bytes) exceed budget ({max_weight_bytes} bytes)'
        )

    merged_meta: dict[str, Any] = {
        'gates': {'sim': 'pending', 'real': 'pending'},
        'preprocessingHash': spatial_v2_preprocessing_hash(),
        'spatialGridSize': SPATIAL_GRID_SIZE,
        'spatialChannels': SPATIAL_CHANNELS,
        'candidateDim': CANDIDATE_V2_DIM,
        'graphNeighbors': GRAPH_NEIGHBORS,
        'graphNeighborDim': GRAPH_NEIGHBOR_DIM,
        'graphSummaryDim': GRAPH_SUMMARY_DIM,
        'useGraph': bool(model.use_graph),
        **(metadata or {}),
        'actionSetVersion': SPATIAL_POLICY_V2_ACTION_SET_VERSION,
    }
    manifest = export_phase10_model(
        model,
        out_dir,
        model_id=SPATIAL_POLICY_V2_MODEL_ID,
        model_version=model_version,
        feature_version=SPATIAL_POLICY_V2_FEATURE_VERSION,
        metadata=merged_meta,
    )
    if manifest['weights']['byteLength'] > max_weight_bytes:
        raise ValueError(
            f'exported weights ({manifest["weights"]["byteLength"]} bytes) exceed budget ({max_weight_bytes} bytes)'
        )
    if write_reference:
        write_phase10_reference(out_dir)
    return manifest


def load_exported_phase10(model: torch.nn.Module, artifact_dir: str | Path) -> dict[str, Any]:
    """Verify manifest.json + weights.bin and copy tensors back into `model` in place."""
    base = Path(artifact_dir)
    manifest = json.loads((base / 'manifest.json').read_text())
    if manifest.get('format') != FORMAT or manifest.get('formatVersion') != FORMAT_VERSION:
        raise ValueError(f'unsupported format {manifest.get("format")} v{manifest.get("formatVersion")}')
    if manifest.get('architecture') != getattr(model, 'architecture', None):
        raise ValueError(f'architecture {manifest.get("architecture")!r} does not match {getattr(model, "architecture", None)!r}')
    weights = (base / manifest['weights']['file']).read_bytes()
    if len(weights) != manifest['weights']['byteLength']:
        raise ValueError(f'weights length {len(weights)} != manifest {manifest["weights"]["byteLength"]}')
    digest = hashlib.sha256(weights).hexdigest()
    if digest != manifest['weights']['sha256']:
        raise ValueError(f'weights sha256 {digest} != manifest {manifest["weights"]["sha256"]}')
    views = model.export_tensors()
    specs = manifest['tensors']
    if [name for name, _ in views] != [spec['name'] for spec in specs]:
        raise ValueError('tensor names/order do not match architecture')
    offset = 0
    with torch.no_grad():
        for (name, view), spec in zip(views, specs):
            if spec['dtype'] != 'float32' or list(view.shape) != spec['shape']:
                raise ValueError(f'tensor {name} shape/dtype mismatch')
            expected_bytes = 4 * int(np.prod(spec['shape']))
            if spec['offsetBytes'] != offset or spec['byteLength'] != expected_bytes:
                raise ValueError(f'tensor {name} offset/byteLength mismatch')
            arr = np.frombuffer(weights, dtype='<f4', count=expected_bytes // 4, offset=offset)
            if not np.all(np.isfinite(arr)):
                raise ValueError(f'non-finite value in {name}')
            view.copy_(torch.from_numpy(arr.astype(np.float32).reshape(spec['shape'])))
            offset += expected_bytes
    if offset != len(weights):
        raise ValueError(f'tensors cover {offset} of {len(weights)} bytes')
    return manifest


def _q4(values: np.ndarray) -> np.ndarray:
    return np.round(values, 4).astype(np.float32)


def _json_floats(values: np.ndarray) -> list[float]:
    return [float(np.format_float_positional(v, unique=True, trim='-')) for v in values.astype(np.float32)]


def _policy_reference_cases(model: Phase10PolicyGRU, rng: np.random.Generator) -> list[dict[str, Any]]:
    """Two multi-step recurrent sequences (3 steps each) verifying hidden state evolution and masking."""
    cases: list[dict[str, Any]] = []
    with torch.no_grad():
        for case_idx in range(2):
            hidden = model.init_hidden(1)
            steps: list[dict[str, Any]] = []
            for step_idx in range(3):
                feat = np.zeros(FEATURE_DIM, dtype=np.float32)
                feat[:GLOBAL_DIM] = _q4(rng.uniform(-1.0, 1.0, size=GLOBAL_DIM))
                mask = (rng.random(CANDIDATE_SLOTS) > 0.35).astype(np.uint8)
                mask[(case_idx * 3 + step_idx) % CANDIDATE_SLOTS] = 1
                for i in range(CANDIDATE_SLOTS):
                    if mask[i]:
                        base = GLOBAL_DIM + i * CANDIDATE_DIM
                        feat[base + ((i + step_idx) % 10)] = 1.0
                        feat[base + 10:base + CANDIDATE_DIM] = _q4(rng.uniform(-1.0, 1.0, size=CANDIDATE_DIM - 10))
                f_t = torch.from_numpy(feat).unsqueeze(0)
                m_t = torch.from_numpy(mask.astype(np.float32)).unsqueeze(0)
                logits_t, hidden = model.step(f_t, m_t, hidden)
                logits_np = logits_t.squeeze(0).cpu().numpy().astype(np.float32)
                action = int(np.argmax(logits_np))
                steps.append({
                    'features': _json_floats(feat),
                    'mask': [int(v) for v in mask.tolist()],
                    'logits': _json_floats(logits_np),
                    'action': action,
                })
            cases.append({'steps': steps})
    return cases


def _map_v2_reference_cases(model: MapCompleterV2, rng: np.random.Generator) -> list[dict[str, Any]]:
    """Two NHWC [64,64,3] inputs (sparse contacts and structured walls) -> NHWC [64,64,7] outputs."""
    cases: list[dict[str, Any]] = []
    with torch.no_grad():
        for structured in (False, True):
            if structured:
                yy, xx = np.mgrid[0:MAP_V2_SIZE, 0:MAP_V2_SIZE]
                observed = ((yy - 32) ** 2 + (xx - 30) ** 2 < 14 ** 2) | (
                    (np.abs(xx - 50) <= 1) & (yy % 5 == 0)
                ) | (rng.random((MAP_V2_SIZE, MAP_V2_SIZE)) < 0.04)
            else:
                observed = rng.random((MAP_V2_SIZE, MAP_V2_SIZE)) < 0.25
            q = rng.integers(3, 65, size=(MAP_V2_SIZE, MAP_V2_SIZE)) * rng.choice([-1, 1], size=(MAP_V2_SIZE, MAP_V2_SIZE))
            log_odds = q / 16.0
            prob = 1.0 / (1.0 + np.exp(-log_odds))
            x = np.zeros((MAP_V2_SIZE, MAP_V2_SIZE, MAP_V2_IN_CHANNELS), dtype=np.float64)
            x[..., 0] = np.where(observed, prob, 0.5)
            x[..., 1] = np.where(observed & (log_odds <= -0.2), 1.0, 0.0)
            x[..., 2] = observed.astype(np.float64)
            inp = _q4(x.reshape(-1))
            nchw = torch.from_numpy(inp).reshape(1, MAP_V2_SIZE, MAP_V2_SIZE, MAP_V2_IN_CHANNELS).permute(0, 3, 1, 2).contiguous()
            preds = MapCompleterV2.predict_activations(model(nchw))
            out_nhwc = preds.permute(0, 2, 3, 1).contiguous().reshape(-1).cpu().numpy().astype(np.float32)
            cases.append({'input': _json_floats(inp), 'output': _json_floats(out_nhwc)})
    return cases


def _spatial_policy_v2_reference_cases(
    model: SpatialPolicyNetV2,
    rng: np.random.Generator,
) -> list[dict[str, Any]]:
    """Two multi-step recurrent sequences (3 steps each) matching phase10SpatialPolicy.ts inputs/outputs."""
    cases: list[dict[str, Any]] = []
    with torch.no_grad():
        for case_idx in range(2):
            hidden = model.init_hidden(1)
            steps: list[dict[str, Any]] = []
            for step_idx in range(3):
                patch = _q4(rng.uniform(0.0, 1.0, size=(SPATIAL_GRID_SIZE, SPATIAL_GRID_SIZE, SPATIAL_CHANNELS)))
                global_f = _q4(rng.uniform(-1.0, 1.0, size=GLOBAL_DIM))
                cand_f = np.zeros((CANDIDATE_SLOTS, CANDIDATE_V2_DIM), dtype=np.float32)
                cand_m = (rng.random(CANDIDATE_SLOTS) > 0.35).astype(np.uint8)
                # Ensure first/last slot and sparse mask coverage across steps.
                cand_m[0 if step_idx == 0 else (CANDIDATE_SLOTS - 1 if step_idx == 2 else (case_idx * 3 + step_idx) % CANDIDATE_SLOTS)] = 1
                for i in range(CANDIDATE_SLOTS):
                    if cand_m[i]:
                        cand_f[i, (i + step_idx) % ACTION_COUNT] = 1.0
                        cand_f[i, ACTION_COUNT:] = _q4(rng.uniform(-1.0, 1.0, size=CANDIDATE_V2_DIM - ACTION_COUNT))

                graph_n = np.zeros((GRAPH_NEIGHBORS, GRAPH_NEIGHBOR_DIM), dtype=np.float32)
                # Case 0 step 0 tests 0 active graph neighbors; later steps test partial/full neighbors.
                if case_idx == 0 and step_idx == 0:
                    graph_m = np.zeros(GRAPH_NEIGHBORS, dtype=np.uint8)
                else:
                    graph_m = (rng.random(GRAPH_NEIGHBORS) > 0.3).astype(np.uint8)
                    graph_m[0] = 1
                    for i in range(GRAPH_NEIGHBORS):
                        if graph_m[i]:
                            graph_n[i] = _q4(rng.uniform(-1.0, 1.0, size=GRAPH_NEIGHBOR_DIM))
                graph_sum = _q4(rng.uniform(0.0, 1.0, size=GRAPH_SUMMARY_DIM))

                logits_t, hidden = model.step(
                    torch.from_numpy(patch).unsqueeze(0),
                    torch.from_numpy(global_f).unsqueeze(0),
                    torch.from_numpy(cand_f).unsqueeze(0),
                    torch.from_numpy(cand_m.astype(np.float32)).unsqueeze(0),
                    torch.from_numpy(graph_n).unsqueeze(0),
                    torch.from_numpy(graph_m.astype(np.float32)).unsqueeze(0),
                    torch.from_numpy(graph_sum).unsqueeze(0),
                    hidden,
                )
                logits_np = logits_t.squeeze(0).cpu().numpy().astype(np.float32)
                action = int(np.argmax(logits_np))
                assert patch.size == SPATIAL_PATCH_LEN
                steps.append({
                    'spatialPatch': _json_floats(patch.reshape(-1)),
                    'globalFeatures': _json_floats(global_f),
                    'candidateFeatures': _json_floats(cand_f.reshape(-1)),
                    'candidateMask': [int(v) for v in cand_m.tolist()],
                    'graphNeighbors': _json_floats(graph_n.reshape(-1)),
                    'graphMask': [int(v) for v in graph_m.tolist()],
                    'graphSummary': _json_floats(graph_sum),
                    'logits': _json_floats(logits_np),
                    'action': action,
                })
            cases.append({'steps': steps})
    return cases


def write_phase10_reference(artifact_dir: str | Path) -> Path:
    """Load an exported Phase 10 artifact into PyTorch and write reference.json."""
    base = Path(artifact_dir)
    manifest = json.loads((base / 'manifest.json').read_text())
    arch = manifest.get('architecture')
    cls = SUPPORTED_ARCHITECTURES.get(arch)
    if cls is None:
        raise ValueError(f'unsupported Phase 10 architecture {arch!r}')
    if arch == SPATIAL_POLICY_V2_ARCHITECTURE:
        use_graph = bool(manifest.get('metadata', {}).get('useGraph', True))
        model: torch.nn.Module = SpatialPolicyNetV2(use_graph=use_graph)
    else:
        model = cls()
    load_exported_phase10(model, base)
    model.eval()
    rng = np.random.default_rng(REFERENCE_SEED)
    if isinstance(model, Phase10PolicyGRU):
        cases = _policy_reference_cases(model, rng)
    elif isinstance(model, SpatialPolicyNetV2):
        cases = _spatial_policy_v2_reference_cases(model, rng)
    else:
        cases = _map_v2_reference_cases(model, rng)
    payload = {
        'architecture': arch,
        'modelSha256': manifest['weights']['sha256'],
        'cases': cases,
    }
    out = base / 'reference.json'
    out.write_text(json.dumps(payload, separators=(',', ':')) + '\n')
    return out


def _export_from_checkpoint(kind: str, checkpoint: Path, out_dir: Path, model_version: str) -> None:
    ckpt = torch.load(checkpoint, map_location='cpu', weights_only=False)
    if kind == 'policy':
        model = Phase10PolicyGRU()
        state = ckpt['actor'] if 'actor' in ckpt else ckpt['model']
        model.load_state_dict(state)
        model.eval()
        metadata: dict[str, Any] = {
            'gates': {'sim': 'pending', 'real': 'pending'},
            **ckpt.get('contract', {}),
            'actionSetVersion': POLICY_ACTION_SET_VERSION,
            'checkpoint': str(checkpoint),
        }
        if 'training' in ckpt:
            metadata['training'] = ckpt['training']
        manifest = export_phase10_model(
            model,
            out_dir,
            model_id=POLICY_MODEL_ID,
            model_version=model_version,
            feature_version=POLICY_FEATURE_VERSION,
            metadata=metadata,
        )
        ref_path = write_phase10_reference(out_dir)
    elif kind == 'spatial-policy-v2':
        use_graph = bool(ckpt.get('contract', {}).get('useGraph', True))
        model = SpatialPolicyNetV2(use_graph=use_graph)
        state = ckpt['actor'] if 'actor' in ckpt else ckpt['model']
        model.load_state_dict(state)
        model.eval()
        metadata = {
            **ckpt.get('contract', {}),
            'checkpoint': str(checkpoint),
        }
        if 'training' in ckpt:
            metadata['training'] = ckpt['training']
        manifest = export_spatial_policy_v2(
            model,
            out_dir,
            model_version=model_version,
            metadata=metadata,
            write_reference=True,
        )
        ref_path = out_dir / 'reference.json'
    else:
        model = MapCompleterV2()
        state = ckpt['model'] if 'model' in ckpt else ckpt
        model.load_state_dict(state)
        model.eval()
        metadata = {
            'gates': {'sim': 'pending', 'real': 'pending'},
            'checkpoint': str(checkpoint),
        }
        if 'calibration' in ckpt:
            metadata['calibration'] = ckpt['calibration']
        if 'training' in ckpt:
            metadata['training'] = ckpt['training']
        manifest = export_phase10_model(
            model,
            out_dir,
            model_id=MAP_V2_MODEL_ID,
            model_version=model_version,
            feature_version=MAP_V2_FEATURE_VERSION,
            metadata=metadata,
        )
        ref_path = write_phase10_reference(out_dir)
    print(json.dumps({
        'modelId': manifest['modelId'],
        'modelVersion': manifest['modelVersion'],
        'architecture': manifest['architecture'],
        'byteLength': manifest['weights']['byteLength'],
        'sha256': manifest['weights']['sha256'],
        'reference': str(ref_path),
    }, indent=2))


def _verify_artifact(artifact_dir: Path) -> None:
    manifest = json.loads((artifact_dir / 'manifest.json').read_text())
    arch = manifest.get('architecture')
    cls = SUPPORTED_ARCHITECTURES.get(arch)
    if cls is None:
        raise SystemExit(f'unsupported architecture {arch!r}')
    if arch == SPATIAL_POLICY_V2_ARCHITECTURE:
        if manifest['weights']['byteLength'] > SPATIAL_V2_MAX_WEIGHT_BYTES:
            raise SystemExit(
                f'weights byteLength {manifest["weights"]["byteLength"]} exceeds budget {SPATIAL_V2_MAX_WEIGHT_BYTES}'
            )
        model: torch.nn.Module = SpatialPolicyNetV2(use_graph=bool(manifest.get('metadata', {}).get('useGraph', True)))
    else:
        model = cls()
    load_exported_phase10(model, artifact_dir)
    ref_path = artifact_dir / 'reference.json'
    if ref_path.exists():
        ref = json.loads(ref_path.read_text())
        if ref.get('modelSha256') != manifest['weights']['sha256']:
            raise SystemExit('reference.json modelSha256 does not match manifest')
    print(f'verified {artifact_dir} ({arch}, {manifest["weights"]["byteLength"]} bytes, sha256={manifest["weights"]["sha256"]})')


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest='cmd', required=True)

    for cmd_name, default_out in (
        ('export-policy', 'tools/ml/artifacts/phase10-policy'),
        ('export-spatial-policy-v2', 'tools/ml/artifacts/phase10-spatial-policy-v2'),
        ('export-map-v2', 'tools/ml/artifacts/map-completer-v2'),
    ):
        sp = sub.add_parser(cmd_name)
        sp.add_argument('--checkpoint', required=True, type=Path)
        sp.add_argument('--out', default=Path(default_out), type=Path)
        sp.add_argument('--model-version', required=True)

    sp_ref = sub.add_parser('reference')
    sp_ref.add_argument('artifact_dir', type=Path)

    sp_ver = sub.add_parser('verify')
    sp_ver.add_argument('artifact_dir', type=Path)

    args = p.parse_args(argv)
    if args.cmd == 'export-policy':
        _export_from_checkpoint('policy', args.checkpoint, args.out, args.model_version)
    elif args.cmd == 'export-spatial-policy-v2':
        _export_from_checkpoint('spatial-policy-v2', args.checkpoint, args.out, args.model_version)
    elif args.cmd == 'export-map-v2':
        _export_from_checkpoint('map-v2', args.checkpoint, args.out, args.model_version)
    elif args.cmd == 'reference':
        print(f'wrote {write_phase10_reference(args.artifact_dir)}')
    elif args.cmd == 'verify':
        _verify_artifact(args.artifact_dir)


if __name__ == '__main__':
    main()
