"""Offline invariants for guided PPO, curriculum resume, map labels, and Phase 12B diagnostics.

Pure-Python PPO diagnostic helpers (`compute_relative_entropy`, `summarize_reward_components`,
`audit_autonomous_choice_ratio`) have zero PyTorch dependency so they can be imported and verified
on any Python 3 host (`python3 tools/ml/phase10/check_training.py --diagnostics-only`).
Full torch/bridge checks remain runnable without flags on training hosts.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import math
from pathlib import Path
import random
import sys
from typing import Any, Mapping, Sequence

PHASE10_DIR = Path(__file__).resolve().parent
if str(PHASE10_DIR) not in sys.path:
    sys.path.insert(0, str(PHASE10_DIR))


def _is_scalar(value: Any) -> bool:
    return isinstance(value, (int, float, bool)) and not isinstance(value, (list, tuple))


def _percentile(sorted_values: Sequence[float], q: float) -> float:
    """Linear-interpolated percentile matching NumPy's default linear method (q in [0, 100])."""
    n = len(sorted_values)
    if n == 0:
        raise ValueError('cannot compute percentile of empty sequence')
    if n == 1:
        return float(sorted_values[0])
    pos = (q / 100.0) * (n - 1)
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    frac = pos - lo
    return float(sorted_values[lo] * (1.0 - frac) + sorted_values[hi] * frac)


def _single_step_relative_entropy(
    probs: Sequence[float],
    mask: Sequence[int | float | bool],
) -> tuple[float | None, int]:
    """Return `(relative_entropy_or_none, legal_count)` for one state; excludes legal_count <= 1."""
    if len(probs) != len(mask):
        raise ValueError(f'probs length {len(probs)} != mask length {len(mask)}')
    legal_probs: list[float] = []
    for idx, (p_raw, m_raw) in enumerate(zip(probs, mask)):
        if bool(m_raw) and float(m_raw) > 0.5:
            p = float(p_raw)
            if not math.isfinite(p) or p < 0.0:
                raise ValueError(f'invalid probability {p} at legal slot {idx}')
            legal_probs.append(p)
    legal_count = len(legal_probs)
    if legal_count <= 1:
        return None, legal_count
    total = sum(legal_probs)
    if total <= 0.0 or not math.isfinite(total):
        raise ValueError('legal probabilities sum to zero or non-finite value')
    entropy = 0.0
    for p in legal_probs:
        if p > 0.0:
            norm_p = p / total
            entropy -= norm_p * math.log(norm_p)
    rel = entropy / math.log(legal_count)
    return min(1.0, max(0.0, rel)), legal_count


def compute_relative_entropy(probs: Sequence[Any], mask: Sequence[Any]) -> float | None:
    """Compute policy entropy normalized by `log(legal_count)` (Section 10.3).

    Strictly excludes single-option forced states (`legal_count <= 1`) and empty masks:
      - For a 1D single state `(probs[K], mask[K])`, returns `H / log(legal_count)` in `[0, 1]`,
        or `None` when `legal_count <= 1`.
      - For a 2D sequence of states `(probs[T][K], mask[T][K])`, returns the mean relative entropy
        over all steps with `legal_count >= 2`, or `None` if no multi-option step exists.
    """
    if len(probs) != len(mask):
        raise ValueError(f'probs length {len(probs)} != mask length {len(mask)}')
    if len(probs) == 0:
        return None
    if _is_scalar(probs[0]):
        rel, _ = _single_step_relative_entropy(probs, mask)
        return rel
    values: list[float] = []
    for p_step, m_step in zip(probs, mask):
        rel, _ = _single_step_relative_entropy(p_step, m_step)
        if rel is not None:
            values.append(rel)
    if not values:
        return None
    return float(sum(values) / len(values))


