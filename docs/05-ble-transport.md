# 05 — BLE transport

The `transport/` layer **only moves bytes**. It knows nothing about Sphero packets, checksums, or commands. This lets us change the BLE library, simulate the robot, or replay sessions without changing anything else.

## Interface

```ts
// transport/BleTransport.ts
export type DeviceInfo = { id: string; name: string | null; rssi: number | null };

export type TransportState =
  | { kind: 'idle' }
  | { kind: 'scanning' }
  | { kind: 'connecting'; deviceId: string }
  | { kind: 'connected'; deviceId: string }
  | { kind: 'disconnected'; reason: DisconnectReason };

export type DisconnectReason = 'user' | 'remote' | 'timeout' | 'bluetooth-off' | 'error';

export interface BleTransport {
  /** Request permissions and verify that Bluetooth is on. */
  ensureReady(): Promise<Result<void, TransportError>>;

  /** Scan and emit devices whose names start with one of the prefixes. */
  scan(opts: { namePrefixes: string[]; timeoutMs: number },
       onDevice: (d: DeviceInfo) => void): Promise<Result<void, TransportError>>;
  stopScan(): Promise<void>;

  connect(deviceId: string, opts: { timeoutMs: number }): Promise<Result<void, TransportError>>;
  disconnect(): Promise<void>;

  /** Write bytes to a characteristic. withResponse = GATT write request (with GATT ACK). */
  write(service: string, characteristic: string, data: Uint8Array,
        opts?: { withResponse?: boolean }): Promise<Result<void, TransportError>>;

  /** Subscribe to notifications. Returns a function to cancel the subscription. */
  subscribe(service: string, characteristic: string,
            onData: (data: Uint8Array) => void): Promise<Result<() => void, TransportError>>;

  /** Request a larger MTU after connecting; returns the effective MTU. */
  requestMtu(mtu: number): Promise<Result<number, TransportError>>;
  readonly mtu: number;

  onStateChange(cb: (s: TransportState) => void): () => void;
}
```

Notes:

- **UUIDs do not live here**: the controller passes them from `protocol/constants.ts`.
- **Fragmentation:** handled by the **controller** according to the negotiated MTU payload size (it knows where a packet starts and ends); transport writes what it receives and exposes the current MTU.
- Errors are returned as `Result`, not thrown as exceptions.

## Implementations

| Class | Purpose | Runs on |
|---|---|---|
| `NativeBleTransport` | Real robot | Phone |
| `FakeTransport` | Controller tests: responds to each command that requests a response with `OK` and the same SEQ, and can inject scripted asynchronous messages | `bun:test` |
| `SimTransport` | Connects the controller to the simulator (doc 11): decodes `roll`, moves the simulated robot, and emits streaming and collisions | `bun:test`, simulator CLI |

There is no web UI or `ReplayTransport` (ADR-015): replay and the viewer work directly with session files (doc 11).

`FakeTransport` and `SimTransport` **do** use `protocol/` to understand input and create responses; this is the only exception. They live in `transport/testing/`, which production code does not import.

## Library choice (ADR-005)

Phase 0 spike. **Criterion: the first candidate that meets items 1–3 stays;** do not compare them all.

1. Builds with the project's Expo SDK and React Native version (New Architecture) **without patches**.
2. Scans, connects, completes the BB-8 handshake (doc 04 §2.3), and turns on the LED.
3. Receives notifications at ~10 Hz for 5 minutes without interruptions.

Desirable: `requestMTU` and high connection priority.

Test order (December 2026; none works in Expo Go):

1. `react-native-ble-manager` 13.x — declares exclusive New Architecture support and includes `app.plugin.js`.
2. `react-native-ble-nitro` 1.17 — based on Nitro Modules (JSI), actively published.
3. `react-native-ble-plx` 3.5 — widely used, but its compatibility table only goes up to RN 0.74.
4. **Fallback:** custom Expo module in Kotlin (Expo Modules API) over `BluetoothGatt`, supporting only scan, connect, write, subscribe, MTU, and disconnect. Viable because Android is the sole target (ADR-002).

Record the result as an update to ADR-005.

## Write type and MTU

