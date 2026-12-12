"""PyTorch multitask trainer and calibration evaluator for Map Completer v2.

Reads existing v1 map-completion shards via `map_v2_data.py`, applies dihedral augmentation (with
exact double-angle orientation transform) and sparse-contact augmentation, trains `MapCompleterV2`
(7 output channels: wallProb, wallCos2, wallSin2, cornerProb, openingProb, isolatedObstacleProb,
uncertainty), fits post-hoc wall temperature scaling on validation, reports calibration metrics
(ECE, Brier, NLL, 1-cell Chebyshev tolerance wall P/R/FPR, orientation MAE, head F1s, uncertainty
error-detection AUROC), and exports a verified Phase 10 artifact (`manifest.json`, `weights.bin`,
`reference.json`, `training.json`) with gates='pending'.

Example commands (from repository root; see docs/24-training.md):
  .venv-ml/bin/python tools/ml/phase10/train_map_v2.py --run-name v2-base --epochs 25 --threads 4 --model-version 2.0.0
  .venv-ml/bin/python tools/ml/phase10/train_map_v2.py --run-name v2-base --epochs 25 --resume
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
import platform
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn.functional as F

PHASE10_DIR = Path(__file__).resolve().parent
REPO_ROOT = PHASE10_DIR.parents[2]
if str(PHASE10_DIR) not in sys.path:
    sys.path.insert(0, str(PHASE10_DIR))

from device import training_device
from checkpoints import save_checkpoint  # noqa: E402
from export import export_phase10_model, load_exported_phase10, write_phase10_reference  # noqa: E402
from map_v2_data import (  # noqa: E402
    MapV1ShardDataset,
    build_multitask_batch,
    dihedral_transform_batch,
)
from models import (  # noqa: E402
    MAP_V2_FEATURE_VERSION,
    MAP_V2_MODEL_ID,
    MapCompleterV2,
)

ECE_BINS = 15
HIST_BINS = 1000
TARGET_PRECISION = 0.90


# ---------------------------------------------------------------------------------------------
# Multitask loss


def compute_multitask_loss(
    logits: torch.Tensor,
    batch: dict[str, torch.Tensor],
    *,
    wall_pos_weight: torch.Tensor | None,
    corner_pos_weight: torch.Tensor,
    opening_pos_weight: torch.Tensor,
    isolated_pos_weight: torch.Tensor,
    w_orient: float,
    w_corner: float,
    w_opening: float,
    w_isolated: float,
    w_uncertainty: float,
) -> tuple[torch.Tensor, dict[str, float]]:
    """Compute masked multitask losses on scored unobserved cells only."""
    mask = batch['mask']  # [B, 1, H, W]
    cells = mask.sum().clamp(min=1.0)

    wall_logit = logits[:, 0:1]
    cos2_pred = torch.tanh(logits[:, 1:2])
    sin2_pred = torch.tanh(logits[:, 2:3])
    corner_logit = logits[:, 3:4]
    opening_logit = logits[:, 4:5]
    isolated_logit = logits[:, 5:6]
    uncert_logit = logits[:, 6:7]

    # 1. Wall occupancy BCE
    l_wall = (
        F.binary_cross_entropy_with_logits(wall_logit, batch['wall'], reduction='none', pos_weight=wall_pos_weight) * mask
    ).sum() / cells

    # 2. Wall tangent orientation (cos 2*theta, sin 2*theta) on scored wall surfaces only
    o_mask = mask * batch['orient_mask']
    o_cells = o_mask.sum().clamp(min=1.0)
    l_orient = (
        (F.smooth_l1_loss(cos2_pred, batch['cos2'], reduction='none')
         + F.smooth_l1_loss(sin2_pred, batch['sin2'], reduction='none'))
        * o_mask
    ).sum() / o_cells

    # Focus on missed positives and confusing negatives. Empty crops still penalize false alarms.
    def rare_loss(logit: torch.Tensor, name: str, weight: torch.Tensor) -> torch.Tensor:
        target = batch[name]
        prob = logit.sigmoid()
        bce = F.binary_cross_entropy_with_logits(logit, target, reduction='none', pos_weight=weight)
        focal = (bce * (prob - target).square() * mask).sum() / cells
        positives = (target * mask).sum()
        overlap = (prob * target * mask).sum()
        dice = 1 - (2 * overlap + 1) / ((prob * mask).sum() + positives + 1)
        return focal + 0.25 * dice * (positives > 0)

    l_corner = rare_loss(corner_logit, 'corner', corner_pos_weight)
    l_opening = rare_loss(opening_logit, 'opening', opening_pos_weight)
    l_isolated = rare_loss(isolated_logit, 'isolated', isolated_pos_weight)

    # 4. Calibrated predictive uncertainty head predicting stop-grad absolute wall error |p - y|
    with torch.no_grad():
        wall_prob_det = torch.sigmoid(wall_logit.detach())
        err_target = (wall_prob_det - batch['wall']).abs().clamp(0.0, 1.0)
    l_uncert = (
        F.binary_cross_entropy_with_logits(uncert_logit, err_target, reduction='none') * mask
    ).sum() / cells

    total = (
        l_wall
        + w_orient * l_orient
        + w_corner * l_corner
        + w_opening * l_opening
        + w_isolated * l_isolated
        + w_uncertainty * l_uncert
    )
    parts = {
        'total': float(total.detach().item()),
        'wall': float(l_wall.detach().item()),
        'orient': float(l_orient.detach().item()),
        'corner': float(l_corner.detach().item()),
        'opening': float(l_opening.detach().item()),
        'isolated': float(l_isolated.detach().item()),
        'uncertainty': float(l_uncert.detach().item()),
    }
    return total, parts


# ---------------------------------------------------------------------------------------------
# Calibration, Chebyshev-1 wall metrics, and multitask evaluation


class BinaryCalibrationAccumulator:
    """Streaming accumulator for ECE, Brier, NLL, and threshold sweep on scored cells."""

    def __init__(self, ece_bins: int = ECE_BINS, hist_bins: int = HIST_BINS) -> None:
        self.ece_bins = ece_bins
        self.hist_bins = hist_bins
        self.bin_count = np.zeros(ece_bins, dtype=np.int64)
        self.bin_prob_sum = np.zeros(ece_bins, dtype=np.float64)
        self.bin_pos_sum = np.zeros(ece_bins, dtype=np.float64)
        self.hist_pos = np.zeros(hist_bins, dtype=np.int64)
        self.hist_neg = np.zeros(hist_bins, dtype=np.int64)
        self.brier_sum = 0.0
        self.nll_sum = 0.0
        self.count = 0

    def add(self, prob: np.ndarray, target: np.ndarray) -> None:
        if prob.size == 0:
            return
        p = np.clip(prob.astype(np.float64), 1e-7, 1.0 - 1e-7)
        y = (target > 0.5).astype(np.float64)
        self.count += int(p.size)
        self.brier_sum += float(np.sum((p - y) ** 2))
        self.nll_sum += float(-np.sum(y * np.log(p) + (1.0 - y) * np.log(1.0 - p)))

        eb = np.clip((p * self.ece_bins).astype(np.int64), 0, self.ece_bins - 1)
        self.bin_count += np.bincount(eb, minlength=self.ece_bins)
        self.bin_prob_sum += np.bincount(eb, weights=p, minlength=self.ece_bins)
        self.bin_pos_sum += np.bincount(eb, weights=y, minlength=self.ece_bins)

        hb = np.clip((p * self.hist_bins).astype(np.int64), 0, self.hist_bins - 1)
        pos_mask = y > 0.5
        self.hist_pos += np.bincount(hb[pos_mask], minlength=self.hist_bins)
        self.hist_neg += np.bincount(hb[~pos_mask], minlength=self.hist_bins)

    def ece(self) -> float:
        if self.count == 0:
            return 0.0
        nz = self.bin_count > 0
        avg_p = np.zeros(self.ece_bins, dtype=np.float64)
        avg_y = np.zeros(self.ece_bins, dtype=np.float64)
        avg_p[nz] = self.bin_prob_sum[nz] / self.bin_count[nz]
        avg_y[nz] = self.bin_pos_sum[nz] / self.bin_count[nz]
        return float(np.sum((self.bin_count / self.count) * np.abs(avg_p - avg_y)))

    def summary(self) -> dict[str, Any]:
        tp = np.cumsum(self.hist_pos[::-1])[::-1]
        fp = np.cumsum(self.hist_neg[::-1])[::-1]
        positives = int(self.hist_pos.sum())
        negatives = int(self.hist_neg.sum())
        idx05 = self.hist_bins // 2
        p05 = float(tp[idx05] / max(1, tp[idx05] + fp[idx05]))
        r05 = float(tp[idx05] / max(1, positives))
        f1_05 = 2 * p05 * r05 / max(1e-12, p05 + r05)

        best_p90: dict[str, Any] | None = None
        for i in range(1, self.hist_bins):
            pred = int(tp[i] + fp[i])
            if pred < 100:
                continue
            prec = tp[i] / pred
            if prec >= TARGET_PRECISION:
                rec = tp[i] / max(1, positives)
                fpr = fp[i] / max(1, negatives)
                if best_p90 is None or rec > best_p90['recall']:
                    best_p90 = {
                        'threshold': round(i / self.hist_bins, 4),
                        'precision': float(prec),
                        'recall': float(rec),
                        'fpr': float(fpr),
                    }
        # Binned average precision, independent of any deployment threshold.
        ap = float(np.sum(self.hist_pos.astype(np.float64) * tp / np.maximum(1, tp + fp)) / max(1, positives))
        return {
            'positives': positives,
            'averagePrecision': ap if positives else None,
            'count': self.count,
            'ece': self.ece(),
            'brier': self.brier_sum / max(1, self.count),
            'nll': self.nll_sum / max(1, self.count),
            'at05': {'precision': p05, 'recall': r05, 'f1': f1_05},
            'atPrecision90': best_p90,
        }


def _chebyshev1_dilate(grid: np.ndarray) -> np.ndarray:
    """1-cell Chebyshev dilation on [B, H, W] boolean grids (ADR-028 tolerance)."""
    p = np.pad(grid, ((0, 0), (1, 1), (1, 1)), mode='constant', constant_values=False)
    return (
        p[:, :-2, :-2] | p[:, :-2, 1:-1] | p[:, :-2, 2:]
        | p[:, 1:-1, :-2] | p[:, 1:-1, 1:-1] | p[:, 1:-1, 2:]
        | p[:, 2:, :-2] | p[:, 2:, 1:-1] | p[:, 2:, 2:]
    )


def _auroc_from_hist(pos_scores: np.ndarray, neg_scores: np.ndarray, bins: int = 200) -> float:
    """Fast histogram-based AUROC for error detection (uncertainty vs wall error)."""
    if pos_scores.size == 0 or neg_scores.size == 0:
        return 0.5
    p_hist, _ = np.histogram(np.clip(pos_scores, 0.0, 1.0), bins=bins, range=(0.0, 1.0))
    n_hist, _ = np.histogram(np.clip(neg_scores, 0.0, 1.0), bins=bins, range=(0.0, 1.0))
    tpr = np.concatenate([[0.0], np.cumsum(p_hist[::-1]) / max(1, p_hist.sum())])
    fpr = np.concatenate([[0.0], np.cumsum(n_hist[::-1]) / max(1, n_hist.sum())])
    return float(np.trapezoid(tpr, fpr)) if hasattr(np, 'trapezoid') else float(np.trapz(tpr, fpr))


def fit_wall_temperature(logits_list: list[np.ndarray], targets_list: list[np.ndarray]) -> float:
    """Fit scalar temperature T in [0.25, 4.0] minimizing wall NLL on validation scored cells."""
    if not logits_list:
        return 1.0
    logits = np.concatenate(logits_list).astype(np.float64)
    targets = np.concatenate(targets_list).astype(np.float64)
    if logits.size == 0:
        return 1.0

    def _nll(temp: float) -> float:
        z = np.clip(logits / temp, -30.0, 30.0)
        # Stable binary cross entropy: max(z,0) - z*y + log(1 + exp(-|z|))
        return float(np.mean(np.maximum(z, 0.0) - z * targets + np.log1p(np.exp(-np.abs(z)))))

    # Coarse log-spaced grid + local golden-section refinement.
    grid = np.geomspace(0.25, 4.0, 41)
    best_idx = int(np.argmin([_nll(float(t)) for t in grid]))
    lo = float(grid[max(0, best_idx - 1)])
    hi = float(grid[min(len(grid) - 1, best_idx + 1)])
    phi = (math.sqrt(5.0) - 1.0) / 2.0
    for _ in range(20):
        m1 = hi - phi * (hi - lo)
        m2 = lo + phi * (hi - lo)
        if _nll(m1) < _nll(m2):
            hi = m2
        else:
            lo = m1
    return round(0.5 * (lo + hi), 4)


def evaluate_map_v2(
    model: MapCompleterV2,
    dataset: MapV1ShardDataset,
    batch_size: int,
    loss_kwargs: dict[str, Any],
    *,
    sparse_aug_prob: float = 0.0,
    fit_temp: bool = False,
    temperature: float = 1.0,
) -> dict[str, Any]:
    """Evaluate all multitask heads, 1-cell wall scoring, orientation MAE, and calibration."""
    model.eval()
    rng = np.random.default_rng(10_404)
    wall_cal = BinaryCalibrationAccumulator()
    corner_cal = BinaryCalibrationAccumulator()
    opening_cal = BinaryCalibrationAccumulator()
    isolated_cal = BinaryCalibrationAccumulator()

    loss_acc: dict[str, float] = {}
    batches = 0
    orient_err_sum = 0.0
    orient_count = 0
    # 1-cell Chebyshev tolerance wall counts at threshold 0.5
    tol1_tp = tol1_fp = tol1_rec_hit = tol1_truth_pos = tol1_neg_cells = 0

    unc_err_pos: list[np.ndarray] = []
    unc_err_neg: list[np.ndarray] = []
    cal_logits: list[np.ndarray] = []
    cal_targets: list[np.ndarray] = []

    with torch.inference_mode():
        for start in range(0, len(dataset), batch_size):
            idx = np.arange(start, min(start + batch_size, len(dataset)))
            batch = build_multitask_batch(dataset, idx, sparse_aug_prob=sparse_aug_prob, rng=rng)
            logits = model(batch['x'].to(next(model.parameters()).device)).cpu()
            _, parts = compute_multitask_loss(logits, batch, **loss_kwargs)
            for k, v in parts.items():
                loss_acc[k] = loss_acc.get(k, 0.0) + v
            batches += 1

            preds = MapCompleterV2.predict_activations(logits)
            mask_b = (batch['mask'][:, 0] > 0.5).numpy()

            wall_l = logits[:, 0].numpy()
            wall_p = preds[:, 0].numpy()
            wall_y = batch['wall'][:, 0].numpy()
            wall_cal.add(wall_p[mask_b], wall_y[mask_b])
            if fit_temp or temperature != 1.0:
                # Report ECE on the same scored cells before and after calibration.
                sel_l = wall_l[mask_b]
                sel_y = wall_y[mask_b]
                cal_logits.append(sel_l.astype(np.float32))
                cal_targets.append(sel_y.astype(np.float32))

            # 1-cell Chebyshev tolerance wall metrics at p >= 0.5
            pred_solid = (wall_p >= 0.5) & mask_b
            truth_solid = wall_y > 0.5
            near_truth = _chebyshev1_dilate(truth_solid)
            near_pred = _chebyshev1_dilate(pred_solid)
            tol1_tp += int(np.count_nonzero(pred_solid & near_truth))
            tol1_fp += int(np.count_nonzero(pred_solid & ~near_truth))
            tol1_rec_hit += int(np.count_nonzero(mask_b & truth_solid & near_pred))
            tol1_truth_pos += int(np.count_nonzero(mask_b & truth_solid))
            tol1_neg_cells += int(np.count_nonzero(mask_b & ~near_truth))

            # Orientation angular error (mod 180 deg)
            om = (batch['mask'][:, 0] * batch['orient_mask'][:, 0] > 0.5).numpy()
            if np.any(om):
                pc = preds[:, 1].numpy()[om]
                ps = preds[:, 2].numpy()[om]
                tc = batch['cos2'][:, 0].numpy()[om]
                ts = batch['sin2'][:, 0].numpy()[om]
                norm = np.sqrt(np.maximum(1e-8, pc * pc + ps * ps))
                dot = np.clip((pc / norm) * tc + (ps / norm) * ts, -1.0, 1.0)
                # arccos(dot) is 2 * delta_theta in [0, pi], so delta_theta in [0, 90 deg].
                ang_deg = 0.5 * np.degrees(np.arccos(dot))
                orient_err_sum += float(ang_deg.sum())
                orient_count += int(ang_deg.size)

            corner_cal.add(preds[:, 3].numpy()[mask_b], batch['corner'][:, 0].numpy()[mask_b])
            opening_cal.add(preds[:, 4].numpy()[mask_b], batch['opening'][:, 0].numpy()[mask_b])
            isolated_cal.add(preds[:, 5].numpy()[mask_b], batch['isolated'][:, 0].numpy()[mask_b])

            # Uncertainty error detection: does uncertainty separate wall misclassifications?
            unc = preds[:, 6].numpy()[mask_b]
            mis = (wall_p[mask_b] >= 0.5) != (wall_y[mask_b] > 0.5)
            if unc.size > 4096:
                step = max(1, unc.size // 4096)
                unc = unc[::step]
                mis = mis[::step]
            unc_err_pos.append(unc[mis])
            unc_err_neg.append(unc[~mis])

    # Bound the NLL search cost only. A stride over a spatial raster can alias wall positions.
    fitted_temp = temperature
    if fit_temp:
        sample_rng = np.random.default_rng(10404)
        sample = [sample_rng.choice(len(x), min(len(x), 4096), replace=False) for x in cal_logits]
        fitted_temp = fit_wall_temperature([x[i] for x, i in zip(cal_logits, sample)],
                                           [y[i] for y, i in zip(cal_targets, sample)])
    temp_cal = BinaryCalibrationAccumulator()
    if not cal_logits:
        temp_cal = wall_cal
    if cal_logits:
        for l_arr, y_arr in zip(cal_logits, cal_targets):
            p_cal = 1.0 / (1.0 + np.exp(-np.clip(l_arr / max(fitted_temp, 1e-4), -30.0, 30.0)))
            temp_cal.add(p_cal, y_arr)

    pos_u = np.concatenate(unc_err_pos) if unc_err_pos else np.zeros((0,), dtype=np.float32)
    neg_u = np.concatenate(unc_err_neg) if unc_err_neg else np.zeros((0,), dtype=np.float32)
    return {
        'losses': {k: v / max(1, batches) for k, v in loss_acc.items()},
        'wall': wall_cal.summary(),
        'wallTol1At05': {
            'precision': tol1_tp / max(1, tol1_tp + tol1_fp),
            'recall': tol1_rec_hit / max(1, tol1_truth_pos),
            'fpr': tol1_fp / max(1, tol1_neg_cells),
        },
        'wallCalibrated': {
            'wallTemperature': fitted_temp,
            'ece': temp_cal.ece(),
            'brier': temp_cal.brier_sum / max(1, temp_cal.count),
            'nll': temp_cal.nll_sum / max(1, temp_cal.count),
        },
        'orientationMaeDeg': orient_err_sum / max(1, orient_count),
        'corner': corner_cal.summary(),
        'opening': opening_cal.summary(),
        'isolated': isolated_cal.summary(),
        'uncertaintyErrorAuroc': _auroc_from_hist(pos_u, neg_u),
    }


# ---------------------------------------------------------------------------------------------
# Training loop and CLI


def lr_at(step: int, total: int, base: float, warmup: int, min_ratio: float) -> float:
    if warmup > 0 and step < warmup:
        return base * (step + 1) / warmup
    progress = min(1.0, (step - warmup) / max(1, total - warmup))
    return base * (min_ratio + (1.0 - min_ratio) * 0.5 * (1.0 + math.cos(math.pi * progress)))


def cpu_name() -> str:
    try:
        for line in Path('/proc/cpuinfo').read_text().splitlines():
            if line.startswith('model name'):
                return line.split(':', 1)[1].strip()
    except OSError:
        pass
    return platform.processor() or platform.machine()


def git_revision() -> str | None:
    try:
        return subprocess.run(
            ['git', 'rev-parse', 'HEAD'], cwd=REPO_ROOT, capture_output=True, text=True, check=True
        ).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--data-dir', default=str(REPO_ROOT / 'tools/ml/data/map-completion'))
    p.add_argument('--train-split', default='train')
    p.add_argument('--val-split', default='val')
    p.add_argument('--runs-dir', default=str(REPO_ROOT / 'tools/ml/runs/phase10/map-v2'))
    p.add_argument('--run-name')
    p.add_argument('--evaluate', type=Path, help='evaluate an exported map on --val-split without fitting')

    p.add_argument('--export-dir', default=str(REPO_ROOT / 'tools/ml/artifacts/map-completer-v2'))
    p.add_argument('--model-version', default='2.0.0')
    p.add_argument('--no-export', action='store_true')
    p.add_argument('--init-v1', type=Path, help='start from the verified Phase 9 geometry backbone')
    p.add_argument('--resume', nargs='?', const='last', default=None)

    p.add_argument('--device', choices=('cpu', 'cuda'), default='cpu')
    p.add_argument('--loader-workers', type=int, default=0)
    p.add_argument('--balanced-heads', action='store_true', help='estimate rare-head weights on training crops')
    p.add_argument('--epochs', type=int, default=25)
    p.add_argument('--batch-size', type=int, default=64)
    p.add_argument('--eval-batch-size', type=int, default=128)
    p.add_argument('--lr', type=float, default=2e-3)
    p.add_argument('--min-lr-ratio', type=float, default=0.02)
    p.add_argument('--warmup-steps', type=int, default=100)
    p.add_argument('--weight-decay', type=float, default=1e-4)
    p.add_argument('--grad-clip', type=float, default=1.0)
    p.add_argument('--seed', type=int, default=0)
    p.add_argument('--threads', type=int, default=4)

    # Augmentation and multitask weights
    p.add_argument('--sparse-aug-prob', type=float, default=0.5,
                   help='probability of applying sparse-contact thinning/gap dropout per training crop')
    p.add_argument('--no-augment', dest='augment', action='store_false', help='disable dihedral augmentation')
    p.add_argument('--wall-pos-weight', type=float, default=1.0)
    p.add_argument('--corner-pos-weight', type=float, default=6.0)
    p.add_argument('--opening-pos-weight', type=float, default=4.0)
    p.add_argument('--isolated-pos-weight', type=float, default=4.0)
    p.add_argument('--w-orient', type=float, default=0.5)
    p.add_argument('--w-corner', type=float, default=0.4)
    p.add_argument('--w-opening', type=float, default=0.3)
    p.add_argument('--w-isolated', type=float, default=0.3)
    p.add_argument('--w-uncertainty', type=float, default=0.25)

    p.add_argument('--max-samples', type=int, default=None)
    p.add_argument('--max-val-samples', type=int, default=None)
    return p.parse_args(argv)


def initialize_from_v1(model: MapCompleterV2, artifact: Path) -> str:
    """Transfer the shared backbone and wall head, initializing the extra refinement as identity."""
    manifest = json.loads((artifact / 'manifest.json').read_text())
    payload = (artifact / 'weights.bin').read_bytes()
    digest = hashlib.sha256(payload).hexdigest()
    if (manifest.get('architecture') != 'map-completer-unet-v1'
            or manifest.get('featureVersion') != 1
            or manifest.get('metadata', {}).get('untrained', False)
            or manifest['weights']['sha256'] != digest
            or manifest['weights']['byteLength'] != len(payload)):
        raise ValueError('Expected verified, trained Phase 9 map weights')
    specs = {spec['name']: spec for spec in manifest['tensors']}
    with torch.no_grad():
        for name, view in model.export_tensors():
            if name.startswith('head_refine.'):
                continue
            spec = specs[name]
            shape = tuple(spec['shape'])
            target = view[..., :1] if name.startswith('head.') else view
            if shape != tuple(target.shape) or spec['dtype'] != 'float32':
                raise ValueError(f'Incompatible Phase 9 tensor: {name}')
            data = np.frombuffer(payload, '<f4', count=math.prod(shape), offset=spec['offsetBytes']).copy()
            if not np.isfinite(data).all():
                raise ValueError(f'Non-finite Phase 9 tensor: {name}')
            target.copy_(torch.from_numpy(data.reshape(shape)))
        refine = model.head_refine
        refine.dw.weight.zero_()
        refine.dw.weight[:, 0, 1, 1] = 1
        refine.dw.bias.zero_()
        refine.pw.weight.copy_(torch.eye(refine.pw.in_channels)[:, :, None, None])
        refine.pw.bias.zero_()
    return digest


class TrainingBatches:
    """Pre-batched loader keys include randomness so scheduling cannot change augmentation."""
    def __init__(self, dataset, probability):
        self.dataset = dataset
        self.probability = probability

    def __getitem__(self, key):
        indices, seed, symmetry = key
        batch = build_multitask_batch(self.dataset, indices, sparse_aug_prob=self.probability,
                                      rng=np.random.default_rng(seed))
        return dihedral_transform_batch(batch, symmetry) if symmetry else batch


def balance_heads(dataset, loss_kwargs):
    # Fixed training-only probe, bounded square-root weighting keeps noisy rare labels finite.
    indices = np.linspace(0, len(dataset) - 1, min(512, len(dataset)), dtype=int)
    counts = dict.fromkeys(('corner', 'opening', 'isolated'), 0)
    cells = 0
    for start in range(0, len(indices), 64):
        batch = build_multitask_batch(dataset, indices[start:start + 64])
        cells += int(batch['mask'].sum())
        for name in counts:
            counts[name] += int((batch[name] * batch['mask']).sum())
    for name, positives in counts.items():
        if positives:
            weight = math.sqrt((cells - positives) / positives)
            loss_kwargs[name + '_pos_weight'].fill_(min(16., max(1., weight)))
    print(f'Rare-head support {counts} in {cells} scored training cells', flush=True)


def train(args: argparse.Namespace) -> None:
    torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)

    data_dir = Path(args.data_dir)
    val_data = MapV1ShardDataset(data_dir / args.val_split, args.max_val_samples)
    loss_kwargs = {
        'wall_pos_weight': torch.tensor([args.wall_pos_weight]) if args.wall_pos_weight != 1.0 else None,
        'corner_pos_weight': torch.tensor([args.corner_pos_weight]),
        'opening_pos_weight': torch.tensor([args.opening_pos_weight]),
        'isolated_pos_weight': torch.tensor([args.isolated_pos_weight]),
        'w_orient': args.w_orient,
        'w_corner': args.w_corner,
        'w_opening': args.w_opening,
        'w_isolated': args.w_isolated,
        'w_uncertainty': args.w_uncertainty,
    }

    if args.evaluate:
        model = MapCompleterV2()
        manifest = load_exported_phase10(model, args.evaluate)
        model.to(training_device(args.device))
        temperature = float(manifest.get('metadata', {}).get('calibration', {}).get('wallTemperature', 1))
        results = {name: evaluate_map_v2(model, val_data, args.eval_batch_size, loss_kwargs,
                                         sparse_aug_prob=prob, temperature=temperature)
                   for name, prob in [('dense', 0.), ('sparse', 1.)]}
        print(json.dumps({'split': args.val_split, 'dataset': val_data.describe(),
                          'sha256': manifest['weights']['sha256'], **results}, allow_nan=False, indent=2))
        return
    if not args.run_name:
        raise SystemExit('--run-name is required for training')
    if args.train_split != 'train' or args.val_split != 'val':
        raise SystemExit('Use train and val for fitting. Reserve test for --evaluate.')
    train_data = MapV1ShardDataset(data_dir / args.train_split, args.max_samples)
    if train_data.exact_passages != val_data.exact_passages:
        raise ValueError('Use the same passage label schema for train and val')
    if args.balanced_heads:
        balance_heads(train_data, loss_kwargs)
    device = training_device(args.device)
    amp = device.type == 'cuda' and torch.cuda.is_bf16_supported()
    train_weights = {k: v.to(device) if torch.is_tensor(v) else v for k, v in loss_kwargs.items()}
    contract = {'lossVersion': 3, 'exactPassages': train_data.exact_passages,
                'weights': {k: float(v.item()) if torch.is_tensor(v) else v for k, v in loss_kwargs.items()}}
    print(f'{device} bf16={amp} {contract}', flush=True)
    train_info, val_info = train_data.describe(), val_data.describe()
    print(f'train: {train_info}\nval:   {val_info}', flush=True)

    run_dir = Path(args.runs_dir) / args.run_name
    run_dir.mkdir(parents=True, exist_ok=True)
    if not args.resume and (run_dir / 'last.pt').exists():
        raise FileExistsError('Use a fresh map run name or --resume last')
    model = MapCompleterV2()
    init_hash = initialize_from_v1(model, args.init_v1) if args.init_v1 else None
    if init_hash:
        print(f'initialized shared weights from Phase 9: sha256={init_hash}', flush=True)
    model.to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
    steps_per_epoch = math.ceil(len(train_data) / args.batch_size)
    total_steps = steps_per_epoch * args.epochs

    history: list[dict[str, Any]] = []
    start_epoch, step, wall_before = 0, 0, 0.0
    best: dict[str, Any] = {'epoch': None, 'valLoss': math.inf, 'calibration': None}

    if args.resume:
        ckpt_path = run_dir / 'last.pt' if args.resume == 'last' else Path(args.resume)
        ckpt = torch.load(ckpt_path, map_location='cpu', weights_only=False)
        if ckpt.get('contract') != contract:
            raise ValueError('Different map loss or labels. Start a fresh run.')
        if ckpt.get('initV1Sha256') != init_hash:
            raise ValueError('Resume with the original --init-v1 artifact')
        model.load_state_dict(ckpt['model'])
        optimizer.load_state_dict(ckpt['optimizer'])
        start_epoch = int(ckpt['epoch']) + 1
        step = int(ckpt['step'])
        history = ckpt['history']
        best = ckpt['best']
        wall_before = float(ckpt['wallSeconds'])
        print(f'resumed from {ckpt_path} at epoch {start_epoch}', flush=True)

    params = sum(p.numel() for p in model.parameters())
    print(f'model {MapCompleterV2.architecture}: {params} parameters; {steps_per_epoch} steps/epoch; '
          f'threads={torch.get_num_threads()}', flush=True)
    t_run = time.perf_counter()

    keys = []
    loader = torch.utils.data.DataLoader(
        TrainingBatches(train_data, args.sparse_aug_prob), batch_size=None, sampler=keys,
        num_workers=args.loader_workers, persistent_workers=args.loader_workers > 0,
        pin_memory=device.type == 'cuda')
    for epoch in range(start_epoch, args.epochs):
        rng = np.random.default_rng([args.seed, epoch])
        order = rng.permutation(len(train_data))
        aug_k = rng.integers(0, 8, size=steps_per_epoch) if args.augment else np.zeros(steps_per_epoch, dtype=np.int64)
        model.train()
        train_acc: dict[str, float] = {}
        t0 = time.perf_counter()
        lr = args.lr
        keys[:] = [(order[b * args.batch_size:(b + 1) * args.batch_size], [args.seed, epoch, b], int(k))
                   for b, k in enumerate(aug_k)]
        for batch in loader:
            batch = {k: v.to(device, non_blocking=True) for k, v in batch.items()}
            lr = lr_at(step, total_steps, args.lr, args.warmup_steps, args.min_lr_ratio)
            for group in optimizer.param_groups:
                group['lr'] = lr
            with torch.autocast(device.type, dtype=torch.bfloat16, enabled=amp):
                logits = model(batch['x'])
            loss, parts = compute_multitask_loss(logits.float(), batch, **train_weights)
            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            if args.grad_clip > 0:
                torch.nn.utils.clip_grad_norm_(model.parameters(), args.grad_clip)
            optimizer.step()
            for name, val in parts.items():
                train_acc[name] = train_acc.get(name, 0.0) + val
            step += 1

        train_s = time.perf_counter() - t0
        t1 = time.perf_counter()
        val_dense = evaluate_map_v2(model, val_data, args.eval_batch_size, loss_kwargs, sparse_aug_prob=0.0, fit_temp=True)
        val_sparse = evaluate_map_v2(
            model,
            val_data,
            args.eval_batch_size,
            loss_kwargs,
            sparse_aug_prob=1.0,
            fit_temp=False,
            temperature=val_dense['wallCalibrated']['wallTemperature'],
        )
        val_s = time.perf_counter() - t1

        val_loss = 0.5 * (val_dense['losses']['total'] + val_sparse['losses']['total'])
        record = {
            'epoch': epoch,
            'step': step,
            'lr': lr,
            'trainLosses': {k: v / max(1, steps_per_epoch) for k, v in train_acc.items()},
            'valLoss': val_loss,
            'valDense': val_dense,
            'valSparse': val_sparse,
            'trainSeconds': round(train_s, 1),
            'valSeconds': round(val_s, 1),
        }
        history.append(record)
        improved = val_loss < best['valLoss']
        calibration_meta = {
            'wallTemperature': val_dense['wallCalibrated']['wallTemperature'],
            'denseEceBefore': val_dense['wall']['ece'],
            'denseEceAfter': val_dense['wallCalibrated']['ece'],
            'denseBrier': val_dense['wall']['brier'],
            'denseNll': val_dense['wall']['nll'],
            'sparseWallTol1At05': val_sparse['wallTol1At05'],
            'orientationMaeDeg': val_dense['orientationMaeDeg'],
            'uncertaintyErrorAuroc': val_dense['uncertaintyErrorAuroc'],
        }
        if improved:
            best = {'epoch': epoch, 'valLoss': val_loss, 'calibration': calibration_meta, 'valDense': val_dense, 'valSparse': val_sparse}

        wall_s = wall_before + (time.perf_counter() - t_run)
        ckpt = {
            'contract': contract,
            'model': model.state_dict(),
            'optimizer': optimizer.state_dict(),
            'epoch': epoch,
            'step': step,
            'history': history,
            'best': best,
            'calibration': calibration_meta,
            'wallSeconds': wall_s,
            'initV1Sha256': init_hash,
            'args': {**vars(args), 'init_v1': str(args.init_v1) if args.init_v1 else None},
        }
        save_checkpoint(ckpt, run_dir / 'last.pt')
        if improved:
            save_checkpoint(ckpt, run_dir / 'best.pt')
        (run_dir / 'log.json').write_text(json.dumps({
            'args': {**vars(args), 'init_v1': str(args.init_v1) if args.init_v1 else None},
            'train': train_info,
            'val': val_info,
            'history': history,
            'best': best,
        }, indent=2) + '\n')

        print(
            f"epoch {epoch:3d} train={record['trainLosses']['total']:.4f} val={val_loss:.4f}"
            f"{' *' if improved else '  '} "
            f"denseTol1(P={val_dense['wallTol1At05']['precision']:.3f},R={val_dense['wallTol1At05']['recall']:.3f}) "
            f"sparseTol1(P={val_sparse['wallTol1At05']['precision']:.3f},R={val_sparse['wallTol1At05']['recall']:.3f}) "
            f"ECE={val_dense['wall']['ece']:.4f}->{val_dense['wallCalibrated']['ece']:.4f} "
            f"T={val_dense['wallCalibrated']['wallTemperature']:.2f} "
            f"oriMAE={val_dense['orientationMaeDeg']:.1f}deg "
            f"uncAUROC={val_dense['uncertaintyErrorAuroc']:.3f} ({train_s:.0f}+{val_s:.0f}s)",
            flush=True,
        )

    if best['epoch'] is None:
        raise SystemExit('no epoch completed; nothing to export')

    wall_seconds = wall_before + (time.perf_counter() - t_run)
    best_ckpt = torch.load(run_dir / 'best.pt', map_location='cpu', weights_only=False)
    model.cpu().load_state_dict(best_ckpt['model'])
    model.eval()
    summary = {
        'contract': contract,
        'runName': args.run_name,
        'epochs': args.epochs,
        'batchSize': args.batch_size,
        'sparseAugProb': args.sparse_aug_prob,
        'seed': args.seed,
        'bestEpoch': best['epoch'],
        'initV1Sha256': init_hash,
        'bestValLoss': best['valLoss'],
        'calibration': best['calibration'],
        'parameters': params,
        'wallSeconds': round(wall_seconds, 1),
        'torchVersion': torch.__version__,
        'numThreads': torch.get_num_threads(),
        'cpu': cpu_name(), 'device': str(device), 'bf16': amp,
        'gitRevision': git_revision(),
        'trainData': train_info,
        'valData': val_info,
    }
    (run_dir / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')
    if args.no_export:
        print(f'done (export skipped; checkpoints in {run_dir})', flush=True)
        return

    export_dir = Path(args.export_dir)
    manifest = export_phase10_model(
        model,
        export_dir,
        model_id=MAP_V2_MODEL_ID,
        model_version=args.model_version,
        feature_version=MAP_V2_FEATURE_VERSION,
        metadata={
            'gates': {'sim': 'pending', 'real': 'pending'},
            'decisionThreshold': 0.5,
            'calibration': best['calibration'],
            'training': summary,
        },
    )
    (export_dir / 'training.json').write_text(json.dumps(summary, indent=2) + '\n')
    ref_path = write_phase10_reference(export_dir)
    print(
        f'exported {MAP_V2_MODEL_ID} {args.model_version} sha256={manifest["weights"]["sha256"]} '
        f'({manifest["weights"]["byteLength"]} bytes) -> {export_dir} (ref: {ref_path})',
        flush=True,
    )


def main(argv: list[str] | None = None) -> None:
    train(parse_args(argv))


if __name__ == '__main__':
    main()
