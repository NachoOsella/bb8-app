"""Python JSON-lines client for the long-lived Bun Phase 10 simulator bridge.

Launches `bun tools/ml/phase10/bridge.ts` from the repository root and communicates over
stdin/stdout JSON lines:
  - Python -> Bun: {"cmd": "reset", "seed": int, "stage": 1..10, "split": "train"|"val"|"test", "teacher"?: bool,
                    "obs"?: "v1"|"v2", "orientation"?: "robot"|"world"}
  - Python -> Bun: {"cmd": "step", "action": int}
  - Bun -> Python: {"features": [304], "mask": [12], "privileged": [8], "teacher": int,
                    "reward": float, "dt": float, "done": bool, "success": bool, "metrics": {...},
                    "obsV2"?: base64 little-endian float32 [8644] (decision frames when obs = "v2")}

No simulator logic is duplicated in Python. Supports both single-worker use and parallel
multi-worker pools (`BridgePool`) for batched recurrent rollouts.
"""
from __future__ import annotations

import base64
import json
import math
import queue
import shutil
import subprocess
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np

from models import CANDIDATE_SLOTS, FEATURE_DIM, PRIVILEGED_DIM, SPATIAL_V2_PACKED_LEN

REPO_ROOT = Path(__file__).resolve().parents[3]
BRIDGE_SCRIPT = 'tools/ml/phase10/bridge.ts'
VALID_SPLITS = frozenset({'train', 'val', 'test'})
VALID_ORIENTATIONS = frozenset({'robot', 'world'})
MAX_SCENARIO_SEED = 999_999


@dataclass(frozen=True)
class BridgeFrame:
    features: np.ndarray    # float32 [304]
    mask: np.ndarray        # uint8 [12]
    privileged: np.ndarray  # float32 [8]
    teacher: int
    reward: float
    dt: float
    done: bool
    success: bool
    metrics: dict[str, Any]
    obs_v2: np.ndarray | None = None  # float32 [8644] packed Spatial Policy v2 observation

    @property
    def obs(self) -> np.ndarray:
        """The policy observation: packed v2 when the bridge sent one, else the v1 vector."""
        return self.obs_v2 if self.obs_v2 is not None else self.features


def parse_bridge_frame(raw: Any, *, expect_v2: bool = False) -> BridgeFrame:
    """Strictly validate one JSON-lines response from bridge.ts."""
    if not isinstance(raw, dict):
        raise ValueError(f'bridge response is not a JSON object: {type(raw).__name__}')
    features_raw = raw.get('features')
    mask_raw = raw.get('mask')
    priv_raw = raw.get('privileged')
    if not isinstance(features_raw, list) or len(features_raw) != FEATURE_DIM:
        raise ValueError(f'bridge features length must be {FEATURE_DIM}')
    if not isinstance(mask_raw, list) or len(mask_raw) != CANDIDATE_SLOTS:
        raise ValueError(f'bridge mask length must be {CANDIDATE_SLOTS}')
    if not isinstance(priv_raw, list) or len(priv_raw) != PRIVILEGED_DIM:
        raise ValueError(f'bridge privileged length must be {PRIVILEGED_DIM}')

    features = np.asarray(features_raw, dtype=np.float32)
    mask = np.asarray(mask_raw, dtype=np.uint8)
    privileged = np.asarray(priv_raw, dtype=np.float32)
    if not np.all(np.isfinite(features)):
        raise ValueError('bridge returned non-finite features')
    if not np.all(np.isfinite(privileged)):
        raise ValueError('bridge returned non-finite privileged state')
    if not np.all((mask == 0) | (mask == 1)):
        raise ValueError('bridge mask must contain only 0 or 1')

    done = bool(raw.get('done', False))
    success = bool(raw.get('success', False))
    teacher = int(raw.get('teacher', -1))
    reward = float(raw.get('reward', 0.0))
    dt = float(raw.get('dt', 0.0))
    metrics = raw.get('metrics')
    if not isinstance(metrics, dict):
        raise ValueError('bridge metrics must be a JSON object')
    if not math.isfinite(reward):
        raise ValueError(f'bridge returned non-finite reward {reward!r}')
    if not math.isfinite(dt) or dt < 0.0:
        raise ValueError(f'bridge returned invalid dt {dt!r}')
    obs_v2: np.ndarray | None = None
    obs_raw = raw.get('obsV2')
    if obs_raw is not None:
        if not isinstance(obs_raw, (bytes, str)):
            raise ValueError('bridge obsV2 must be a base64 string')
        obs_v2 = np.frombuffer(obs_raw if isinstance(obs_raw, bytes) else base64.b64decode(obs_raw), dtype='<f4')
        if obs_v2.shape != (SPATIAL_V2_PACKED_LEN,):
            raise ValueError(f'bridge obsV2 length must be {SPATIAL_V2_PACKED_LEN}, got {obs_v2.shape}')
        if not np.all(np.isfinite(obs_v2)):
            raise ValueError('bridge returned non-finite obsV2')
    if not done:
        if expect_v2 and obs_v2 is None:
            raise ValueError('bridge decision frame is missing obsV2')
        if int(mask.sum()) == 0:
            raise ValueError('bridge returned non-terminal frame with empty mask')
        if teacher >= 0 and (teacher >= CANDIDATE_SLOTS or int(mask[teacher]) != 1):
            raise ValueError(f'bridge returned illegal teacher action {teacher} for mask {mask.tolist()}')

    return BridgeFrame(
        features=features,
        mask=mask,
        privileged=privileged,
        teacher=teacher,
        reward=reward,
        dt=dt,
        done=done,
        success=success,
        metrics=metrics,
        obs_v2=obs_v2,
    )


