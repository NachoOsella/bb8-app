# Manual test: assumed walls and Tour

- **Task / phase:** [ADR-050](../01-decisions.md) (Phase 10 opt-in, Map options → Tour)
- **App commit / version:** <hash of the build>
- **Estimated preparation:** 15 minutes

## Before starting

- [ ] BB-8 charged (at least 15 minutes on the base) and off the base.
- [ ] Official app closed and no other device connected to the BB-8.
- [ ] Phone has the latest build (`bunx expo run:android`): this change needs a new APK.
- [ ] Floor cleared: a room of about 3 × 3 m with at least one straight wall 1.5 m long or more, and a table or chairs in it.
- [ ] Session recording enabled.
- [ ] Menu → Experimental → **Smarter exploring** on.
- [ ] Tape measure.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Put BB-8 on its home spot, aim it, open the Map and tap **Explore**. Watch the first straight wall it reaches. | After two touches along the wall (about 40 cm apart) a straight wall appears on the map through both and past them, and BB-8 leaves that wall instead of touching it every 10–20 cm. | [ ] |
| 2 | Watch the line it drew against the real wall. | The drawn wall lies on the real one (within about 10 cm), not across the room. If it points into the room, mark it (**Bump** on Drive) and note the time: the impact direction may be mirrored. | [ ] |
| 3 | Watch BB-8 near the chairs. | A chair leg does not become a long wall that closes a gap BB-8 could drive through. | [ ] |
| 4 | Let it explore for 3–4 minutes, then tap **Go home**. | It drives home and stops on the home spot. | [ ] |
| 5 | Open **More → Map options**. | A *Drive* group shows **Tour** with "Drives around the floor it already mapped, then goes home." | [ ] |
| 6 | Tap **Tour**. | The panel closes, the HUD reads *Touring*, the lit key reads **Stop tour**, and BB-8 drives over floor already on the map, not into unknown floor. | [ ] |
| 7 | Count the bumps during the tour. | Few bumps (in the simulator about 3 per 90 s, mostly chair and table legs); it does not get stuck under the table. | [ ] |
| 8 | Wait for the tour to end (about 90 s). | It goes home by itself and the HUD says it arrived. | [ ] |
| 9 | Start a tour again and tap **Go home** after 20 s. | It stops touring and drives home. | [ ] |
| 10 | Start a tour again and press **STOP**. | BB-8 stops at once and the mode ends. | [ ] |
| 11 | **Clear map** (Map options), then tap **Tour**. | It does not start and the Map says "Map some floor first, then tour". | [ ] |

## Measurements to record

| Measurement | Value |
|---|---|
| Bumps during the first 3 minutes of Explore | |
| Distance between consecutive touches on the first long wall (cm) | |
| Bumps during one 90 s tour | |
| Distance from the home spot after the tour ends (cm) | |

## What to do if something fails

- Record the step, what happened, and the approximate time.
- Use the app's **Mark** button when the problem occurs (it is saved in the session).
- Do not retry more than twice; export the session anyway.

## Report

- Recorded session: `recordings/<file>.ndjson`
- Result: PASS / PASS WITH NOTES / FAIL
- Notes:
