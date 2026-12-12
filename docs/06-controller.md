# 06 — Controller

`Bb8Controller` is the **only entry point to the robot**. It translates intents (`roll`, `setLed`, `startStreaming`) into packets, sends them in order, matches responses, and converts asynchronous messages into typed events. It knows nothing about maps or React.

## Public API

The interface below includes later phases. Phase 1A implements connection, `roll`, `stop`, `driveJoystick`, main LED, and power state. The controller and runtime also expose manual aim, packet diagnostics, and Phase 2 streaming, power, and collision events. Raw motors are not implemented.

```ts
export interface Bb8Controller {
  // Connection
  connect(deviceId: string): Promise<Result<void, ControllerError>>; // includes handshake and startup (doc 04 §10)
  disconnect(): Promise<void>;
  readonly state: ConnectionState;
  onStateChange(cb: (s: ConnectionState) => void): Unsubscribe;

  // Movement (headings in the "logical" frame: private offset already applied)
  roll(speed: number, headingDeg: number): void;   // coalesced, does not wait for response
  stop(): Promise<Result<void, ControllerError>>;
  rotateInPlace(headingDeg: number): void;          // roll with speed 0 and mode GO (STOP would brake instead of turning)
  setRawMotors(l: RawMotor, r: RawMotor): Promise<Result<void, ControllerError>>;

  // Heading / calibration
  beginAim(): Promise<Result<void, ControllerError>>;
  aimHeading(headingDeg: number): void;
  endAim(restoreLed?: Rgb | null, restoreBackLed?: number): Promise<Result<void, ControllerError>>;

  // Lights
  setMainLed(rgb: Rgb): Promise<Result<void, ControllerError>>;
  setBackLed(brightness: number): Promise<Result<void, ControllerError>>;

  // Sensors
  configureStreaming(cfg: StreamingConfig): Promise<Result<void, ControllerError>>;
  configureCollisions(cfg: CollisionConfig): Promise<Result<void, ControllerError>>;
  resetLocator(): Promise<Result<void, ControllerError>>;

  // State
  getPowerState(): Promise<Result<PowerState, ControllerError>>;

  // Typed asynchronous events
  onSample(cb: (s: SensorSample) => void): Unsubscribe;
  onCollision(cb: (c: CollisionEvent) => void): Unsubscribe;
  onPower(cb: (p: PowerEvent) => void): Unsubscribe;
  onWillSleep(cb: () => void): Unsubscribe;
  onDiagnostic(cb: (d: DiagnosticEvent) => void): Unsubscribe;
}
```

Events include `receivedAtMs` (injected phone clock) and, when available, the robot timestamp.

## Connection state machine

```
idle ──connect──▶ connecting ──ok──▶ handshaking ──ok──▶ configuring ──ok──▶ ready
  ▲                   │ err               │ err               │ err             │
  └───────────────────┴───────────────────┴───────────────────┴──── disconnected(reason)
ready ──disconnect / remote / willSleep without session──▶ disconnected
```

- `handshaking`: anti-DOS, TX power, subscription, wake, wait, and `ping` (doc 04 §2.3). The controller keeps the default ATT MTU and connection priority (doc 05). On `didSleep` (async `14`), close the session as a remote disconnect and discard queued commands without sending `stop`.
- `configuring`: Read versions and power state, set the inactivity timeout to 60 s, set the current facing as heading 0, then configure locator, collisions, power notifications, and streaming with one sample per packet. If a step fails, retry once, then abort and report which step failed. On a normal disconnect, attempt the streaming-off write before STOP without waiting for its robot reply.
- Implement it as a pure function `transition(state, event) → state`. No dedicated tests: validate it with the manual connection test (critical-test policy, doc 12).

## `CommandQueue`

Responsibilities:

1. **SEQ:** counter from 0–255 that wraps around.
2. **Write serialization:** one GATT write at a time; fragment according to MTU; enforce 60 ms between packets (doc 05).
3. **Two command classes:**
   - **Without response** (`roll`, `stop`, rotate; `SOP2 = FE`, ADR-016): considered complete when the write finishes.
   - **With response** (everything else; `SOP2 = FF`): remain pending by `SEQ` until a response arrives. Multiple commands may be pending; the queue does not block while waiting for ACKs.
4. **Matching:** a response with `SEQ = s` resolves the pending command with that `SEQ`. Unknown response `SEQ` → diagnostic.
5. **Timeout:** 1 s for each command with a response. On expiry, resolve with `timeout` error.
   **Write timeout:** a GATT write that has not settled after 1 s (`WRITE_TIMEOUT_MS`) resolves as a transport `timeout`, and the controller then closes the link (`disconnected: timeout`). A stalled write would otherwise hold `stop` behind it forever; dropping the link lets the firmware's stop on disconnect and motion timeout take over (doc 04 §4.2).
6. **Priorities:** `stop` jumps to the front and is sent as soon as the current write finishes. `roll` commands are **coalesced** (only the latest).
7. **Keepalive:** while the last `roll` has `speed > 0`, resend it every **500 ms**, even if it has not changed (doc 04 §4.2: `spherov2` does this every 0.8 s). Without this, if the firmware has a motion timeout, the robot stops by itself and autonomy falsely detects a stall.
8. **MRSP errors:** `MRSP ≠ 00` resolves with a typed error (doc 04 §3.4).

The clock is injected (`scheduler.now()`, `scheduler.setTimeout`) to allow testing timing with fake clocks in `bun:test`.

## Heading: logical frame vs robot frame

There are two different uses:

### Manual mode (joystick)

Connecting makes BB-8's current facing heading 0, so the app always knows where its front is (`RuntimeSnapshot.headingDeg`: the heading its stabilizer was last told to hold). The stick is read from a **frame**, `frameDeg`: the heading that pushing straight up means (ADR-022, ADR-023).

| `steering` | On screen | `frameDeg` |
|---|---|---|
| `'room'` (default) | Steer from **Me** | 0, the way BB-8 faced on connecting, until aiming sets it, as in Sphero's own apps; with **Follow my phone** on, it also turns with the phone (below) |
| `'robot'` | Steer from **BB-8** | BB-8's heading when the finger landed |

**The frame never changes while the finger is down.** Reading it again as BB-8 turns would make a sideways push spin it forever. In `'robot'`, the frame follows BB-8 again once the finger lifts. Every connection starts in `'room'` with the frame at 0 and `aligned: false`; Drive then shows an Aim hint in its notice slot and outlines the **Aim** key, without blocking driving (ADR-048).

Aiming sets the `'room'` frame:

1. `beginAim()`: stop, turn off the main LED, then turn the blue back LED to maximum.
2. `aimHeading(headingDeg)`: rotate in place with `roll(0, heading)` in GO mode. The queue coalesces these commands without a keepalive.
3. `endAim(restoreLed, restoreBackLed)`: stop any pending rotation and restore both lights. On confirm, the runtime takes the current heading as the frame and switches to `'room'`; Cancel keeps the old one. It never sends `Set heading`, which would turn the live map.

**Following the phone (ADR-025).** An optional second mode; off by default, so the default stays Sphero's fixed room frame. With **Follow my phone** on (in the Menu, under Driving), the UI reads the phone's compass heading from `expo-sensors` `DeviceMotion` about 10 times a second, smoothed as a direction, and passes it to `Runtime.setPhoneHeading()`. Confirming Aim, or turning the option on, stores the phone's heading then (or the first reading after it, if the sensor had not reported yet); afterwards the `'room'` frame is the aimed frame plus however far the phone has turned since. So a driver who turns around still pushes up to send BB-8 away from them. Only the change since Aim counts, so a compass that is off by a fixed amount does no harm; a slow drift does, and Re-aim clears it. A drag still keeps the frame it started with. Turning the option off, switching to Steer from BB-8, or the sensor stopping keeps the frame where it points at that moment, so it never jumps. On Android `alpha = -azimuth` (expo-sensors `DeviceMotionModule.kt`), so the clockwise heading is `−alpha`. UNVERIFIED on a phone: the sign, and how steady the compass is near motors and when the phone is held close to upright.

`setTailLight()` controls the back LED the rest of the time: on by default, since it is what shows BB-8's back to the driver.

### Mapping mode (SLAM)

Following the Locator document recommendation (doc 04 §7.2), **do not use `set heading`** during a mapping session:

- Configure the locator with `flags = 0` at startup.
- The controller maintains `headingOffsetDeg`, which is added to every submitted heading: `robotHeading = (logicalHeading + headingOffsetDeg) mod 360`.
- To "recalibrate" during mapping, change the offset, not the robot.
- The *home* ritual (ADR-009) sets `headingOffsetDeg` so logical heading 0 points at the reference wall.

If the user calibrates in manual mode and then starts mapping, the mapping session **resets the locator** and starts from the *home* pose.

## Joystick

- The component supplies `(x, y)` in [−1, 1] with **positive y upward**. React Native screen vertical coordinates increase downward, so: `x = dx / radius`, `y = −dy / radius`, where `(dx, dy)` is how far the finger has moved **from where it landed**. Landing sends `(0, 0)`, which takes over from Patrol or autonomy but moves nothing: in a real session the thumb landed 32–48% off-center, with the eyes on BB-8, and BB-8 lurched the wrong way. Only touches that land inside the circle count, so a near miss on STOP never drives. Angle: `heading = norm360(atan2(x, y) in degrees + frameDeg)` (up = the frame, right = 90° from it, same as the robot).
- **Heartbeat:** gestures emit events only when the finger moves. While the finger remains down, the component re-emits the latest position every 150–200 ms; otherwise the dead man would stop the robot while the finger is still.
- Speed: zero through the 0.1 dead zone. Above it, interpolate **linearly** from `min(maxSpeed, 24)` to `maxSpeed`, reaching `maxSpeed` at 0.8 of the radius, so the thumb does not have to reach the rim. On Med (85), a push to 0.3 gives 41 and one to 0.6 gives 68. This replaced a 1.7 exponent over the full radius, which made a short push creep (31 at half a push on Slow) and felt like a slow start followed by a late surge. The floor helps overcome static friction without exceeding the selected speed cap; whether 24 always starts BB-8 rolling is unconfirmed (hardware test).
- **Start boost:** when a drag starts with BB-8 still, the first 300 ms roll at `min(maxSpeed, max(target + 15, round(target × 1.6)))`, then a timer settles on the target even if the finger has not moved. It gets a heavy ball moving and never exceeds the selected max. UNVERIFIED on BB-8: whether 300 ms and ×1.6 feel like a quick start or a jolt.
- **Turn speed:** after the motion-safety steps, the controller sends Set rotation rate `FF` (doc 04 §4.2), so BB-8 turns toward a new heading about as fast as the firmware allows. It applies to every turn, so Aim's in-place turns and Patrol and autonomy turns get faster too. Best effort: a failure emits a `drive-tuning` diagnostic. [S8] warns high values may lose control; if BB-8 wobbles on sharp turns, or Aim overshoots, lower `DRIVE_ROTATION_RATE`.
- **Max speed presets:** Slow 50 (default), Med 85, Fast 140: nominally 0.27, 0.45, and 0.74 m/s. On `BB-533B` (2026-12-10) the earlier Slow of 70 reached 0.78 m/s, which is fast indoors. Max speed also caps Patrol and autonomy, so they run at 50 until it is raised.
- **Braking:** releasing sends `roll` with speed 0 in STOP mode (doc 04 §4.2). In that session BB-8 still rolled 0.2–0.5 m after STOP from 0.3–0.5 m/s. No documented command is known to brake harder without turning the stabilizer off; comparing it with speed 0 in GO mode is Q25.
- Send: as soon as heading changes by more than 2° or speed by more than 2. There is no throttle here: the command queue keeps only the latest `roll` and spaces writes by 60 ms, so the last position of the finger always gets through. If unchanged, keepalive resends every 500 ms. On release: immediate, high-priority `stop`.
- **Dead man:** if no joystick event (including heartbeat) arrives for 500 ms while speed is > 0, the controller sends `stop`.

