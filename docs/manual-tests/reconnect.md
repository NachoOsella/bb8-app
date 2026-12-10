# Manual test: Reconnect after a drop, keeping the map

- Decision: [ADR-024](../01-decisions.md#adr-024--reconnect-on-its-own-after-an-unexpected-drop-and-keep-the-map)
- App build / phone / Android / BB-8:
- Estimated time: 10 minutes

## Before starting

- [ ] Install a build that includes ADR-024. Charge BB-8 and clear a flat area. Mark BB-8's home spot and facing on the floor.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Connect at home, open Map and drive a loop of about 2 m. Stop. | The path and map show the loop. | [ ] |
| 2 | Walk away with the phone until the link drops (or turn BB-8's power off and on). Come back. | The connect screen shows "Connection lost — reconnecting…" and connects again within about 12 s, with no tap. BB-8 does not move by itself. | [ ] |
| 3 | Open Map. | The loop from step 1 is still there. The notice says "Reconnected — place at home", and Explore and Tap-to-Go do nothing. | [ ] |
| 4 | Put BB-8 on its home spot, facing as at the start, and tap **I'm at home**. Drive a short line. | The notice clears. The new path starts at home and lines up with the old map. | [ ] |
| 5 | Tap Disconnect, then connect again. | No automatic retry after the Disconnect. The new connection starts with an empty map. | [ ] |
| 6 | Drop the link again (step 2), and tap Disconnect on the connect screen while it waits to retry. | No further retries. | [ ] |

## Record

- Time from the drop to ready (step 2):
- Did BB-8 move during the reconnect:
- Offset between the old map and the new path after **I'm at home** (step 4):
- Result: PASS / PASS WITH NOTES / FAIL
