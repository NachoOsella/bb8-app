---
name: ble-transport
description: Implement or debug the Bluetooth LE transport layer (scanning, connection, BB-8 handshake, fragmented writes, notifications, Android 12+ permissions, lifecycle, FakeTransport, and SimTransport). Use when working on app/src/transport/, the handshake in the controller, permissions, or BLE config plugins.
metadata:
  project: bb8-app
  docs: docs/05-ble-transport.md, docs/04-sphero-v1-protocol.md §2
---

# BLE transport

Details are in [`docs/05-ble-transport.md`](../../../docs/05-ble-transport.md). Bytes and UUIDs are in doc 04 §2.

## Principles

- The transport **only moves bytes**. It knows nothing about packets, checksums, or commands.
- The controller passes UUIDs from `protocol/constants.ts`.
- Fragmentation (according to the negotiated MTU) and the 60 ms interval are handled by the controller's `CommandQueue`.
- After connecting: `requestMtu(64)` and high connection priority (streaming and collision packets are 22 bytes).
- Each characteristic uses its documented GATT write type from doc 04 §2.2 (with or without response).
- Return errors as `Result`, not exceptions.

## Implement `NativeBleTransport`

1. Confirm which library was chosen in ADR-005 (doc 01). If it is still "Pending spike," run the spike first (see below).
2. Implement the full `BleTransport` interface; do not add library-specific methods to the interface.
3. `ensureReady()`: request `BLUETOOTH_SCAN` and `BLUETOOTH_CONNECT` (Android 12+) or `ACCESS_FINE_LOCATION` (≤ 11); check that Bluetooth is on.
4. Scan using the `BB-` prefix in the **name** (do not assume the service UUID is in the advertisement).
5. Emit states with `onStateChange`, including the reason for disconnection.
6. Record diagnostics (write times, notification sizes).

## Library spike (Phase 0)

**The first one that works stays.** Order: `react-native-ble-manager` → `react-native-ble-nitro` → `react-native-ble-plx` → fallback (custom Expo module in Kotlin on `BluetoothGatt`: scan, connect, write, subscribe, MTU, disconnect).

For each candidate, continue until one passes:

0. Beforehand (Phase 0.1): use a generic BLE app to read the properties of each characteristic and record them in doc 04 §2.2.
1. Install with its config plugin; run `bunx expo prebuild --platform android`; then `bunx expo run:android`.
2. Scan → connect → handshake (doc 04 §2.3) → set main LED to red (bytes in doc 04 §3.5).
3. Subscribe to `…2ba6…` and confirm that the response `FF FF 00 00 01 FE` arrives (MRSP 00 for SEQ 0).

   > Calculation: empty DATA → DLEN 01; CHK = `0xFF − ((00 + 00 + 01) & 0xFF)` = `FE`.
4. With the one that worked: **measure battery runtime** (let the robot rotate slowly until it shuts down) and record it in doc 03.
5. Record in ADR-005 which library was chosen, whether it built without patches, and any issues found.

## `FakeTransport` and `SimTransport`

- Live in `transport/testing/`; never imported by production code.
- `FakeTransport`: for each received command packet (reassembled with `protocol/collector`), responds with `MRSP 00` and the same SEQ; supports injecting scripted asynchronous messages with timing.
- `SimTransport`: decodes `roll`, `set heading`, `set data streaming`, and `configure collision`; moves the simulated robot (doc 11) and emits streaming and real collisions.
- They have no dedicated tests (critical-test policy, doc 12); they are exercised through controller tests and the simulator.

## Common problems

| Symptom | Likely cause | What to do |
|---|---|---|
| BB-8 does not appear in scan | Permissions; `neverForLocation` filtering; connected to another device | Check permissions; try without the flag; close other apps |
| Connects but does not respond to commands | Missing handshake or wake | Check doc 04 §2.3 order and that each write completed |
| Responses have a bad checksum | Packets split across notifications | Expected: the `Collector` must reassemble them |
| Disconnects after a few minutes | Inactivity | `ping` on `willSleep` and every 30 s while the app is open |
| Will not reconnect | Previous connection is stuck | Always disconnect explicitly; with the 60 s inactivity timeout it releases on its own within a minute |
| Write fails with GATT error | Wrong write type | Check doc 04 §2.2 |
| No response immediately after wake | Missing wait | ~300 ms and `ping` with one retry (doc 04 §2.3) |
| Robot stops on its own every few seconds | Motion timeout | Keepalive `roll` every 500 ms (doc 06) |

## Manual test

Transport tasks always end with a manual test (template `.agent/templates/manual-test.md`). See the `android-device-testing` skill.
