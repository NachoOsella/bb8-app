"""Export seeded, randomly initialised models of both Phase 9 architectures plus reference.json.

    python tools/ml/common/make_random_artifacts.py <out_root>

Writes <out_root>/map-completer and <out_root>/explore-policy. Gives the critical forward test
artifacts before any training; real training overwrites them. The gates stay 'pending'.
"""
from __future__ import annotations

import sys
from pathlib import Path

import numpy as np
import torch

sys.path.insert(0, str(Path(__file__).resolve().parent))
from export import export_model  # noqa: E402
from models import ExplorePolicyV1, MapCompleterUNetV1  # noqa: E402
from reference import load_exported, map_completer_inputs, write_reference  # noqa: E402

SEED = 9


def he_init(model: torch.nn.Module) -> None:
    """He-normal weights and small random biases: PyTorch's default init shrinks activations through
    the 14 U-Net blocks until the output is nearly constant, which would make the reference weak."""
    with torch.no_grad():
        for module in model.modules():
            if isinstance(module, (torch.nn.Conv2d, torch.nn.Linear)):
                torch.nn.init.kaiming_normal_(module.weight, nonlinearity='relu')
                torch.nn.init.uniform_(module.bias, -0.1, 0.1)
        if isinstance(model, MapCompleterUNetV1):
            # Rescale the head so logits are centred with std ~2: probabilities spread over (0, 1)
            # instead of saturating, so the tolerance check is meaningful.
            sample = map_completer_inputs(np.random.default_rng(1))[0]
            logits = model(torch.from_numpy(sample).reshape(1, 64, 64, 3).permute(0, 3, 1, 2))
            scale = 2.0 / float(logits.std())
            model.head.weight.mul_(scale)
            model.head.bias.sub_(float(logits.mean())).mul_(scale)


def main() -> None:
    if len(sys.argv) != 2:
        raise SystemExit('usage: python tools/ml/common/make_random_artifacts.py <out_root>')
    root = Path(sys.argv[1])
    gates = {'sim': 'pending', 'real': 'pending'}
    jobs = [
        ('map-completer', MapCompleterUNetV1, {'gates': gates, 'decisionThreshold': 0.5, 'untrained': True}),
        ('explore-policy', ExplorePolicyV1, {'gates': gates, 'actionSetVersion': 1, 'rewardVersion': 1, 'untrained': True}),
    ]
    for model_id, cls, metadata in jobs:
        torch.manual_seed(SEED)
        model = cls()
        he_init(model)
        out = root / model_id
        manifest = export_model(model, out, model_id=model_id, model_version='0.0.0-random', feature_version=1, metadata=metadata)
        # Round trip: loading the export into a fresh model must reproduce every parameter exactly.
        reloaded = cls()
        load_exported(reloaded, out)
        for (name, a), (_, b) in zip(model.state_dict().items(), reloaded.state_dict().items()):
            if not torch.equal(a, b):
                raise SystemExit(f'{model_id}: load_exported does not invert the export for {name}')
        write_reference(out)
        params = sum(p.numel() for p in model.parameters())
        print(f"{model_id}: {params} parameters, {manifest['weights']['byteLength']} bytes, sha256 {manifest['weights']['sha256']}")


if __name__ == '__main__':
    main()
