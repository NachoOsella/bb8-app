# Manual test: HUD look and steering

- Phase: ADR-022 (redesign and joystick frame)
- App build / commit:
- Estimated time: 10 minutes

## Before starting

- [ ] Rebuild if the Phase 4 build is not installed yet: from `app/`, `bunx --bun expo run:android`. Otherwise `bun run start` is enough.
- [ ] Charge BB-8, clear a flat 2 m by 2 m area, and set **Max speed** to Slow (50).

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Open the app and scan. | Dark console with square, technical lettering (Exo 2). The sweep turns while scanning and BB-8 appears on the scope. | [ ] |
| 2 | Connect. Walk around BB-8. | Its **blue back light is on**. On the dial, FRONT is at the top and the blue dot at the bottom. | [ ] |
| 3 | Steer from **BB-8**. Push straight up, then release. | BB-8 leaves **with the blue light behind it**, whichever way it was facing. If it leaves toward the blue light or sideways, the test fails: note which way. | [ ] |
| 4 | Push right and hold 2 s. Release. Push up. | It turns to its right and goes straight, without spinning on. On release the dial turns until FRONT is up again. Pushing up continues the same way. | [ ] |
| 5 | Turn BB-8 a quarter turn with a push, send the app to the background, come back within 30 s, reconnect, and push up. | It leaves the way it was facing, not the way it first faced. | [ ] |
| 6 | Tap **Me**. Put a finger on the dial without moving it, then drag it around until the blue light points at you. Tap **Set forward**. | Touching turns nothing; dragging turns BB-8 as much as the finger. Then **Me** is selected. | [ ] |
| 7 | Push up, right, down, left, releasing each time. | Away from you, to your right, toward you, to your left. FRONT turns around the dial to match. | [ ] |
| 8 | Hold the stick and tap **STOP** with another finger. Repeat during Aim and during Patrol. | It stops at once and stays stopped until you lift and touch again. | [ ] |
| 9 | Drive with the map open, tap **Me** or **Aim**, aim, and drive on. | The map and the path drawn so far do not turn or jump. | [ ] |
| 10 | Tap **Tail light on**, then again. | The blue light goes off and on. | [ ] |
| 11 | Set Android's font size to the largest and go through every screen. | STOP and the dial stay in place; nothing important is cut off. | [ ] |

## Record

- Step 3, which way it left:
- Does the dial ever disagree with the blue light? After how long?
- Any lag while dragging, or dropped frames on Drive:
- Phone / Android / BB-8:
- Result: PASS / PASS WITH NOTES / FAIL
