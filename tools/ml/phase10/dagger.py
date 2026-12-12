"""Phase 12B sequence-preserving DAgger offline trainer (Section 10.2).

Key invariants enforced by design:
  1. Configurable rounds with pilot expert-intervention schedule (default 0.5, 0.25, 0.1, 0.0).
  2. Consulting the expert and executing the expert's decision are recorded separately.
  3. Tutor target distributions (soft or hard) are masked over legal slots BEFORE normalizing;
     invalid slots never receive probability mass, and near-ties within `tie_tolerance` are not
     unfairly penalized.
  4. Full episode sequences are preserved for recurrent GRU training. Intermediate slices always
     reconstruct hidden state through a no-loss warmup prefix — never zero-memory single frames.
  5. Duplicate control via deterministic trajectory fingerprints, guaranteed easy-baseline
     retention alongside capped hard-recovery oversampling, autonomous-only validation after each
     round, and strict provenance guards so DAgger buffers NEVER enter PPO as on-policy rollouts.
  6. Warm start: `train_policy.py --dagger-rounds N` runs DAgger on the BC actor before PPO, and the
     standalone CLI takes `--init-checkpoint <run>/bc.pt`. Collection runs on every bridge worker in
     parallel and works for the v1 GRU and the packed Spatial Policy v2 (`--policy-version 2`).
"""
from __future__ import annotations

import argparse
from dataclasses import dataclass, field
import hashlib
import json
import math
from pathlib import Path
import random
import sys
import time
from typing import Any, Callable, Sequence

PHASE10_DIR = Path(__file__).resolve().parent
if str(PHASE10_DIR) not in sys.path:
    sys.path.insert(0, str(PHASE10_DIR))

try:  # Optional on hosts without PyTorch; pure-Python DAgger buffer/masking helpers stay importable.
    import numpy as np
except ImportError:  # pragma: no cover
    np = None  # type: ignore[assignment]

try:
    import torch
    from torch import nn
except ImportError:  # pragma: no cover
    torch = None  # type: ignore[assignment]
    nn = None  # type: ignore[assignment]


DEFAULT_INTERVENTION_SCHEDULE: tuple[float, ...] = (0.5, 0.25, 0.1, 0.0)
DAGGER_BUFFER_PROVENANCE = 'dagger_off_policy'


@dataclass(frozen=True)
class DaggerConfig:
    """Configuration for multi-round sequence-preserving DAgger."""

    rounds: int = 4
    intervention_schedule: tuple[float, ...] = DEFAULT_INTERVENTION_SCHEDULE
    episodes_per_round: int = 24
    val_episodes_per_stage: int = 6
    epochs_per_round: int = 6
    minibatch_episodes: int = 8
    lr: float = 5e-4
    max_grad_norm: float = 1.0
    max_buffer_episodes: int = 512
    max_feature_bytes: int = 256 * 1024**2
    teacher_lookahead: bool = False
    min_easy_retention_ratio: float = 0.25
    max_hard_oversample_ratio: float = 0.50
    easy_stage_cutoff: int = 3
    warmup_prefix_steps: int = 8
    target_temperature: float = 1.0
    tie_tolerance: float = 0.0
    seed: int = 12

    def __post_init__(self) -> None:
        if self.rounds < 1:
            raise ValueError(f'rounds must be >= 1, got {self.rounds}')
        if not self.intervention_schedule:
            raise ValueError('intervention_schedule must not be empty')
        for idx, prob in enumerate(self.intervention_schedule):
            if not math.isfinite(prob) or prob < 0.0 or prob > 1.0:
                raise ValueError(f'intervention_schedule[{idx}] must be in [0, 1], got {prob}')
        if not (0.0 <= self.min_easy_retention_ratio <= 0.8):
            raise ValueError('min_easy_retention_ratio must be in [0, 0.8]')
        if not (0.0 <= self.max_hard_oversample_ratio <= 0.9):
            raise ValueError('max_hard_oversample_ratio must be in [0, 0.9]')
        if self.min_easy_retention_ratio + self.max_hard_oversample_ratio > 1.0:
            raise ValueError('min_easy_retention_ratio + max_hard_oversample_ratio must be <= 1.0')
        if self.max_feature_bytes < 1:
            raise ValueError('max_feature_bytes must be positive')
        if self.max_buffer_episodes < 1:
            raise ValueError('max_buffer_episodes must be >= 1')
        if self.warmup_prefix_steps < 0:
            raise ValueError('warmup_prefix_steps must be >= 0')

    def intervention_prob_for_round(self, round_idx: int) -> float:
        """Return expert execution mixing probability for 0-based `round_idx`."""
        if round_idx < 0:
            raise ValueError(f'round_idx must be >= 0, got {round_idx}')
        if round_idx < len(self.intervention_schedule):
            return float(self.intervention_schedule[round_idx])
        return float(self.intervention_schedule[-1])


