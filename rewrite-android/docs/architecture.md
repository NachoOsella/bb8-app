# Decisions behind the rewrite

## What the robot knows

A locator sample is a position estimate in the current survey, relative to the
start mark. The BB-8 does not report range. No scan ray or polygon interior
becomes free just because it looks plausible on the screen. The mapper marks
the center corridor actually swept, tracks position uncertainty, and records
touches separately. Comparable, independent touches can suggest a local
segment; repetition at essentially the same pose/heading does not count as
more evidence. Crossing the suggestion on a later, well-observed pass can
split or erase it. User no-go zones are explicit, persistent restrictions,
not inferred walls or evidence.

Routing has two contracts. **Ir** uses measured corridors and authorized
short corrections, checking body clearance and uncertainty near restrictions.
**Explorar** can add one short, slow probe from a reachable measured staging
point. It displays the possible probe distinct from the confirmed part of the
route. It is not permission to drive straight to a guessed destination.
Touch stops that action and changes the map; it does not put the robot in an
automatic loop of measuring the same patch.

The file stores evidence and restrictions, not a pose that could be resumed
after a disconnect. Loading a real map requires the same physical origin and
heading and an explicit re-anchor. Simulation and real maps never share files.

## What can issue movement

Touch and gamepad feed one bounded manual lease, including the map overlay; planned paths feed a separate,
explicitly armed navigator. Android emits the most recent requested steering
rather than treating UI updates as a queue of commands. A BLE-thread deadline
does not depend on Compose continuing to redraw. Dance pulses carry a distinct short absolute transport deadline: a late GATT callback cannot start
an expired pulse or renew manual test evidence. The UI can stop navigation
and manual movement from any active page. STOP takes precedence over pending
motion, but an ATT write already in progress cannot be unsent. Reconnect,
load, start the app, and background/foreground transitions never resume motion.
The app does not enable motion if it cannot confirm a firmware-side guard;
the connection can still present telemetry and the exact diagnostic. The
operator has to verify real stopping behavior before autonomous motion.

The watchdog, margins, speeds and timing limits are initial guarded values.
There is no claim that simulated latency, stopping distance, or position
accuracy applies to a specific hardware unit or floor.

## Layers and testing

| Layer | Responsibilities |
| --- | --- |
| Compose | Map, joystick, connection, staged route validation, diagnostic status |
| Android session | Monotonic clock, input leases, lifecycle, save/load, explicitly armed routing |
| BLE | Sphero v1 codecs, handshake, power/locator samples, serialized and preemptible writes |
| JVM core | Measured evidence, reversible hypotheses, corridor search, controller, replayable simulator |

The core can be verified without a phone. The simulator produces odometry
and noisy contact samples from geometric truth; it does not preload the ground
truth as a trusted map. The manual protocol validates physical driving and
stopping separately from position and route repeatability.

Assets are original vectors and short synthesized PCM cues. Audio is on
the phone and optional. Effects are reproducible with `python3 tools/make_chirps.py`
and are isolated from correctness and safety.
