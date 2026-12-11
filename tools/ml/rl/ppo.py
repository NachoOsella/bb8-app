"""PPO for the Phase 9B exploration policy (doc 18 §4) on CPU, with Bun rollout workers.

Each iteration exports the actor (ExplorePolicyV1) as a new immutable policyVersion, launches
`--workers` parallel `bun tools/ml/rl/worker.ts <job.json>` processes that run complete simulator
episodes with that frozen snapshot (protocol bb8-rl-rollout v1), validates and reads their buffers,
computes GAE with a separate critic, and runs clipped PPO updates with an entropy bonus.

Optional behavior-cloning warm start (--bc-episodes > 0): roll out a classic-like teacher
(wall-follow on contact with the classic side rule, else nearest frontier; worker.ts teacherAction),
fit the actor to its actions with cross-entropy and the critic to its discounted returns, then PPO.

Examples:
  python tools/ml/rl/ppo.py --run-name smoke --iterations 2 --episodes-per-iter 4 --bc-episodes 4 --bc-epochs 2 \
      --val-episodes 4 --val-every 1 --no-export
  python tools/ml/rl/ppo.py --run-name v1 --iterations 100 --episodes-per-iter 32 --bc-episodes 128
  python tools/ml/rl/ppo.py --run-name v1 --iterations 100 --resume

Run directory tools/ml/runs/rl/<run>/ (git-ignored): config.json, policies/v<k>/ (every exported
snapshot), rollouts/ (job and buffer files, deleted after reading unless --keep-rollouts), log.jsonl
(one line per iteration), last.pt, best.pt. At the end the best actor by validation mean return is
exported to tools/ml/artifacts/explore-policy/ with gates pending, and common/reference.py writes its
reference.json.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import platform
import shutil
import struct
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

ML_DIR = Path(__file__).resolve().parents[1]
REPO_ROOT = ML_DIR.parents[1]
sys.path.insert(0, str(ML_DIR / 'common'))

from export import export_model  # noqa: E402
from models import POLICY_ACTIONS, POLICY_INPUT, ExplorePolicyV1, split_policy_input  # noqa: E402

ROLLOUT_FORMAT = 'bb8-rl-rollout'
EPISODE_FORMAT = 'bb8-rl-episode'
SCHEMA_VERSION = 1
FEATURE_VERSION = 1
ACTION_SET_VERSION = 1
MODEL_ID = 'explore-policy'
ACTIONS = ['GoToNearestFrontier', 'GoToLargestFrontier', 'ConfirmPredictedWall', 'WallFollowLeft',
           'WallFollowRight', 'RelocalizeAtKnownObstacle', 'ReturnHome']
REWARD_PATH = ML_DIR / 'rl' / 'reward-v1.json'
# Set in main(): the map completer weights every rollout must use (worker.ts checks it).
COMPLETER_SHA: str | None = None
ARTIFACT_DIR = ML_DIR / 'artifacts' / MODEL_ID
TRAIN_LAYOUTS = {'split': 'train', 'first': 0, 'count': 100_000}
VAL_LAYOUTS = {'split': 'val', 'first': 0, 'count': 1_000}


class Critic(nn.Module):
    """Value function on the same 685 input; same encoder shape as the actor, separate weights."""

    def __init__(self) -> None:
        super().__init__()
        self.conv = nn.Conv2d(3, 8, 3, padding=1)
        self.fc1 = nn.Linear(7 * 7 * 8 + 10, 64)
        self.fc2 = nn.Linear(64, 1)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        image, scalars = split_policy_input(x)
        h = F.max_pool2d(F.relu(self.conv(image)), 2).permute(0, 2, 3, 1).reshape(x.shape[0], -1)
        return self.fc2(F.relu(self.fc1(torch.cat([h, scalars], 1)))).squeeze(1)


@dataclass
class Episode:
    header: dict[str, Any]
    obs: np.ndarray        # [T+1, 685] float32
    actions: np.ndarray    # [T] int64
    rewards: np.ndarray    # [T] float32
    old_log_prob: np.ndarray
    terminated: np.ndarray  # [T] bool
    truncated: bool


# ---------------------------------------------------------------------------------------------
# Rollouts


def read_episodes(path: Path, *, policy_version: int, policy_sha: str | None, reward_version: int) -> list[Episode]:
    data = path.read_bytes()
    episodes: list[Episode] = []
    at = 0
    while at < len(data):
        (length,) = struct.unpack_from('<I', data, at)
        header = json.loads(data[at + 4:at + 4 + length].decode('utf-8'))
        at += 4 + length
        if header.get('format') != EPISODE_FORMAT or header.get('schemaVersion') != SCHEMA_VERSION:
            raise ValueError(f'{path}: unsupported episode format {header.get("format")} v{header.get("schemaVersion")}')
        if (header.get('featureVersion'), header.get('actionSetVersion'), header.get('rewardVersion')) != \
                (FEATURE_VERSION, ACTION_SET_VERSION, reward_version):
            raise ValueError(f'{path}: incompatible feature/action/reward versions in {header.get("episodeId")}')
        if header.get('policyVersion') != policy_version or header.get('policySha256') != policy_sha:
            raise ValueError(f'{path}: policy {header.get("policyVersion")}/{header.get("policySha256")} is not '
                             f'{policy_version}/{policy_sha}')
        if header.get('byteOrder') != 'little-endian':
            raise ValueError(f'{path}: byte order {header.get("byteOrder")}')
        payload = data[at:at + header['payloadBytes']]
        if len(payload) != header['payloadBytes']:
            raise ValueError(f'{path}: truncated payload')
        at += header['payloadBytes']
        T = header['stepCount']
        expected = [('observations', 'float32', [T + 1, POLICY_INPUT]), ('actions', 'uint8', [T]),
                    ('rewards', 'float32', [T]), ('oldLogProb', 'float32', [T]), ('terminated', 'uint8', [T])]
        arrays: dict[str, np.ndarray] = {}
        offset = 0
        for spec, (name, dtype, shape) in zip(header['arrays'], expected):
            if (spec['name'], spec['dtype'], spec['shape'], spec['offsetBytes']) != (name, dtype, shape, offset):
                raise ValueError(f'{path}: array descriptor mismatch for {name}')
            np_dtype = '<f4' if dtype == 'float32' else 'u1'
            count = int(np.prod(shape)) if shape else 0
            arrays[name] = np.frombuffer(payload, dtype=np_dtype, count=count, offset=offset).reshape(shape)
            offset += spec['byteLength']
        if offset != len(payload) or len(header['arrays']) != len(expected):
            raise ValueError(f'{path}: payload length mismatch')
        actions = arrays['actions'].astype(np.int64)
        if T and actions.max() >= POLICY_ACTIONS:
            raise ValueError(f'{path}: action out of range')
        if not np.all(np.isfinite(arrays['observations'])) or not np.all(np.isfinite(arrays['rewards'])):
            raise ValueError(f'{path}: non-finite values')
        episodes.append(Episode(header, arrays['observations'].astype(np.float32), actions,
                                arrays['rewards'].astype(np.float32), arrays['oldLogProb'].astype(np.float32),
                                arrays['terminated'].astype(bool), bool(header['truncated'])))
    return episodes


def run_rollouts(args: argparse.Namespace, run_dir: Path, *, tag: str, policy_version: int, policy_dir: Path | None,
                 policy_sha: str | None, episodes: int, selection: str, seeding: str, layouts: dict[str, Any],
                 scenario: str, first_ordinal: int, reward_version: int) -> tuple[list[Episode], float]:
    """Run `episodes` episodes split over the workers; returns the episodes and wall seconds."""
    out_dir = run_dir / 'rollouts'
    out_dir.mkdir(parents=True, exist_ok=True)
    workers = max(1, min(args.workers, episodes))
    counts = [episodes // workers + (1 if w < episodes % workers else 0) for w in range(workers)]
    started = time.time()
    procs = []
    ordinal = first_ordinal
    for w, count in enumerate(counts):
        job = {
            'format': ROLLOUT_FORMAT, 'schemaVersion': SCHEMA_VERSION, 'featureVersion': FEATURE_VERSION,
            'actionSetVersion': ACTION_SET_VERSION, 'rewardVersion': reward_version,
            'policyVersion': policy_version, 'policySha256': policy_sha,
            **({'policyDir': str(policy_dir)} if policy_dir else {}),
            'baseSeed': args.seed, 'workerIndex': w, 'scenarioId': scenario, 'episodeCount': count,
            'firstEpisodeOrdinal': ordinal, 'layouts': layouts, 'selection': selection, 'seeding': seeding,
            'rewardConfig': str(REWARD_PATH), 'predicted': args.predicted,
            'mapCompleterSha256': COMPLETER_SHA,
            'output': str(out_dir / f'{tag}-w{w}.bin'),
            **({'maxDurationMs': args.max_duration_ms} if args.max_duration_ms else {}),
        }
        ordinal += count
        job_path = out_dir / f'{tag}-w{w}.json'
        job_path.write_text(json.dumps(job, indent=2))
        procs.append((job, job_path, subprocess.Popen([args.bun, 'tools/ml/rl/worker.ts', str(job_path)], cwd=REPO_ROOT,
                                                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)))
    result: list[Episode] = []
    for job, job_path, proc in procs:
        stdout, stderr = proc.communicate()
        if proc.returncode != 0:
            raise RuntimeError(f'worker {job["workerIndex"]} failed: {stderr.strip() or stdout.strip()}')
        out = Path(job['output'])
        result.extend(read_episodes(out, policy_version=policy_version, policy_sha=policy_sha, reward_version=reward_version))
        if not args.keep_rollouts:
            out.unlink(missing_ok=True)
            job_path.unlink(missing_ok=True)
    return result, time.time() - started


def summarize(episodes: list[Episode]) -> dict[str, Any]:
    if not episodes:
        return {'episodes': 0}
    m = [e.header['metrics'] for e in episodes]
    hist = np.zeros(POLICY_ACTIONS, dtype=np.int64)
    for e in episodes:
        hist += np.bincount(e.actions, minlength=POLICY_ACTIONS)
    return {
        'episodes': len(episodes),
        'meanReturn': float(np.mean([e.rewards.sum() for e in episodes])),
        'meanDecisions': float(np.mean([len(e.actions) for e in episodes])),
        'meanSimSeconds': float(np.mean([x['durationMs'] / 1000 for x in m])),
        'meanWallCoverage': float(np.mean([x['wallCoverage'] for x in m])),
        'meanCoveragePerMinute': float(np.mean([x['wallCoveragePerMinute'] for x in m])),
        'meanExploreContacts': float(np.mean([x['exploreContacts'] for x in m])),
        'meanKnownContacts': float(np.mean([x['knownContacts'] for x in m])),
        'meanAte': float(np.mean([x['ate'] for x in m])),
        'returnedHome': float(np.mean([x['returnedHome'] for x in m])),
        'fallbackRate': float(sum(x['fallbacks'] for x in m) / max(1, sum(x['decisions'] for x in m))),
        'actionHistogram': {name: int(n) for name, n in zip(ACTIONS, hist)},
        'meanEpisodeWallSeconds': float(np.mean([x['wallSeconds'] for x in m])),
    }


# ---------------------------------------------------------------------------------------------
# Learning


def gae(episodes: list[Episode], critic: Critic, gamma: float, lam: float) -> tuple[np.ndarray, ...]:
    obs, actions, old_lp, advantages, returns = [], [], [], [], []
    with torch.no_grad():
        for e in episodes:
            T = len(e.actions)
            if T == 0:
                continue
            values = critic(torch.from_numpy(e.obs)).numpy()
            adv = np.zeros(T, dtype=np.float32)
            last = 0.0
            for t in reversed(range(T)):
                terminal = e.terminated[t]
                # The final next state is bootstrapped only when the episode was truncated.
                next_value = 0.0 if terminal else values[t + 1]
                delta = e.rewards[t] + gamma * next_value - values[t]
                last = delta + gamma * lam * (0.0 if terminal else last)
                adv[t] = last
            obs.append(e.obs[:T])
            actions.append(e.actions)
            old_lp.append(e.old_log_prob)
            advantages.append(adv)
            returns.append(adv + values[:T])
    return (np.concatenate(obs), np.concatenate(actions), np.concatenate(old_lp),
            np.concatenate(advantages), np.concatenate(returns))


def ppo_update(args: argparse.Namespace, actor: ExplorePolicyV1, critic: Critic, actor_opt: torch.optim.Optimizer,
               critic_opt: torch.optim.Optimizer, batch: tuple[np.ndarray, ...], gen: torch.Generator) -> dict[str, float]:
    obs, actions, old_lp, adv, ret = (torch.from_numpy(a) for a in batch)
    adv = (adv - adv.mean()) / (adv.std() + 1e-8) if len(adv) > 1 else adv
    n = len(actions)
    stats = {'policyLoss': 0.0, 'valueLoss': 0.0, 'entropy': 0.0, 'approxKl': 0.0, 'clipFraction': 0.0}
    updates = 0
    for _ in range(args.ppo_epochs):
        order = torch.randperm(n, generator=gen)
        for start in range(0, n, args.minibatch):
            idx = order[start:start + args.minibatch]
            logits = actor(obs[idx])
            log_probs = F.log_softmax(logits, 1)
            lp = log_probs.gather(1, actions[idx].unsqueeze(1)).squeeze(1)
            ratio = torch.exp(lp - old_lp[idx])
            a = adv[idx]
            policy_loss = -torch.min(ratio * a, torch.clamp(ratio, 1 - args.clip, 1 + args.clip) * a).mean()
            entropy = -(log_probs.exp() * log_probs).sum(1).mean()
            actor_opt.zero_grad()
            (policy_loss - args.entropy * entropy).backward()
            nn.utils.clip_grad_norm_(actor.parameters(), args.max_grad_norm)
            actor_opt.step()
            value_loss = F.mse_loss(critic(obs[idx]), ret[idx])
            critic_opt.zero_grad()
            value_loss.backward()
            nn.utils.clip_grad_norm_(critic.parameters(), args.max_grad_norm)
            critic_opt.step()
            with torch.no_grad():
                stats['policyLoss'] += float(policy_loss)
                stats['valueLoss'] += float(value_loss)
                stats['entropy'] += float(entropy)
                stats['approxKl'] += float((old_lp[idx] - lp).mean())
                stats['clipFraction'] += float(((ratio - 1).abs() > args.clip).float().mean())
            updates += 1
    return {k: v / max(1, updates) for k, v in stats.items()}


def behavior_cloning(args: argparse.Namespace, actor: ExplorePolicyV1, critic: Critic, actor_opt: torch.optim.Optimizer,
                     critic_opt: torch.optim.Optimizer, episodes: list[Episode], gen: torch.Generator) -> dict[str, float]:
    obs = torch.from_numpy(np.concatenate([e.obs[:len(e.actions)] for e in episodes if len(e.actions)]))
    actions = torch.from_numpy(np.concatenate([e.actions for e in episodes if len(e.actions)]))
    returns = []
    for e in episodes:
        g, out = 0.0, np.zeros(len(e.actions), dtype=np.float32)
        for t in reversed(range(len(e.actions))):
            g = e.rewards[t] + args.gamma * (0.0 if e.terminated[t] else g)
            out[t] = g
        returns.append(out)
    ret = torch.from_numpy(np.concatenate(returns))
    n = len(actions)
    for group in actor_opt.param_groups:
        group['lr'] = args.bc_lr
    for _ in range(args.bc_epochs):
        order = torch.randperm(n, generator=gen)
        for start in range(0, n, args.bc_minibatch):
            idx = order[start:start + args.bc_minibatch]
            loss = F.cross_entropy(actor(obs[idx]), actions[idx])
            actor_opt.zero_grad()
            loss.backward()
            actor_opt.step()
            value_loss = F.mse_loss(critic(obs[idx]), ret[idx])
            critic_opt.zero_grad()
            value_loss.backward()
            critic_opt.step()
    for group in actor_opt.param_groups:
        group['lr'] = args.lr
    with torch.no_grad():
        logits = actor(obs)
        contact = obs[:, 676] == 0
        contact_accuracy = float((logits.argmax(1)[contact] == actions[contact]).float().mean()) if contact.any() else None
        accuracy = float((logits.argmax(1) == actions).float().mean())
        loss = float(F.cross_entropy(logits, actions))
    return {'samples': n, 'crossEntropy': loss, 'accuracy': accuracy, 'contactAccuracy': contact_accuracy,
            'teacherHistogram': {name: int(c) for name, c in zip(ACTIONS, np.bincount(actions.numpy(), minlength=POLICY_ACTIONS))}}


# ---------------------------------------------------------------------------------------------
# Run management


def export_snapshot(actor: ExplorePolicyV1, out_dir: Path, version: str, metadata: dict[str, Any]) -> str:
    manifest = export_model(actor, out_dir, model_id=MODEL_ID, model_version=version, feature_version=FEATURE_VERSION,
                            metadata=metadata)
    return manifest['weights']['sha256']


def git_revision() -> str | None:
    try:
        return subprocess.run(['git', 'rev-parse', 'HEAD'], cwd=REPO_ROOT, capture_output=True, text=True, check=True).stdout.strip()
    except (OSError, subprocess.CalledProcessError):
        return None


def file_sha(path: Path) -> str | None:
    return hashlib.sha256(path.read_bytes()).hexdigest() if path.exists() else None


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('--run-name', required=True)
    p.add_argument('--iterations', type=int, default=100)
    p.add_argument('--episodes-per-iter', type=int, default=32)
    p.add_argument('--workers', type=int, default=4)
    p.add_argument('--seed', type=int, default=1)
    p.add_argument('--gamma', type=float, default=0.99, help='discount per decision (decisions are 0.1-10 s apart)')
    p.add_argument('--lam', type=float, default=0.95)
    p.add_argument('--clip', type=float, default=0.2)
    p.add_argument('--entropy', type=float, default=0.01)
    p.add_argument('--lr', type=float, default=3e-4)
    p.add_argument('--critic-lr', type=float, default=1e-3)
    p.add_argument('--ppo-epochs', type=int, default=4)
    p.add_argument('--minibatch', type=int, default=256)
    p.add_argument('--max-grad-norm', type=float, default=0.5)
    p.add_argument('--bc-episodes', type=int, default=0, help='teacher episodes for the behavior-cloning warm start (0 = none)')
    p.add_argument('--bc-epochs', type=int, default=30)
    p.add_argument('--bc-lr', type=float, default=1e-3)
    p.add_argument('--bc-minibatch', type=int, default=64)
    p.add_argument('--val-episodes', type=int, default=32, help='fixed validation suite size (argmax policy)')
    p.add_argument('--val-every', type=int, default=5)
    p.add_argument('--predicted', choices=['auto', 'off', 'force'], default='auto',
                   help="9A layer in episodes: auto uses a trained map-completer artifact, force also an untrained one")
    p.add_argument('--max-duration-ms', type=int, default=0, help='episode cap override (0 = reward config timeCapMs)')
    p.add_argument('--threads', type=int, default=2, help='torch threads for the update (workers use the other cores)')
    p.add_argument('--bun', default=shutil.which('bun') or 'bun')
    p.add_argument('--keep-rollouts', action='store_true')
    p.add_argument('--resume', action='store_true')
    p.add_argument('--no-export', action='store_true', help='do not write tools/ml/artifacts/explore-policy')
    p.add_argument('--model-version', default=None)
    args = p.parse_args()
    global COMPLETER_SHA
    COMPLETER_SHA = None if args.predicted == 'off' else file_sha(ML_DIR / 'artifacts' / 'map-completer' / 'weights.bin')

    torch.set_num_threads(args.threads)
    torch.manual_seed(args.seed)
    gen = torch.Generator().manual_seed(args.seed)
    reward_config = json.loads(REWARD_PATH.read_text())
    reward_version = int(reward_config['rewardVersion'])
    run_dir = ML_DIR / 'runs' / 'rl' / args.run_name
    run_dir.mkdir(parents=True, exist_ok=True)
    policies = run_dir / 'policies'
    log_path = run_dir / 'log.jsonl'

    actor, critic = ExplorePolicyV1(), Critic()
    actor_opt = torch.optim.Adam(actor.parameters(), lr=args.lr)
    critic_opt = torch.optim.Adam(critic.parameters(), lr=args.critic_lr)
    start_iteration = 1
    best: dict[str, Any] = {'valMeanReturn': None, 'iteration': None}
    bc_summary: dict[str, Any] | None = None
    if args.resume and (run_dir / 'last.pt').exists():
        state = torch.load(run_dir / 'last.pt', weights_only=False)
        actor.load_state_dict(state['actor'])
        critic.load_state_dict(state['critic'])
        actor_opt.load_state_dict(state['actorOpt'])
        critic_opt.load_state_dict(state['criticOpt'])
        start_iteration = state['iteration'] + 1
        best = state['best']
        bc_summary = state.get('bc')
        print(f'resumed at iteration {start_iteration}')
    else:
        (run_dir / 'config.json').write_text(json.dumps({
            'args': vars(args), 'rewardConfig': reward_config, 'gitRevision': git_revision(),
            'featureVersion': FEATURE_VERSION, 'actionSetVersion': ACTION_SET_VERSION, 'rewardVersion': reward_version,
            'mapCompleterSha256': COMPLETER_SHA,
            'trainLayouts': TRAIN_LAYOUTS, 'valLayouts': VAL_LAYOUTS, 'slam': 'BaselineMapper (ADR-028)',
            'torch': torch.__version__, 'python': platform.python_version(),
        }, indent=2))
        if args.bc_episodes > 0:
            teacher, seconds = run_rollouts(args, run_dir, tag='bc', policy_version=0, policy_dir=None, policy_sha=None,
                                            episodes=args.bc_episodes, selection='teacher', seeding='policy',
                                            layouts=TRAIN_LAYOUTS, scenario='bc', first_ordinal=0,
                                            reward_version=reward_version)
            t0 = time.time()
            bc_summary = {**behavior_cloning(args, actor, critic, actor_opt, critic_opt, teacher, gen),
                          'rollout': summarize(teacher), 'rolloutSeconds': seconds, 'fitSeconds': time.time() - t0}
            print(json.dumps({'bc': bc_summary}))

    for iteration in range(start_iteration, args.iterations + 1):
        version_dir = policies / f'v{iteration:04d}'
        sha = export_snapshot(actor, version_dir, f'{args.run_name}-v{iteration}', {
            'gates': {'sim': 'pending', 'real': 'pending'}, 'actionSetVersion': ACTION_SET_VERSION,
            'rewardVersion': reward_version, 'run': args.run_name, 'iteration': iteration})
        episodes, rollout_seconds = run_rollouts(
            args, run_dir, tag=f'it{iteration:04d}', policy_version=iteration, policy_dir=version_dir, policy_sha=sha,
            episodes=args.episodes_per_iter, selection='sample', seeding='policy', layouts=TRAIN_LAYOUTS,
            scenario='train', first_ordinal=0, reward_version=reward_version)
        t0 = time.time()
        batch = gae(episodes, critic, args.gamma, args.lam)
        update = ppo_update(args, actor, critic, actor_opt, critic_opt, batch, gen) if len(batch[1]) else {}
        update_seconds = time.time() - t0
        entry: dict[str, Any] = {'iteration': iteration, 'policyVersion': iteration, 'policySha256': sha,
                                 'transitions': int(len(batch[1])), 'rolloutSeconds': rollout_seconds,
                                 'updateSeconds': update_seconds, 'train': summarize(episodes), 'update': update}
        if args.val_episodes > 0 and (iteration % args.val_every == 0 or iteration == args.iterations):
            # Validate the snapshot that produced this iteration's rollouts (argmax, fixed suite).
            val, val_seconds = run_rollouts(
                args, run_dir, tag=f'val{iteration:04d}', policy_version=iteration, policy_dir=version_dir,
                policy_sha=sha, episodes=args.val_episodes, selection='argmax', seeding='fixed', layouts=VAL_LAYOUTS,
                scenario='val', first_ordinal=0, reward_version=reward_version)
            entry['val'] = {**summarize(val), 'seconds': val_seconds}
            if best['valMeanReturn'] is None or entry['val']['meanReturn'] > best['valMeanReturn']:
                best = {'valMeanReturn': entry['val']['meanReturn'], 'iteration': iteration, 'policySha256': sha,
                        'val': entry['val']}
                shutil.copytree(version_dir, run_dir / 'best-policy', dirs_exist_ok=True)
        with log_path.open('a') as f:
            f.write(json.dumps(entry) + '\n')
        train = entry['train']
        print(f"it {iteration}: return {train.get('meanReturn', 0):.3f} decisions {train.get('meanDecisions', 0):.1f} "
              f"coverage {train.get('meanWallCoverage', 0):.3f} contacts {train.get('meanExploreContacts', 0):.1f} "
              f"home {train.get('returnedHome', 0):.2f} rollout {rollout_seconds:.1f}s update {update_seconds:.1f}s"
              + (f" | val return {entry['val']['meanReturn']:.3f}" if 'val' in entry else ''), flush=True)
        torch.save({'actor': actor.state_dict(), 'critic': critic.state_dict(), 'actorOpt': actor_opt.state_dict(),
                    'criticOpt': critic_opt.state_dict(), 'iteration': iteration, 'best': best, 'bc': bc_summary},
                   run_dir / 'last.pt')

    summary = {'run': args.run_name, 'iterations': args.iterations, 'episodesPerIteration': args.episodes_per_iter,
               'best': best, 'behaviorCloning': bc_summary, 'gamma': args.gamma, 'lam': args.lam}
    (run_dir / 'summary.json').write_text(json.dumps(summary, indent=2))
    best_dir = run_dir / 'best-policy'
    if args.no_export or not best_dir.exists():
        print('no artifact exported' + ('' if best_dir.exists() else ' (no validated policy)'))
        return
    best_actor = ExplorePolicyV1()
    sys.path.insert(0, str(ML_DIR / 'common'))
    from reference import load_exported  # noqa: E402
    load_exported(best_actor, best_dir)
    ARTIFACT_DIR.mkdir(parents=True, exist_ok=True)
    for stale in ('manifest.json', 'weights.bin', 'reference.json'):
        (ARTIFACT_DIR / stale).unlink(missing_ok=True)
    export_snapshot(best_actor, ARTIFACT_DIR, args.model_version or f'1.0.0-{args.run_name}', {
        'gates': {'sim': 'pending', 'real': 'pending'}, 'actionSetVersion': ACTION_SET_VERSION,
        'rewardVersion': reward_version, 'featureVersion': FEATURE_VERSION,
        'training': {'run': args.run_name, 'bestIteration': best['iteration'], 'valMeanReturn': best['valMeanReturn'],
                     'iterations': args.iterations, 'episodesPerIteration': args.episodes_per_iter,
                     'behaviorCloningEpisodes': args.bc_episodes, 'seed': args.seed, 'gitRevision': git_revision(),
                     'slam': 'BaselineMapper', 'predicted': args.predicted}})
    subprocess.run([sys.executable, str(ML_DIR / 'common' / 'reference.py'), str(ARTIFACT_DIR)], check=True)
    print(f'exported {ARTIFACT_DIR}')


if __name__ == '__main__':
    main()
