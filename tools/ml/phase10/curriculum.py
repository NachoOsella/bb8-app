"""Ten-stage Phase 10 curriculum scheduler with measurable advancement and hard-seed mixing.

Responsibilities:
  - Maintain current curriculum stage in 1..10.
  - Sample training episode specifications (stage, seed, split='train') mixing:
      1) current stage seeds,
      2) earlier stages (1..stage-1) to prevent forgetting,
      3) a bounded pool of hard training seeds (previously failed or low-return seeds).
  - Never admit val or test seeds into the hard-seed pool.
  - Advance stage -> stage + 1 only when explicit measurable held-out validation criteria are met.
  - Serialize/restore full state in checkpoints for exact training resume.
"""
from __future__ import annotations

from dataclasses import asdict, dataclass
from typing import Any

import numpy as np

from bridge_client import MAX_SCENARIO_SEED

NUM_STAGES = 10


@dataclass(frozen=True)
class EpisodeSpec:
    seed: int
    stage: int
    split: str
    source: str  # current, earlier, hard, connected, guided, val, bc


@dataclass(frozen=True)
class StageGate:
    stage: int
    min_iters: int
    min_success_rate: float
    min_coverage: float
    min_actual_home_rate: float = 0.0


def default_stage_gates() -> list[StageGate]:
    """Default measurable advancement thresholds for stages 1..10.

    Matches mission.ts stage difficulty progression (single rooms -> connected zones -> concave
    traps + randomized dynamics -> sensor faults + 5-15 deg impact noise).
    """
    return [
        StageGate(stage=1, min_iters=2, min_success_rate=0.80, min_coverage=0.30),
        StageGate(stage=2, min_iters=3, min_success_rate=0.78, min_coverage=0.40),
        StageGate(stage=3, min_iters=3, min_success_rate=0.75, min_coverage=0.52),
        StageGate(stage=4, min_iters=3, min_success_rate=0.75, min_coverage=0.52),
        StageGate(stage=5, min_iters=3, min_success_rate=0.75, min_coverage=0.52),
        StageGate(stage=6, min_iters=4, min_success_rate=0.72, min_coverage=0.48),
        StageGate(stage=7, min_iters=4, min_success_rate=0.70, min_coverage=0.44),
        StageGate(stage=8, min_iters=4, min_success_rate=0.68, min_coverage=0.44),
        StageGate(stage=9, min_iters=5, min_success_rate=0.65, min_coverage=0.40, min_actual_home_rate=0.70),
        StageGate(stage=10, min_iters=5, min_success_rate=0.65, min_coverage=0.35, min_actual_home_rate=0.65),
    ]


@dataclass
class HardSeedEntry:
    stage: int
    seed: int
    failures: int
    solve_streak: int
    last_return: float
    last_iter: int


class CurriculumManager:
    """Manages stage advancement, earlier-stage review, and hard-seed replay."""

    def __init__(
        self,
        *,
        start_stage: int = 1,
        max_stage: int = NUM_STAGES,
        earlier_ratio: float = 0.25,
        hard_ratio: float = 0.15,
        hard_pool_capacity: int = 256,
        hard_evict_streak: int = 2,
        seed: int = 1,
        gates: list[StageGate] | None = None,
    ) -> None:
        if not (1 <= start_stage <= max_stage <= NUM_STAGES):
            raise ValueError(f'invalid stage bounds start={start_stage}, max={max_stage}')
        if earlier_ratio < 0 or hard_ratio < 0 or earlier_ratio + hard_ratio >= 0.95:
            raise ValueError('earlier_ratio + hard_ratio must be in [0, 0.95)')
        self.stage = int(start_stage)
        self.max_stage = int(max_stage)
        self.earlier_ratio = float(earlier_ratio)
        self.hard_ratio = float(hard_ratio)
        self.hard_pool_capacity = int(hard_pool_capacity)
        self.hard_evict_streak = int(hard_evict_streak)
        self.gates = {g.stage: g for g in (gates or default_stage_gates())}
        self.connected_cursor = 0
        self.preview_cursor = 0
        self.iters_at_stage = 0
        self.next_train_seed = [0] * (NUM_STAGES + 1)
        self.hard_pool: dict[tuple[int, int], HardSeedEntry] = {}
        self.advancement_log: list[dict[str, Any]] = []
        self._rng = np.random.default_rng(seed)

    def _draw_fresh_seed(self, stage: int) -> int:
        s = self.next_train_seed[stage]
        self.next_train_seed[stage] = (s + 1) % (MAX_SCENARIO_SEED + 1)
        return s

    def sample_train_batch(self, count: int) -> list[EpisodeSpec]:
        """Sample `count` training episodes mixing current stage, earlier stages, and hard seeds."""
        if count < 1:
            raise ValueError('Expected a positive batch size')
        # Keep a current-stage slot even for tiny smoke batches. Rotate instead of sampling
        # randomly so every enabled connected stage gets both guided and free exploration.
        connected = min(count - 1, max(1, round(count / 3))) if self.max_stage >= 7 else 0
        specs: list[EpisodeSpec] = []
        for _ in range(connected):
            cycle, offset = divmod(self.connected_cursor, self.max_stage - 6)
            stage = 7 + offset
            source = 'guided' if stage >= 8 and cycle % 2 else 'connected'
            specs.append(EpisodeSpec(self._draw_fresh_seed(stage), stage, 'train', source))
            self.connected_cursor += 1
        # A stalled easy stage should not hide furniture, corridors or chair legs either.
        preview = min(count - connected - 1, round(count / 6)) if self.stage < min(6, self.max_stage) else 0
        for _ in range(preview):
            stage = self.stage + 1 + self.preview_cursor % (min(6, self.max_stage) - self.stage)
            specs.append(EpisodeSpec(self._draw_fresh_seed(stage), stage, 'train', 'preview'))
            self.preview_cursor += 1
        count -= connected + preview
        eligible_hard = list(self.hard_pool.values())
        n_hard = min(count - 1, len(eligible_hard), round(count * self.hard_ratio))
        n_earlier = round(count * self.earlier_ratio) if self.stage > 1 else 0
        n_earlier = min(n_earlier, count - n_hard - 1)
        n_current = count - n_hard - n_earlier

        # 1. Hard training seeds weighted by failure count (replay hardest failures more often).
        if n_hard > 0:
            # Connected previews can dominate replay during a plateau. Increase exposure to the
            # blocked stage without lowering its gate or removing other stages from the pool.
            stalled = self.iters_at_stage >= 2 * self.gates[self.stage].min_iters
            weights = np.array([max(1, e.failures) * (2 if stalled and e.stage == self.stage else 1)
                                for e in eligible_hard], dtype=np.float64)
            probs = weights / weights.sum()
            chosen_idx = self._rng.choice(len(eligible_hard), size=n_hard, replace=False, p=probs)
            for idx in chosen_idx.tolist():
                entry = eligible_hard[int(idx)]
                specs.append(EpisodeSpec(seed=entry.seed, stage=entry.stage, split='train', source='hard'))

        # 2. Earlier stages (uniformly across 1..stage-1).
        for _ in range(n_earlier):
            earlier_stage = int(self._rng.integers(1, self.stage))
            specs.append(EpisodeSpec(
                seed=self._draw_fresh_seed(earlier_stage),
                stage=earlier_stage,
                split='train',
                source='earlier',
            ))

        # 3. Current stage fresh seeds.
        for _ in range(n_current):
            specs.append(EpisodeSpec(
                seed=self._draw_fresh_seed(self.stage),
                stage=self.stage,
                split='train',
                source='current',
            ))

        self._rng.shuffle(specs)
        return specs

    def record_train_outcomes(
        self,
        outcomes: list[tuple[EpisodeSpec, bool, float]],
        iteration: int,
    ) -> dict[str, int]:
        """Update the hard-seed pool from completed training episodes (spec, success, total_return)."""
        if not outcomes:
            return {'added': 0, 'evicted': 0, 'poolSize': len(self.hard_pool)}
        returns = np.array([ret for _, _, ret in outcomes], dtype=np.float64)
        low_return_cutoff = float(np.quantile(returns, 0.25)) if len(returns) >= 4 else -float('inf')
        added = 0
        evicted = 0

        for spec, success, ret in outcomes:
            if spec.split != 'train':
                continue
            key = (spec.stage, spec.seed)
            is_hard = (not success) or (ret <= low_return_cutoff)
            if key in self.hard_pool:
                entry = self.hard_pool[key]
                if success and ret > low_return_cutoff:
                    entry.solve_streak += 1
                    entry.last_return = float(ret)
                    entry.last_iter = iteration
                    if entry.solve_streak >= self.hard_evict_streak:
                        del self.hard_pool[key]
                        evicted += 1
                else:
                    entry.failures += 1
                    entry.solve_streak = 0
                    entry.last_return = float(ret)
                    entry.last_iter = iteration
            elif is_hard:
                self.hard_pool[key] = HardSeedEntry(
                    stage=spec.stage,
                    seed=spec.seed,
                    failures=1,
                    solve_streak=0,
                    last_return=float(ret),
                    last_iter=iteration,
                )
                added += 1

        # Enforce bounded pool capacity (evict oldest / lowest-failure entries first).
        while len(self.hard_pool) > self.hard_pool_capacity:
            drop_key = min(
                self.hard_pool.keys(),
                key=lambda k: (self.hard_pool[k].failures, self.hard_pool[k].last_iter),
            )
            del self.hard_pool[drop_key]
            evicted += 1

        self.iters_at_stage += 1
        return {'added': added, 'evicted': evicted, 'poolSize': len(self.hard_pool)}

    def stage_val_specs(self, stage: int, episodes: int, seed_offset: int = 0) -> list[EpisodeSpec]:
        """Deterministic held-out validation specs for a single stage."""
        return [
            EpisodeSpec(seed=(seed_offset + i) % (MAX_SCENARIO_SEED + 1), stage=stage, split='val', source='val')
            for i in range(episodes)
        ]

    def full_val_specs(self, episodes_per_stage: int, stages: list[int] | None = None) -> list[EpisodeSpec]:
        """Deterministic held-out validation specs spanning stages 1..max_stage."""
        stage_list = stages if stages is not None else list(range(1, self.max_stage + 1))
        specs: list[EpisodeSpec] = []
        for s in stage_list:
            specs.extend(self.stage_val_specs(s, episodes_per_stage, seed_offset=s * 1000))
        return specs

    def maybe_advance(self, val_summary: dict[str, Any], iteration: int) -> dict[str, Any]:
        """Advance to stage + 1 if current stage meets all measurable held-out validation gates."""
        gate = self.gates[self.stage]
        success_rate = float(val_summary.get('successRate', 0.0))
        coverage = float(val_summary.get('meanCoverage', 0.0))
        actual_home = float(val_summary.get('actualHomeRate', 0.0))
        meets = (
            self.iters_at_stage >= gate.min_iters
            and success_rate >= gate.min_success_rate
            and coverage >= gate.min_coverage
            and actual_home >= gate.min_actual_home_rate
        )
        decision: dict[str, Any] = {
            'stage': self.stage,
            'itersAtStage': self.iters_at_stage,
            'gate': asdict(gate),
            'measured': {
                'successRate': success_rate,
                'meanCoverage': coverage,
                'actualHomeRate': actual_home,
            },
            'advanced': False,
        }
        if meets and self.stage < self.max_stage:
            prev = self.stage
            self.stage += 1
            self.iters_at_stage = 0
            decision['advanced'] = True
            decision['fromStage'] = prev
            decision['toStage'] = self.stage
            self.advancement_log.append({'iteration': iteration, **decision})
        return decision

    def state_dict(self) -> dict[str, Any]:
        return {
            'stage': self.stage,
            'max_stage': self.max_stage,
            'earlier_ratio': self.earlier_ratio,
            'hard_ratio': self.hard_ratio,
            'hard_pool_capacity': self.hard_pool_capacity,
            'hard_evict_streak': self.hard_evict_streak,
            'iters_at_stage': self.iters_at_stage,
            'preview_cursor': self.preview_cursor,
            'connected_cursor': self.connected_cursor,
            'next_train_seed': list(self.next_train_seed),
            'hard_pool': [asdict(e) for e in self.hard_pool.values()],
            'advancement_log': list(self.advancement_log),
            'rng_state': self._rng.bit_generator.state,
        }

    def load_state_dict(self, state: dict[str, Any]) -> None:
        self.stage = int(state['stage'])
        self.max_stage = int(state['max_stage'])
        self.earlier_ratio = float(state['earlier_ratio'])
        self.hard_ratio = float(state['hard_ratio'])
        self.hard_pool_capacity = int(state['hard_pool_capacity'])
        self.hard_evict_streak = int(state['hard_evict_streak'])
        self.iters_at_stage = int(state['iters_at_stage'])
        self.preview_cursor = int(state['preview_cursor'])
        self.connected_cursor = int(state['connected_cursor'])
        self.next_train_seed = [int(v) for v in state['next_train_seed']]
        self.hard_pool = {}
        for item in state.get('hard_pool', []):
            entry = HardSeedEntry(**item)
            self.hard_pool[(entry.stage, entry.seed)] = entry
        self.advancement_log = list(state.get('advancement_log', []))
        if 'rng_state' in state:
            self._rng.bit_generator.state = state['rng_state']