def normalize_masked_target_distribution(
    raw_target: int | Sequence[float],
    mask: Sequence[int | float | bool],
    *,
    from_logits: bool = False,
    temperature: float = 1.0,
    tie_tolerance: float = 0.0,
) -> list[float]:
    """Mask invalid slots BEFORE normalizing a hard or soft tutor target distribution.

    - Invalid slots (`mask[i] == 0`) ALWAYS receive exact 0.0 probability mass.
    - Hard integer target verifies the chosen slot is legal and returns exact one-hot.
    - Soft probability/weight targets zero out masked slots BEFORE dividing by total legal mass.
    - Soft score/logit targets (`from_logits=True`) apply masked softmax over legal slots only;
      when `tie_tolerance > 0`, legal slots within `tie_tolerance` of the best tutor score are
      lifted to the best score so indistinguishable alternatives share probability mass.
    """
    n_slots = len(mask)
    if n_slots == 0:
        raise ValueError('mask must not be empty')
    valid_indices = [i for i, m in enumerate(mask) if bool(m) and float(m) > 0.5]
    if not valid_indices:
        raise ValueError('mask contains no legal slots')
    if not math.isfinite(temperature) or temperature <= 0.0:
        raise ValueError(f'temperature must be finite and > 0, got {temperature}')
    if not math.isfinite(tie_tolerance) or tie_tolerance < 0.0:
        raise ValueError(f'tie_tolerance must be finite and >= 0, got {tie_tolerance}')

    if isinstance(raw_target, int) and not isinstance(raw_target, bool):
        if raw_target < 0 or raw_target >= n_slots or raw_target not in valid_indices:
            raise ValueError(f'hard tutor target {raw_target} is illegal for mask {list(mask)}')
        out = [0.0] * n_slots
        out[raw_target] = 1.0
        return out

    values = [float(v) for v in raw_target]
    if len(values) != n_slots:
        raise ValueError(f'target length {len(values)} != mask length {n_slots}')

    for i in valid_indices:
        if not math.isfinite(values[i]):
            raise ValueError(f'non-finite tutor target on legal slot {i}: {values[i]}')

    out = [0.0] * n_slots
    if from_logits:
        best = max(values[i] for i in valid_indices)
        adjusted: dict[int, float] = {}
        for i in valid_indices:
            v = values[i]
            if tie_tolerance > 0.0 and (best - v) <= tie_tolerance:
                v = best
            adjusted[i] = (v - best) / temperature
        exps = {i: math.exp(max(-80.0, min(0.0, adjusted[i]))) for i in valid_indices}
        denom = sum(exps.values())
        if denom <= 0.0 or not math.isfinite(denom):
            raise ValueError('masked softmax denominator is non-positive or non-finite')
        for i in valid_indices:
            out[i] = exps[i] / denom
        return out

    # Non-negative weights / probabilities: mask invalid slots FIRST, then normalize over legal slots.
    legal_weights: dict[int, float] = {}
    for i in valid_indices:
        if values[i] < 0.0:
            raise ValueError(f'negative probability weight on legal slot {i}: {values[i]}')
        legal_weights[i] = values[i]
    if tie_tolerance > 0.0:
        best_p = max(legal_weights.values())
        for i in valid_indices:
            if (best_p - legal_weights[i]) <= tie_tolerance and legal_weights[i] > 0.0:
                legal_weights[i] = best_p
    total = sum(legal_weights.values())
    if total <= 0.0 or not math.isfinite(total):
        raise ValueError('masked target distribution has zero total mass on legal slots')
    for i in valid_indices:
        out[i] = legal_weights[i] / total
    return out