## Keeping the robot awake

- Set `inactivity timeout` to **60 s** on connection (ADR-016): if the app dies without disconnecting, the robot releases itself within a minute.
- On `willSleep` (async `05`) during an active session: send `ping` (as `spherov2` does). When the robot is still and the app is open, also send a `ping` every 30 s.
- Every command with SOP2 bit 1 set (`FF` or `FE`) resets the inactivity timer.

## Motion safety at startup

After the inactivity timeout, the controller asks the firmware to stop the robot by itself if the app goes quiet (doc 04 §10 step 4b, D6). Each step is best effort: a failure emits a `motion-safety` diagnostic and connect still succeeds.

1. Temporary options: set bit 0, stop on disconnect.
2. Read the persistent options. Only when bit 4 (motion timeout enabled) is clear, write them back with bit 4 set. The other bits are kept.
3. Set the motion timeout to 1500 ms, three times the `roll` keepalive. This is sent even if step 2 failed, since it does nothing while bit 4 is clear.

Bit 4 stays set on the robot after this app is gone, so another controller that sends a single `roll` will see BB-8 stop after the timeout. Doc 04 §4.2 says how to undo it.

None of this is confirmed on BB-8 yet: run `docs/manual-tests/motion-safety.md`.

## Typed errors

```ts
type ControllerError =
  | { kind: 'transport'; cause: TransportError }
  | { kind: 'timeout'; cid: number; did: number }
  | { kind: 'robot'; code: MrspCode; cid: number; did: number }
  | { kind: 'not-ready'; state: ConnectionState['kind'] }
  | { kind: 'handshake'; step: 'antiDos' | 'txPower' | 'subscribe' | 'wake'; cause: TransportError }
  | { kind: 'protocol'; cause: ProtocolError }
  | { kind: 'startup'; step: 'getVersions' | 'getPowerState' | 'setInactivityTimeout'; cause: ControllerError };
```

## Phase 1A runtime

The UI reads `RuntimeSnapshot` using `getSnapshot()` and `subscribe()`. It sends joystick coordinates and the 150–200 ms heartbeats through `setJoystick(x, y)`, and calls `releaseJoystick()` on release or gesture cancellation. The snapshot starts at a maximum speed of 50 (on the robot's 0–255 scale). Use `beginAim()`, `setAimHeading()`, `confirmAim()`, and `cancelAim()` for calibration. The runtime ignores joystick input while aiming but still accepts Stop. Battery is read during startup. Phase 2 notifications update its state without rereading voltage. The LED color is null until the robot acknowledges a color command.

## Critical tests (with `FakeTransport` and fake clocks)

The queue and movement checks cover:

1. **`stop` priority:** with commands queued and one awaiting a response, `stop` is sent first.
2. **Timeout:** a command with no robot response resolves with an error and does not block later commands.
3. **Dead man and keepalive:** with speed > 0 and no joystick events for 500 ms → `stop`; with heartbeat events and no changes → resend `roll` every 500 ms.
4. **Stalled write:** startup sends the motion-safety commands, and a GATT write that never settles drops the link after 1 s instead of holding `stop` behind it.
5. **Start boost:** a start from rest rolls harder for 300 ms, never above max speed, then settles on the push.

The runtime test checks that, after Aim, turning the phone turns what up means, and that turning following off keeps the frame where it was.

A regression test also checks that `didSleep` drops queued writes and cancels keepalive. Signed streaming and collision decoding are covered in `protocol/`. Test live streaming and packet diagnostics on the phone.
