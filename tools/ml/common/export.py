"""Export a model to the bb8-ml-model artifact: manifest.json + weights.bin (doc 18 §2)."""
from __future__ import annotations

import hashlib
import json
import math
from pathlib import Path
from typing import Any

import numpy as np
import torch

FORMAT = 'bb8-ml-model'
FORMAT_VERSION = 1
SUPPORTED_ARCHITECTURES = {'map-completer-unet-v1', 'explore-policy-v1'}


def export_model(model: torch.nn.Module, out_dir: str | Path, *, model_id: str, model_version: str,
                 feature_version: int, metadata: dict[str, Any] | None = None) -> dict[str, Any]:
    """Write manifest.json and weights.bin into out_dir and return the manifest.

    Tensors are written contiguously, little-endian float32, in export_tensors() order.
    Rejects unsupported architectures and non-finite weights.
    """
    architecture = getattr(model, 'architecture', None)
    if architecture not in SUPPORTED_ARCHITECTURES:
        raise ValueError(f'unsupported architecture {architecture!r}')
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    chunks: list[bytes] = []
    tensors = []
    offset = 0
    with torch.no_grad():
        for name, tensor in model.export_tensors():
            array = tensor.detach().to(torch.float32).contiguous().cpu().numpy()
            if not np.all(np.isfinite(array)):
                raise ValueError(f'non-finite weights in {name}')
            data = array.astype('<f4').tobytes(order='C')
            tensors.append({'name': name, 'shape': list(array.shape), 'dtype': 'float32',
                            'offsetBytes': offset, 'byteLength': len(data)})
            chunks.append(data)
            offset += len(data)
    weights = b''.join(chunks)
    (out / 'weights.bin').write_bytes(weights)
    manifest: dict[str, Any] = {
        'format': FORMAT, 'formatVersion': FORMAT_VERSION, 'modelId': model_id, 'modelVersion': model_version,
        'architecture': architecture, 'featureVersion': feature_version,
        'weights': {'file': 'weights.bin', 'byteOrder': 'little-endian', 'byteLength': len(weights),
                    'sha256': hashlib.sha256(weights).hexdigest()},
        'tensors': tensors,
    }
    if metadata:
        manifest['metadata'] = _finite_json(metadata)
    (out / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    return manifest


def _finite_json(value: Any) -> Any:
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError('metadata must be finite')
    if isinstance(value, dict):
        return {k: _finite_json(v) for k, v in value.items()}
    if isinstance(value, (list, tuple)):
        return [_finite_json(v) for v in value]
    return value
