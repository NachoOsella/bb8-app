# 06 — Controller

`Bb8Controller` is the **only entry point to the robot**. It translates intents (`roll`, `setLed`, `startStreaming`) into packets, sends them in order, matches responses, and converts asynchronous messages into typed events. It knows nothing about maps or React.

## Public API

The interface below includes later phases. Phase 1A implements connection, `roll`, `stop`, `driveJoystick`, main LED, power state, and diagnostics. It does not implement aim, raw motors, streaming, or collision handling.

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
  beginAim(): Promise<void>;     // back light on, stabilization according to mode
  aimRotate(deltaDeg: number): void;
  endAim(): Promise<void>;       // sets the offset (see "Heading")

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

- `handshaking`: anti-DOS, TX power, subscription, wake, wait, and `ping` (doc 04 §2.3). Phase 1A does not request a larger MTU (doc 05). On `didSleep` (async `14`), close the session as a remote disconnect and discard queued commands without sending `stop`.
- `configuring`: Phase 1A reads versions and power state, then sets the inactivity timeout to 60 s. Later phases add the remaining steps in doc 04 §10. If a step fails, retry once, then abort and report which step failed.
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
6. **Priorities:** `stop` jumps to the front and is sent as soon as the current write finishes. `roll` commands are **coalesced** (only the latest).
7. **Keepalive:** while the last `roll` has `speed > 0`, resend it every **500 ms**, even if it has not changed (doc 04 §4.2: `spherov2` does this every 0.8 s). Without this, if the firmware has a motion timeout, the robot stops by itself and autonomy falsely detects a stall.
8. **MRSP errors:** `MRSP ≠ 00` resolves with a typed error (doc 04 §3.4).

The clock is injected (`scheduler.now()`, `scheduler.setTimeout`) to allow testing timing with fake clocks in `bun:test`.

## Heading: logical frame vs robot frame

There are two different uses:

### Manual mode (joystick)

Use the traditional calibration:

1. `beginAim()`: turn the back light to maximum and turn off the main LED. The user can see where the "tail" is.
2. `aimRotate(Δ)`: rotate with `roll(0, heading)`.
3. `endAim()`: user confirms that the back light points toward them; send `set heading 0`. From then on, "up" on the joystick means "away from the user."

### Mapping mode (SLAM)

Following the Locator document recommendation (doc 04 §7.2), **do not use `set heading`** during a mapping session:

- Configure the locator with `flags = 0` at startup.
- The controller maintains `headingOffsetDeg`, which is added to every submitted heading: `robotHeading = (logicalHeading + headingOffsetDeg) mod 360`.
- To "recalibrate" during mapping, change the offset, not the robot.
- The *home* ritual (ADR-009) sets `headingOffsetDeg` so logical heading 0 points at the reference wall.

If the user calibrates in manual mode and then starts mapping, the mapping session **resets the locator** and starts from the *home* pose.

## Joystick

- The component supplies `(x, y)` in [−1, 1] with **positive y upward**. React Native screen vertical coordinates increase downward, so: `x = translationX / radius`, `y = −translationY / radius`. Angle: `heading = norm360(atan2(x, y) in degrees)` (up = 0°, right = 90°, same as the robot).
- **Heartbeat:** gestures emit events only when the finger moves. While the finger remains down, the component re-emits the latest position every 150–200 ms; otherwise the dead man would stop the robot while the finger is still.
- Speed: `speed = round(maxSpeed × curve(|v|))` with a 0.1 dead zone and quadratic curve for low-speed precision. Configurable `maxSpeed` (mapping: ~60; manual: up to 255).
- Send: at most every 100 ms if heading changes by more than 3° or speed by more than 5; if unchanged, `CommandQueue` keepalive resends every 500 ms. On release: immediate, high-priority `stop`.
- **Dead man:** if no joystick event (including heartbeat) arrives for 500 ms while speed is > 0, the controller sends `stop`.

## Keeping the robot awake

- Set `inactivity timeout` to **60 s** on connection (ADR-016): if the app dies without disconnecting, the robot releases itself within a minute.
- On `willSleep` (async `05`) during an active session: send `ping` (as `spherov2` does). When the robot is still and the app is open, also send a `ping` every 30 s.
- Every command with SOP2 bit 1 set (`FF` or `FE`) resets the inactivity timer.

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

The UI reads `RuntimeSnapshot` using `getSnapshot()` and `subscribe()`. It sends joystick coordinates and the 150–200 ms heartbeats through `setJoystick(x, y)`, and calls `releaseJoystick()` on release or gesture cancellation. The snapshot starts at a maximum speed of 60 (on the robot's 0–255 scale). Battery is read during startup; it is not polled in Phase 1A. The LED color is null until the robot acknowledges a color command.

## Critical tests (with `FakeTransport` and fake clocks)

Only these three (doc 12 policy):

1. **`stop` priority:** with commands queued and one awaiting a response, `stop` is sent first.
2. **Timeout:** a command with no robot response resolves with an error and does not block later commands.
3. **Dead man and keepalive:** with speed > 0 and no joystick events for 500 ms → `stop`; with heartbeat events and no changes → resend `roll` every 500 ms.

The rest (handshake, fragmentation, streaming, `willSleep`) is validated with the Phase 1 and 2 manual tests and session replay. Streaming and collision decoding are already covered in `protocol/`.
