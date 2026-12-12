"""PyTorch trainer for the Phase 10 recurrent exploration policies (v1 GRU and Spatial Policy v2).

`--policy-version 1` (default) trains the 304-feature GRU (`phase10-policy-gru-v1`).
`--policy-version 2` trains SpatialPolicyNetV2 on packed v2 bridge observations (32x32x8 patch,
12x32 candidates, zone-graph neighbors) with the separate PrivilegedCriticV2, and can run
sequence-preserving DAgger (`--dagger-rounds`) between BC and PPO, warm-started from BC.

Pipeline:
  1. Behavior cloning (BC) warm start from the bridge's privileged teacher across curriculum stages
     (optional, enabled by --bc-episodes > 0). Fits actor with masked cross-entropy along full
     trajectories and pretrains the asymmetric critic on time-discounted returns.
  2. Recurrent PPO with:
     - Long-lived Bun bridge workers (`bun tools/ml/phase10/bridge.ts`), no duplicate simulator.
     - Privileged asymmetric recurrent critic seeing 8 simulator truth features (training only).
     - Time-based discounting gamma(dt) = exp(-dt / tau) and trajectory-boundary-safe GAE.
     - Sequence-chunked BPTT mini-batches that never cross episode boundaries.
     - Ten-stage curriculum with measurable held-out advancement, earlier-stage mixing, and
       hard training-seed replay.
     - Held-out validation, resumable checkpointing (last.pt / best.pt), and artifact export
       (manifest.json + weights.bin + reference.json with gates='pending').

Example commands (from repository root; see docs/24-training.md):
  .venv-ml/bin/python tools/ml/phase10/train_policy.py --run-name p10-v1 \\
      --bc-episodes 60 --bc-epochs 12 --iterations 200 --episodes-per-iter 24 \\
      --workers 4 --model-version 2.0.0
  .venv-ml/bin/python tools/ml/phase10/train_policy.py --run-name p10-v1 --resume
"""
from __future__ import annotations

import argparse
import copy
import os
import random
import hashlib
import json
import math
import platform
import shutil
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
import torch
import torch.nn.functional as F
from torch import nn

PHASE10_DIR = Path(__file__).resolve().parent
REPO_ROOT = PHASE10_DIR.parents[2]
if str(PHASE10_DIR) not in sys.path:
    sys.path.insert(0, str(PHASE10_DIR))

from bridge_client import BridgeFrame, BridgePool, BridgeWorker  # noqa: E402
from device import training_device
from checkpoints import save_checkpoint  # noqa: E402
from curriculum import CurriculumManager, EpisodeSpec, NUM_STAGES  # noqa: E402
from export import export_phase10_model, export_spatial_policy_v2, write_phase10_reference  # noqa: E402
from models import (  # noqa: E402
    ACTION_COUNT,
    ACTIONS,
    CANDIDATE_SLOTS,
    FEATURE_DIM,
    MASKED_LOGIT,
    POLICY_ACTION_SET_VERSION,
    POLICY_FEATURE_VERSION,
    POLICY_GRU_HIDDEN,
    POLICY_MODEL_ID,
    PRIVILEGED_DIM,
    Phase10AsymmetricCritic,
    Phase10PolicyGRU,
    PrivilegedCriticV2Packed,
    SPATIAL_POLICY_V2_ACTION_SET_VERSION,
    SPATIAL_POLICY_V2_FEATURE_VERSION,
    SPATIAL_POLICY_V2_MODEL_ID,
    SpatialPolicyV2Packed,
    candidate_action_onehots,
    spatial_v2_preprocessing_hash,
)


# ---------------------------------------------------------------------------------------------
# Trajectory storage and masked categorical helpers


@dataclass
class EpisodeTrajectory:
    spec: EpisodeSpec
    features: np.ndarray       # float32 [T, 304] (v1) or [T, 8644] packed v2 observations
    mask: np.ndarray           # uint8 [T, 12]
    privileged: np.ndarray     # float32 [T, 8]
    teacher: np.ndarray        # int64 [T]
    actions: np.ndarray        # int64 [T]
    old_log_probs: np.ndarray  # float32 [T]
    rewards: np.ndarray        # float32 [T]
    dts: np.ndarray            # float32 [T]
    dones: np.ndarray          # bool [T]
    initial_reward: float
    success: bool
    metrics: dict[str, Any]
    student_actions: np.ndarray | None = None  # int64 [T], 'mix' rollouts only (DAgger)

    @property
    def guided_steps(self) -> int:
        if self.spec.source != 'guided':
            return 0
        # Three-zone training roll-ins stop on entering zone two or at the decision cap.
        return next((i for i in range(min(8, self.length)) if self.privileged[i, 6] >= 0.5),
                    min(8, self.length))

    @property
    def length(self) -> int:
        return int(self.actions.shape[0])

    @property
    def total_return(self) -> float:
        return float(self.initial_reward + self.rewards.sum())


@dataclass
class SequenceChunk:
    features: np.ndarray       # float32 [L, 304]
    mask: np.ndarray           # uint8 [L, 12]
    privileged: np.ndarray     # float32 [L, 8]
    actions: np.ndarray        # int64 [L]
    teacher: np.ndarray        # int64 [L]
    old_log_probs: np.ndarray  # float32 [L]
    old_values: np.ndarray
    advantages: np.ndarray     # float32 [L]
    returns: np.ndarray        # float32 [L]
    step_mask: np.ndarray      # float32 [L] (1 = real step, 0 = padding)
    h_actor_0: np.ndarray      # float32 [H]
    h_critic_0: np.ndarray     # float32 [H]
    h_anchor_0: np.ndarray     # float32 [H], from the frozen BC actor's own history