def summarize_relative_entropy(
    probs_seq: Sequence[Sequence[float]],
    mask_seq: Sequence[Sequence[int | float | bool]],
) -> dict[str, Any]:
    """Detailed batch summary of relative entropy, tracking excluded forced/empty states."""
    if len(probs_seq) != len(mask_seq):
        raise ValueError(f'probs_seq length {len(probs_seq)} != mask_seq length {len(mask_seq)}')
    values: list[float] = []
    excluded_single = 0
    excluded_empty = 0
    for p_step, m_step in zip(probs_seq, mask_seq):
        rel, legal_count = _single_step_relative_entropy(p_step, m_step)
        if legal_count == 0:
            excluded_empty += 1
        elif legal_count == 1:
            excluded_single += 1
        elif rel is not None:
            values.append(rel)
    if not values:
        return {
            'mean': None,
            'p10': None,
            'p50': None,
            'p90': None,
            'includedSteps': 0,
            'excludedSingleOptionSteps': excluded_single,
            'excludedEmptySteps': excluded_empty,
        }
    s = sorted(values)
    return {
        'mean': float(sum(s) / len(s)),
        'p10': _percentile(s, 10.0),
        'p50': _percentile(s, 50.0),
        'p90': _percentile(s, 90.0),
        'includedSteps': len(s),
        'excludedSingleOptionSteps': excluded_single,
        'excludedEmptySteps': excluded_empty,
    }


def _extract_episode_stage_and_components(ep: Any) -> tuple[str, Mapping[str, float]]:
    if isinstance(ep, Mapping):
        stage = str(ep.get('stage', 'unknown'))
        comps = ep.get('rewardComponents') or ep.get('reward_components') or ep.get('components')
        if comps is None and isinstance(ep.get('metrics'), Mapping):
            comps = ep['metrics'].get('rewardComponents') or ep['metrics'].get('reward_components')
    else:
        spec = getattr(ep, 'spec', None)
        stage = str(getattr(spec, 'stage', getattr(ep, 'stage', 'unknown')))
        comps = getattr(ep, 'reward_components', None)
        if comps is None:
            metrics = getattr(ep, 'metrics', None)
            if isinstance(metrics, Mapping):
                comps = metrics.get('rewardComponents') or metrics.get('reward_components')
    if not isinstance(comps, Mapping):
        raise ValueError('episode is missing rewardComponents / reward_components mapping')
    cleaned: dict[str, float] = {}
    for k, v in comps.items():
        fv = float(v)
        if not math.isfinite(fv):
            raise ValueError(f'non-finite reward component {k}={v!r}')
        cleaned[str(k)] = fv
    return stage, cleaned


def summarize_reward_components(episodes: Sequence[Any]) -> dict[str, Any]:
    """Compute per-stage p10/p50/p90 and absolute-magnitude share of each reward term (Section 10.4).

    Reveals when a single penalty dominates even good demonstrations before changing reward weights.
    """
    grouped: dict[str, list[Mapping[str, float]]] = defaultdict(list)
    all_records: list[Mapping[str, float]] = []
    for ep in episodes:
        stage, comps = _extract_episode_stage_and_components(ep)
        grouped[stage].append(comps)
        all_records.append(comps)

    def _summarize_group(records: list[Mapping[str, float]]) -> dict[str, Any]:
        if not records:
            return {'episodes': 0, 'components': {}, 'dominantTerm': None}
        term_names = sorted({name for rec in records for name in rec.keys()})
        per_term_vals: dict[str, list[float]] = {name: [] for name in term_names}
        per_term_abs_shares: dict[str, list[float]] = {name: [] for name in term_names}
        for rec in records:
            total_abs = sum(abs(rec.get(name, 0.0)) for name in term_names)
            for name in term_names:
                val = rec.get(name, 0.0)
                per_term_vals[name].append(val)
                per_term_abs_shares[name].append((abs(val) / total_abs) if total_abs > 1e-12 else 0.0)

        components_out: dict[str, dict[str, float]] = {}
        dominant_term: str | None = None
        best_share = -1.0
        for name in term_names:
            vals = sorted(per_term_vals[name])
            mean_share = sum(per_term_abs_shares[name]) / len(records)
            components_out[name] = {
                'count': float(len(vals)),
                'mean': float(sum(vals) / len(vals)),
                'p10': _percentile(vals, 10.0),
                'p50': _percentile(vals, 50.0),
                'p90': _percentile(vals, 90.0),
                'min': float(vals[0]),
                'max': float(vals[-1]),
                'meanAbsShare': float(mean_share),
            }
            if mean_share > best_share:
                best_share = mean_share
                dominant_term = name
        return {
            'episodes': len(records),
            'components': components_out,
            'dominantTerm': dominant_term,
        }

    by_stage = {
        stage: _summarize_group(recs)
        for stage, recs in sorted(grouped.items(), key=lambda kv: (0, int(kv[0])) if kv[0].isdigit() else (1, kv[0]))
    }
    return {
        'episodes': len(all_records),
        'byStage': by_stage,
        'overall': _summarize_group(all_records),
    }


