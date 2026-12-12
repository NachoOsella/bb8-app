# Manual test: Phase 9 ML (predicted walls overlay, Classic / RL explore)

- **Task / phase:** Phase 9 ([doc 18](../18-ml-map-exploration.md), ADR-028)
- **App commit / version:**
- **Phone / Android / BB-8:**
- **Estimated preparation:** 10 minutes; test about 30 minutes

The models are pure TypeScript inside the JS bundle: **no native code changed**, so an APK from Phase 8 or later only needs the new JS (Metro / `bunx --bun expo start --dev-client`). Rebuild the APK only if this branch also changed native code (it should not have).

Both models ship **inactive**: predicted walls are a display-only research overlay (they never block A*, and add no route cost while the model's real-room gate is pending), and Explore stays Classic unless you pick RL.

## Before starting

- [ ] BB-8 charged (at least 15 minutes on the base) and off the base.
- [ ] Official app closed and no other device connected to the BB-8.
- [ ] Phone has this branch's JS bundle loaded (see above).
- [ ] Floor cleared: one room of about 2 × 3 m with at least two walls and one piece of furniture. Mark home with tape.
- [ ] Session recording enabled (Drive → **Record**) before step 3.
- [ ] Note which model versions the build carries: `app/src/runtime/mlModels.generated.ts` (first comment of each model).

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Connect. Open **Map**, wait 1 s. | With the models in this release, **no** *Explore with* Classic / RL choice appears in **More** (Map options), because the policy failed its simulator gate (a pass for the safety check). With a policy that passed, the choice appears with **Classic** selected and RL marked experimental. | [ ] |
| 2 | Menu → Experimental → **Predicted walls** → On. | The switch reads **On** and no warning text appears under it. Opening it again later must not lag. | [ ] |
| 3 | Start recording. Drive BB-8 gently along one wall and into it once, then stop. Open Map. | Within about 2 s of stopping (and soon after the bump), faint cyan **hatched** cells appear in unexplored space near BB-8. They look clearly different from solid confirmed walls. Write down whether they line up with real walls/furniture. | [ ] |
| 4 | Drive around with the joystick for 30 s while watching Drive. | Driving feels exactly as before: no stutter or delayed stops. (Predictions only run when no finger is on the joystick.) | [ ] |
| 5 | On Map, Tap-to-Go to a free spot whose straight path crosses hatched cells. | BB-8 plans and goes as before; hatched cells never block the route or the tap. | [ ] |
| 6 | Tap More → **I'm at home** with BB-8 on its spot. Then More → Rooms → load a saved room (if any). | The hatched cells disappear at once each time, and come back about 2 s later. | [ ] |
| 7 | Menu → Experimental → **Predicted walls** → Off. | Hatched cells disappear; nothing else on the map changes. | [ ] |
| 8 | Map → More → **Classic**, tap **Explore**, let it run 30 s, then **Stop exploring**. | Classic Explore behaves as in Phase 6. | [ ] |
| 9 | (Skip 9–11 if no switch appeared in step 1.) Pick **RL**, put BB-8 at home, tap **Explore**. | BB-8 explores; the HUD card shows *Exploring* (or *Finding its place*). Press **STOP** and the **Stop exploring** key once each during the run: BB-8 stops **instantly** every time. | [ ] |
| 10 | While RL explores, tap More → **Classic**. | Explore restarts the classic way at once; no jerk or runaway. | [ ] |
| 11 | RL explore until the battery reaches Low (or simulate by running a long session). | BB-8 returns home as in classic mode; critical battery still stops it. | [ ] |
| 12 | Stop recording and share the session. Open the `.ndjson` on a PC. | Header `ml.mapCompleter` and `ml.exploration` show modelId, modelVersion and weightsSha256 of the models in use, and `exploration.policy` is `rl` when RL was selected at recording start. There are `{"k":"ml","event":"loaded",…}` lines for models loaded during the recording and `"event":"decision"` lines with an `action` during RL. `bun run replay -- <file>` still parses it. | [ ] |

## Measurements to record

| Measurement | Value |
|---|---|
| Hatched cells that matched a real wall/furniture vs. invented (rough count, step 3) | |
| Any visible stutter on the map when a prediction lands (yes/no) | |
| Warning text under Predicted walls, if any (it reports a too-slow or failed prediction) | |
| RL run: time until it stopped, collisions, returned home (yes/no) | |

## What to do if something fails

- Record the step, what happened, and the approximate time.
- Use the app's **Mark** button when the problem occurs (it is saved in the session).
- If BB-8 does not stop on STOP in RL mode, pick it up, record it, and do not repeat the RL steps.
- If Menu → Experimental shows "Predicted walls turned off: one prediction took … ms", note the number: it means inference is too slow on this phone (budget 200 ms) and the overlay stays off until reconnect.
- Do not retry more than twice; export the session anyway.

## Report

- Recorded session: `recordings/<file>.ndjson`
- Result: PASS / PASS WITH NOTES / FAIL
- Notes:
