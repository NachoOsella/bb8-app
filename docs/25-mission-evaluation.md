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
labels set `BB8_TEACHER=1`. On selected decisions the tutor replays the prefix with the same geometry
model, requires matching features and mask, and tries two or three legal alternatives over 25 s.
A replay that misses the decision or diverges falls back to the fast tutor. The v2 training recipe
limits branching to two attempts per DAgger mission. The score uses coverage,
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
| `heuristic-p10` | The pre-Phase-11 planner: `brain/autonomy/` frozen at commit `ee3f506` in `tools/ml/phase10/p10/` (ADR-043) |
| `heuristic-p11-off` | Current `Phase10Explore` with all four switches below off; the 11B pool and scoring and the 11E hypotheses remain |
| `heuristic-legacy` | Current planner minus the unified home plan (`useUnifiedHomePlan: false`, legacy reserve formula) |
| `heuristic-lookahead` | Current planner minus Lookahead-2 (`useLookahead: false`) |
| `heuristic-zonegraph` | Current planner minus zone-graph routing (`useZoneGraphRouting: false`: `ReturnToZone` aims at the zone anchor, no home Route C) |
| `heuristic-recovery` | Current planner minus the recovery ladder (`useRecoveryLadder: false`; the stale-telemetry halt stays) |
| `heuristic` | `Phase10Explore` with all Phase 11 defaults |

The ablations and `heuristic-p10` run only when named in `--variants`; the default set is
unchanged. `heuristic-p10` has no `DecisionTrace`, so its funnel and zone diagnostics are empty and
it takes no geometry model.

**Checking `heuristic-p10`.** It is only valid while everything it imports from `app/src/`
(planning, behaviors, map, simulator) behaves as at `ee3f506`. After a change there, compare it
with that commit:

```sh
git worktree add /tmp/ee3f506 ee3f506 && (cd /tmp/ee3f506/app && bun install --frozen-lockfile)
# Run the same stages and seeds with mission() from both trees ('{}' there, { planner: 'p10' } here)
# and compare every decision's features and mask and the final metrics.
git worktree remove /tmp/ee3f506
```

After the opt-in docking change, all 1,510 decision features and masks across stages
1, 4, 7, 8, 9, 10 × seeds 1200–1217 matched the original `ee3f506` planner. The evaluation
metrics changed with ADR-041. Comparing to the old x-coordinate rule, 52 missions differed
in zone entry times and one (9/1210) also differed in entered count, zone fraction and score.
Under today's common evaluator, all 108 frozen planner metric rows matched their pre-change
values exactly.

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

### 6.5 First paired comparison (small) and pending benchmark

A small paired run on 2026-12-12, validation split, stages 1, 4, 7, 8, 9, 10 × seeds 1200–1205
(36 missions per variant, 6 per stage), no model, default noise and battery:

```sh
bun tools/ml/phase10/evaluate.ts --stages 1,4,7,8,9,10 --episodes 6 --seed-start 1200 \
  --variants heuristic-p10,heuristic-p11-off,heuristic-legacy,heuristic-lookahead,heuristic-zonegraph,heuristic-recovery,heuristic \
  --out "$OUT/ablation-val.json"
python3 tools/ml/phase10/summarize.py "$OUT/ablation-val.json" --reference heuristic-p10 --out "$OUT/summary.json"
```

| Variant | Success | Coverage | Zones + home | Useful zones + home | Actually home | False home | Contacts | Time (s) |
|---|--:|--:|--:|--:|--:|--:|--:|--:|
| `heuristic-p10` (pre-Phase-11) | 0.28 | 0.358 | 0.47 | 0.42 | 0.83 | 0.17 | 71 | 127 |
| `heuristic-p11-off` | 0.08 | 0.154 | 0.33 | 0.31 | 0.89 | 0.11 | 33 | 120 |
| `heuristic-legacy` | 0.17 | 0.183 | 0.33 | 0.31 | 0.86 | 0.14 | 39 | 103 |
| `heuristic-lookahead` | 0.14 | 0.217 | 0.44 | 0.39 | 0.89 | 0.08 | 54 | 158 |
| `heuristic-zonegraph` | 0.17 | 0.227 | 0.36 | 0.33 | 0.89 | 0.11 | 53 | 123 |
| `heuristic-recovery` | 0.19 | 0.265 | 0.42 | 0.39 | 0.94 | 0.06 | 66 | 167 |
| `heuristic` (Phase 11) | 0.17 | 0.227 | 0.36 | 0.33 | 0.89 | 0.11 | 53 | 123 |