@dataclass(frozen=True)
class DaggerEpisodeSequence:
    """Full episode trajectory collected for sequence-preserving DAgger imitation.

    Stores student proposals, actually executed actions, and expert consultations separately.
    Explicitly tagged `ppo_on_policy_eligible = False` so it can never enter PPO rollouts.
    """

    stage: int
    seed: int
    split: str
    round_idx: int
    features: Any              # sequence/ndarray [T, F]
    mask: list[list[int]]      # [T, 12]
    student_actions: list[int]
    executed_actions: list[int]
    expert_consulted: list[bool]
    expert_hard_actions: list[int]
    expert_targets: list[list[float]]  # [T, 12], masked before normalizing
    is_easy_baseline: bool = False
    is_hard_recovery: bool = False
    success: bool = False
    total_return: float = 0.0
    metrics: dict[str, Any] = field(default_factory=dict)
    provenance: str = DAGGER_BUFFER_PROVENANCE
    ppo_on_policy_eligible: bool = False

    def __post_init__(self) -> None:
        if self.ppo_on_policy_eligible:
            raise ValueError('DAgger sequences must never be marked ppo_on_policy_eligible=True')
        t_len = len(self.executed_actions)
        if not (
            len(self.mask) == t_len
            and len(self.student_actions) == t_len
            and len(self.expert_consulted) == t_len
            and len(self.expert_hard_actions) == t_len
            and len(self.expert_targets) == t_len
        ):
            raise ValueError('DAgger sequence arrays must all have identical length T')

    @property
    def length(self) -> int:
        return len(self.executed_actions)

    def fingerprint(self) -> str:
        """Deterministic content hash for duplicate control across DAgger rounds."""
        payload = {
            'stage': int(self.stage),
            'seed': int(self.seed),
            'split': str(self.split),
            'executed': [int(a) for a in self.executed_actions],
            'student': [int(a) for a in self.student_actions],
            'teacher': [int(a) for a in self.expert_hard_actions],
            'consulted': [bool(c) for c in self.expert_consulted],
        }
        raw = json.dumps(payload, separators=(',', ':'), sort_keys=True).encode('utf-8')
        return hashlib.sha256(raw).hexdigest()


@dataclass(frozen=True)
class WarmupSegmentSpec:
    """Window for sequence-preserving GRU training over an intermediate slice.

    The GRU is unrolled without loss over `[warmup_start, loss_start)` to reconstruct hidden state
    before computing masked supervised loss on `[loss_start, loss_end)`.
    """

    warmup_start: int
    loss_start: int
    loss_end: int

    @property
    def total_steps(self) -> int:
        return self.loss_end - self.warmup_start

    @property
    def warmup_steps(self) -> int:
        return self.loss_start - self.warmup_start

    @property
    def supervised_steps(self) -> int:
        return self.loss_end - self.loss_start


def build_warmup_segment(seq_length: int, loss_start: int, loss_end: int, warmup_prefix_steps: int) -> WarmupSegmentSpec:
    """Build a hidden-state-reconstructing warmup window for a slice `[loss_start, loss_end)`."""
    if seq_length < 1:
        raise ValueError('seq_length must be >= 1')
    if not (0 <= loss_start < loss_end <= seq_length):
        raise ValueError(f'invalid slice [{loss_start}, {loss_end}) for length {seq_length}')
    if warmup_prefix_steps < 0:
        raise ValueError('warmup_prefix_steps must be >= 0')
    warmup_start = max(0, loss_start - warmup_prefix_steps)
    return WarmupSegmentSpec(warmup_start=warmup_start, loss_start=loss_start, loss_end=loss_end)


def assert_not_ppo_on_policy(source: Any) -> None:
    """Guard preventing DAgger buffers or off-policy sequences from entering PPO as on-policy rollouts."""
    if isinstance(source, DaggerSequenceBuffer):
        raise ValueError('DaggerSequenceBuffer is off-policy and MUST NOT enter PPO as on-policy rollouts')
    if isinstance(source, DaggerEpisodeSequence):
        raise ValueError('DaggerEpisodeSequence is off-policy and MUST NOT enter PPO as on-policy rollouts')
    if getattr(source, 'provenance', None) == DAGGER_BUFFER_PROVENANCE:
        raise ValueError('off-policy DAgger artifact MUST NOT enter PPO as on-policy rollouts')
    if getattr(source, 'ppo_on_policy_eligible', True) is False:
        raise ValueError('object explicitly marked ppo_on_policy_eligible=False cannot enter PPO')
    if isinstance(source, Sequence) and not isinstance(source, (str, bytes)):
        for item in source:
            assert_not_ppo_on_policy(item)


