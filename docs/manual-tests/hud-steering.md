# Manual test: HUD look and steering

- Phase: ADR-022 and ADR-023 (redesign, joystick frame, and drive feel)
- App build / commit:
- Estimated time: 15 minutes

## Before starting

- [ ] Rebuild if the Phase 4 build is not installed yet: from `app/`, `bunx --bun expo run:android`. Otherwise `bun run start` is enough.
- [ ] Charge BB-8, clear a flat 2 m by 2 m area, and set **Top speed** to Slow.

## Steps

| # | Action | Expected result | Pass |
|---|---|---|---|
| 1 | Open the app and scan. | Dark console with square, technical lettering (Exo 2). The sweep turns while scanning and BB-8 appears on the scope. | [ ] |
| 2 | Connect. Walk around BB-8. | Its **blue back light is on**. On the dial, the front arc and nose are at the top and the blue dot at the bottom. | [ ] |
| 3 | Put BB-8 down facing away from you (blue light toward you) and reconnect. Without aiming, push up, right, down, and left, releasing each time. | **Me** is selected (Menu → Steer from); the notice slot shows the Aim hint and the **Aim** key is outlined. BB-8 goes away from you, to your right, toward you, to your left. Up means the same every time, however BB-8 ended up. | [ ] |
| 4 | Rest a finger near the edge of the dial, without dragging, for 2 s. Then drag slowly, and then all the way. | Resting moves nothing. It creeps at first, then speeds up smoothly, toward where the finger moved **from where it landed**. Note whether the smallest pushes start it rolling. | [ ] |
| 5 | On Slow, drive a circle and a figure of eight, then reverse direction in one drag. | It follows without sticking or jumping. Note any delay. | [ ] |
| 6 | Turn BB-8 sideways by hand, tap **Aim**, put a finger on the dial without moving it, then drag around until the blue light points at you. Tap **Set forward**. | Touching turns nothing; dragging turns BB-8 as much as the finger, also when crossing the middle. The drawing keeps the front arc at the top; only the ring turns. The Aim hint and the outline go away. | [ ] |
| 7 | Push up, right, down, left, releasing each time. Then open **Menu**, switch **Steer from** to **BB-8**, close the Menu, and push up. | As in step 3. Then, with **BB-8** selected, it leaves with the blue light behind it. | [ ] |
| 7b | On each of Slow, Med, and Fast: push fully for 2 s in a clear line and release. | Note which is comfortable, and how far it rolls after release (cm). | [ ] |
| 8 | Hold the stick and tap **STOP** with another finger. Repeat during Aim and during Patrol. | It stops at once and stays stopped until you lift and touch again. | [ ] |
| 9 | Drive with the map open, tap **Aim** (or switch steering in the **Menu**), aim, and drive on. | The map and the path drawn so far do not turn or jump. | [ ] |
| 10 | Open **Menu**, toggle **Blue tail light** off and on, and pick an LED color. Open **Diagnostics** from the Menu to verify the live speed trace and sensors. | The blue light and main LED respond; live trace and sensors appear in Diagnostics while STOP and the dial stay live. | [ ] |
| 11 | Open Menu → **Stats** (both connected, and disconnected from Connect's Menu), inspect **History** and tap a recording under **Sessions**. | *This connection* appears in History while connected; all-time totals, recent-drives bars, per-session detail, Share, and Delete all work without overlap. | [ ] |
| 12 | Set Android's font size to the largest and go through every screen. | STOP and the dial stay in place; nothing important is cut off. | [ ] |

## Record

- Step 3, which way it left for each push:
- Distance rolled after release on Slow / Med / Fast (cm):
- Smallest push that moves it:
- Does the dial ever disagree with the blue light? After how long?
- Any lag while dragging, or dropped frames on Drive:
- Phone / Android / BB-8:
- Result: PASS / PASS WITH NOTES / FAIL