Paired difference `heuristic` − `heuristic-p10` (mean, 95% seed-cluster interval): coverage −0.131
[−0.183, −0.081], zones + home −0.125 [−0.208, −0.042], actually home +0.056 [0.000, +0.111],
false home −0.056 [−0.111, 0.000]. By stage, coverage drops on 1, 4, 7 and 8 (0.775 → 0.580,
0.581 → 0.324, 0.335 → 0.199, 0.300 → 0.127) and is about level on 9 and 10, where both are low.

Reading, with only 6 seeds per stage:

- On these seeds the Phase 11 planner explores less than the planner it replaced and returns home
  slightly more reliably. Every ablation still loses coverage to `heuristic-p10`, and so does
  `heuristic-p11-off`, so most of the gap comes from what no switch turns off: the 11B pool and
  scoring and the 11E hypothesis changes.
- `heuristic-zonegraph` is identical to `heuristic` in all 36 missions: on stages 7–10 no decision
  (948) produced a `ReturnToZone` candidate or a `graph` home route, so the zone-graph routing is
  never exercised on these seeds.
- Removing the recovery ladder raises coverage and true home here; removing lookahead raises
  coverage. Neither is significant on zones + home with this sample.

This is not the benchmark the phase needs: the full comparison is Classic vs `heuristic-p10` vs
`heuristic` and the ablations on validation seeds of stages 1–18 with the funnel and taxonomy, with
`--test` kept closed until a candidate is frozen. This initial run preceded the development work in §6.6.

### 6.6 Wave 6A diagnosis and paired validation

The §6.5 table is historical. Replaying `4ed3453` reproduced it. We then used 1200–1205 for
development. All runs below use the validation split with no model, the same six stages and
the same frozen comparator. The sealed test split stayed closed. Intervals use the paired
seed bootstrap in §6.5 (2,000 resamples, keeping stages together). As in `summarize.py`, the
zones + home difference covers stages 7–10, while raw table means include every stage.

On the original 36 missions, Phase 11 picked an interior probe first 29 times. The frozen planner
traced first all 36 times. On stage 1 seed 1200 the first trace moved from 13 s to 82 s after
12 interior selections. Across the block the trace tasks occupied 1,068 s versus 1,776 s and
accounted for 6.53 versus 11.87 summed coverage gain measured between decisions. Interior probes
took 2,033 s for 0.95 gain. Of 886 interior selections, 694 had a score of exactly one, as did
211 of 216 opening selections. First return averaged 111 s versus 95 s. Of the 36 returns, 17
had no alternative, 12 won selection and 7 hit budget. The loss started before the return.

Of 586 level ≥ 2 directives during exploration, 399 classified orbiting and 177 boxed-in.
375 hit tasks at most 100 ms old. The ladder already recorded escalation, and the caller
charged the same side again on every tick. Using window-local area and density and acting once
per escalation reduced decisions per mission from 35.3 to 28.1. Alone this raised coverage by
0.040 [−0.012, +0.086], zones + home by 0.042 [0, +0.125], true return by 0.028
[−0.083, +0.167] and reduced false home by 0.028 [−0.167, +0.083]. Stalls rose from 0.25
to 0.72 with the old scoring, so this alone did not resolve the regression.

Scoring v2 (ADR-035) added another 0.140 coverage [+0.032, +0.247] over recovery alone,
+0.292 zones + home [+0.167, +0.417] and zero mean change in actual and false home
[−0.083, +0.083] each. On 1206–1217 the corresponding changes were +0.109 [+0.069, +0.154],
+0.250 [+0.146, +0.354], +0.028 [−0.069, +0.111] and −0.014 [−0.097, +0.083].
On the original block, contact credit alone with recovery reached 0.346 coverage. Limiting
lookahead to the remaining score range brought it to 0.407. All 36 missions now trace first.
No interior or opening selection saturated. No trace lasted under 0.2 s, down from 33 of 99.
First return averaged 123 s (21 no alternative, 9 selected, 6 budget). The candidate cap,
hypotheses, home gates and safety checks did not change.

The final change requests a 4 cm docking radius only inside the experimental planner.
Versus 6 cm this reduced mean final distance by 1.0 cm [0.8, 1.4] on 1200–1205 and 0.7 cm
[0.4, 1.0] on 1206–1217. True and false return did not change on the first block. On the
second, true return rose 0.014 [0, +0.042] and false return fell 0.014 [−0.042, 0].
Coverage, zones + home and contact counts did not change on either block. A tighter 3 cm
trial lost one actual arrival on the first block. Check physical stop error, overshoot and
declarations with [Phase 13A session C](manual-tests/phase-13a-calibration.md).

