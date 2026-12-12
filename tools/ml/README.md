# tools/ml — Phase 9 offline training

> [Phase 10 training](../../docs/24-training.md) and [mission evaluation](../../docs/25-mission-evaluation.md) have separate commands. Run `bun run check:phase10` from the root for the simulator bridge smoke check.

Offline tools for the two Phase 9 models (doc 18, ADR-028): the 9A map completer and the 9B
exploration policy. Python and PyTorch only train and export. Dataset generation, simulator
episodes and evaluation run in TypeScript/Bun against the same `app/src/` code the app uses, with
the live `BaselineMapper`. Nothing in this folder ships in the app except the exported artifacts,
through `bundle.ts`.

CPU-only Linux is the supported path. No GPU is needed. Every command below runs from the repo
root. The heavy steps (generate, train, PPO, both evaluations) use all cores; run one at a time.

| Path | What |
|---|---|
| `common/rooms.ts` | Procedural rooms in 6 categories, layout-seed splits, simulator noise ranges |
| `common/episode.ts` | Classic Explore episode with `BaselineMapper` (9A data) |
| `common/models.py` | PyTorch definitions; the layer contract with `app/src/brain/ml/` |
| `common/export.py`, `common/reference.py` | Write `manifest.json` + `weights.bin`, and `reference.json` |
| `common/make_random_artifacts.py` | Seeded untrained placeholders (`metadata.untrained: true`, refused by the app) |
| `map-completion/` | 9A: `generate.ts`, `samples.ts`, `train.py`, `extrapolate.ts`, `evaluate.ts` |
| `rl/` | 9B: `env.ts`, `worker.ts`, `ppo.py`, `reward-v1.json`, `evaluate.ts` |
| `bundle.ts` | Writes `app/src/runtime/mlModels.generated.ts` from `artifacts/` |
| `artifacts/<modelId>/` | Exported models, committed |
| `data/`, `runs/` | Datasets, checkpoints and reports, git-ignored |

## Setup

```bash
python3 -m venv ~/.venvs/bb8-ml
~/.venvs/bb8-ml/bin/pip install -r tools/ml/requirements.txt
```

Run the Python commands below with that interpreter (`~/.venvs/bb8-ml/bin/python`). Bun commands
need the normal app install (`cd app && bun install`).

## 9A map completer

1. **Generate data.** Classic Explore with `BaselineMapper` in random rooms, 3 episodes per
   layout, cropped into 64 × 64 feature/target/mask samples. Splits are disjoint layout-seed ranges
   (train from 0, val from 1,000,000, test from 2,000,000), so they never share a room geometry.
   The test split needs at least 100 layouts for the gate.

   ```bash
   bun tools/ml/map-completion/generate.ts --split val --layouts 0:400 --out tools/ml/data/map-completion --workers 4
   bun tools/ml/map-completion/generate.ts --split test --layouts 0:400 --out tools/ml/data/map-completion --workers 4
   bun tools/ml/map-completion/generate.ts --split train --layouts 0:2000 --out tools/ml/data/map-completion --workers 4
   ```

   Shards land in `tools/ml/data/map-completion/<split>/shard-NNNN.{json,bin}`. Each shard covers a
   fixed layout range, so `--resume` skips finished shards after an interruption. Other flag:
   `--shard-size` (samples per shard, default 2000).

2. **Size the run.** Time training steps on this machine before a long run:

   ```bash
   python tools/ml/map-completion/train.py --benchmark
   ```

3. **Train and export.**

   ```bash
   python tools/ml/map-completion/train.py --run-name v1 --epochs 30
   # smoke test: one short epoch, no artifact
   python tools/ml/map-completion/train.py --run-name smoke --epochs 1 --max-samples 512 --no-export
   # continue an interrupted run from its last checkpoint
   python tools/ml/map-completion/train.py --run-name v1 --epochs 30 --resume
   ```

   Binary cross-entropy on scored cells only (unknown to the mapper, inside the truth grid, free or
   a wall next to free space), one random rotation/flip per batch, AdamW with warmup and cosine
   decay. Each epoch prints train and val loss and val precision/recall/FPR. Useful flags:
   `--batch-size`, `--lr`, `--pos-weight` (a number or `auto`), `--seed`, `--threads` (default 4),
   `--max-samples`, `--max-val-samples`, `--model-version` (default `1.0.0`), `--no-augment`,
   `--data-dir`, `--export-dir`. See `--help`.

   Checkpoints (`best.pt`, `last.pt`) and logs (`log.json`, `summary.json`) go to
   `tools/ml/runs/map-completion/<run-name>/`. The best checkpoint by val loss is exported to
   `tools/ml/artifacts/map-completer/` (`manifest.json`, `weights.bin`, `training.json`) with both
   gates `pending` and a placeholder `decisionThreshold` of 0.5, and `common/reference.py`
   regenerates its `reference.json`.

4. **Freeze the threshold on validation.** Runs the exported model through the TypeScript inference.
   With one-cell tolerance (ADR-028) it picks the smallest threshold with precision ≥ 0.90 and
   FPR ≤ 0.05 (best F1 if none qualifies), and the extrapolator configuration with the highest
   recall at precision ≥ 0.90 (best F1 if none, with `qualifiesAtGatePrecision: false`, which makes the
   gate's baseline recall 0). It writes the extrapolator choice to
   `tools/ml/map-completion/extrapolator-params.json` and prints the threshold.

   ```bash
   bun tools/ml/map-completion/evaluate.ts --split val --select-threshold \
     --data tools/ml/data/map-completion --out tools/ml/runs/map-completion/eval/val.json
   ```

   The tool does not edit the manifest. Copy the threshold (`threshold.value` in the report) into
   `metadata.decisionThreshold`:

   ```bash
   python - <<'EOF'
   import json; p = 'tools/ml/artifacts/map-completer/manifest.json'
   m = json.load(open(p)); m['metadata']['decisionThreshold'] = 0.73   # the selected value
   json.dump(m, open(p, 'w'), indent=2); open(p, 'a').write('\n')
   EOF
   ```

5. **Evaluate the held-out test split once**, with the frozen threshold (from the manifest, or
   `--threshold p`) and the frozen extrapolator (`--extrapolator-params`, default the file above).

   ```bash
   bun tools/ml/map-completion/evaluate.ts --split test \
     --data tools/ml/data/map-completion --out tools/ml/runs/map-completion/eval/test.json
   ```

   The report (`.json` plus a `.md` summary) gives precision, recall, FPR and F1 overall and per
   category with 95% bootstrap intervals, the recall gain over the extrapolator, forward-pass timing
   and `gates.sim` (`passed` or `failed`). Copy that into `metadata.gates.sim` the same way. Other
   flags: `--artifact dir`, `--layouts 0:300` (a sub-range, or the layouts to generate on the fly
   without `--data`), `--min-alignment 0..1`.

   `metadata.gates.real` stays `pending` until the real-room evaluation of doc 18 §3. The app adds
   the predicted A* soft cost only when both gates are `passed`.

## 9B exploration policy

1. **Train: behavior cloning, then PPO.** `ppo.py` launches `bun tools/ml/rl/worker.ts <job.json>`
   rollout workers itself (protocol `bb8-rl-rollout` v1); you never run the worker by hand. With a
   trained map-completer artifact (`--predicted auto`, the default) episodes include the 9A layer.

   ```bash
   # smoke test
   python tools/ml/rl/ppo.py --run-name smoke --iterations 2 --episodes-per-iter 4 --bc-episodes 4 \
     --bc-epochs 2 --val-episodes 4 --val-every 1 --no-export
   # the run that produced the bundled policy v1.0.0 (about 50 min on 4 CPU cores; doc 19)
   python tools/ml/rl/ppo.py --run-name v2 --iterations 150 --episodes-per-iter 32 --bc-episodes 64 \
     --workers 4 --predicted auto --model-version 1.0.0
   # continue an interrupted run
   python tools/ml/rl/ppo.py --run-name v2 --iterations 150 --resume
   ```

   Run directory `tools/ml/runs/rl/<run-name>/`: `config.json`, `policies/v<k>/` (every exported
   snapshot), `log.jsonl`, `last.pt`, `best.pt`. The best actor by validation mean return is
   exported to `tools/ml/artifacts/explore-policy/` with gates `pending`, and `reference.json` is
   regenerated. Useful flags: `--workers` (default 4), `--threads` (torch, default 2), `--seed`,
   `--gamma`, `--lam`, `--clip`, `--entropy`, `--lr`, `--critic-lr`, `--ppo-epochs`, `--minibatch`,
   `--bc-epochs`, `--bc-lr`, `--val-episodes`, `--val-every`, `--predicted auto|off|force`,
   `--max-duration-ms`, `--model-version` (default `1.0.0-<run-name>`), `--keep-rollouts`. See
   `--help`. The reward is `tools/ml/rl/reward-v1.json`.

2. **Evaluate against classic Explore** on the held-out test episodes and record the gate:

   ```bash
   bun tools/ml/rl/evaluate.ts --episodes 120 --workers 4 --predicted auto --out tools/ml/runs/rl/eval/v2 --write-gate
   ```

   Flags (no `--help`): `--policy dir` (default `tools/ml/artifacts/explore-policy`), `--episodes`
   (default 120; the gate needs ≥ 100), `--workers`, `--seed`, `--predicted auto|off|force`,
   `--out` (default `tools/ml/runs/rl/eval/latest`), `--write-gate`. It writes `report.json` and
   `report.md`; `--write-gate` sets `metadata.gates.sim` and `metadata.simEvaluation` in the
   policy's manifest without touching the weights. It refuses unless the episodes used the bundled
   map completer (`--predicted` must resolve to the model), and it stores that completer's hash in
   `simEvaluation.mapCompleterSha256`: the app shows the RL switch only when the policy passed and
   that hash matches the bundled completer, so retraining 9A means re-evaluating 9B.

The full record of the bundled models (data, commands, seeds, times and metrics) is
[`docs/19-ml-training-record.md`](../../docs/19-ml-training-record.md).

## Reference vectors

`train.py` and `ppo.py` regenerate `reference.json` after every export. Rerun it by hand only if
`weights.bin` changed some other way:

```bash
python tools/ml/common/reference.py tools/ml/artifacts/map-completer
python tools/ml/common/reference.py tools/ml/artifacts/explore-policy
```

Editing the manifest's metadata does not change the weights or their hash, so `reference.json`
stays valid. `app/src/brain/ml/forward.test.ts` (`bun test`) checks both artifacts against it.

## Bundle into the app

```bash
bun tools/ml/bundle.ts            # or: bun run ml:bundle
bun tools/ml/bundle.ts --check    # or: bun run check:ml-bundle (CI)
```

`bundle.ts` copies `manifest.json` and `weights.bin` of both artifacts into
`app/src/runtime/mlModels.generated.ts`, after checking the byte length and SHA-256. Rerun it after
every export and every manifest edit (threshold, gates). Then `cd app && bun test` and commit the
artifacts, the generated file and `map-completion/extrapolator-params.json` together. Only the JS
bundle changes: an EAS update or a new build carries it; no native rebuild is needed.

## Artifact layout

```
tools/ml/artifacts/<modelId>/
  manifest.json    format, versions, tensor table, weights SHA-256, metadata (doc 18 §2)
  weights.bin      little-endian Float32 tensors, in manifest order
  reference.json   2 input/output cases for the TypeScript forward test
  training.json    training summary (map-completer): data, hyperparameters, best epoch, wall time
```

`modelId` is `map-completer` or `explore-policy`. Gates live in the manifest:
`metadata.gates = { sim, real }`, each `pending`, `passed` or `failed`. A fresh export has both
`pending`. The app refuses an artifact with `metadata.untrained: true`; with any gate not
`passed`, the 9A prediction stays a display-only overlay and RL stays an opt-in experiment.
