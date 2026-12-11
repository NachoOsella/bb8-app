"""Train the drive-dynamics estimator for assisted driving (doc 20 §4).

    python tools/ml/assist/train.py pilot [--epochs 8]          # architecture choice on the val split
    python tools/ml/assist/train.py full --hidden 128 [--epochs 60] [--seed 0] [--threads 3]

Data: tools/ml/data/assist/{train,val}/part-*.{x.bin,y.bin} from generate.ts (210 features, 11 range-normalized
parameters per sample). The model is an MLP 210 -> h -> h -> 11 with tanh, trained with MSE (Adam, cosine LR).
`full` exports tools/ml/artifacts/dynamics-estimator/{manifest.json,weights.bin,reference.json} with a training
record in metadata (gates.sim = 'pending' until evaluate.ts --write-gate) and logs to tools/ml/runs/assist/.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / 'tools/ml/common'))
import export as export_mod  # noqa: E402

ARCH = 'dynamics-estimator-v1'
export_mod.SUPPORTED_ARCHITECTURES = set(export_mod.SUPPORTED_ARCHITECTURES) | {ARCH}
INPUT, OUTPUT = 210, 11
KEYS = ['actuationLatency', 'observationLatency', 'speedGain', 'accel', 'brake', 'lateralDecay',
        'turnRateMax', 'headingWn', 'headingZeta', 'speedWn', 'speedZeta']
DATA = ROOT / 'tools/ml/data/assist'
OUT = ROOT / 'tools/ml/artifacts/dynamics-estimator'
RUNS = ROOT / 'tools/ml/runs/assist'


class DynamicsEstimatorV1(nn.Module):
    """architecture 'dynamics-estimator-v1': [210] -> tanh(h1) -> tanh(h2) -> 11 (brain/ml/dynamicsEstimator.ts)."""
    architecture = ARCH

    def __init__(self, h1: int = 64, h2: int = 64):
        super().__init__()
        self.fc1, self.fc2, self.fc3 = nn.Linear(INPUT, h1), nn.Linear(h1, h2), nn.Linear(h2, OUTPUT)

    def forward(self, x):
        return self.fc3(torch.tanh(self.fc2(torch.tanh(self.fc1(x)))))

    def export_tensors(self):
        return [('fc1.weight', self.fc1.weight.t()), ('fc1.bias', self.fc1.bias),
                ('fc2.weight', self.fc2.weight.t()), ('fc2.bias', self.fc2.bias),
                ('fc3.weight', self.fc3.weight.t()), ('fc3.bias', self.fc3.bias)]


def load(split: str):
    xs, ys, metas = [], [], []
    for meta in sorted((DATA / split).glob('part-*.json')):
        stem = meta.name[:-len('.json')]
        xs.append(np.fromfile(DATA / split / f'{stem}.x.bin', dtype='<f4').reshape(-1, INPUT))
        ys.append(np.fromfile(DATA / split / f'{stem}.y.bin', dtype='<f4').reshape(-1, OUTPUT))
        metas.append(json.loads(meta.read_text()))
    if not xs:
        raise SystemExit(f'no data in {DATA / split}')
    return torch.from_numpy(np.concatenate(xs)), torch.from_numpy(np.concatenate(ys)), metas


def fit(model, X, Y, Xv, Yv, epochs, lr=1e-3, batch=512, seed=0, log=None):
    g = torch.Generator().manual_seed(seed)
    opt = torch.optim.Adam(model.parameters(), lr)
    steps = epochs * ((len(X) + batch - 1) // batch)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(opt, steps)
    best = (float('inf'), None, -1)
    for ep in range(epochs):
        model.train()
        perm = torch.randperm(len(X), generator=g)
        total = 0.0
        for b in range(0, len(perm), batch):
            mb = perm[b:b + batch]
            loss = (model(X[mb]) - Y[mb]).pow(2).mean()
            opt.zero_grad()
            loss.backward()
            opt.step()
            sched.step()
            total += float(loss) * len(mb)
        val, r2 = evaluate(model, Xv, Yv)
        if log:
            log(f'epoch {ep + 1}/{epochs} train {total / len(X):.4f} val {val:.4f} mean R2 {float(r2.mean()):.3f}')
        if val < best[0]:
            best = (val, {k: v.clone() for k, v in model.state_dict().items()}, ep + 1)
    model.load_state_dict(best[1])
    return best[0], best[2]


@torch.no_grad()
def evaluate(model, X, Y):
    model.eval()
    pred = torch.cat([model(X[b:b + 8192]) for b in range(0, len(X), 8192)])
    mse = (pred - Y).pow(2).mean()
    r2 = 1 - (pred - Y).pow(2).mean(0) / Y.var(0)
    return float(mse), r2


def pilot(args):
    torch.set_num_threads(args.threads)
    X, Y, _ = load('train')
    Xv, Yv, _ = load('val')
    sub = torch.randperm(len(X), generator=torch.Generator().manual_seed(0))[:args.subset]
    X, Y = X[sub], Y[sub]
    RUNS.mkdir(parents=True, exist_ok=True)
    lines = [f'pilot: {len(X)} train samples (subset), {len(Xv)} val samples, {args.epochs} epochs, seed 0']
    for h in args.sizes:
        torch.manual_seed(0)
        m = DynamicsEstimatorV1(h, h)
        t0 = time.time()
        val, ep = fit(m, X, Y, Xv, Yv, args.epochs)
        _, r2 = evaluate(m, Xv, Yv)
        params = sum(p.numel() for p in m.parameters())
        lines.append(f'hidden {h}: {params} params, val MSE {val:.4f} (best epoch {ep}), wall {time.time() - t0:.0f} s, '
                     f'R2 ' + ' '.join(f'{k}={float(r):.2f}' for k, r in zip(KEYS, r2)))
        print(lines[-1], flush=True)
    (RUNS / 'pilot.log').write_text('\n'.join(lines) + '\n')


def full(args):
    torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    t0 = time.time()
    X, Y, metas = load('train')
    Xv, Yv, vmetas = load('val')
    RUNS.mkdir(parents=True, exist_ok=True)
    logf = (RUNS / args.log).open('w')

    def log(msg):
        print(msg, flush=True)
        logf.write(msg + '\n')
        logf.flush()

    m = DynamicsEstimatorV1(args.hidden, args.hidden)
    params = sum(p.numel() for p in m.parameters())
    log(f'full: hidden {args.hidden} ({params} params), {len(X)} train / {len(Xv)} val samples, epochs {args.epochs}, '
        f'lr {args.lr}, batch {args.batch}, seed {args.seed}, threads {args.threads}')
    val, best_epoch = fit(m, X, Y, Xv, Yv, args.epochs, args.lr, args.batch, args.seed, log)
    _, r2 = evaluate(m, Xv, Yv)
    wall = time.time() - t0
    log(f'best val MSE {val:.4f} at epoch {best_epoch}; wall {wall:.0f} s; R2 ' + ' '.join(f'{k}={float(r):.2f}' for k, r in zip(KEYS, r2)))
    metadata = {
        'gates': {'sim': 'pending'},
        'outputs': KEYS,
        'training': {
            'hidden': [args.hidden, args.hidden], 'parameters': params, 'epochs': args.epochs, 'bestEpoch': best_epoch,
            'lr': args.lr, 'batch': args.batch, 'optimizer': 'Adam + cosine', 'seed': args.seed, 'threads': args.threads,
            'trainSamples': len(X), 'valSamples': len(Xv), 'valMse': round(val, 5),
            'valR2': {k: round(float(r), 3) for k, r in zip(KEYS, r2)}, 'wallSeconds': round(wall),
            'data': {'train': [{k: d[k] for k in ('layouts', 'robots', 'minutes', 'episodes', 'samples')} for d in metas],
                     'val': [{k: d[k] for k in ('layouts', 'robots', 'minutes', 'episodes', 'samples')} for d in vmetas]},
        },
    }
    out = ROOT / args.out
    manifest = export_mod.export_model(m, out, model_id='dynamics-estimator', model_version='1.0.0', feature_version=1,
                                       metadata=metadata)
    write_reference(m, Xv, manifest, out)
    log(f'exported {out} ({manifest["weights"]["byteLength"]} bytes, sha256 {manifest["weights"]["sha256"]})')


@torch.no_grad()
def write_reference(model, Xv, manifest, out):
    """Two deterministic cases for app/src/brain/ml/forward.test.ts (inputs rounded to 4 decimals)."""
    weights = (out / 'weights.bin').read_bytes()
    assert hashlib.sha256(weights).hexdigest() == manifest['weights']['sha256']
    cases = []
    for k in (0, len(Xv) // 2):
        x = np.round(Xv[k].numpy().astype(np.float64), 4).astype(np.float32)
        y = model(torch.from_numpy(x)[None])[0].numpy().astype(np.float32)
        cases.append({'input': [float(v) for v in x], 'output': [float(v) for v in y]})
    (out / 'reference.json').write_text(json.dumps({'modelSha256': manifest['weights']['sha256'], 'cases': cases}) + '\n')


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('mode', choices=['pilot', 'full'])
    ap.add_argument('--epochs', type=int, default=None)
    ap.add_argument('--hidden', type=int, default=128)
    ap.add_argument('--sizes', type=int, nargs='+', default=[64, 128, 256])
    ap.add_argument('--subset', type=int, default=100_000)
    ap.add_argument('--lr', type=float, default=1e-3)
    ap.add_argument('--batch', type=int, default=512)
    ap.add_argument('--seed', type=int, default=0)
    ap.add_argument('--threads', type=int, default=2)
    ap.add_argument('--out', default=str(OUT.relative_to(ROOT)))
    ap.add_argument('--log', default='train.log')
    a = ap.parse_args()
    a.epochs = a.epochs or (8 if a.mode == 'pilot' else 60)
    (pilot if a.mode == 'pilot' else full)(a)