| Validation seeds | Planner | Success | Coverage | Zones + home | Useful + home | Actual home | False home | Contacts | Final error (m) |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1200–05 | Frozen P10 | .278 | .358 | .472 | .417 | .833 | .167 | 70.9 | .105 |
| 1200–05 | P11 before | .167 | .227 | .361 | .333 | .889 | .111 | 52.6 | .078 |
| 1200–05 | P11 after | .306 | .407 | .611 | .444 | .917 | .083 | 105.4 | .069 |
| 1206–17 | Frozen P10 | .319 | .346 | .472 | .361 | .903 | .083 | 66.5 | .104 |
| 1206–17 | P11 before | .208 | .250 | .403 | .292 | .875 | .111 | 55.8 | .091 |
| 1206–17 | P11 after | .403 | .422 | .583 | .431 | .889 | .097 | 101.6 | .119 |

| After − frozen P10, paired 95% intervals | 1200–05 (36) | 1206–17 (72) |
|---|---:|---:|
| Coverage | +.049 [.001, .097] | +.076 [.040, .115] |
| Zones + home, stages 7–10 | +.208 [0, .375] | +.188 [.125, .250] |
| Actual home | +.083 [0, .194] | −.014 [−.083, .069] |
| False home | −.083 [−.194, 0] | +.014 [−.069, .083] |
| Contacts | +34.6 [19.2, 49.2] | +35.1 [26.5, 44.8] |

Over the 108 pairs coverage rose .067 [.037, .097] and actual home rose .019 [−.046, .083].
The second block still missed P10 by one true return and one extra false arrival. Both
blocks show more contacts. These results leave the release gate open.

Because 1206–1217 was inspected during development, we froze the changes and ran another
72 validation pairs on 1218–1229. Coverage rose .371 → .471 (+.100 [.055, .147]), zones + home
.542 → .667 (multi-room +.188 [.062, .312]), actual home .958 → .972 (+.014 [−.028, .056])
and false home fell .042 → .028 (−.014 [−.056, .028]). Contacts rose 72.9 → 117.3
(+44.4 [34.2, 55.8]) and stalls .167 → .458 (+.292 [.042, .556]). No further tuning followed.

**Passages.** On 1200–1205 the 42 truth portals with evidence rose from 10 to 28, selected
from 7 to 18, crossed from 9 to 27 and recorded in memory from 0 to 4. Primary
`MISS_STRUCTURE` fell 22 → 12 while `CROSS_UNRECORDED` rose 2 → 7. On stages 7–10 there were
17 `ReturnToZone` proposals in 505 decisions (15 kept, none selected). On 1206–1217 there
were 112 in 1,152 decisions (94 kept, 4 selected). Disabling graph routing changed three
missions on that block, with a mean coverage difference of .002 [0, .005] in favor of
disabling it, no change in actual or false home. No graph home route won. Only 100 of the
1,657 decisions had a non-home active zone. Route C needs a connected passage chain,
validated free legs and a competitive ETA against the known and breadcrumb plans. Simulator
crossings alone cannot establish those conditions. The trace does not distinguish each rejection.

**Rejected trials.** After strict A* escape failed, allowing one positive-clearance cardinal
step at equal clearance for exploration proposals gained .057 coverage [.037, .078] but lost
a true arrival (−.028 [−.083, 0], stage 10 seed 1201, six stalls). Allowing up to three
gained .090 [.058, .123] but lost two true arrivals and added 31.5 contacts per mission.
Q34 remains open. On this same development block, ending a trace after two consecutive
known contacts instead of four reduced contacts from 105 to 90, but coverage fell .407 → .372
and actual home .917 → .861. Shortening the trace timeout to 30 s or increasing straight-wall
sample spacing also lost true arrivals. None of those changes shipped.

Reproduce each block with the corresponding start and count. Use `4ed3453` for the before rows.

```sh
for pair in 1200:6 1206:12 1218:12; do
  start=${pair%:*}
  bun tools/ml/phase10/evaluate.ts --workers 7 --stages 1,4,7,8,9,10 \
    --episodes "${pair#*:}" --seed-start "$start" --variants heuristic-p10,heuristic \
    --out "$OUT/wave6a-$start.json"
  python3 tools/ml/phase10/summarize.py "$OUT/wave6a-$start.json" \
    --reference heuristic-p10 --out "$OUT/wave6a-$start-summary.json"
done
```
