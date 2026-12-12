# 25 — Phase 10 simulator and evaluation

See [robot behavior](23-autonomy.md), [training](24-training.md), [manual acceptance](manual-tests/phase-10.md)
and ADR-032. Phase 12C scenarios and the mission diagnostics are in §6 (ADR-041). See the [training record](26-phase10-training-record.md) for measurements;
there is no Phase 10 hardware acceptance evidence.

## 1. Reproducible checks

Run from the root after `cd app && bun install --frozen-lockfile && cd ..`.

```sh
bun run check:phase10
bun run ml:phase10-eval --episodes 2 --stages 1,7,10 --seconds 90 --out /tmp/smoke.json
bun run ml:phase10-eval --episodes 12 --v1 --out /tmp/validation.json
```

The first command exercises a long-lived simulator through two identical JSONL episodes and checks
legal teacher choices, finite values, terminal transitions and repeatability. No Python or learning is
involved. The second is a time-limited smoke run. A truncated mission is not a return-home measurement.
The third compares raw Classic, Classic with improved localization, the deterministic Phase 10
ranker, and the shipped 9B policy with the trained 9A predictor. Only raw Classic disables corrected
odometry and persistent return. All variants share layout, battery and noise seed.
Actions change subsequent physics and therefore may change which random draws are consumed.

After training, add `--policy PATH` for the exported GRU directory and, if used, `--map PATH` for its
matching map v2 directory. The evaluator rejects a mismatched map hash. Use validation layouts during
development. Reserve `--test` for a frozen candidate. Save the JSON, commit, machine, versions and hashes
together. Run the nominal and stress cases separately. Example for a policy trained without map v2:

```sh
bun run ml:phase10-eval --test --episodes 120 --policy "$POLICY" --noise 0 --out /tmp/nominal.json
bun run ml:phase10-eval --test --episodes 120 --policy "$POLICY" --noise 15 --out /tmp/noisy.json
```

Use `--variants classic-raw,classic,heuristic-legacy,heuristic,v1,gru` to select available variants (the learned
variants require their corresponding flags), and `--seed-start INDEX` to split large runs without
repeating seeds. Per-mission wall coverage is sampled at 30, 60, 90, 120 and 180 s; a finished
mission carries its final coverage forward, without counting additional progress.

The JSON includes paired confidence intervals using whole seed clusters, since several stages
reuse a layout. Use `python tools/ml/phase10/summarize.py REPORTS --out SUMMARY` to join disjoint
stage or seed windows before calculating overall intervals. With a frozen model pair,
`--ablate map,memory` adds diagnostics with hints removed or state reset each decision; these
are not alternate release configurations.

These reports never write a gate. Review paired episode differences by stage and worst seeds before
drawing conclusions. Do not replace the Phase 9 and doc 21 gates with a short curriculum run. A result
on the simulator alone does not qualify a model for use on the phone.

## 2. Scenarios and calibration

The stage number and layout index determine an episode. The existing disjoint train, val and test seed
ranges remain in force. For stages 1–6 the selected room family is fixed, with up to 166,666 unique
indices per family. Stages 7–10 construct connected layouts directly. See
[scenarios.ts](../tools/ml/phase10/scenarios.ts).

| Stage | Task | Minimum coverage for the curriculum |
|---|---|---|
| 1 | Empty rectangle, ideal odometry | 25% |
| 2 | Empty rectangle, randomized odometry | 35% |
| 3 | More complete perimeter | 50% |
| 4 | Repeated visits around a box | 50% |
| 5 | L-shaped rooms | 50% |
| 6 | Clutter and table legs | 45% |
| 7 | Two zones, one doorway | 40% |
| 8 | Three zones, two doorways | 40% |
| 9 | Concave furniture, drive dynamics, accurate return | 35% |
| 10 | Changed floor plan, lost events and noisy contacts | 30% |
| 11–18 | Phase 12C families, evaluation only (§6.1) | — |

Every stage also requires at least 65% wall precision and entry into all connected zones. Stages 9–10
require declared arrival within 15 cm of physical home. These are progression thresholds, not release
targets. Arrival in a zone means crossing the divider by 15 cm in simulator truth, independent of the
planner's beliefs. Stage 10 drops an 800 ms block of sensor events and every sixth to thirteenth reported
collision. A circular object appears after 70 s once clear of the robot. This exercises missing observations
in the simulator. The app's separate watchdog still stops motion on a live sensor timeout.