class DaggerSequenceBuffer:
    """Deduplicated sequence buffer balancing easy baselines and capped hard recoveries.

    Never splits trajectories into zero-memory frames and never exposes episodes to PPO on-policy
    buffers (`ppo_on_policy_eligible = False`).
    """

    provenance: str = DAGGER_BUFFER_PROVENANCE
    ppo_on_policy_eligible: bool = False

    def __init__(self, config: DaggerConfig | None = None) -> None:
        self.config = config or DaggerConfig()
        self._episodes: list[DaggerEpisodeSequence] = []
        self._fingerprints: set[str] = set()
        self.duplicates_rejected: int = 0
        self.evicted_count: int = 0

    def __len__(self) -> int:
        return len(self._episodes)

    @property
    def episodes(self) -> tuple[DaggerEpisodeSequence, ...]:
        return tuple(self._episodes)

    def add_sequence(self, seq: DaggerEpisodeSequence) -> bool:
        """Validate target masking, deduplicate by fingerprint, and store while preserving easy baselines."""
        if seq.length == 0:
            return False
        if seq.ppo_on_policy_eligible:
            raise ValueError('refusing sequence with ppo_on_policy_eligible=True in DAgger buffer')

        # Enforce that every consulted step has a properly masked, normalized target distribution.
        for t in range(seq.length):
            if not seq.expert_consulted[t]:
                continue
            m = seq.mask[t]
            target = seq.expert_targets[t]
            if len(target) != len(m):
                raise ValueError(f'step {t}: target length {len(target)} != mask length {len(m)}')
            mass = 0.0
            for slot, (prob, legal) in enumerate(zip(target, m)):
                if not math.isfinite(prob) or prob < 0.0:
                    raise ValueError(f'step {t} slot {slot}: invalid target probability {prob}')
                if not legal and prob != 0.0:
                    raise ValueError(f'step {t} slot {slot}: non-zero mass {prob} on masked-out slot')
                mass += prob
            if abs(mass - 1.0) > 1e-4:
                raise ValueError(f'step {t}: masked target probabilities sum to {mass}, expected 1.0')

        fp = seq.fingerprint()
        if fp in self._fingerprints:
            self.duplicates_rejected += 1
            return False

        if getattr(seq.features, 'nbytes', 0) > self.config.max_feature_bytes:
            raise ValueError('A single sequence exceeds the DAgger feature budget')
        self._episodes.append(seq)
        self._fingerprints.add(fp)
        self._enforce_capacity()
        return fp in self._fingerprints

    def _enforce_capacity(self) -> None:
        cap = self.config.max_buffer_episodes
        while len(self._episodes) > cap or self.feature_bytes > self.config.max_feature_bytes:
            min_easy = math.ceil(min(cap, len(self._episodes) - 1) * self.config.min_easy_retention_ratio)
            easy_count = sum(1 for e in self._episodes if e.is_easy_baseline)
            drop_idx = 0
            if easy_count <= min_easy:
                # Preserve easy baseline episodes; evict oldest non-easy sequence first.
                non_easy_idx = next((i for i, e in enumerate(self._episodes) if not e.is_easy_baseline), None)
                if non_easy_idx is not None:
                    drop_idx = non_easy_idx
            dropped = self._episodes.pop(drop_idx)
            self._fingerprints.discard(dropped.fingerprint())
            self.evicted_count += 1

    def sample_training_sequences(
        self,
        batch_size: int,
        rng: random.Random,
    ) -> list[DaggerEpisodeSequence]:
        """Sample full sequences guaranteeing easy baseline retention and capping hard oversampling."""
        if batch_size < 1:
            raise ValueError('batch_size must be >= 1')
        if not self._episodes:
            return []

        easy = [e for e in self._episodes if e.is_easy_baseline]
        hard = [e for e in self._episodes if e.is_hard_recovery and not e.is_easy_baseline]
        regular = [e for e in self._episodes if not e.is_easy_baseline and not e.is_hard_recovery]

        selected: list[DaggerEpisodeSequence] = []
        n_easy = min(batch_size, round(batch_size * self.config.min_easy_retention_ratio)) if easy else 0
        if easy and self.config.min_easy_retention_ratio > 0.0:
            n_easy = max(1, n_easy)
        max_hard = math.floor(batch_size * self.config.max_hard_oversample_ratio)
        n_hard = min(batch_size - n_easy, max_hard) if hard else 0
        n_regular = batch_size - n_easy - n_hard

        for pool, count in ((easy, n_easy), (hard, n_hard)):
            for _ in range(count):
                selected.append(rng.choice(pool))

        fallback_pool = regular or easy or hard
        for _ in range(n_regular):
            selected.append(rng.choice(fallback_pool))

        rng.shuffle(selected)
        return selected

    @property
    def feature_bytes(self) -> int:
        return sum(getattr(e.features, 'nbytes', 0) for e in self._episodes)

    def stats(self) -> dict[str, Any]:
        easy_n = sum(1 for e in self._episodes if e.is_easy_baseline)
        hard_n = sum(1 for e in self._episodes if e.is_hard_recovery)
        total_steps = sum(e.length for e in self._episodes)
        consulted_steps = sum(sum(1 for c in e.expert_consulted if c) for e in self._episodes)
        interventions = sum(
            sum(1 for sa, ea in zip(e.student_actions, e.executed_actions) if sa != ea)
            for e in self._episodes
        )
        return {
            'provenance': self.provenance,
            'ppoOnPolicyEligible': self.ppo_on_policy_eligible,
            'episodes': len(self._episodes),
            'easyBaselineEpisodes': easy_n,
            'hardRecoveryEpisodes': hard_n,
            'duplicatesRejected': self.duplicates_rejected,
            'evictedEpisodes': self.evicted_count,
            'featureBytes': self.feature_bytes,
            'totalSteps': total_steps,
            'consultedSteps': consulted_steps,
            'interventionSteps': interventions,
        }