def masked_log_softmax_and_entropy(logits: torch.Tensor, mask: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    """Compute numerically stable masked log_probs and entropy over valid slots only."""
    valid = mask > 0.5
    safe_logits = logits.masked_fill(~valid, MASKED_LOGIT)
    # Subtract max over valid entries so masked-out entries never contribute mass.
    max_v = safe_logits.max(dim=-1, keepdim=True).values
    shifted = (safe_logits - max_v).masked_fill(~valid, MASKED_LOGIT)
    exp_v = torch.where(valid, torch.exp(shifted), torch.zeros_like(shifted))
    denom = exp_v.sum(dim=-1, keepdim=True).clamp(min=1e-12)
    probs = exp_v / denom
    log_z = torch.log(denom)
    log_probs = torch.where(valid, shifted - log_z, torch.full_like(shifted, MASKED_LOGIT))
    entropy = -(probs * torch.where(valid, log_probs, torch.zeros_like(log_probs))).sum(dim=-1)
    return log_probs, entropy


def sample_masked_action(
    logits: torch.Tensor,
    mask: torch.Tensor,
    gen: torch.Generator,
) -> tuple[torch.Tensor, torch.Tensor]:
    """Sample one legal action per batch item from masked logits; returns (action, log_prob)."""
    log_probs, _ = masked_log_softmax_and_entropy(logits, mask)
    valid = mask > 0.5
    probs = torch.where(valid, torch.exp(log_probs), torch.zeros_like(log_probs))
    probs = probs / probs.sum(dim=-1, keepdim=True).clamp(min=1e-12)
    actions = torch.multinomial(probs, num_samples=1, generator=gen).squeeze(-1)
    chosen_lp = log_probs.gather(-1, actions.unsqueeze(-1)).squeeze(-1)
    return actions, chosen_lp


def argmax_masked_action(logits: torch.Tensor, mask: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    """Deterministic masked argmax (first legal slot wins ties); returns (action, log_prob)."""
    log_probs, _ = masked_log_softmax_and_entropy(logits, mask)
    valid = mask > 0.5
    masked_logits = logits.masked_fill(~valid, -float('inf'))
    actions = masked_logits.argmax(dim=-1)
    chosen_lp = log_probs.gather(-1, actions.unsqueeze(-1)).squeeze(-1)
    return actions, chosen_lp


# ---------------------------------------------------------------------------------------------
# Parallel episode collection over long-lived Bun bridge pool


def collect_episodes(
    pool: BridgePool,
    specs: list[EpisodeSpec],
    actor: Phase10PolicyGRU,
    *,
    mode: str,  # 'sample' | 'argmax' | 'teacher' | 'mix'
    gen: torch.Generator,
    teacher_lookahead: bool = False,
    mix_prob: float = 0.0,
    mix_rng: random.Random | None = None,
) -> list[EpisodeTrajectory]:
    """Run all `specs` concurrently across the persistent Bun bridge pool.

    'mix' (DAgger) records the student's argmax and executes the tutor's action instead with
    probability `mix_prob` (drawn from `mix_rng`); the tutor label is always recorded.

    Preserves exact transition alignment with bridge.ts:
      reset -> frame_0 (features_0, mask_0, privileged_0, teacher_0)
      step(a_0) -> frame_1 (reward_0, dt_0, done_0, features_1, ...)
    """
    if mode not in ('sample', 'argmax', 'teacher', 'mix'):
        raise ValueError(f'unsupported rollout mode {mode!r}')
    if mode == 'mix' and (mix_rng is None or not 0.0 <= mix_prob <= 1.0):
        raise ValueError('mix rollouts need mix_rng and mix_prob in [0, 1]')
    obs_dim = int(getattr(actor, 'obs_dim', FEATURE_DIM))
    if not specs:
        return []

    # Small recurrent inference batches and seeded multinomial sampling stay on CPU.
    if next(actor.parameters()).is_cuda:
        actor = copy.deepcopy(actor).cpu()
    actor.eval()
    results: list[EpisodeTrajectory | None] = [None] * len(specs)
    pending_indices = list(range(len(specs)))

    @dataclass
    class _ActiveSlot:
        worker: BridgeWorker
        result_idx: int
        spec: EpisodeSpec
        hidden: torch.Tensor
        frame: BridgeFrame
        initial_reward: float
        features: list[np.ndarray]
        masks: list[np.ndarray]
        privileged: list[np.ndarray]
        teachers: list[int]
        actions: list[int]
        log_probs: list[float]
        rewards: list[float]
        dts: list[float]
        dones: list[bool]
        students: list[int]

    def _finish_slot(slot: _ActiveSlot, terminal: BridgeFrame) -> None:
        t_len = len(slot.actions)
        if t_len > 0:
            traj = EpisodeTrajectory(
                spec=slot.spec,
                features=np.stack(slot.features),
                mask=np.stack(slot.masks),
                privileged=np.stack(slot.privileged),
                teacher=np.asarray(slot.teachers, dtype=np.int64),
                actions=np.asarray(slot.actions, dtype=np.int64),
                old_log_probs=np.asarray(slot.log_probs, dtype=np.float32),
                rewards=np.asarray(slot.rewards, dtype=np.float32),
                dts=np.asarray(slot.dts, dtype=np.float32),
                dones=np.asarray(slot.dones, dtype=bool),
                initial_reward=slot.initial_reward,
                success=terminal.success,
                metrics=dict(terminal.metrics),
                student_actions=np.asarray(slot.students, dtype=np.int64) if mode == 'mix' else None,
            )
        else:
            traj = EpisodeTrajectory(
                spec=slot.spec,
                features=np.zeros((0, obs_dim), dtype=np.float32),
                mask=np.zeros((0, CANDIDATE_SLOTS), dtype=np.uint8),
                privileged=np.zeros((0, PRIVILEGED_DIM), dtype=np.float32),
                teacher=np.zeros((0,), dtype=np.int64),
                actions=np.zeros((0,), dtype=np.int64),
                old_log_probs=np.zeros((0,), dtype=np.float32),
                rewards=np.zeros((0,), dtype=np.float32),
                dts=np.zeros((0,), dtype=np.float32),
                dones=np.zeros((0,), dtype=bool),
                initial_reward=terminal.reward,
                success=terminal.success,
                metrics=dict(terminal.metrics),
            )
        results[slot.result_idx] = traj

    active: list[_ActiveSlot] = []
    idle_workers: list[BridgeWorker] = list(pool.workers)

    def _assign_idle() -> None:
        launched: list[tuple[BridgeWorker, int, EpisodeSpec]] = []
        while idle_workers and pending_indices:
            worker = idle_workers.pop(0)
            idx = pending_indices.pop(0)
            spec = specs[idx]
            worker.send_reset(
                seed=spec.seed,
                stage=spec.stage,
                split=spec.split,
                teacher=(mode in ('teacher', 'mix') and teacher_lookahead),
                tutor_budget=2 if mode == 'mix' else None,
            )
            launched.append((worker, idx, spec))
        for worker, idx, spec in launched:
            frame0 = worker.recv()
            slot = _ActiveSlot(
                worker=worker,
                result_idx=idx,
                spec=spec,
                hidden=actor.init_hidden(1),
                frame=frame0,
                initial_reward=frame0.reward,
                features=[],
                masks=[],
                privileged=[],
                teachers=[],
                actions=[],
                log_probs=[],
                rewards=[],
                dts=[],
                dones=[],
                students=[],
            )
            if frame0.done:
                _finish_slot(slot, frame0)
                idle_workers.append(worker)
            else:
                active.append(slot)

    _assign_idle()
    with torch.inference_mode():
        while active or pending_indices:
            if not active:
                _assign_idle()
                continue
            if mode == 'teacher':
                chosen_actions = [s.frame.teacher for s in active]
                for s, act in zip(active, chosen_actions):
                    if act < 0 or act >= CANDIDATE_SLOTS or int(s.frame.mask[act]) != 1:
                        raise RuntimeError(f'illegal teacher action {act} on {s.spec}')
                # BC replays full sequences from zero. It never consumes policy log probabilities.
                chosen_lps = [0.] * len(active)
            else:
                feat_batch = torch.from_numpy(np.stack([s.frame.obs for s in active]))
                mask_batch = torch.from_numpy(np.stack([s.frame.mask for s in active])).float()
                h_batch = torch.cat([s.hidden for s in active], dim=0)
                logits, next_h = actor.step(feat_batch, mask_batch, h_batch)
                if mode in ('argmax', 'mix'):
                    act_t, lp_t = argmax_masked_action(logits, mask_batch)
                else:
                    act_t, lp_t = sample_masked_action(logits, mask_batch, gen)
                chosen_actions = act_t.tolist()
                chosen_lps = lp_t.tolist()

            # Warm up the real map, breadcrumb trail and hidden state without teleportation.
            # Teacher transitions never enter PPO losses or advantage normalization.
            if mode == 'sample':
                for i, slot in enumerate(active):
                    if (slot.spec.source == 'guided' and len(slot.actions) < 8
                            and slot.frame.privileged[6] < 0.5):
                        chosen_actions[i] = slot.frame.teacher
                        chosen_lps[i] = 0.0

            student_actions = list(chosen_actions)
            if mode == 'mix':
                assert mix_rng is not None
                for i, slot in enumerate(active):
                    if mix_rng.random() < mix_prob:
                        chosen_actions[i] = slot.frame.teacher

            # Dispatch all step commands before waiting on stdout so workers simulate in parallel.
            for idx_s, (slot, act, lp) in enumerate(zip(active, chosen_actions, chosen_lps)):
                slot.students.append(int(student_actions[idx_s]))
                slot.features.append(slot.frame.obs)
                slot.masks.append(slot.frame.mask)
                slot.privileged.append(slot.frame.privileged)
                slot.teachers.append(slot.frame.teacher)
                slot.actions.append(int(act))
                slot.log_probs.append(float(lp))
                if mode != 'teacher':
                    slot.hidden = next_h[idx_s:idx_s + 1]
                slot.worker.send_step(int(act))

            still_active: list[_ActiveSlot] = []
            for slot in active:
                nxt = slot.worker.recv()
                slot.rewards.append(nxt.reward)
                slot.dts.append(nxt.dt)
                slot.dones.append(nxt.done)
                if nxt.done:
                    _finish_slot(slot, nxt)
                    idle_workers.append(slot.worker)
                else:
                    slot.frame = nxt
                    still_active.append(slot)
            active = still_active
            if idle_workers and pending_indices:
                _assign_idle()

    assert all(r is not None for r in results)
    return [r for r in results if r is not None]


# ---------------------------------------------------------------------------------------------
# Time-based discounting, GAE, and trajectory-boundary-safe BPTT chunking


def time_discount(dt: np.ndarray, tau_sec: float) -> np.ndarray:
    """Semi-MDP continuous-time discount gamma(dt) = exp(-max(dt, 0) / tau_sec)."""
    return np.exp(-np.maximum(dt, 0.0) / max(tau_sec, 1e-6)).astype(np.float32)


def build_ppo_chunks(
    episodes: list[EpisodeTrajectory],
    actor: Phase10PolicyGRU,
    critic: Phase10AsymmetricCritic,
    *,
    tau_sec: float,
    gae_lambda: float,
    seq_len: int,
    bc_anchor: Phase10PolicyGRU | None = None,
) -> tuple[list[SequenceChunk], int]:
    """Compute time-discounted GAE per episode and slice into boundary-safe BPTT chunks."""
    if next(actor.parameters()).is_cuda:
        actor = copy.deepcopy(actor).cpu()
        critic = copy.deepcopy(critic).cpu()
        if bc_anchor is not None:
            bc_anchor = copy.deepcopy(bc_anchor).cpu()
    actor.eval()
    critic.eval()
    chunks: list[SequenceChunk] = []
    total_steps = 0

    with torch.inference_mode():
        for ep in episodes:
            T = ep.length
            if T == 0:
                continue
            total_steps += T
            feat_t = torch.from_numpy(ep.features).unsqueeze(0)        # [1, T, 304]
            mask_t = torch.from_numpy(ep.mask.astype(np.float32)).unsqueeze(0)  # [1, T, 12]
            priv_t = torch.from_numpy(ep.privileged).unsqueeze(0)      # [1, T, 8]

            # Record hidden state BEFORE each step t so every BPTT chunk starts from its exact state.
            h_actor = actor.init_hidden(1)
            h_critic = critic.init_hidden(1)
            actor_h_hist = np.zeros((T, POLICY_GRU_HIDDEN), dtype=np.float32)
            critic_h_hist = np.zeros((T, POLICY_GRU_HIDDEN), dtype=np.float32)
            anchor_h_hist = np.zeros_like(actor_h_hist)
            h_anchor = bc_anchor.init_hidden(1) if bc_anchor is not None else None
            values = np.zeros((T,), dtype=np.float32)
            for t in range(T):
                actor_h_hist[t] = h_actor.squeeze(0).numpy()
                critic_h_hist[t] = h_critic.squeeze(0).numpy()
                if bc_anchor is not None and h_anchor is not None:
                    anchor_h_hist[t] = h_anchor.squeeze(0).numpy()
                    _, h_anchor = bc_anchor.step(feat_t[:, t], mask_t[:, t], h_anchor)
                _, h_actor = actor.step(feat_t[:, t], mask_t[:, t], h_actor)
                val_t, h_critic = critic.step(feat_t[:, t], mask_t[:, t], priv_t[:, t], h_critic)
                values[t] = float(val_t.item())

            gammas = time_discount(ep.dts, tau_sec)
            advantages = np.zeros((T,), dtype=np.float32)
            discounts = gammas * ~ep.dones
            deltas = ep.rewards - values
            deltas[:-1] += discounts[:-1] * values[1:]
            # The reverse scan is recurrent. Durations already enter each transition's gamma.
            carry = np.float32(0)
            for t in reversed(range(T)):
                carry = deltas[t] + discounts[t] * gae_lambda * carry
                advantages[t] = carry
            returns = advantages + values

            # Slice strictly within this episode (never crossing trajectory boundaries).
            # Start after the teacher prefix with its reconstructed hidden state detached.
            for start in range(ep.guided_steps, T, seq_len):
                end = min(start + seq_len, T)
                n = end - start
                f_buf = np.zeros((seq_len, ep.features.shape[1]), dtype=np.float32)
                m_buf = np.zeros((seq_len, CANDIDATE_SLOTS), dtype=np.uint8)
                p_buf = np.zeros((seq_len, PRIVILEGED_DIM), dtype=np.float32)
                a_buf = np.zeros((seq_len,), dtype=np.int64)
                tch_buf = np.zeros((seq_len,), dtype=np.int64)
                lp_buf = np.zeros((seq_len,), dtype=np.float32)
                adv_buf = np.zeros((seq_len,), dtype=np.float32)
                ret_buf = np.zeros((seq_len,), dtype=np.float32)
                sm_buf = np.zeros((seq_len,), dtype=np.float32)

                f_buf[:n] = ep.features[start:end]
                m_buf[:n] = ep.mask[start:end]
                p_buf[:n] = ep.privileged[start:end]
                a_buf[:n] = ep.actions[start:end]
                tch_buf[:n] = ep.teacher[start:end]
                lp_buf[:n] = ep.old_log_probs[start:end]
                adv_buf[:n] = advantages[start:end]
                ret_buf[:n] = returns[start:end]
                sm_buf[:n] = 1.0
                # Ensure padded steps have one dummy valid bit so masked_log_softmax stays finite;
                # step_mask == 0 excludes them from every loss and keeps GRU hidden frozen.
                if n < seq_len:
                    m_buf[n:, 0] = 1

                chunks.append(SequenceChunk(
                    features=f_buf,
                    mask=m_buf,
                    privileged=p_buf,
                    actions=a_buf,
                    teacher=tch_buf,
                    old_log_probs=lp_buf,
                    old_values=np.pad(values[start:end], (0, seq_len - n)),
                    advantages=adv_buf,
                    returns=ret_buf,
                    step_mask=sm_buf,
                    h_actor_0=actor_h_hist[start].copy(),
                    h_critic_0=critic_h_hist[start].copy(),
                    h_anchor_0=anchor_h_hist[start].copy(),
                ))

    return chunks, total_steps


def _stack_chunks(chunks: list[SequenceChunk], indices: list[int]) -> dict[str, torch.Tensor]:
    batch = [chunks[i] for i in indices]
    return {
        'features': torch.from_numpy(np.stack([c.features for c in batch], axis=0)),
        'mask': torch.from_numpy(np.stack([c.mask for c in batch], axis=0).astype(np.float32)),
        'privileged': torch.from_numpy(np.stack([c.privileged for c in batch], axis=0)),
        'actions': torch.from_numpy(np.stack([c.actions for c in batch], axis=0)),
        'teacher': torch.from_numpy(np.stack([c.teacher for c in batch], axis=0)),
        'old_log_probs': torch.from_numpy(np.stack([c.old_log_probs for c in batch], axis=0)),
        'old_values': torch.from_numpy(np.stack([c.old_values for c in batch])),
        'advantages': torch.from_numpy(np.stack([c.advantages for c in batch], axis=0)),
        'returns': torch.from_numpy(np.stack([c.returns for c in batch], axis=0)),
        'step_mask': torch.from_numpy(np.stack([c.step_mask for c in batch], axis=0)),
        'h_actor_0': torch.from_numpy(np.stack([c.h_actor_0 for c in batch], axis=0)),
        'h_critic_0': torch.from_numpy(np.stack([c.h_critic_0 for c in batch], axis=0)),
        'h_anchor_0': torch.from_numpy(np.stack([c.h_anchor_0 for c in batch], axis=0)),
    }


# ---------------------------------------------------------------------------------------------
# Behavior cloning warm start and Recurrent PPO updates


def run_behavior_cloning(
    args: argparse.Namespace,
    actor: Phase10PolicyGRU,
    critic: Phase10AsymmetricCritic,
    actor_opt: torch.optim.Optimizer,
    critic_opt: torch.optim.Optimizer,
    episodes: list[EpisodeTrajectory],
    gen: torch.Generator,
) -> dict[str, Any]:
    """Fit recurrent actor to privileged teacher actions and pretrain asymmetric critic on returns.

    Unrolls full episodes from zero hidden state (padded per minibatch with step_mask) so BPTT
    during BC never introduces chunk-boundary hidden-state mismatch.
    """
    device = next(actor.parameters()).device
    non_empty = [ep for ep in episodes if ep.length > 0]
    total_steps = sum(ep.length for ep in non_empty)
    if not non_empty:
        return {'episodes': len(episodes), 'steps': 0, 'accuracy': 0.0, 'crossEntropy': 0.0, 'criticMse': 0.0}

    mc_returns: list[np.ndarray] = []
    for ep in non_empty:
        gammas = time_discount(ep.dts, args.discount_tau)
        ret = np.zeros((ep.length,), dtype=np.float32)
        g = 0.0
        for t in reversed(range(ep.length)):
            g = float(ep.rewards[t]) + float(gammas[t]) * (0.0 if ep.dones[t] else g)
            ret[t] = g
        mc_returns.append(ret)

    for group in actor_opt.param_groups:
        group['lr'] = args.bc_lr
    for group in critic_opt.param_groups:
        group['lr'] = args.critic_lr

    actor.train()
    critic.train()
    last_ce = 0.0
    last_mse = 0.0
    ep_batch = max(1, min(args.minibatch_chunks, len(non_empty)))
    for _ in range(args.bc_epochs):
        order = torch.randperm(len(non_empty), generator=gen).tolist()
        for start in range(0, len(order), ep_batch):
            sel = order[start:start + ep_batch]
            b = len(sel)
            max_t = max(non_empty[i].length for i in sel)
            f_buf = np.zeros((b, max_t, non_empty[0].features.shape[1]), dtype=np.float32)
            m_buf = np.zeros((b, max_t, CANDIDATE_SLOTS), dtype=np.float32)
            p_buf = np.zeros((b, max_t, PRIVILEGED_DIM), dtype=np.float32)
            a_buf = np.zeros((b, max_t), dtype=np.int64)
            r_buf = np.zeros((b, max_t), dtype=np.float32)
            sm_buf = np.zeros((b, max_t), dtype=np.float32)
            for row, ep_idx in enumerate(sel):
                ep = non_empty[ep_idx]
                t_len = ep.length
                f_buf[row, :t_len] = ep.features
                m_buf[row, :t_len] = ep.mask.astype(np.float32)
                p_buf[row, :t_len] = ep.privileged
                a_buf[row, :t_len] = ep.actions
                r_buf[row, :t_len] = mc_returns[ep_idx]
                sm_buf[row, :t_len] = 1.0
                if t_len < max_t:
                    m_buf[row, t_len:, 0] = 1.0

            f_t = torch.from_numpy(f_buf).to(device)
            m_t = torch.from_numpy(m_buf).to(device)
            p_t = torch.from_numpy(p_buf).to(device)
            a_t = torch.from_numpy(a_buf).to(device)
            r_t = torch.from_numpy(r_buf).to(device)
            sm_t = torch.from_numpy(sm_buf).to(device)
            denom = sm_t.sum().clamp(min=1.0)

            logits, _ = actor.forward_sequence(f_t, m_t, None, sm_t)
            log_probs, _ = masked_log_softmax_and_entropy(logits, m_t)
            nll = -log_probs.gather(-1, a_t.unsqueeze(-1)).squeeze(-1)
            choices = sm_t * (m_t.sum(-1) > 1)
            ce_loss = (nll * choices).sum() / choices.sum().clamp(min=1.0)

            actor_opt.zero_grad(set_to_none=True)
            ce_loss.backward()
            nn.utils.clip_grad_norm_(actor.parameters(), args.max_grad_norm)
            if choices.any():
                actor_opt.step()

            values, _ = critic.forward_sequence(f_t, m_t, p_t, None, sm_t)
            v_loss = (((values - r_t) ** 2) * sm_t).sum() / denom
            critic_opt.zero_grad(set_to_none=True)
            v_loss.backward()
            nn.utils.clip_grad_norm_(critic.parameters(), args.max_grad_norm)
            critic_opt.step()

            last_ce = float(ce_loss.item())
            last_mse = float(v_loss.item())

    for group in actor_opt.param_groups:
        group['lr'] = args.lr

    # Evaluate exact full-episode BC accuracy from h=0 across all teacher trajectories.
    actor.eval()
    correct = 0
    total = 0
    ce_sum = 0.0
    action_type_hist = np.zeros(ACTION_COUNT, dtype=np.int64)
    with torch.inference_mode():
        for ep in non_empty:
            f_t = torch.from_numpy(ep.features).unsqueeze(0).to(device)
            m_t = torch.from_numpy(ep.mask.astype(np.float32)).unsqueeze(0).to(device)
            a_t = torch.from_numpy(ep.actions).unsqueeze(0).to(device)
            logits, _ = actor.forward_sequence(f_t, m_t)
            lp, _ = masked_log_softmax_and_entropy(logits, m_t)
            pred, _ = argmax_masked_action(logits.squeeze(0), m_t.squeeze(0))
            choices = m_t.squeeze(0).sum(-1) > 1
            correct += int(((pred == a_t.squeeze(0)) & choices).sum().item())
            ce_sum += float((-lp.gather(-1, a_t.unsqueeze(-1)).squeeze(-1)).sum().item())
            total += int(choices.sum())
            for t_idx, slot in enumerate(ep.actions.tolist()):
                if not choices[t_idx]:
                    continue
                one_hot = candidate_action_onehots(ep.features[t_idx])[slot]
                if one_hot.max() > 0.5:
                    action_type_hist[int(np.argmax(one_hot))] += 1

    return {
        'episodes': len(episodes),
        'steps': total_steps,
        'choiceSteps': total,
        'accuracy': correct / max(1, total),
        'crossEntropy': ce_sum / max(1, total),
        'lastBatchCe': last_ce,
        'criticMse': last_mse,
        'teacherActionTypeHistogram': {name: int(c) for name, c in zip(ACTIONS, action_type_hist)},
    }


def ppo_update(
    args: argparse.Namespace,
    actor: Phase10PolicyGRU,
    critic: Phase10AsymmetricCritic,
    actor_opt: torch.optim.Optimizer,
    critic_opt: torch.optim.Optimizer,
    chunks: list[SequenceChunk],
    gen: torch.Generator,
    bc_anchor_actor: Phase10PolicyGRU | None = None,
) -> dict[str, float]:
    """Run clipped recurrent PPO updates over trajectory-boundary-safe BPTT chunks."""
    if not chunks:
        return {}
    # Keep forced actions in GAE and critic fitting, never in actor statistics.
    all_adv = np.concatenate([c.advantages[(c.step_mask > 0.5) & (c.mask.sum(-1) > 1)] for c in chunks])
    adv_mean = float(all_adv.mean()) if len(all_adv) > 0 else 0.0
    adv_std = float(all_adv.std()) if len(all_adv) > 1 else 1.0
    if adv_std < 1e-8:
        adv_std = 1.0
    for c in chunks:
        c.advantages = np.where(c.step_mask > 0.5, (c.advantages - adv_mean) / adv_std, 0.0).astype(np.float32)

    actor.train()
    critic.train()
    stats = {
        'policyLoss': 0.0,
        'valueLoss': 0.0,
        'entropy': 0.0,
        'approxKl': 0.0,
        'clipFraction': 0.0,
        'bcKl': 0.0,
    }
    explained: list[float] = []
    updates = 0
    kl_stopped = False

    device = next(actor.parameters()).device
    for _epoch in range(args.ppo_epochs):
        if kl_stopped:
            break
        order = torch.randperm(len(chunks), generator=gen).tolist()
        for start in range(0, len(order), args.minibatch_chunks):
            mb = _stack_chunks(chunks, order[start:start + args.minibatch_chunks])
            mb = {k: v.to(device) for k, v in mb.items()}
            sm = mb['step_mask']
            choices = sm * (mb['mask'].sum(-1) > 1)
            denom = choices.sum().clamp(min=1.0)

            logits, _ = actor.forward_sequence(mb['features'], mb['mask'], mb['h_actor_0'], sm)
            log_probs, entropy = masked_log_softmax_and_entropy(logits, mb['mask'])
            new_lp = log_probs.gather(-1, mb['actions'].unsqueeze(-1)).squeeze(-1)
            log_ratio = (new_lp - mb['old_log_probs']) * choices
            ratio = torch.exp(torch.clamp(log_ratio, -20.0, 20.0))

            approx_kl = (((ratio.detach() - 1 - log_ratio.detach()) * choices).sum() / denom).item()
            if args.target_kl > 0.0 and approx_kl > 1.5 * args.target_kl:
                kl_stopped = True
                break
            adv = mb['advantages']
            surr1 = ratio * adv
            surr2 = torch.clamp(ratio, 1.0 - args.clip, 1.0 + args.clip) * adv
            policy_loss = -(torch.minimum(surr1, surr2) * choices).sum() / denom
            mean_entropy = (entropy * choices).sum() / denom

            bc_kl_loss = sm.new_zeros(())
            if bc_anchor_actor is not None and args.bc_kl_coef > 0.0:
                with torch.no_grad():
                    ref_logits, _ = bc_anchor_actor.forward_sequence(mb['features'], mb['mask'], mb['h_anchor_0'], sm)
                    ref_lp, _ = masked_log_softmax_and_entropy(ref_logits, mb['mask'])
                valid = mb['mask'] > 0.5
                cur_p = torch.where(valid, torch.exp(log_probs), torch.zeros_like(log_probs))
                kl_per_step = (cur_p * torch.where(valid, log_probs - ref_lp, torch.zeros_like(log_probs))).sum(dim=-1)
                bc_kl_loss = (kl_per_step * choices).sum() / denom

            total_actor_loss = policy_loss - args.entropy_coef * mean_entropy + args.bc_kl_coef * bc_kl_loss
            actor_opt.zero_grad(set_to_none=True)
            total_actor_loss.backward()
            nn.utils.clip_grad_norm_(actor.parameters(), args.max_grad_norm)
            if choices.any():
                actor_opt.step()

            values, _ = critic.forward_sequence(mb['features'], mb['mask'], mb['privileged'], mb['h_critic_0'], sm)
            errors = (values - mb['returns']).square()
            if args.value_clip > 0:
                old = mb['old_values']
                clipped = old + (values - old).clamp(-args.value_clip, args.value_clip)
                errors = torch.maximum(errors, (clipped - mb['returns']).square())
            value_loss = 0.5 * (errors * sm).sum() / sm.sum()
            critic_opt.zero_grad(set_to_none=True)
            value_loss.backward()
            nn.utils.clip_grad_norm_(critic.parameters(), args.max_grad_norm)
            critic_opt.step()

            with torch.no_grad():
                clip_frac = ((((ratio - 1.0).abs() > args.clip).float() * choices).sum() / denom).item()
                stats['policyLoss'] += float(policy_loss.item())
                stats['valueLoss'] += float(value_loss.item())
                stats['entropy'] += float(mean_entropy.item())
                stats['approxKl'] += float(approx_kl)
                stats['clipFraction'] += float(clip_frac)
                stats['bcKl'] += float(bc_kl_loss.item())
                valid_steps = sm > 0.5
                targets = mb['returns'][valid_steps]
                variance = targets.var(unbiased=False).item()
                if variance > 1e-8:
                    residual = targets - values[valid_steps]
                    explained.append(1.0 - residual.var(unbiased=False).item() / variance)
            updates += 1

    out = {k: v / max(1, updates) for k, v in stats.items()}
    out['updates'] = float(updates)
    out['advantageMean'] = adv_mean
    out['advantageStd'] = adv_std
    if explained:
        out['explainedVariance'] = sum(explained) / len(explained)
    out['klStopped'] = 1.0 if kl_stopped else 0.0
    return out


# ---------------------------------------------------------------------------------------------
# Summary metrics and CLI


def summarize_episodes(episodes: list[EpisodeTrajectory]) -> dict[str, Any]:
    if not episodes:
        return {'episodes': 0}
    action_type_hist = np.zeros(ACTION_COUNT, dtype=np.int64)
    available_hist = np.zeros(ACTION_COUNT, dtype=np.int64)
    for ep in episodes:
        guided = ep.guided_steps
        for t_idx, slot in enumerate(ep.actions.tolist()):
            if t_idx < guided or ep.mask[t_idx].sum() < 2:
                continue
            onehots = candidate_action_onehots(ep.features[t_idx])
            available_hist += np.any(onehots[ep.mask[t_idx] > 0] > 0.5, axis=0)
            one_hot = onehots[slot]
            if one_hot.max() > 0.5:
                action_type_hist[int(np.argmax(one_hot))] += 1

    def _mean_metric(key: str, default: float = 0.0) -> float:
        return float(np.mean([float(e.metrics.get(key, default)) for e in episodes]))

    by_stage: dict[str, dict[str, float]] = {}
    for stage in sorted({e.spec.stage for e in episodes}):
        sub = [e for e in episodes if e.spec.stage == stage]
        by_stage[str(stage)] = {
            'episodes': float(len(sub)),
            'allZonesRate': float(np.mean([e.metrics['zoneFraction'] == 1 for e in sub])),
            'usefulZonesAndHomeRate': float(np.mean([e.metrics.get('usefulZonesAndHome', 0) for e in sub])),
            'zonesAndHomeRate': float(np.mean([e.metrics['zonesAndHome'] for e in sub])),
            'successRate': float(np.mean([float(e.success) for e in sub])),
            'meanReturn': float(np.mean([e.total_return for e in sub])),
            'meanCoverage': float(np.mean([float(e.metrics.get('coverage', 0.0)) for e in sub])),
            'actualHomeRate': float(np.mean([float(e.metrics.get('actualHome', 0.0)) for e in sub])),
        }

    return {
        'episodes': len(episodes),
        'meanReturn': float(np.mean([e.total_return for e in episodes])),
        'successRate': float(np.mean([float(e.success) for e in episodes])),
        'guidedSteps': sum(e.guided_steps for e in episodes),
        'choiceSteps': sum(int((e.mask[e.guided_steps:].sum(-1) > 1).sum()) for e in episodes),
        'forcedReserveRate': _mean_metric('forcedReserve'),
        'forcedNoOptionsRate': _mean_metric('forcedNoOptions'),
        'falseHomeRate': _mean_metric('falseHome'),
        'departedHomeRate': _mean_metric('departedHome'),
        'meanStalls': _mean_metric('stalls'),
        'meanDecisions': float(np.mean([e.length for e in episodes])),
        'meanCoverage': _mean_metric('coverage'),
        'meanPrecision': _mean_metric('precision'),
        'meanAte': _mean_metric('ate'),
        'meanContacts': _mean_metric('contacts'),
        'actualHomeRate': _mean_metric('actualHome'),
        'returnedRate': _mean_metric('returned'),
        'actionTypeHistogram': {name: int(c) for name, c in zip(ACTIONS, action_type_hist)},
        'availableActionTypeHistogram': {name: int(c) for name, c in zip(ACTIONS, available_hist)},
        'byStage': by_stage,
    }


def git_revision() -> str | None:
    try:
        return subprocess.run(
            ['git', 'rev-parse', 'HEAD'], cwd=REPO_ROOT, capture_output=True, text=True, check=True
        ).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--run-name', required=True)
    p.add_argument('--policy-version', type=int, choices=(1, 2), default=1,
                   help='1 = 304-feature GRU; 2 = Spatial Policy v2 on packed bridge observations')
    p.add_argument('--runs-dir', default=None,
                   help='default tools/ml/runs/phase10/policy (v1) or tools/ml/runs/phase10-v2/policy (v2)')
    p.add_argument('--export-dir', default=None,
                   help='default tools/ml/artifacts/phase10-policy (v1) or tools/ml/artifacts/phase10-spatial-policy-v2 (v2)')
    p.add_argument('--model-version', default='2.0.0')
    p.add_argument('--no-graph', action='store_true', help='v2 only: S1 ablation that zeroes zone-graph inputs')
    p.add_argument('--patch-orientation', choices=('robot', 'world'), default='robot',
                   help='v2 only: local patch frame built by the bridge')
    p.add_argument('--no-export', action='store_true')
    p.add_argument('--resume', action='store_true')

    # Rollout workers and seeding
    p.add_argument('--device', choices=('cpu', 'cuda'), default='cpu')
    p.add_argument('--dagger-lookahead', action='store_true')
    p.add_argument('--dagger-buffer-mib', type=int, default=256)
    p.add_argument('--value-clip', type=float, default=0., help='optional critic clip in reward units')
    p.add_argument('--final-lr-ratio', type=float, default=1.)
    p.add_argument('--final-entropy-ratio', type=float, default=1.)
    p.add_argument('--workers', type=int, default=4)
    p.add_argument('--bun', default=shutil.which('bun') or 'bun')
    p.add_argument('--bridge-timeout', type=float, default=300.0)
    p.add_argument('--seed', type=int, default=1)
    p.add_argument('--threads', type=int, default=2, help='PyTorch CPU threads (reserve other cores for Bun workers)')

    # Behavior cloning warm start
    p.add_argument('--bc-episodes', type=int, default=40, help='teacher episodes before PPO (0 disables BC)')
    p.add_argument('--bc-epochs', type=int, default=12)
    p.add_argument('--bc-lr', type=float, default=1e-3)
    p.add_argument('--bc-max-stage', type=int, default=NUM_STAGES, help='highest curriculum stage sampled during BC')
    p.add_argument('--no-bc-lookahead', dest='bc_lookahead', action='store_false',
                   help='use fast heuristic teacher instead of counterfactual lookahead during BC')
    p.add_argument('--bc-kl-coef', type=float, default=0.01, help='KL penalty toward BC actor during PPO (0 disables)')

    # Sequence-preserving DAgger between BC and PPO (warm-started from the BC actor)
    p.add_argument('--dagger-rounds', type=int, default=0, help='DAgger rounds after BC (0 disables)')
    p.add_argument('--dagger-schedule', default='0.5,0.25,0.1,0.0', help='tutor execution probability per round')
    p.add_argument('--dagger-episodes-per-round', type=int, default=24)
    p.add_argument('--dagger-epochs', type=int, default=6, help='imitation epochs per DAgger round')
    p.add_argument('--dagger-lr', type=float, default=5e-4)
    p.add_argument('--dagger-val-episodes-per-stage', type=int, default=2,
                   help='autonomous-only validation episodes per stage after each round')

    # Recurrent PPO + time-based GAE
    p.add_argument('--iterations', type=int, default=200)
    p.add_argument('--episodes-per-iter', type=int, default=24)
    p.add_argument('--discount-tau', type=float, default=150.0, help='time-discount constant tau in seconds: gamma=exp(-dt/tau)')
    p.add_argument('--gae-lambda', type=float, default=0.95)
    p.add_argument('--seq-len', type=int, default=32, help='BPTT chunk length (never crosses episode boundaries)')
    p.add_argument('--minibatch-chunks', type=int, default=16)
    p.add_argument('--ppo-epochs', type=int, default=4)
    p.add_argument('--clip', type=float, default=0.2)
    p.add_argument('--entropy-coef', type=float, default=0.01)
    p.add_argument('--target-kl', type=float, default=0.03, help='early-stop PPO epochs above 1.5*target_kl (0 disables)')
    p.add_argument('--lr', type=float, default=3e-4)
    p.add_argument('--critic-lr', type=float, default=1e-3)
    p.add_argument('--max-grad-norm', type=float, default=0.5)

    # Ten-stage curriculum + held-out validation
    p.add_argument('--start-stage', type=int, default=1)
    p.add_argument('--max-stage', type=int, default=NUM_STAGES)
    p.add_argument('--earlier-ratio', type=float, default=0.25)
    p.add_argument('--hard-ratio', type=float, default=0.15)
    p.add_argument('--hard-pool-capacity', type=int, default=256)
    p.add_argument('--val-every', type=int, default=5)
    p.add_argument('--val-patience', type=int, default=0,
                   help='stop after this many held-out checks with no new best or stage advance (0 disables)')
    p.add_argument('--stage-val-episodes', type=int, default=12, help='held-out val episodes for stage advancement')
    p.add_argument('--full-val-episodes-per-stage', type=int, default=4, help='held-out val episodes per stage for best.pt')
    args = p.parse_args(argv)
    v2 = args.policy_version == 2
    if args.runs_dir is None:
        args.runs_dir = str(REPO_ROOT / ('tools/ml/runs/phase10-v2/policy' if v2 else 'tools/ml/runs/phase10/policy'))
    if args.export_dir is None:
        args.export_dir = str(REPO_ROOT / ('tools/ml/artifacts/phase10-spatial-policy-v2' if v2 else 'tools/ml/artifacts/phase10-policy'))
    if not v2 and (args.no_graph or args.patch_orientation != 'robot'):
        raise SystemExit('--no-graph and --patch-orientation apply to --policy-version 2 only')
    if not (0 < args.final_lr_ratio <= 1 and 0 <= args.final_entropy_ratio <= 1 and args.value_clip >= 0):
        raise SystemExit('Invalid schedule or value clip')
    if args.dagger_rounds < 0:
        raise SystemExit('--dagger-rounds must be >= 0')
    return args


def build_models(args: argparse.Namespace) -> tuple[nn.Module, nn.Module]:
    """Fresh (actor, critic) for the selected policy version; both expose the v1 trainer interface."""
    if args.policy_version == 2:
        return SpatialPolicyV2Packed(use_graph=not args.no_graph), PrivilegedCriticV2Packed()
    return Phase10PolicyGRU(), Phase10AsymmetricCritic()


def train(args: argparse.Namespace) -> None:
    geometry = os.getenv('BB8_PHASE10_MAP')
    map_hash = None
    if geometry:
        folder = Path(geometry).resolve()
        os.environ['BB8_PHASE10_MAP'] = str(folder)
        map_hash = hashlib.sha256((folder / 'weights.bin').read_bytes()).hexdigest()
        if json.loads((folder / 'manifest.json').read_text())['weights']['sha256'] != map_hash:
            raise ValueError('Map v2 weights do not match the manifest')
    v2 = args.policy_version == 2
    if v2:
        contract = {'mapV2Sha256': map_hash, 'rewardVersion': 3, 'bridgeVersion': 2, 'trainerVersion': 5,
                    'policyVersion': 2, 'featureVersion': SPATIAL_POLICY_V2_FEATURE_VERSION,
                    'actionSetVersion': SPATIAL_POLICY_V2_ACTION_SET_VERSION,
                    'preprocessingHash': spatial_v2_preprocessing_hash(),
                    'patchOrientation': args.patch_orientation, 'useGraph': not args.no_graph}
    else:
        contract = {'mapV2Sha256': map_hash, 'rewardVersion': 3, 'bridgeVersion': 1, 'trainerVersion': 5,
                    'featureVersion': POLICY_FEATURE_VERSION, 'actionSetVersion': POLICY_ACTION_SET_VERSION}
    contract['optimization'] = {k: vars(args)[k] for k in (
        'seed', 'workers', 'discount_tau', 'gae_lambda', 'value_clip', 'final_lr_ratio', 'final_entropy_ratio',
        'lr', 'critic_lr', 'entropy_coef', 'dagger_lookahead', 'dagger_schedule', 'dagger_buffer_mib',
        'stage_val_episodes', 'full_val_episodes_per_stage')}
    if args.val_every > 0 and min(args.stage_val_episodes, args.full_val_episodes_per_stage) < 1:
        raise ValueError('Validation requires at least one episode per stage')
    if args.val_patience < 0 or (args.val_patience and args.val_every <= 0):
        raise ValueError('--val-patience requires a positive --val-every')
    started = time.perf_counter()
    torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    gen = torch.Generator().manual_seed(args.seed)

    run_dir = Path(args.runs_dir) / args.run_name
    run_dir.mkdir(parents=True, exist_ok=True)
    log_path = run_dir / 'log.jsonl'

    device = training_device(args.device)
    actor, critic = build_models(args)
    actor.to(device)
    critic.to(device)
    bc_anchor: nn.Module | None = None
    actor_opt = torch.optim.AdamW(actor.parameters(), lr=args.lr, weight_decay=1e-4)
    critic_opt = torch.optim.AdamW(critic.parameters(), lr=args.critic_lr, weight_decay=1e-4)

    curriculum = CurriculumManager(
        start_stage=args.start_stage,
        max_stage=args.max_stage,
        earlier_ratio=args.earlier_ratio,
        hard_ratio=args.hard_ratio,
        hard_pool_capacity=args.hard_pool_capacity,
        seed=args.seed,
    )

    start_iter = 1
    best: dict[str, Any] = {'score': None, 'iteration': None, 'val': None}
    bc_summary: dict[str, Any] | None = None
    stale_checks = 0
    stop_reason = 'iteration_limit'
    wall_before = 0.0

    last_ckpt = run_dir / 'last.pt'
    # Resume order: PPO last.pt, else the finished DAgger phase, else the finished BC phase.
    phase_ckpt: Path | None = None
    if args.resume and not last_ckpt.exists():
        phase_ckpt = next((run_dir / n for n in ('dagger.pt', 'bc.pt') if (run_dir / n).exists()), None)
        if phase_ckpt is None:
            raise FileNotFoundError(f'No checkpoint to resume: {last_ckpt}')
    if not args.resume and (last_ckpt.exists() or (run_dir / 'bc.pt').exists()):
        raise FileExistsError(f'Use --resume or a new run name: {run_dir}')
    dagger_summary: dict[str, Any] | None = None
    if phase_ckpt is not None:
        state = torch.load(phase_ckpt, map_location='cpu', weights_only=False)
        if state.get('contract') != contract:
            raise ValueError('Resume requires the original geometry weights and rollout contract')
        actor.load_state_dict(state['actor'])
        critic.load_state_dict(state['critic'])
        bc_summary = state.get('bc')
        dagger_summary = state.get('dagger')
        gen.set_state(state['generator'])
        actor_opt.load_state_dict(state['actorOpt'])
        critic_opt.load_state_dict(state['criticOpt'])
        print(f'resumed {args.run_name} after {phase_ckpt.name}', flush=True)
    elif args.resume:
        state = torch.load(last_ckpt, map_location='cpu', weights_only=False)
        if state.get('contract') != contract:
            raise ValueError('Resume requires the original geometry weights and rollout contract')
        gen.set_state(state['generator'])
        actor.load_state_dict(state['actor'])
        critic.load_state_dict(state['critic'])
        actor_opt.load_state_dict(state['actorOpt'])
        critic_opt.load_state_dict(state['criticOpt'])
        curriculum.load_state_dict(state['curriculum'])
        start_iter = int(state['iteration']) + 1
        best = state['best']
        bc_summary = state.get('bc')
        stale_checks = int(state.get('staleChecks', 0))
        wall_before = float(state.get('wallSeconds', 0.0))
        dagger_summary = state.get('dagger')
        anchor_file = next((run_dir / n for n in ('dagger.pt', 'bc.pt') if (run_dir / n).exists()), None)
        if anchor_file is not None and args.bc_kl_coef > 0.0:
            bc_anchor, _ = build_models(args)
            bc_anchor.to(device)
            bc_anchor.load_state_dict(torch.load(anchor_file, map_location='cpu', weights_only=False)['actor'])
            bc_anchor.eval()
        print(f'resumed {args.run_name} at iteration {start_iter} (stage {curriculum.stage})', flush=True)
    else:
        config_info = {
            'args': vars(args), 'contract': contract, 'effectiveDevice': str(device),
            'gitRevision': git_revision(),
            'policyArchitecture': actor.architecture,
            'featureVersion': contract['featureVersion'],
            'actionSetVersion': contract['actionSetVersion'],
            'actorParameters': sum(p.numel() for p in actor.parameters()),
            'criticParameters': sum(p.numel() for p in critic.parameters()),
            'torchVersion': torch.__version__,
            'pythonVersion': platform.python_version(),
        }
        (run_dir / 'config.json').write_text(json.dumps(config_info, indent=2) + '\n')

    iteration = start_iter - 1
    if args.val_patience and stale_checks >= args.val_patience:
        stop_reason = 'validation_plateau'
        start_iter = args.iterations + 1
    with BridgePool(args.workers, bun_bin=args.bun, repo_root=REPO_ROOT, timeout_sec=args.bridge_timeout,
                    obs_version=args.policy_version,
                    orientation=args.patch_orientation if v2 else None) as pool:
        # Phase 1: Behavior Cloning warm start
        if start_iter == 1 and phase_ckpt is None and args.bc_episodes > 0:
            t_bc = time.perf_counter()
            bc_specs: list[EpisodeSpec] = []
            max_bc_stage = max(1, min(args.bc_max_stage, args.max_stage))
            for i in range(args.bc_episodes):
                st = (i % max_bc_stage) + 1
                bc_specs.append(EpisodeSpec(seed=500_000 + i, stage=st, split='train', source='bc'))
            bc_eps = collect_episodes(pool, bc_specs, actor, mode='teacher', gen=gen, teacher_lookahead=args.bc_lookahead)
            bc_fit = run_behavior_cloning(args, actor, critic, actor_opt, critic_opt, bc_eps, gen)
            bc_summary = {**bc_fit, 'rollout': summarize_episodes(bc_eps), 'wallSeconds': round(time.perf_counter() - t_bc, 2)}
            save_checkpoint({'actor': actor.state_dict(), 'critic': critic.state_dict(),
                             'actorOpt': actor_opt.state_dict(), 'criticOpt': critic_opt.state_dict(),
                             'generator': gen.get_state(), 'bc': bc_summary, 'contract': contract}, run_dir / 'bc.pt')
            del bc_eps
            print(f'BC done: acc={bc_fit["accuracy"]:.3f} ce={bc_fit["crossEntropy"]:.3f} '
                  f'steps={bc_fit["steps"]} ({bc_summary["wallSeconds"]}s)', flush=True)

        # Phase 1b: sequence-preserving DAgger, warm-started from the BC actor (off-policy, never PPO data)
        if start_iter == 1 and args.dagger_rounds > 0 and (phase_ckpt is None or phase_ckpt.name == 'bc.pt'):
            from dagger import DaggerConfig, run_dagger_rounds  # noqa: PLC0415

            t_dg = time.perf_counter()
            schedule = tuple(float(x) for x in args.dagger_schedule.split(',') if x.strip())
            dagger_cfg = DaggerConfig(
                rounds=args.dagger_rounds,
                teacher_lookahead=args.dagger_lookahead,
                max_feature_bytes=args.dagger_buffer_mib * 1024**2,
                intervention_schedule=schedule,
                episodes_per_round=args.dagger_episodes_per_round,
                val_episodes_per_stage=args.dagger_val_episodes_per_stage,
                epochs_per_round=args.dagger_epochs,
                minibatch_episodes=args.minibatch_chunks,
                lr=args.dagger_lr,
                seed=args.seed,
            )
            dagger_curriculum = CurriculumManager(start_stage=1, max_stage=max(1, min(args.bc_max_stage, args.max_stage)),
                                                  seed=args.seed + 17)
            dagger_report = run_dagger_rounds(dagger_cfg, pool, actor, dagger_curriculum, run_dir=run_dir,
                                              log_path=log_path)
            dagger_summary = {k: v for k, v in dagger_report.items() if k != 'history'}
            dagger_summary['wallSeconds'] = round(time.perf_counter() - t_dg, 2)
            # DAgger replaced the BC parameters. Adam moments from before imitation are stale.
            actor_opt.state.clear()
            save_checkpoint({'actor': actor.state_dict(), 'critic': critic.state_dict(),
                             'actorOpt': actor_opt.state_dict(), 'criticOpt': critic_opt.state_dict(),
                             'generator': gen.get_state(), 'bc': bc_summary,
                             'dagger': dagger_summary, 'contract': contract}, run_dir / 'dagger.pt')
            print(f'DAgger done: best round {dagger_report["bestRound"]} '
                  f'score={dagger_report["bestMissionScore"]} ({dagger_summary["wallSeconds"]}s)', flush=True)

        # The frozen imitation actor (BC, or DAgger when it ran) anchors PPO's KL penalty.
        if start_iter == 1 and args.bc_kl_coef > 0.0 and (bc_summary is not None or dagger_summary is not None):
            bc_anchor = copy.deepcopy(actor)
            bc_anchor.eval()

        # Phase 2: Recurrent PPO with 10-stage curriculum
        base_entropy = args.entropy_coef
        for iteration in range(start_iter, args.iterations + 1):
            progress = (iteration - 1) / max(1, args.iterations - 1)
            scale = 1 - progress * (1 - args.final_lr_ratio)
            for opt, rate in ((actor_opt, args.lr), (critic_opt, args.critic_lr)):
                for group in opt.param_groups:
                    group['lr'] = rate * scale
            args.entropy_coef = base_entropy * (1 - progress * (1 - args.final_entropy_ratio))
            t_roll = time.perf_counter()
            train_specs = curriculum.sample_train_batch(args.episodes_per_iter)
            episodes = collect_episodes(pool, train_specs, actor, mode='sample', gen=gen)
            rollout_s = time.perf_counter() - t_roll

            t_upd = time.perf_counter()
            chunks, n_steps = build_ppo_chunks(
                episodes,
                actor,
                critic,
                tau_sec=args.discount_tau,
                gae_lambda=args.gae_lambda,
                seq_len=args.seq_len,
                bc_anchor=bc_anchor,
            )
            update_stats = ppo_update(args, actor, critic, actor_opt, critic_opt, chunks, gen, bc_anchor)
            update_s = time.perf_counter() - t_upd

            hard_stats = curriculum.record_train_outcomes(
                [(ep.spec, ep.success, ep.total_return) for ep in episodes],
                iteration=iteration,
            )
            train_summary = summarize_episodes(episodes)
            entry: dict[str, Any] = {
                'iteration': iteration,
                'stage': curriculum.stage,
                'transitions': n_steps,
                'chunks': len(chunks),
                'actorLr': args.lr * scale, 'entropyCoef': args.entropy_coef,
                'rolloutSeconds': round(rollout_s, 2),
                'updateSeconds': round(update_s, 2),
                'hardPool': hard_stats,
                'train': train_summary,
                'update': update_stats,
            }

            if args.val_every > 0 and (iteration % args.val_every == 0 or iteration == args.iterations):
                t_val = time.perf_counter()
                stage_val_specs = curriculum.stage_val_specs(curriculum.stage, args.stage_val_episodes)
                full_val_specs = curriculum.full_val_specs(args.full_val_episodes_per_stage)
                validation = collect_episodes(pool, stage_val_specs + full_val_specs, actor, mode='argmax', gen=gen)
                stage_val_eps = validation[:len(stage_val_specs)]
                stage_val_summary = summarize_episodes(stage_val_eps)
                previous_stage = curriculum.stage
                advance_decision = curriculum.maybe_advance(stage_val_summary, iteration)

                full_val_eps = validation[len(stage_val_specs):]
                full_val_summary = summarize_episodes(full_val_eps)
                del validation, stage_val_eps, full_val_eps
                # Rank by mission outcomes independent of reward shaping. Keep hard rooms visible.
                hard = [m['usefulZonesAndHomeRate'] for k, m in full_val_summary['byStage'].items() if int(k) >= 8]
                val_score = (4 * full_val_summary['meanCoverage'] + 2 * full_val_summary['meanPrecision']
                             + 4 * full_val_summary['departedHomeRate'] - 2 * full_val_summary['falseHomeRate']
                             + 2 * full_val_summary['successRate'] + (2 * float(np.mean(hard)) if hard else 0)
                             - 0.015 * full_val_summary['meanContacts'] - 0.4 * full_val_summary['meanStalls'])

                entry['stageVal'] = stage_val_summary
                entry['curriculumDecision'] = advance_decision
                entry['fullVal'] = {**full_val_summary, 'compositeScore': val_score, 'seconds': round(time.perf_counter() - t_val, 2)}

                passes = full_val_summary['falseHomeRate'] <= .05 and full_val_summary['departedHomeRate'] >= .60
                entry['fullVal']['passesReturnFilter'] = passes
                improved = best['score'] is None or (passes, val_score) > (best['passesReturnFilter'], best['score'])
                stale_checks = 0 if improved or previous_stage != curriculum.stage else stale_checks + 1
                if improved:
                    best = {'passesReturnFilter': passes, 'score': val_score, 'iteration': iteration, 'stage': curriculum.stage, 'val': entry['fullVal']}
                    save_checkpoint({
                        'actor': actor.state_dict(),
                        'critic': critic.state_dict(),
                        'iteration': iteration,
                        'best': best,
                        'contract': contract,
                        'training': {
                            'runName': args.run_name,
                            'bestIteration': iteration,
                            'bestValCompositeScore': val_score,
                            'curriculumStageReached': curriculum.stage,
                            'discountTauSec': args.discount_tau,
                            'gaeLambda': args.gae_lambda,
                            'bcEpisodes': args.bc_episodes,
                            'seed': args.seed,
                            'gitRevision': git_revision(),
                        },
                    }, run_dir / 'best.pt')

            with log_path.open('a') as f:
                f.write(json.dumps(entry) + '\n')

            save_checkpoint({
                'actor': actor.state_dict(),
                'critic': critic.state_dict(),
                'contract': contract, 'generator': gen.get_state(),
                'actorOpt': actor_opt.state_dict(),
                'criticOpt': critic_opt.state_dict(),
                'curriculum': curriculum.state_dict(),
                'iteration': iteration,
                'best': best,
                'bc': bc_summary,
                'dagger': dagger_summary,
                'staleChecks': stale_checks,
                'wallSeconds': wall_before + time.perf_counter() - started,
            }, last_ckpt)

            val_msg = ''
            if 'fullVal' in entry:
                val_msg = (
                    f" | val ret={entry['fullVal']['meanReturn']:.2f} "
                    f"succ={entry['fullVal']['successRate']:.2f} stage={curriculum.stage}"
                )
            print(
                f"it {iteration:4d} [S{entry['stage']:02d}] ret={train_summary.get('meanReturn', 0):.2f} "
                f"succ={train_summary.get('successRate', 0):.2f} cov={train_summary.get('meanCoverage', 0):.3f} "
                f"home={train_summary.get('actualHomeRate', 0):.2f} steps={n_steps} "
                f"pool={hard_stats['poolSize']} ({rollout_s:.1f}s+{update_s:.1f}s){val_msg}",
                flush=True,
            )
            if 'fullVal' in entry and args.val_patience and stale_checks >= args.val_patience:
                stop_reason = 'validation_plateau'
                print(f'stopping after {stale_checks} checks without a better score or a stage advance', flush=True)
                break

    summary = {
        'runName': args.run_name,
        'iterations': iteration,
        'iterationLimit': args.iterations,
        'stopReason': stop_reason,
        'wallSeconds': round(wall_before + time.perf_counter() - started, 1),
        'finalStage': curriculum.stage,
        'advancementLog': curriculum.advancement_log,
        'best': best,
        'behaviorCloning': bc_summary,
        'dagger': dagger_summary,
        'policyVersion': args.policy_version,
    }
    (run_dir / 'summary.json').write_text(json.dumps(summary, indent=2) + '\n')

    best_ckpt = run_dir / 'best.pt'
    if args.no_export or not best_ckpt.exists():
        print(f'done (export skipped; checkpoints in {run_dir})', flush=True)
        return

    loaded = torch.load(best_ckpt, map_location='cpu', weights_only=False)
    actor.cpu().load_state_dict(loaded['actor'])
    actor.eval()
    export_dir = Path(args.export_dir)
    if v2:
        manifest = export_spatial_policy_v2(
            actor,
            export_dir,
            model_version=args.model_version,
            metadata={**loaded['contract'], 'training': loaded.get('training', summary)},
        )
        print(
            f'exported {SPATIAL_POLICY_V2_MODEL_ID} {args.model_version} sha256={manifest["weights"]["sha256"]} '
            f'({manifest["weights"]["byteLength"]} bytes) -> {export_dir}',
            flush=True,
        )
        return
    manifest = export_phase10_model(
        actor,
        export_dir,
        model_id=POLICY_MODEL_ID,
        model_version=args.model_version,
        feature_version=POLICY_FEATURE_VERSION,
        metadata={
            'gates': {'sim': 'pending', 'real': 'pending'},
            'actionSetVersion': POLICY_ACTION_SET_VERSION,
            **loaded['contract'],
            'training': loaded.get('training', summary),
        },
    )
    ref_path = write_phase10_reference(export_dir)
    print(
        f'exported {POLICY_MODEL_ID} {args.model_version} sha256={manifest["weights"]["sha256"]} '
        f'({manifest["weights"]["byteLength"]} bytes) -> {export_dir} (ref: {ref_path})',
        flush=True,
    )


def main(argv: list[str] | None = None) -> None:
    train(parse_args(argv))


if __name__ == '__main__':
    main()