To calibrate, follow the [dedicated recording procedure](manual-tests/phase-10.md), then run
`bun tools/ml/phase10/calibrate.ts recording.ndjson`. Compare the circular direction bias and dispersion
per side with the physical setup. A bias of at least 15° in any group suppresses the proposed RMS noise
value. Verify axes and alignment before using `--noise DEGREES`. This diagnostic reads decoded events.
Confirm questionable sessions by replaying the raw packets per [doc 11](11-session-recording-replay.md).
It does not change defaults. All noise parameters remain provisional.

## 3. Teacher and credit assignment

A long-lived Bun simulator advances at 100 ms ticks. Each high-level decision exchanges a JSON line with
the Python trainer. A reset starts a fresh episode. A step supplies one legal slot. The response includes
the preceding transition's elapsed seconds and reward, the next 304 policy features, a 12-slot mask and
eight privileged critic values. The terminal frame has an empty mask. Only the simulator and critic see
true coverage, precision, free coverage, home distance, battery fraction, pose error, zone progress and
stuck time. The policy receives only on-device observations.

The default teacher casts rays in truth along candidate bearings, looks for unmapped surfaces and
prioritizes recovery or return using true pose error and remaining time. It also checks alignment
and obstruction toward the next simulated doorway, prior visits, failures and contact cost. For expensive counterfactual
labels set `BB8_TEACHER=1`. This replays each decision prefix from its seed, substitutes each valid
candidate and then follows the heuristic for up to 30 simulated seconds. The score uses coverage,
contacts, position error and arrival. The cost grows with episode length and branching factor.

Reward v3 in [mission.ts](../tools/ml/phase10/mission.ts) is the difference between successive scores.
It measures current accurate wall and free coverage, new zones, perimeter closure, false walls, contacts,
drift, rotation, lost time and duration. A return bonus requires leaving home and scales with both coverage
and precision. Reaching room three earns two additional points once. Completing all connected rooms and
returning after departure adds up to three points scaled by progress. False arrivals, repeated
contacts, stall events and stalled duration carry explicit costs. First time to 80% is sampled once per second.
Total contacts count physical impacts plus soft contacts. Wall cells per exploring contact uses reported
exploration collisions, as in 9B. The JSON keeps the raw metrics for each seed.

Add `--previous-policy DIR --previous-map DIR` to evaluate the prior research pair on the same
missions. The evaluator checks the pair hash. V3 reports separate voluntary return decisions,
single-choice returns at zero reserve and single-choice returns with reserve remaining. These are
observations of the action mask. A controller intervention outside the callback can bypass all three.
The return budget, hardware protections and runtime planner are unchanged. The summary accepts
older reports separately and rejects pooling across reward versions or different model pairs.

## 4. Release review

Treat 90% coverage, 95% precision, 98% declared arrival, 95% true arrival within 15 cm, median home
error at most 7 cm, 80% simple-room coverage within 90 s, 40% fewer contacts, 50% less rotation,
90% connected-zone discovery and 95% recovery as proposed targets. Report failures and confidence
intervals, including runs that never reach a target. A stall here means 5 s without moving beyond
12 cm of the last checkpoint. Recovery means subsequently leaving that radius. Neither the stall
metric nor the loop-closure proxy alone proves that the robot understood the room.

## 5. Integration smoke run, 2026-12-12

Command: `bun run ml:phase10-eval --episodes 1 --out /tmp/bb8-p10-final.json`. One validation index
(0) per stage, ten paired missions, no learned Phase 10 weights. Both planners used corrected localization.
The stage-specific noise and termination rules were active. Stages 1–3 share an empty-room layout.
These sample means do not estimate generalization or establish a gate.

| Measure | Classic | Phase 10 deterministic |
|---|---:|---:|
| Declared arrival within 15 cm in truth | 5/10 | 7/10 |
| Final wall coverage | 43.1% | 36.9% |
| Wall precision | 62.9% | 82.4% |
| Physical impacts + soft contacts | 110.3 | 73.1 |
| Episode length (s) | 574.8 | 112.6 |
| All zones entered on stages 7–10 | 1/4 | 0/4 |

The deterministic planner returned earlier, so the lower raw count of impacts does not demonstrate
better contact efficiency. Inspect premature returns and incomplete connected layouts before promotion.
Run multiple paired seeds, fixed-time coverage curves and the hardware checklist before any release decision.

## 6. Phase 11/12C evaluation additions (ADR-041)

### 6.1 Polygon truth, separated seeds and new families

Every scenario returns a `truthLayout`: room polygons, oriented portals (optionally with open
intervals in ms), the home zone, a `familyId` and a `canonicalSignature`. Zone visits are judged by
point-in-polygon on the true trajectory, so reaching room 5 does not count rooms 2–4. A room counts
as *useful* when the robot covered at least 2 of its 4 quadrant sectors and 12% of its interior.

`deriveScenarioSeeds` splits one base seed into geometry, dynamics, fault and policy seeds. A
`Scenario` may override `dynamicsSeed`, `faultSeed` or `policySeed` to rerun one geometry under other
noise. Stages 1–10 keep their previous draws bit for bit.

Stages 11–18 (or an explicit `family`) build one family each, with a random 0/90/180/270° rotation
and optional reflection applied coherently to the room and its truth:

| Stage | Family | Exercises |
|---:|---|---|
| 11 | `t-house-central` | T-shaped layout around a central stem, several portals |
| 12 | `two-doors` | Two passages between the same pair of rooms |
| 13 | `symmetric-rooms` | Two look-alike rooms joined by a corridor (false loop closures) |
| 14 | `hallway-niche` | Corridor with a dead-end niche |
| 15 | `table-chairs` | Table and chair legs, no portal |
| 16 | `displaced-obstacle` | Two rooms whose boxes are shifted by the fault seed |
| 17 | `closing-door` | A portal that closes 40–65 s into the mission |
| 18 | `oblique-wall` | A non-axis-aligned wall |

The training curriculum still ends at stage 10 (`curriculum.py`); stages 11–18 are for evaluation.

### 6.2 Variants

| Variant | Planner |
|---|---|
| `classic-raw` | Classic `Explore`, raw odometry, no persistent return |
| `classic` | Classic `Explore` with corrected localization |
| `heuristic-legacy` | `Phase10Explore` with `useUnifiedHomePlan: false` (legacy reserve formula); every other Phase 11 module stays on |
| `heuristic` | `Phase10Explore` with all Phase 11 defaults |

`heuristic-legacy` is not the pre-Phase-11 planner: the candidate pool, lookahead, zone graph and
recovery ladder are active in both. A comparison against the pre-Phase-11 planner needs a run on
commit `ee3f506`.

### 6.3 Doorway funnel and causal failure taxonomy

For each truth portal the mission records whether it reached each step of the funnel:

`hadEvidence` → `hadHypothesis` → `hadCandidate` → `survivedTop12` → `selected` → `crossed` → `recordedInMemory`

Each mission gets one `primaryFailureCode` and a list of `secondaryFailureFlags`:

| Code | Meaning |
|---|---|
| `NONE` | Success, all zones visited, no false arrival |
| `MISS_STRUCTURE` | A frontier portal never produced an opening hypothesis |
| `MISS_CANDIDATE` | Hypothesis existed but no candidate targeted it |
| `PRUNED` | Candidate existed but did not survive the 12-slot cut |
| `BUDGET_FORCED` | Not selected while the reserve or battery forced a return |
| `NO_ALTERNATIVE` | Not selected because only `ReturnHome` was legal with reserve left |
| `NOT_SELECTED` | Selected another candidate with no budget pressure |
| `EXEC_FAILED` | Selected but not physically crossed |
| `CROSS_UNRECORDED` | Crossed in truth but not recorded in session memory |
| `WRONG_ZONE` | Memory registered the robot in the wrong zone |
| `FALSE_HOME` | Declared home without being there in truth |

Portal failures take priority from the earliest funnel step. Rows also carry `usefulZonesAndHome`
(all rooms useful, true home reached after departing), `rawHomeEtaS` (count, min, max, first return,
how often the raw ETA exceeded 60 s, minimum reserve) and tutor statistics (decisions, branched
decisions, best target outside the mask, mean margin). Pass `includeDecisionTraces` to
`mission()` to keep the full `DecisionTrace` list. `summarize.py` aggregates the taxonomy, the
funnel (overall and for stages 7–10), the raw ETA and `usefulZonesAndHomeRatio`.

### 6.4 Checks

```sh
bun tools/ml/phase10/check_phase12c.ts
bun test tools/ml/phase10/truth_layout.test.ts
```

The first script checks, in about a second: (a) moving from room 1 straight into room 5 marks only
{1, 5}, and a 10 cm poke is not useful work; (b) all eight families, rotated and reflected, are
physically connected at 5 cm resolution with home in its home zone and an unchanged canonical
signature; (c) object-level doorway matching is one-to-one (`evaluateDoorObjects`, duplicates
count as false positives); (d) one connected mission per variant (`heuristic-legacy`, `heuristic`)
produces a failure code, a decision trace and a funnel. It is a schema and invariant check, not a
benchmark. The second is a fast polygon-truth test outside `bun run test`.

### 6.5 Pending benchmark

No paired benchmark of the Phase 11 planner has been run. The planned comparison is Classic vs
`heuristic-legacy` (H0) vs `heuristic` (H1) on validation seeds of stages 1–18, reporting the
funnel, the failure taxonomy and paired seed-cluster intervals, with `--test` kept closed until a
candidate is frozen.
