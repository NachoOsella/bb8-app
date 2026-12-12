# Phase 4 manual test: live map

Skia, Reanimated, and gesture-handler are new native modules, so rebuild the development build first (`bunx --bun expo run:android`). Run with BB-8 connected. Use a clear floor, mark the robot's starting position and heading, and keep Stop within reach.

1. Start recording. Drive a short path and gently bump a wall. Open the Map sheet after driving. Confirm that earlier chunks, the path, and the collision marker are already visible.
2. Drive and patrol with the map open. Confirm that the map updates, that BB-8 stays centered while **Follow** is lit, and that the joystick and Stop remain responsive. Check direction: driving away from you moves the marker up, and turning right turns its arrow clockwise.
3. **Several fingers (safety).** The joystick and Stop now use gesture-handler, so do this at low speed:
   - Hold the joystick and tap **STOP** with another finger. BB-8 brakes at once and stays stopped until you lift and touch again.
   - Hold the joystick and drag the map with another finger. The drive does not stutter or stop.
   - Drag the map and, without lifting, grab the joystick, then tap **STOP**. Both work.
   - Hold the joystick and open the notification shade. BB-8 stops.
4. Drag the map: Follow goes off. Pinch to zoom: the spot under your fingers stays there. Tap **Fit**: the whole map is visible. In **More** (Map options), switch **Grid**, **Path**, and **Bumps** off and on.
5. Stop and place the robot at the marked start, facing the original direction. Wait for the pose to settle and tap More → **I'm at home**. The notice "Position set to home" appears and the marker should return to the origin immediately, with the existing occupancy and collision markers intact. Drive a short distance; the robot marker should move from the origin without jumping.
6. Tap More → **Clear map**, then **Clear map** in the action row. Confirm that the old cells and collision markers disappear. Turn BB-8 off with the map open; the map closes. Reconnect; the new connection should have an empty map at home.
7. Export the recording. Confirm it has a `reanchor` line with `source: "button"` and a `brain` line with a `Reanchored` event.
