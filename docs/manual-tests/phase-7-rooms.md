# Manual test: Phase 7 rooms (save a map, load it on another day)

- Doc: [07 §10](../07-slam.md#10-persistence-and-relocalization-phase-7), [09](../09-map-ui.md), ADR-026
- App build / phone / Android / BB-8:
- Estimated time: 20 minutes on day 1, 15 minutes on day 2

## Before starting

- [ ] Install a build that includes Rooms (2026-12-10 or later). No new native module, so the Phase 6 build's native side is enough, but install the new JS bundle.
- [ ] Mark BB-8's home spot on the floor with tape, with an arrow for the way it faces. Charge the robot.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Day 1. Connect at home, open Map and run **Explore** for about 5 minutes, then **Return home**. | A map of part of the room is drawn. | [ ] |
| 2 | Tap **Rooms**. | The sheet says "This map is not saved" and lists no rooms. | [ ] |
| 3 | Tap **Save room**, name it (for example "Living"), and save. | The room appears in the list with "Live", today's time and a size in meters. | [ ] |
| 4 | Close the app completely and open it again. Connect, open Map, then Rooms. | "Living" is still listed. The live map is empty and not saved. | [ ] |
| 5 | Day 2 (or at least a few hours later). Put BB-8 on the tape, facing the arrow. Connect, open Rooms, tap **Living**. | It asks you to put BB-8 on the home spot, facing the way it faced there. | [ ] |
| 6 | Tap **BB-8 is at home**. | The Map sheet opens with day 1's map and BB-8 at home on it. Rooms now says "This map: Living". | [ ] |
| 7 | Run **Explore** for about 5 minutes, then **Return home**. | New walls line up with day 1's walls; no wall appears doubled or turned. | [ ] |
| 8 | In Rooms, tap **Save**. | "Living" now shows the new time and, if the map grew, a larger size. | [ ] |
| 9 | Tap **Save as new**, name it "Test", then delete "Test" with **Delete** and confirm. | "Test" appears, then disappears; "Living" stays. | [ ] |
| 10 | Start a recording, stop it after a few seconds, and share the session file. | Its first line has `"room":{"id":"room-…","startedAtHome":true}`. | [ ] |

## Record

- Size of the room map after day 1 and day 2:
- How far off the walls looked on day 2 (step 7), in centimeters, and where:
- Any error shown in the Rooms sheet:
- Result: PASS / PASS WITH NOTES / FAIL

If day 2's walls look doubled, put BB-8 back on the tape more carefully and repeat steps 5 to 7 once. Note both results: the placement is the only alignment the map gets.
