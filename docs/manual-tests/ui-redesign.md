# Manual test: Quiet cockpit UI redesign

- **Task / phase:** [ADR-048](../01-decisions.md#adr-048--quiet-cockpit-a-driving-first-ui-with-one-screen-skeleton-global-safety-notices-and-a-calmer-look), [doc 09](../09-map-ui.md)
- **App commit / version:** <hash>
- **Estimated preparation:** 10 minutes; the test takes about 45 minutes (Patrol's time limit alone is 5 minutes)

Nothing in the redesign has run on a phone. It was built and checked only in a web preview harness kept outside the repo, where touch, vibration, TalkBack and Android's Back do not behave as on the phone (the app itself still does not run in a browser, ADR-015). This test checks what only the phone can show.

## Before starting

- [ ] BB-8 charged (at least 15 minutes on the base) and off the base.
- [ ] Official app closed and no other device connected to the BB-8.
- [ ] Phone has the latest build (`bunx --bun expo run:android` in `app/`).
- [ ] Floor cleared: about 3 × 3 m, with a home spot taped on the floor (a cross and an arrow for the way BB-8 faces).
- [ ] Session recording enabled when a step says so (Record on Drive).
- [ ] Phone vibration on (not silent-with-no-vibration). TalkBack off until part D.
- [ ] Two thumbs free: several steps need one thumb on the joystick while the other taps.

## Steps

### A. STOP, the same everywhere

| # | Action | Expected result | Pass |
|---|---|---|---|
| A1 | Connect. On Drive, drive forward with the right thumb and touch STOP with the left thumb, without lifting it. | BB-8 stops the moment the thumb lands (not on release). The phone gives one short buzz. STOP is a red octagon, bottom left. | [ ] |
| A2 | Drive again, open **Map** and press STOP while BB-8 moves. Repeat from **Menu**, **Menu → Personality**, **Menu → Stats** and **Menu → Diagnostics**, and once while aiming (**Aim**). | Every time: STOP is in exactly the same place and size, fires on touch-down and buzzes. Take one screenshot per screen and compare STOP's position. | [ ] |
| A3 | On a sheet, press STOP with a fast, slightly off-center jab toward the octagon's corners. | A touch inside the octagon's corners still stops BB-8; nothing else (the dial, a key) fires instead. | [ ] |

### B. Several fingers while driving

| # | Action | Expected result | Pass |
|---|---|---|---|
| B1 | Drive in slow circles with the right thumb and keep it down. With the left thumb tap **Top speed: Medium**, then **Fast**, then **Slow**. | Each tap selects that segment at once; BB-8's top speed changes while it keeps driving. The joystick is not released. | [ ] |
| B2 | Keep driving. Tap **Record**. Then tap the marks **Bump**, **Corner** and **Slip**, one each. | Record becomes **Stop recording** without the other keys moving; the status bar shows a red dot and a running clock. Each mark fires the moment the finger lands and shows "{Mark} marked". | [ ] |
| B3 | Keep driving. Tap **Aim**. Cancel. Tap **Map**. | Aim opens and Cancel works with the other thumb down. Map opens. BB-8 keeps driving while the dial shrinks. | [ ] |
| B4 | On the Map, keep driving with the compact dial. Tap **Follow**, **Fit**, **More**, then **Done**. | Each responds while the thumb holds the dial. Follow lights up and turns off on Fit or a pan. | [ ] |
| B5 | Stop recording and share the session from Stats. | The shared file has exactly three `mark` lines (Bump, Corner, Slip). | [ ] |

### C. Sheets never stop BB-8

| # | Action | Expected result | Pass |
|---|---|---|---|
| C1 | Drive with a thumb on the dial and, with the other hand, open the Map, close it (`×`), open **Menu**, close it. Do not lift the driving thumb. | BB-8 never stops or jerks. The dial changes size (full on Drive, compact on a sheet) under the thumb and keeps driving the same way. | [ ] |
| C2 | Map → **Patrol**. While it patrols, close the Map, open Menu → Personality, go back, close the Menu, open the Map again. | Patrol never stops. Drive shows the task card *Patrolling* with **Stop patrol**; the Map's HUD card says *Patrolling*. | [ ] |
| C3 | Map → **Explore**. Repeat C2's opening and closing. Then touch the dial. | Explore runs on through every sheet change. Touching the dial takes over (manual) at once. | [ ] |
| C4 | Start Patrol, touch nothing, wait 5 minutes (its time limit). | Patrol ends by itself and the banner "Patrol ended after its time limit." shows (warning). | [ ] |

### D. Android Back and navigation

| # | Action | Expected result | Pass |
|---|---|---|---|
| D1 | Map → **More** (Map options) → Android Back. | Map options closes; the Map stays open. A second Back closes the Map. | [ ] |
| D2 | Map → More → **Rooms** → Android Back. | Back to the Map (not to Drive). The top bar shows `‹ Map` on Rooms. | [ ] |
| D3 | Menu → **Stats** → open a recording → Back → Back → Back. | The recording closes (`‹ Sessions`), then Stats goes to the Menu, then the Menu closes. Same for Menu → Diagnostics and Menu → Personality (`‹ Menu`). | [ ] |
| D4 | Disconnect from Menu → **Disconnect BB-8** with nothing recording and the map saved or empty. | No question; the app lands on Connect, not on the offline Menu. | [ ] |
| D5 | Reconnect, drive a little (unsaved map), Menu → **Disconnect BB-8**. | A question under the list: **Stay connected** / **Disconnect**. Nothing covers STOP. Stay connected keeps everything. | [ ] |
| D6 | On Connect, tap **Menu**. | The offline Menu shows only **Stats** and **Diagnostics**, with a line that the rest appears once BB-8 is connected. Both open and their Back returns to it. | [ ] |
| D7 | Open Menu → Personality, then turn BB-8 off (or put it on the charger). | Personality closes to the offline Menu (no crash, no blank screen). | [ ] |

### E. Global banners on every screen

For each banner, check it on **Drive**, on the **Map** and on one other **sheet** (Menu or Stats). Only one banner shows at a time.

| # | Action | Expected result | Pass |
|---|---|---|---|
| E1 | Lift BB-8 off the floor while driving. Put it back on the home spot facing the start way and tap the banner's **I'm at home**. | Red banner "BB-8 was lifted. Put it on its home spot, facing the way it started." under the top bar of every screen you open; **I'm at home** clears it. | [ ] |
| E2 | Map: tap a spot behind a wall that BB-8 cannot reach, **Go anyway**, wait until it gives up. Then close the Map. | Banner "Couldn't reach that spot." on the Map, and still there on Drive and on the Menu until **Dismiss**. | [ ] |
| E3 | Start Patrol or Explore with a low battery and let it run down to critical (only if the battery allows; otherwise note "not reached"). | Low: "Battery low. Charge BB-8 soon." once per connection. Critical during a mode: BB-8 stops and "Battery critical. BB-8 stopped driving itself. Charge it before the next run." The status cluster shows *Low* / *Critical* on every screen. | [ ] |
| E4 | C4's Patrol time-limit banner: open the Map and the Menu before dismissing it. | It shows on each until dismissed, and does not return after **Dismiss**. | [ ] |
| E5 | Walk out of range with the phone (or put BB-8 on its charger) so the link drops. | "Connection lost. Reconnecting to BB-8…" with **Stop trying**. After it reconnects, the lifted-style banner "Reconnected. Put BB-8 on its home spot…" shows on Drive, the Map and a sheet. | [ ] |
| E6 | Dismiss a banner on the Map, then close the Map. | The same banner does not reappear on Drive. | [ ] |

### F. TalkBack

| # | Action | Expected result | Pass |
|---|---|---|---|
| F1 | Turn TalkBack on. On Drive, swipe through every control and double-tap STOP. | STOP reads "Stop BB-8" and stops it. Top speed reads as a radio group "Top speed" with Slow / Medium / Fast and the selected one. Record reads "Start recording" / "Stop recording". Menu reads "Open the menu". | [ ] |
| F2 | Open the Map. Swipe through Follow / Fit / More, the HUD card, the pose line and the action row. Double-tap More, then the layer chips. | Each has a spoken name (Fit: "Show the whole map"; More: "Map options"). Layer chips read as switches with their state. The HUD card reads its lines and, with Phase 10, unfolds on double-tap. | [ ] |
| F3 | Menu: the switches, **Experimental** (folded) and **Disconnect BB-8**; Rooms: a room row. | Switches read on/off; Experimental and a room row read expanded / collapsed. | [ ] |
| F4 | Trigger the lifted banner with TalkBack on. | It is announced at once (assertive), and its **I'm at home** is reachable. | [ ] |

### G. Large text, a small phone and scrolling

| # | Action | Expected result | Pass |
|---|---|---|---|
| G1 | Android Settings → font size and display size to the largest. Open Drive (recording), the Map, the Menu and Stats. | Nothing clips or overlaps; the stage gives up room (the "Top speed" name and labels go first), never the action row or the deck. Long titles truncate; battery and recording in the status cluster never disappear. | [ ] |
| G2 | On a 360 × 700 dp class phone (or display size set so the window is about that), repeat G1 at normal font size, with a banner up and recording on. | STOP is 88 dp and still bottom left; the dial does not touch STOP (at least 24 dp between them); the readings or the task card keep their place. | [ ] |
| G3 | Menu → Lights: put a finger on the LED color swatches and scroll the Menu up and down. Also scroll Stats and Personality starting on a row or chip. | Scrolling never picks a color, toggles a row or plays a sound; a tap without scrolling does. | [ ] |
| G4 | Look at the whole app in a dark room. | Readable at a glance; red is only STOP and the recording dot; no element looks like a button that is not one. | [ ] |

## Measurements to record

| Measurement | Value |
|---|---|
| Phone model, Android version, window size in dp if known | |
| STOP reaction: stops on touch-down on every screen (yes / no, which screen failed) | |
| Sheets opened and closed while driving or patrolling without BB-8 stopping (count / failures) | |
| Banners seen on Drive, Map and a sheet (list) | |
| Largest font scale that still fits | |

## What to do if something fails

- Record the step, what happened, and the approximate time.
- Use the app's **Bump** / **Corner** / **Slip** marks when a problem occurs during a recording (they are saved in the session).
- Do not retry more than twice; export the session anyway, and take a screenshot of the screen.

## Report

- Recorded session: `recordings/<file>.ndjson`
- Result: PASS / PASS WITH NOTES / FAIL
- Notes:
