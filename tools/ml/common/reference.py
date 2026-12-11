"""Write reference.json for the single critical brain/ml test (doc 12, doc 18 §2.1).

    python tools/ml/common/reference.py <artifact_dir>

Loads manifest.json + weights.bin back into the PyTorch model from models.py (verifying the
SHA-256 and every tensor name/shape), builds 2 deterministic inputs, and writes
{"modelSha256": hex, "cases": [{"input": [...], "output": [...]}]} into the artifact directory.
Outputs are float32: probabilities (sigmoid) for map-completer-unet-v1, logits for explore-policy-v1.
Inputs are rounded to 4 decimals before the float32 cast so the JSON stays small and both sides
read exactly the same float32 values.
"""
from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from models import ExplorePolicyV1, MapCompleterUNetV1, POLICY_INPUT  # noqa: E402

ARCHITECTURES = {MapCompleterUNetV1.architecture: MapCompleterUNetV1, ExplorePolicyV1.architecture: ExplorePolicyV1}
INPUT_SEED = 9001


def load_exported(model: torch.nn.Module, artifact_dir: str | Path) -> dict:
    """Load manifest.json + weights.bin into `model` in place and return the manifest.

    export_tensors() returns views (permute / t) of the parameters, so copying the TypeScript-layout
    data into each view writes the inverse permutation into the parameter itself.
    """
    base = Path(artifact_dir)
    manifest = json.loads((base / 'manifest.json').read_text())
    if manifest.get('format') != 'bb8-ml-model' or manifest.get('formatVersion') != 1:
        raise ValueError('unsupported manifest format')
    if manifest.get('architecture') != getattr(model, 'architecture', None):
        raise ValueError(f"architecture {manifest.get('architecture')!r} does not match the model")
    weights = (base / manifest['weights']['file']).read_bytes()
    if len(weights) != manifest['weights']['byteLength']:
        raise ValueError('weights.bin length does not match the manifest')
    digest = hashlib.sha256(weights).hexdigest()
    if digest != manifest['weights']['sha256']:
        raise ValueError(f'weights.bin sha256 {digest} does not match the manifest')
    views = model.export_tensors()
    specs = manifest['tensors']
    if [name for name, _ in views] != [t['name'] for t in specs]:
        raise ValueError('tensor names/order do not match the model')
    with torch.no_grad():
        for (name, view), spec in zip(views, specs):
            if list(view.shape) != spec['shape'] or spec['dtype'] != 'float32':
                raise ValueError(f'tensor {name} has shape {spec["shape"]}, model expects {list(view.shape)}')
            data = np.frombuffer(weights, dtype='<f4', count=spec['byteLength'] // 4, offset=spec['offsetBytes'])
            view.copy_(torch.from_numpy(data.astype(np.float32).reshape(spec['shape'])))
    return manifest


def _q(values: np.ndarray) -> np.ndarray:
    return np.round(values, 4).astype(np.float32)


def map_completer_inputs(rng: np.random.Generator) -> list[np.ndarray]:
    """Two realistic featureVersion-1 crops, NHWC [64,64,3]: one scattered, one structured."""
    cases = []
    for structured in (False, True):
        if structured:
            yy, xx = np.mgrid[0:64, 0:64]
            observed = ((yy - 32) ** 2 + (xx - 30) ** 2 < 14 ** 2) | (np.abs(xx - 50) <= 1) | (rng.random((64, 64)) < 0.05)
        else:
            observed = rng.random((64, 64)) < 0.3
        # Log-odds on the grid's 1/16 quantization, |l| > 0.15 where observed.
        q = rng.integers(3, 65, size=(64, 64)) * rng.choice([-1, 1], size=(64, 64))
        l = q / 16.0
        prob = 1.0 / (1.0 + np.exp(-l))
        x = np.zeros((64, 64, 3), dtype=np.float64)
        x[..., 0] = np.where(observed, prob, 0.5)
        x[..., 1] = np.where(observed & (l <= -0.2), 1.0, 0.0)
        x[..., 2] = observed.astype(np.float64)
        cases.append(_q(x.reshape(-1)))
    return cases


def explore_policy_inputs(rng: np.random.Generator) -> list[np.ndarray]:
    """Two flat [685] inputs: NHWC [15,15,3] image in [0,1], then 10 scalars in [-1,1]."""
    return [_q(np.concatenate([rng.random(675), rng.uniform(-1, 1, 10)])) for _ in range(2)]


def compute_outputs(model: torch.nn.Module, x: np.ndarray) -> np.ndarray:
    with torch.no_grad():
        t = torch.from_numpy(x).to(torch.float32)
        if model.architecture == MapCompleterUNetV1.architecture:
            nchw = t.reshape(1, 64, 64, 3).permute(0, 3, 1, 2).contiguous()
            return torch.sigmoid(model(nchw)).reshape(-1).numpy().astype(np.float32)
        return model(t.reshape(1, POLICY_INPUT)).reshape(-1).numpy().astype(np.float32)


def _json_floats(values: np.ndarray) -> list[float]:
    # Shortest decimal that round-trips the float32 value.
    return [float(np.format_float_positional(v, unique=True, trim='-')) for v in values.astype(np.float32)]


def write_reference(artifact_dir: str | Path) -> Path:
    base = Path(artifact_dir)
    manifest = json.loads((base / 'manifest.json').read_text())
    cls = ARCHITECTURES.get(manifest.get('architecture'))
    if cls is None:
        raise ValueError(f"unsupported architecture {manifest.get('architecture')!r}")
    model = cls()
    load_exported(model, base)
    model.eval()
    rng = np.random.default_rng(INPUT_SEED)
    inputs = map_completer_inputs(rng) if cls is MapCompleterUNetV1 else explore_policy_inputs(rng)
    cases = [{'input': _json_floats(x), 'output': _json_floats(compute_outputs(model, x))} for x in inputs]
    out = base / 'reference.json'
    out.write_text(json.dumps({'modelSha256': manifest['weights']['sha256'], 'cases': cases}, separators=(',', ':')) + '\n')
    return out


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit('usage: python tools/ml/common/reference.py <artifact_dir>')
    print(f'wrote {write_reference(sys.argv[1])}')


if __name__ == '__main__':
    main()