def score_validation_checkpoint(
    val_summary: dict[str, Any],
    *,
    max_false_home_rate: float = 0.05,
    min_actual_home_rate: float = 0.60,
) -> tuple[bool, float]:
    """Rank autonomous-only DAgger validation checkpoints by mission objectives (Section 10.5).

    Filters safety / severe return-home regressions first, then combines coverage, mission success,
    precision, actual-home arrival, and contact efficiency (not imitation accuracy alone).
    """
    false_home = float(val_summary.get('falseHomeRate', 0.0))
    actual_home = float(val_summary.get('actualHomeRate', 0.0))
    coverage = float(val_summary.get('meanCoverage', 0.0))
    success = float(val_summary.get('successRate', 0.0))
    precision = float(val_summary.get('meanPrecision', 0.0))
    contacts = float(val_summary.get('meanContacts', 0.0))

    passes_safety = (false_home <= max_false_home_rate) and (actual_home >= min_actual_home_rate)
    score = (
        0.35 * success
        + 0.30 * coverage
        + 0.20 * actual_home
        + 0.15 * precision
        - 0.005 * max(0.0, contacts)
        - 0.50 * false_home
    )
    return passes_safety, float(score)


# ---------------------------------------------------------------------------------------------
# PyTorch + Bun Bridge training helpers (executed on the Linux training host with torch)


def _require_torch() -> None:
    if torch is None or nn is None or np is None:
        raise RuntimeError('PyTorch and NumPy are required to run DAgger training rollouts')


