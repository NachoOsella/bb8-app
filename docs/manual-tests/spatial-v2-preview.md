# Spatial v2 development preview

This is a development-only trial, not permission to mark a simulator or hardware gate passed.
The research exports are copied unchanged from the Phase 11 frozen run in PR #13. The trial uses
the unmodified policy from that run and the exact same geometry hash. It never edits confirmed
occupancy or writes motion commands directly.

1. In `app/`, run `bun install --frozen-lockfile`, then install/start a development build
   (`bunx --bun expo run:android` on an Android setup). Do not use a release build for this test.
2. Use a clear, bounded floor away from edges. Connect with the robot at a marked home position
   and heading. It should stay still on connect. Check manual STOP first.
3. In Menu → Experimental, **Spatial v2 AI (preview)** should be on. In Map tap **Explore (AI)**. After
   the first learned decision, Diagnostics can show **Decided by: Spatial v2**. A guard can
   still select an action without calling the model. If corrected localization is unavailable,
   follow the notice and re-anchor at home rather than assuming AI ran.
4. While moving, tap STOP. Verify it stops immediately and doesn't resume by itself. To compare
   with Classic, turn **Spatial v2 AI (preview)** off in Menu → Experimental and explicitly start Explore again.
5. Record sessions separately with the same starting pose, note contacts, and measure the actual
   return distance. Do not infer physical reliability from the simulator.

Phone, real-time inference, and real robot behavior still need this check.