def audit_autonomous_choice_ratio(steps: Sequence[Any]) -> dict[str, Any]:
    """Separate guided prefix, padding, forced single-option steps, and genuine autonomous choices (Section 10.3).

    Accepts step dicts or objects with:
      - `mask`: sequence of 0/1 flags
      - `padding` / `is_padding` (bool) or `step_mask` (0 = padding, 1 = real)
      - `guided` / `is_guided` (bool)
    """
    total = 0
    padding_steps = 0
    guided_steps = 0
    forced_single_steps = 0
    autonomous_choice_steps = 0

    for step in steps:
        total += 1
        if isinstance(step, Mapping):
            is_pad = bool(step.get('padding', step.get('is_padding', False)))
            if not is_pad and 'step_mask' in step:
                is_pad = float(step['step_mask']) <= 0.5
            is_guided = bool(step.get('guided', step.get('is_guided', False)))
            mask = step.get('mask', ())
        else:
            is_pad = bool(getattr(step, 'padding', getattr(step, 'is_padding', False)))
            if not is_pad and hasattr(step, 'step_mask'):
                is_pad = float(getattr(step, 'step_mask')) <= 0.5
            is_guided = bool(getattr(step, 'guided', getattr(step, 'is_guided', False)))
            mask = getattr(step, 'mask', ())

        if is_pad:
            padding_steps += 1
            continue
        if is_guided:
            guided_steps += 1
            continue
        legal_count = sum(1 for m in mask if bool(m) and float(m) > 0.5)
        if legal_count <= 1:
            forced_single_steps += 1
        else:
            autonomous_choice_steps += 1

    real_steps = total - padding_steps
    unguided_real_steps = real_steps - guided_steps
    return {
        'totalSteps': total,
        'realSteps': real_steps,
        'paddingSteps': padding_steps,
        'guidedSteps': guided_steps,
        'forcedSingleOptionSteps': forced_single_steps,
        'autonomousChoiceSteps': autonomous_choice_steps,
        'unguidedRealSteps': unguided_real_steps,
        'autonomousChoiceRatioOfTotal': (autonomous_choice_steps / total) if total > 0 else 0.0,
        'autonomousChoiceRatioOfReal': (autonomous_choice_steps / real_steps) if real_steps > 0 else 0.0,
        'autonomousChoiceRatioOfUnguided': (
            autonomous_choice_steps / unguided_real_steps if unguided_real_steps > 0 else 0.0
        ),
        'hasValidAutonomousSamples': autonomous_choice_steps > 0,
    }


def verify_phase12b_diagnostics() -> dict[str, Any]:
    """Pure-Python self-check for Phase 12B PPO diagnostics and sequence-preserving DAgger helpers."""
    from dagger import (  # noqa: PLC0415
        DaggerConfig,
        DaggerEpisodeSequence,
        DaggerSequenceBuffer,
        assert_not_ppo_on_policy,
        build_warmup_segment,
        normalize_masked_target_distribution,
        score_validation_checkpoint,
    )

    # 1. Relative entropy normalizes by log(legal_count) and strictly excludes single-option states.
    ent2 = compute_relative_entropy([0.5, 0.5, 0.0], [1, 1, 0])
    ent4 = compute_relative_entropy([0.25] * 4 + [0.0] * 8, [1] * 4 + [0] * 8)
    ent_det = compute_relative_entropy([1.0, 0.0, 0.0], [1, 1, 0])
    assert ent2 is not None and math.isclose(ent2, 1.0, abs_tol=1e-9)
    assert ent4 is not None and math.isclose(ent4, 1.0, abs_tol=1e-9)
    assert ent_det is not None and math.isclose(ent_det, 0.0, abs_tol=1e-9)
    assert compute_relative_entropy([1.0, 0.0, 0.0], [1, 0, 0]) is None
    batch_ent = summarize_relative_entropy(
        [[0.5, 0.5, 0.0], [1.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 0.0]],
        [[1, 1, 0], [1, 0, 0], [1, 1, 0], [0, 0, 0]],
    )
    assert batch_ent['includedSteps'] == 2
    assert batch_ent['excludedSingleOptionSteps'] == 1
    assert batch_ent['excludedEmptySteps'] == 1
    assert math.isclose(batch_ent['mean'], 0.5, abs_tol=1e-9)

    # 2. Reward component decomposition computes per-stage p10/p50/p90 and flags dominant penalty.
    reward_summary = summarize_reward_components([
        {'stage': 7, 'rewardComponents': {'coverage': 1.0, 'contacts': -5.0, 'home': 0.5}},
        {'stage': 7, 'rewardComponents': {'coverage': 2.0, 'contacts': -10.0, 'home': 1.0}},
        {'stage': 7, 'rewardComponents': {'coverage': 3.0, 'contacts': -15.0, 'home': 1.5}},
        {'stage': 8, 'rewardComponents': {'coverage': 4.0, 'contacts': -1.0, 'home': 2.0}},
    ])
    s7 = reward_summary['byStage']['7']
    assert s7['dominantTerm'] == 'contacts'
    assert math.isclose(s7['components']['contacts']['p50'], -10.0, abs_tol=1e-9)
    assert math.isclose(s7['components']['contacts']['p10'], -14.0, abs_tol=1e-9)
    assert math.isclose(s7['components']['contacts']['p90'], -6.0, abs_tol=1e-9)
    assert reward_summary['byStage']['8']['dominantTerm'] == 'coverage'

    # 3. Autonomous choice audit separates guided, forced, padding, and autonomous choice steps.
    audit = audit_autonomous_choice_ratio([
        {'mask': [1, 1, 0], 'guided': True, 'step_mask': 1.0},
        {'mask': [1, 1, 0], 'guided': True, 'step_mask': 1.0},
        {'mask': [1, 0, 0], 'guided': False, 'step_mask': 1.0},  # forced single-option
        {'mask': [1, 1, 1], 'guided': False, 'step_mask': 1.0},  # genuine autonomous choice
        {'mask': [1, 1, 0], 'guided': False, 'step_mask': 1.0},  # genuine autonomous choice
        {'mask': [1, 0, 0], 'guided': False, 'step_mask': 0.0},  # padding
    ])
    assert audit['totalSteps'] == 6
    assert audit['realSteps'] == 5
    assert audit['paddingSteps'] == 1
    assert audit['guidedSteps'] == 2
    assert audit['forcedSingleOptionSteps'] == 1
    assert audit['autonomousChoiceSteps'] == 2
    assert audit['hasValidAutonomousSamples'] is True
    assert math.isclose(audit['autonomousChoiceRatioOfReal'], 0.4, abs_tol=1e-9)

    all_guided = audit_autonomous_choice_ratio([
        {'mask': [1, 1, 0], 'guided': True, 'step_mask': 1.0},
        {'mask': [1, 0, 0], 'guided': False, 'step_mask': 0.0},
    ])
    assert all_guided['hasValidAutonomousSamples'] is False

    # 4. DAgger sequence-preserving invariants (mask-before-normalize, tie tolerance, dedup,
    #    easy-baseline retention, hard-recovery cap, warmup segment, and PPO off-policy guard).
    cfg = DaggerConfig(max_buffer_episodes=6, min_easy_retention_ratio=0.25, max_hard_oversample_ratio=0.50)
    assert [cfg.intervention_prob_for_round(r) for r in range(4)] == [0.5, 0.25, 0.1, 0.0]

    # Masking MUST happen before normalizing (invalid slot has huge raw weight 99.0 -> output 0.0).
    masked_soft = normalize_masked_target_distribution([99.0, 1.0, 3.0], [0, 1, 1], from_logits=False)
    assert masked_soft[0] == 0.0
    assert math.isclose(masked_soft[1], 0.25, abs_tol=1e-9)
    assert math.isclose(masked_soft[2], 0.75, abs_tol=1e-9)

    # Near-tie tolerance lifts indistinguishable tutor values to equal probability.
    tie_dist = normalize_masked_target_distribution([10.0, 9.99, 1.0, 50.0], [1, 1, 1, 0], from_logits=True, tie_tolerance=0.05)
    assert tie_dist[3] == 0.0
    assert math.isclose(tie_dist[0], tie_dist[1], abs_tol=1e-9)

    buf = DaggerSequenceBuffer(cfg)
    seq_easy = DaggerEpisodeSequence(
        stage=1, seed=1, split='train', round_idx=0, features=[[0.0, 1.0], [1.0, 0.0]],
        mask=[[1, 1, 0], [1, 1, 0]], student_actions=[0, 1], executed_actions=[0, 1],
        expert_consulted=[True, True], expert_hard_actions=[0, 1],
        expert_targets=[[1.0, 0.0, 0.0], [0.0, 1.0, 0.0]], is_easy_baseline=True, success=True,
    )
    assert buf.add_sequence(seq_easy) is True
    assert buf.add_sequence(seq_easy) is False  # exact duplicate rejected
    assert buf.duplicates_rejected == 1

    for i in range(5):
        seq_hard = DaggerEpisodeSequence(
            stage=8, seed=100 + i, split='train', round_idx=1, features=[[float(i), 1.0]],
            mask=[[1, 1, 0]], student_actions=[0], executed_actions=[1],
            expert_consulted=[True], expert_hard_actions=[1],
            expert_targets=[[0.0, 1.0, 0.0]], is_hard_recovery=True, success=False,
        )
        assert buf.add_sequence(seq_hard) is True

    sampled = buf.sample_training_sequences(8, random.Random(7))
    assert any(s.is_easy_baseline for s in sampled)
    assert sum(1 for s in sampled if s.is_hard_recovery and not s.is_easy_baseline) <= 4

    win = build_warmup_segment(seq_length=20, loss_start=12, loss_end=18, warmup_prefix_steps=6)
    assert (win.warmup_start, win.loss_start, win.loss_end, win.warmup_steps) == (6, 12, 18, 6)

    # Off-policy guard rejects DAgger buffers and episodes from PPO.
    guard_triggered = False
    try:
        assert_not_ppo_on_policy(buf)
    except ValueError:
        guard_triggered = True
    assert guard_triggered

    safe_ok, safe_score = score_validation_checkpoint(
        {'falseHomeRate': 0.01, 'actualHomeRate': 0.85, 'meanCoverage': 0.72, 'successRate': 0.80, 'meanPrecision': 0.90, 'meanContacts': 12.0}
    )
    unsafe_ok, _ = score_validation_checkpoint(
        {'falseHomeRate': 0.25, 'actualHomeRate': 0.40, 'meanCoverage': 0.90, 'successRate': 0.90, 'meanPrecision': 0.90, 'meanContacts': 5.0}
    )
    assert safe_ok and not unsafe_ok and safe_score > 0.0

    return {'relativeEntropy': batch_ent, 'rewardDominantStage7': s7['dominantTerm'], 'audit': audit, 'daggerBuffer': buf.stats()}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data-dir', type=Path)
    parser.add_argument('--diagnostics-only', action='store_true', help='Run pure-Python Phase 12B diagnostic checks without PyTorch.')
    args = parser.parse_args()

    diag = verify_phase12b_diagnostics()
    print('Verified Phase 12B diagnostics (relative entropy, reward components, autonomous choice audit, DAgger invariants).')
    if args.diagnostics_only:
        return

    import numpy as np  # noqa: PLC0415
    import torch  # noqa: PLC0415

    from curriculum import CurriculumManager, EpisodeSpec  # noqa: PLC0415
    from map_v2_data import MapV1ShardDataset, build_multitask_batch  # noqa: PLC0415
    from train_policy import (  # noqa: PLC0415
        BridgePool,
        Phase10AsymmetricCritic,
        Phase10PolicyGRU,
        build_ppo_chunks,
        collect_episodes,
        summarize_episodes,
    )

    torch.set_num_threads(1)
    torch.manual_seed(7)
    curriculum = CurriculumManager(seed=7)
    batch = curriculum.sample_train_batch(24)
    assert {1, 7, 8, 9, 10} <= {s.stage for s in batch}
    assert sum(s.source == 'preview' for s in batch) == 4
    assert all(s.split == 'train' for s in batch)
    resumed = CurriculumManager(seed=0)
    resumed.load_state_dict(curriculum.state_dict())
    assert resumed.sample_train_batch(17) == curriculum.sample_train_batch(17)
    actor, critic = Phase10PolicyGRU(), Phase10AsymmetricCritic()
    with BridgePool(2) as pool:
        episodes = collect_episodes(pool, [EpisodeSpec(1, 8, 'train', 'guided'), EpisodeSpec(2, 7, 'train', 'current')],
                                    actor, mode='sample', gen=torch.Generator().manual_seed(7))
    guided = episodes[0]
    assert 0 < guided.guided_steps <= 8
    assert np.array_equal(guided.actions[:guided.guided_steps], guided.teacher[:guided.guided_steps])
    for ep in episodes:
        chunks, _ = build_ppo_chunks([ep], actor, critic, tau_sec=150, gae_lambda=.95, seq_len=3)
        assert sum(c.step_mask.sum() for c in chunks) == ep.length - ep.guided_steps
        if chunks:
            assert np.array_equal(chunks[0].features[0], ep.features[ep.guided_steps])
        assert np.isclose(ep.total_return, ep.metrics['score'], atol=1e-5)
        assert all(np.isfinite(c.advantages).all() for c in chunks)
    summary = summarize_episodes(episodes)
    assert summary['choiceSteps'] == sum(summary['actionTypeHistogram'].values())
    print('Verified curriculum replay, guided steps, real choices and telescoping rewards.', summary['choiceSteps'], diag['rewardDominantStage7'])
    if args.data_dir:
        dataset = MapV1ShardDataset(args.data_dir / 'train', 160)
        assert dataset.exact_passages
        batch = build_multitask_batch(dataset, np.arange(len(dataset)))
        assert (batch['opening'] * batch['mask']).sum() > 0
        assert not (batch['opening'] * batch['wall']).any()
        assert (batch['opening'].sum(dim=(1, 2, 3)) == 0).any()
        print('Verified supervised free passage cells and explicit negative crops.')


if __name__ == '__main__':
    main()