def collect_dagger_round(
    pool: Any,
    specs: list[Any],
    actor: Any,
    *,
    intervention_prob: float,
    round_idx: int,
    config: DaggerConfig,
    rng: random.Random,
    teacher_lookahead: bool = False,
) -> list[DaggerEpisodeSequence]:
    """Run one DAgger collection round in parallel over every Bun bridge worker in `pool`.

    Student and expert decisions are logged independently: at each decision step, the student's
    argmax proposal is recorded, the tutor is consulted for the target distribution, and with
    probability `intervention_prob` the tutor's action is executed instead of the student's action.
    Works for any actor with the trainer interface (v1 GRU or packed Spatial Policy v2).
    """
    _require_torch()
    from train_policy import collect_episodes  # noqa: PLC0415

    if not (0.0 <= intervention_prob <= 1.0):
        raise ValueError(f'intervention_prob must be in [0, 1], got {intervention_prob}')
    if not specs:
        return []

    episodes = collect_episodes(
        pool,
        specs,
        actor,
        mode='mix',
        gen=torch.Generator().manual_seed(config.seed + round_idx),
        teacher_lookahead=teacher_lookahead,
        mix_prob=intervention_prob,
        mix_rng=rng,
    )
    sequences: list[DaggerEpisodeSequence] = []
    for ep in episodes:
        if ep.length == 0:
            continue
        masks = [[int(v) for v in row] for row in ep.mask.tolist()]
        teachers = [int(a) for a in ep.teacher.tolist()]
        students = [int(a) for a in ep.student_actions.tolist()]
        targets = [
            normalize_masked_target_distribution(
                t, m, temperature=config.target_temperature, tie_tolerance=config.tie_tolerance,
            )
            for t, m in zip(teachers, masks)
        ]
        disagreements = sum(1 for sa, ta in zip(students, teachers) if sa != ta)
        sequences.append(
            DaggerEpisodeSequence(
                stage=ep.spec.stage,
                seed=ep.spec.seed,
                split=ep.spec.split,
                round_idx=round_idx,
                features=ep.features,
                mask=masks,
                student_actions=students,
                executed_actions=[int(a) for a in ep.actions.tolist()],
                expert_consulted=[True] * ep.length,
                expert_hard_actions=teachers,
                expert_targets=targets,
                is_easy_baseline=ep.spec.stage <= config.easy_stage_cutoff and ep.success,
                is_hard_recovery=(not ep.success) or disagreements >= max(2, ep.length // 3),
                success=bool(ep.success),
                total_return=ep.total_return,
                metrics=dict(ep.metrics),
            )
        )
    return sequences


def train_dagger_imitation(
    actor: Any,
    optimizer: Any,
    buffer: DaggerSequenceBuffer,
    config: DaggerConfig,
    rng: random.Random,
    *,
    segment_length: int | None = None,
) -> dict[str, float]:
    """Train recurrent actor on full sequences (or warmup-prefixed segments) with masked soft CE."""
    _require_torch()
    from train_policy import masked_log_softmax_and_entropy  # noqa: PLC0415

    if len(buffer) == 0:
        return {'loss': 0.0, 'updates': 0.0, 'supervisedSteps': 0.0}

    actor.train()
    total_loss = 0.0
    updates = 0
    total_sup_steps = 0

    batches_per_epoch = max(1, math.ceil(len(buffer) / max(1, config.minibatch_episodes)))
    for _epoch in range(config.epochs_per_round):
        for _ in range(batches_per_epoch):
            batch_seqs = buffer.sample_training_sequences(
                min(config.minibatch_episodes, len(buffer)),
                rng,
            )
            if not batch_seqs:
                continue

            windows: list[tuple[DaggerEpisodeSequence, WarmupSegmentSpec]] = []
            for seq in batch_seqs:
                if segment_length is not None and seq.length > segment_length:
                    start = rng.randint(0, seq.length - segment_length)
                    win = build_warmup_segment(seq.length, start, start + segment_length, config.warmup_prefix_steps)
                else:
                    win = WarmupSegmentSpec(warmup_start=0, loss_start=0, loss_end=seq.length)
                windows.append((seq, win))

            b = len(windows)
            max_t = max(w.total_steps for _, w in windows)
            feat_dim = int(windows[0][0].features.shape[-1])
            n_slots = len(windows[0][0].mask[0])

            f_buf = np.zeros((b, max_t, feat_dim), dtype=np.float32)
            m_buf = np.zeros((b, max_t, n_slots), dtype=np.float32)
            tgt_buf = np.zeros((b, max_t, n_slots), dtype=np.float32)
            sm_buf = np.zeros((b, max_t), dtype=np.float32)
            loss_mask_buf = np.zeros((b, max_t), dtype=np.float32)

            for row, (seq, win) in enumerate(windows):
                span = win.total_steps
                f_buf[row, :span] = seq.features[win.warmup_start:win.loss_end]
                m_slice = np.asarray(seq.mask[win.warmup_start:win.loss_end], dtype=np.float32)
                t_slice = np.asarray(seq.expert_targets[win.warmup_start:win.loss_end], dtype=np.float32)
                m_buf[row, :span] = m_slice
                tgt_buf[row, :span] = t_slice
                sm_buf[row, :span] = 1.0
                consulted = seq.expert_consulted[win.loss_start:win.loss_end]
                loss_mask_buf[row, win.warmup_steps:span] = np.logical_and(
                    consulted, m_slice[win.warmup_steps:].sum(axis=1) > 1)
                if span < max_t:
                    m_buf[row, span:, 0] = 1.0

            device = next(actor.parameters()).device
            f_t = torch.from_numpy(f_buf).to(device)
            m_t = torch.from_numpy(m_buf).to(device)
            tgt_t = torch.from_numpy(tgt_buf).to(device)
            sm_t = torch.from_numpy(sm_buf).to(device)
            loss_m = torch.from_numpy(loss_mask_buf).to(device)
            if not bool((loss_m > 0.5).any()):
                continue

            logits, _ = actor.forward_sequence(f_t, m_t, None, sm_t)
            log_probs, _ = masked_log_softmax_and_entropy(logits, m_t)
            # Soft cross-entropy H(target, student) over masked legal slots only.
            valid = m_t > 0.5
            safe_lp = torch.where(valid, log_probs, torch.zeros_like(log_probs))
            step_ce = -(tgt_t * safe_lp).sum(dim=-1)
            loss = (step_ce * loss_m).sum() / loss_m.sum().clamp(min=1.0)

            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            nn.utils.clip_grad_norm_(actor.parameters(), config.max_grad_norm)
            optimizer.step()

            total_loss += float(loss.item())
            total_sup_steps += int(loss_m.sum().item())
            updates += 1

    return {
        'loss': total_loss / max(1, updates),
        'updates': float(updates),
        'supervisedSteps': float(total_sup_steps),
    }


def run_dagger_rounds(
    config: DaggerConfig,
    pool: Any,
    actor: Any,
    curriculum: Any,
    *,
    run_dir: Path,
    validate_fn: Callable[[Any], dict[str, Any]] | None = None,
    log_path: Path | None = None,
) -> dict[str, Any]:
    """Multi-round DAgger on an existing (warm-started) actor; leaves the selected round's weights in `actor`.

    Selection: the best mission score among rounds that pass the safety filter; if none passes,
    the best score overall (recorded as `bestPassesSafety: false`). Checkpoints and buffer
    metadata stay isolated from on-policy PPO rollouts.
    """
    _require_torch()
    from checkpoints import save_checkpoint  # noqa: PLC0415
    from train_policy import collect_episodes, summarize_episodes  # noqa: PLC0415

    run_dir.mkdir(parents=True, exist_ok=True)
    rng = random.Random(config.seed)
    optimizer = torch.optim.Adam(actor.parameters(), lr=config.lr)
    buffer = DaggerSequenceBuffer(config)
    val_specs = curriculum.full_val_specs(config.val_episodes_per_stage)

    best: tuple[bool, float] | None = None
    best_round = -1
    best_state: dict[str, Any] | None = None
    history: list[dict[str, Any]] = []

    for round_idx in range(config.rounds):
        t_round = time.perf_counter()
        beta = config.intervention_prob_for_round(round_idx)
        train_specs = curriculum.sample_train_batch(config.episodes_per_round)
        round_seqs = collect_dagger_round(
            pool,
            train_specs,
            actor,
            intervention_prob=beta,
            round_idx=round_idx,
            config=config,
            teacher_lookahead=config.teacher_lookahead,
            rng=rng,
        )
        added = sum(1 for seq in round_seqs if buffer.add_sequence(seq))
        branches = sum(seq.metrics.get('tutorBranches', 0) for seq in round_seqs)
        collected = len(round_seqs)
        del round_seqs
        collect_s = time.perf_counter() - t_round
        train_stats = train_dagger_imitation(actor, optimizer, buffer, config, rng)

        # Autonomous-only validation (intervention_prob = 0.0, deterministic argmax).
        if validate_fn is not None:
            val_summary = validate_fn(actor)
        else:
            val_eps = collect_episodes(
                pool,
                val_specs,
                actor,
                mode='argmax',
                gen=torch.Generator().manual_seed(config.seed + round_idx),
            )
            val_summary = summarize_episodes(val_eps)
            del val_eps

        passes_safety, mission_score = score_validation_checkpoint(val_summary)
        improved = best is None or (passes_safety, mission_score) > best
        if improved:
            best = (passes_safety, mission_score)
            best_round = round_idx
            best_state = {k: v.detach().clone() for k, v in actor.state_dict().items()}
            save_checkpoint(
                {
                    'actor': best_state,
                    'daggerRound': round_idx,
                    'interventionProb': beta,
                    'valSummary': val_summary,
                    'missionScore': mission_score,
                    'passesSafety': passes_safety,
                    'provenance': DAGGER_BUFFER_PROVENANCE,
                    'ppoOnPolicyEligible': False,
                },
                run_dir / 'best_dagger.pt',
            )

        round_record = {
            'phase': 'dagger',
            'round': round_idx,
            'interventionProb': beta,
            'collectedEpisodes': collected,
            'tutorBranches': branches,
            'addedEpisodes': added,
            'buffer': buffer.stats(),
            'train': train_stats,
            'valAutonomous': val_summary,
            'passesSafety': passes_safety,
            'missionScore': mission_score,
            'selectedAsBest': improved,
            'collectSeconds': round(collect_s, 2),
            'roundSeconds': round(time.perf_counter() - t_round, 2),
        }
        history.append(round_record)
        if log_path is not None:
            with log_path.open('a') as f:
                f.write(json.dumps(round_record) + '\n')
        print(
            f"dagger {round_idx + 1}/{config.rounds} beta={beta:.2f} added={added} "
            f"loss={train_stats['loss']:.3f} val succ={val_summary.get('successRate', 0):.2f} "
            f"score={mission_score:.3f}{' *' if improved else ''} ({round_record['roundSeconds']}s)",
            flush=True,
        )

    if best_state is not None:
        actor.load_state_dict(best_state)
    report = {
        'provenance': DAGGER_BUFFER_PROVENANCE,
        'ppoOnPolicyEligible': False,
        'rounds': config.rounds,
        'interventionSchedule': list(config.intervention_schedule),
        'bestRound': best_round,
        'bestMissionScore': best[1] if best is not None else None,
        'bestPassesSafety': best[0] if best is not None else None,
        'history': history,
    }
    (run_dir / 'dagger_report.json').write_text(json.dumps(report, indent=2) + '\n')
    return report


def run_dagger_pilot(
    config: DaggerConfig,
    *,
    run_dir: Path,
    workers: int = 2,
    start_stage: int = 1,
    max_stage: int = 10,
    validate_fn: Callable[[Any], dict[str, Any]] | None = None,
    init_checkpoint: Path | None = None,
    policy_version: int = 1,
    use_graph: bool = True,
    orientation: str = 'robot',
    device: str = 'cpu',
) -> dict[str, Any]:
    """Standalone DAgger: warm-start the actor from `init_checkpoint` (BC `bc.pt`) when given.

    Finishes the DAgger phase completely before any PPO run.
    """
    _require_torch()
    from device import training_device
    from bridge_client import BridgePool  # noqa: PLC0415
    from curriculum import CurriculumManager  # noqa: PLC0415
    from models import Phase10PolicyGRU, SpatialPolicyV2Packed  # noqa: PLC0415

    torch.manual_seed(config.seed)
    actor = SpatialPolicyV2Packed(use_graph=use_graph) if policy_version == 2 else Phase10PolicyGRU()
    if init_checkpoint is not None:
        state = torch.load(init_checkpoint, map_location='cpu', weights_only=False)
        actor.load_state_dict(state['actor'] if 'actor' in state else state)
    actor.to(training_device(device))
    curriculum = CurriculumManager(start_stage=start_stage, max_stage=max_stage, seed=config.seed)
    with BridgePool(workers, obs_version=policy_version, orientation=orientation if policy_version == 2 else None) as pool:
        report = run_dagger_rounds(config, pool, actor, curriculum, run_dir=run_dir, validate_fn=validate_fn)
    report['initCheckpoint'] = str(init_checkpoint) if init_checkpoint is not None else None
    (run_dir / 'dagger_report.json').write_text(json.dumps(report, indent=2) + '\n')
    return report


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run-dir', type=Path, required=True)
    parser.add_argument('--device', choices=('cpu', 'cuda'), default='cpu')
    parser.add_argument('--lookahead', action='store_true')
    parser.add_argument('--buffer-mib', type=int, default=256)
    parser.add_argument('--rounds', type=int, default=4)
    parser.add_argument('--schedule', type=str, default='0.5,0.25,0.1,0.0')
    parser.add_argument('--episodes-per-round', type=int, default=24)
    parser.add_argument('--epochs-per-round', type=int, default=6)
    parser.add_argument('--workers', type=int, default=2)
    parser.add_argument('--seed', type=int, default=12)
    parser.add_argument('--init-checkpoint', type=Path, help='warm start, e.g. <run>/bc.pt from train_policy.py')
    parser.add_argument('--policy-version', type=int, choices=(1, 2), default=1)
    parser.add_argument('--no-graph', action='store_true')
    parser.add_argument('--patch-orientation', choices=('robot', 'world'), default='robot')
    parser.add_argument('--max-stage', type=int, default=10)
    args = parser.parse_args(argv)

    schedule = tuple(float(x.strip()) for x in args.schedule.split(',') if x.strip())
    cfg = DaggerConfig(
        rounds=args.rounds,
        teacher_lookahead=args.lookahead,
        max_feature_bytes=args.buffer_mib * 1024**2,
        intervention_schedule=schedule,
        episodes_per_round=args.episodes_per_round,
        epochs_per_round=args.epochs_per_round,
        seed=args.seed,
    )
    report = run_dagger_pilot(
        cfg,
        run_dir=args.run_dir,
        workers=args.workers,
        max_stage=args.max_stage,
        init_checkpoint=args.init_checkpoint,
        policy_version=args.policy_version,
        use_graph=not args.no_graph,
        orientation=args.patch_orientation,
        device=args.device,
    )
    print(json.dumps({
        'bestRound': report['bestRound'],
        'bestMissionScore': report['bestMissionScore'],
        'rounds': report['rounds'],
    }, indent=2))


if __name__ == '__main__':
    main()