- Each characteristic requires a GATT write type (with or without response). Use the verified properties in doc 04 §2.2; using the wrong one causes writes to fail on Android (notably TX power `…2bb2…` supports `write` with response only).
- Use GATT writes with response for every command packet. On Android, `react-native-ble-manager` 13.0.3 can resolve a write-without-response promise before its native write runs. Mixing write types also changes the type on the same native characteristic. Phase 1A avoids that path; `SOP2 = FE` still omits the separate robot reply.
- **MTU:** Phase 1A uses the default ATT MTU and connection priority. Android testing reported GATT errors and disconnects on `BB-533B`; Phase 1A packets fit in the default 20-byte payload, so it does not request link changes after wake. Phase 2 also keeps the default MTU and connection priority. The collector reassembles the 22-byte streaming and collision packets (doc 04 §6.5).
- Write fragmentation uses the negotiated payload size (MTU − 3), not a fixed 20 bytes. The adapter passes the fragment length as the library's `maxByteSize` so the library does not split the fragment again. The controller keeps the default MTU when negotiation fails.

## Android permissions

Android 12 (API 31) and later:

- `BLUETOOTH_SCAN` (with `android:usesPermissionFlags="neverForLocation"` if possible: the app does not derive location from scans).
- `BLUETOOTH_CONNECT`.

Android 11 or earlier: `ACCESS_FINE_LOCATION` for scanning (`maxSdkVersion="30"`).

The Phase 1A adapter uses the installed `react-native-ble-manager` 13.0.3. It calls `retrieveServices` after connecting and uses the library's typed event methods. `scan({ seconds })` takes whole seconds on Android, so the adapter rounds the requested duration up. The app filters advertised names in JavaScript because the native name filter matches whole names, not prefixes.

The Phase 0.2 skeleton sets `neverForLocation: true` on the `react-native-ble-manager` plugin. The local `withLegacyBleLocation.cjs` plugin converts its capped location permissions to `<uses-permission>` entries so they merge with the BLE library's otherwise uncapped declarations. `ensureReady()` will request permissions at runtime and return a clear error if they are denied or Bluetooth is off.

> The `neverForLocation` flag can filter some devices from scan results; if the BB-8 does not appear, try without it before assuming another problem.

## Write queue and timing

The queue lives in the **controller** (`CommandQueue`, doc 06), not the transport, but its rules are defined here because they are medium constraints:

- **One GATT write at a time.** Wait for the previous write to finish (the write, not the robot's response).
- **At least 60 ms between command packets** (from `spherov2`). Measure whether it can be reduced.
- A packet longer than the MTU payload is written in consecutive fragments with no interval between fragments.
- `roll` commands are sent **without requesting a response** (`SOP2 = FE`, ADR-016): they do not occupy the queue while waiting for an ACK.
- Joystick `roll` commands are **coalesced**: if a new one arrives while another is waiting, replace the waiting one (only the latest matters).
- `stop` is sent as soon as the current GATT write finishes; it does not wait for responses to earlier commands.
- A write that has not finished after **1 s** counts as a transport `timeout`, and the controller drops the link (doc 06). The transport itself has no timeout; the controller races the write against its scheduler.

## Lifecycle

| Event | Action |
|---|---|
| App goes to background | Stop movement (`roll` STOP), stop streaming, disconnect. Close the recorded session. |
| App comes to foreground | Do not reconnect automatically: show "Reconnect" (avoids surprise connections). This can change in settings. |
| Unexpected disconnection | Stop the brain and close the recorded session. Keep the map and retry the same robot after 1, 3 and 8 s, then offer reconnect (ADR-024). On reconnect, do **not** assume the previous pose: the map stays paused and autonomy blocked until **I'm at home** (doc 07). |
| Bluetooth turned off | State `disconnected: bluetooth-off`, show a UI message. |

A stuck connection leaves the BB-8 "busy": it will not accept another connection until it sleeps or resets. Therefore, always disconnect explicitly. Since Android may kill the app without disconnecting, set the inactivity timeout to **60 s** (ADR-016): in the worst case, the robot releases itself within one minute.

## Diagnostics

In Phase 1A the adapter reports native operation errors through `Result`. The controller emits collector and command diagnostics. Recording write durations and notification sizes is deferred until session recording.

## Tests

Under the critical-test policy (doc 12), this layer has **no dedicated tests**: it is a thin wrapper around the library. `FakeTransport` and `SimTransport` are exercised indirectly in controller tests. Validate `NativeBleTransport` with the Phase 1 manual test.