class BridgeWorker:
    """One long-lived `bun tools/ml/phase10/bridge.ts` subprocess."""

    def __init__(
        self,
        *,
        bun_bin: str | None = None,
        repo_root: Path = REPO_ROOT,
        timeout_sec: float = 300.0,
        env_extra: dict[str, str] | None = None,
        obs_version: int = 1,
        orientation: str | None = None,
    ) -> None:
        if obs_version not in (1, 2):
            raise ValueError(f'obs_version must be 1 or 2, got {obs_version}')
        if orientation is not None and orientation not in VALID_ORIENTATIONS:
            raise ValueError(f'invalid orientation {orientation!r}')
        self.obs_version = obs_version
        self.orientation = orientation
        self.bun_bin = bun_bin or shutil.which('bun') or 'bun'
        self.repo_root = Path(repo_root)
        self.timeout_sec = timeout_sec
        self._proc: subprocess.Popen[bytes] | None = None
        self._stderr_lines: list[str] = []
        self._stderr_thread: threading.Thread | None = None
        self._env_extra = env_extra or {}
        self._start()

    def _start(self) -> None:
        import os

        env = os.environ.copy()
        env.update(self._env_extra)
        env['BB8_PHASE10_BINARY'] = '1'
        self._proc = subprocess.Popen(
            [self.bun_bin, BRIDGE_SCRIPT],
            cwd=str(self.repo_root),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            bufsize=65536,
            env=env,
        )
        assert self._proc.stderr is not None
        self._stderr_lines = []

        def _drain_stderr(pipe: Any) -> None:
            for line in pipe:
                self._stderr_lines.append(line.decode(errors='replace').rstrip())
                if len(self._stderr_lines) > 64:
                    del self._stderr_lines[0]

        self._stderr_thread = threading.Thread(target=_drain_stderr, args=(self._proc.stderr,), daemon=True)
        self._stderr_thread.start()
        # Drain large frames concurrently, even while the main thread waits for a slower peer.
        self._responses: queue.Queue = queue.Queue()
        def read_frames(pipe: Any) -> None:
            try:
                for line in pipe:
                    raw = json.loads(line)
                    size = raw.get('obsV2')
                    if isinstance(size, int):
                        if size != SPATIAL_V2_PACKED_LEN * 4:
                            raise ValueError('invalid binary observation size')
                        raw['obsV2'] = pipe.read(size)
                        if len(raw['obsV2']) != size:
                            raise EOFError('truncated observation')
                    self._responses.put((raw, None))
                self._responses.put((None, None))
            except Exception as exc:
                self._responses.put((None, exc))
        threading.Thread(target=read_frames, args=(self._proc.stdout,), daemon=True).start()

    def _send(self, payload: dict[str, Any]) -> None:
        if self._proc is None or self._proc.stdin is None or self._proc.poll() is not None:
            raise RuntimeError(f'bridge process is not running; stderr: {self.recent_stderr()}')
        line = json.dumps(payload, separators=(',', ':')) + '\n'
        self._proc.stdin.write(line.encode())
        self._proc.stdin.flush()

    def _recv(self) -> BridgeFrame:
        if self._proc is None or self._proc.stdout is None:
            raise RuntimeError('bridge process is closed')
        try:
            line, exc = self._responses.get(timeout=self.timeout_sec)
        except queue.Empty as err:
            self.close()
            raise TimeoutError(
                f'bridge response timed out after {self.timeout_sec}s; stderr: {self.recent_stderr()}'
            ) from err
        if exc is not None:
            raise RuntimeError(f'bridge read failed: {exc}; stderr: {self.recent_stderr()}') from exc
        if not line:
            code = self._proc.poll()
            raise RuntimeError(f'bridge exited unexpectedly (code={code}); stderr: {self.recent_stderr()}')
        return parse_bridge_frame(line, expect_v2=self.obs_version == 2)

    def send_reset(self, *, seed: int, stage: int, split: str, teacher: bool = False, tutor_budget: int | None = None) -> None:
        if not (0 <= seed <= MAX_SCENARIO_SEED):
            raise ValueError(f'seed {seed} out of range [0, {MAX_SCENARIO_SEED}]')
        if not (1 <= stage <= 10):
            raise ValueError(f'stage {stage} out of range [1, 10]')
        if split not in VALID_SPLITS:
            raise ValueError(f'invalid split {split!r}')
        cmd: dict[str, Any] = {'cmd': 'reset', 'seed': int(seed), 'stage': int(stage), 'split': split}
        if teacher:
            cmd['teacher'] = True
            if tutor_budget is not None:
                cmd['tutorBudget'] = tutor_budget
        if self.obs_version == 2:
            cmd['obs'] = 'v2'
            if self.orientation is not None:
                cmd['orientation'] = self.orientation
        self._send(cmd)

    def send_step(self, action: int) -> None:
        if not (0 <= action < CANDIDATE_SLOTS):
            raise ValueError(f'action {action} out of range [0, {CANDIDATE_SLOTS})')
        self._send({'cmd': 'step', 'action': int(action)})

    def reset(self, *, seed: int, stage: int, split: str, teacher: bool = False) -> BridgeFrame:
        self.send_reset(seed=seed, stage=stage, split=split, teacher=teacher)
        return self._recv()

    def step(self, action: int) -> BridgeFrame:
        self.send_step(action)
        return self._recv()

    def recv(self) -> BridgeFrame:
        return self._recv()

    def recent_stderr(self) -> str:
        return ' | '.join(self._stderr_lines[-8:]) if self._stderr_lines else '<empty>'

    def close(self) -> None:
        proc = self._proc
        self._proc = None
        if proc is None:
            return
        try:
            if proc.stdin is not None and not proc.stdin.closed:
                proc.stdin.close()
        except OSError:
            pass
        try:
            proc.wait(timeout=3.0)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                proc.wait(timeout=2.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=2.0)

    def __enter__(self) -> BridgeWorker:
        return self

    def __exit__(self, *_args: Any) -> None:
        self.close()


class BridgePool:
    """Pool of N long-lived BridgeWorker processes for parallel synchronous stepping."""

    def __init__(
        self,
        num_workers: int,
        *,
        bun_bin: str | None = None,
        repo_root: Path = REPO_ROOT,
        timeout_sec: float = 300.0,
        obs_version: int = 1,
        orientation: str | None = None,
    ) -> None:
        if num_workers < 1:
            raise ValueError('num_workers must be >= 1')
        self.workers = [
            BridgeWorker(bun_bin=bun_bin, repo_root=repo_root, timeout_sec=timeout_sec,
                         obs_version=obs_version, orientation=orientation)
            for _ in range(num_workers)
        ]

    def __len__(self) -> int:
        return len(self.workers)

    def close(self) -> None:
        for worker in self.workers:
            worker.close()

    def __enter__(self) -> BridgePool:
        return self

    def __exit__(self, *_args: Any) -> None:
        self.close()
