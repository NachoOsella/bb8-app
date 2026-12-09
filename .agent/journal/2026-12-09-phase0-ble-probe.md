# Session 2026-12-09 — Phase 0.1 BLE hardware probe (`BB-533B`)

## Task

Verify Bluetooth LE connectivity to the real Sphero BB-8 from Linux (`hci0`), inspect GATT services and characteristic write properties (Phase 0.1 / Q18), run the Sphero v1 handshake, and test basic read-only / non-moving commands.

## Changes

- `.agent/journal/2026-12-09-phase0-ble-probe.md` (created): records the full BLE scan, GATT dump, handshake, and TX/RX packet transcript for `BB-533B`.
- `docs/04-sphero-v1-protocol.md`: recorded verified GATT characteristic properties for `BB-533B` (§2.2), advertisement UUID observation (§2.1), post-wake stray bytes `75 3E` and 350 ms wait (§2.3), observed `get power state` voltage and `get charger state` (`0x42`) discrepancy (§4.1), and D5 3-byte `set main LED` protocol verification (`MRSP 00`) (§4.2, Open discrepancies).
- `docs/03-bb8-hardware.md`: marked Phase 0 GATT property inspection complete and noted unit `BB-533B` initial power reading.
- `docs/05-ble-transport.md`: updated write-type note to reflect the verified `...2bb2...` write-with-response-only property.
- `docs/15-open-questions-risks.md`: moved Q18 to Resolved (`R8`) and updated Q13 with the observed `0x42` response.

## Hardware probe report (`BB-533B`)

### Environment

- Host: Arch Linux, local Bluetooth adapter `hci0` (`FC:6D:77:8E:01:DD`), `bluez 5.88-1`, `bluez-utils 5.88-1`, `python-bleak 3.1.0-1` (`bluetooth.service` started for this session, not enabled at boot).
- Probe script: temporary scratch script outside the repository (not committed).
- Default MTU reported by BlueZ/bleak: `23` bytes (20-byte ATT payload).

### Discovery

| Field | Observed value |
|---|---|
| Name | `BB-533B` |
| Address | `FE:F1:B1:2C:53:3B` |
| RSSI | `-65 dBm` |
| Advertised service UUIDs | `22bb746f-2ba0-7554-2d6f-726568705327` (Robot Control service) |

### GATT services and characteristic properties

#### Robot Control service (`22bb746f-2ba0-7554-2d6f-726568705327`)

| Characteristic UUID | Role | Properties |
|---|---|---|
| `22bb746f-2ba1-7554-2d6f-726568705327` | Commands | `write`, `write-without-response` |
| `22bb746f-2ba6-7554-2d6f-726568705327` | Responses | `notify` |

#### BLE service (`22bb746f-2bb0-7554-2d6f-726568705327`)

| Characteristic UUID | Role | Properties |
|---|---|---|
| `22bb746f-2bb1-7554-2d6f-726568705327` | — | `read`, `write` |
| `22bb746f-2bb2-7554-2d6f-726568705327` | TX power | **`write` only** (requires write with response) |
| `22bb746f-2bb6-7554-2d6f-726568705327` | — | `read`, `write`, `write-without-response`, `notify` |
| `22bb746f-2bb8-7554-2d6f-726568705327` | — | `read` |
| `22bb746f-2bb9-7554-2d6f-726568705327` | — | `read` |
| `22bb746f-2bba-7554-2d6f-726568705327` | — | `read` |
| `22bb746f-2bbd-7554-2d6f-726568705327` | Anti-DOS | `write`, `write-without-response` |
| `22bb746f-2bbe-7554-2d6f-726568705327` | — | `read`, `write` |
| `22bb746f-2bbf-7554-2d6f-726568705327` | Wake | `read`, `write`, `write-without-response` |
| `22bb746f-2bb7-7554-2d6f-726568705327` | — | `read`, `write`, `write-without-response` |
| `22bb746f-3bba-7554-2d6f-726568705327` | — | `read`, `write`, `write-without-response` |

Other standard/vendor services present on `BB-533B`:
- `00001800-0000-1000-8000-00805f9b34fb` (Generic Access Profile)
- `00001801-0000-1000-8000-00805f9b34fb` (Generic Attribute Profile)
- `0000180a-0000-1000-8000-00805f9b34fb` (Device Information: `2a24`–`2a27`, `2a29`)
- `00001016-d102-11e1-9b23-00025b00a5a5` (CSR OTA / vendor service: `1013`, `1014`, `1017`)

### Handshake and command transcript

All writes used GATT write with response (`response=True`).

1. Anti-DOS (`...2bbd...`) ← `30 31 31 69 33` (`"011i3"`)
2. TX Power (`...2bb2...`) ← `07`
3. Subscribe notifications on `...2ba6...`
4. Wake (`...2bbf...`) ← `01`
5. Wait `350 ms` → robot emitted 2 stray non-`FF` bytes on `...2ba6...`: `75 3E` (confirms why `Collector` must discard leading bytes until `FF`).

| Command | TX bytes (`...2ba1...`) | RX bytes (`...2ba6...`) | Parsed result |
|---|---|---|---|
| Ping (SEQ 2) | `FF FF 00 01 02 01 FB` | `FF FF 00 02 01 FC` | `MRSP=00` (OK), checksum valid |
| Get Versions (SEQ 3) | `FF FF 00 02 03 01 F9` | `FF FF 00 03 09 01 1E 01 04 45 48 00 06 3C` | `MRSP=00`, `DATA = 01 1E 01 04 45 48 00 06` |
| Get Power State (SEQ 4) | `FF FF 00 20 04 01 DA` | `FF FF 00 04 09 01 04 01 72 00 5F 00 01 1A` | `MRSP=00`, `recVer=1`, `state=4 (Critical)`, `voltage=370 (~3.70 V)`, `charges=95`, `secsSinceCharge=1` |
| Get Charger State (SEQ 5) | `FF FF 00 26 05 01 D3` | `FF FF 00 05 02 42 B6` | `MRSP=00`, `DATA = 42` (unexpected value; doc 04 listed `00`/`01`/`02`) |
| Set Main LED Red (SEQ 0, 3B) | `FF FF 02 20 00 04 FF 00 00 DA` | `FF FF 00 00 01 FE` | `MRSP=00` (OK), checksum valid |

Disconnected cleanly after unsubscribing notifications.

## Verification

- Verification level reached (docs/14-agent-workflow.md §2.5): N/A (hardware probe + documentation update; no app project yet).
- Real BLE link to `BB-533B`: verified end-to-end (scan, connect, GATT discovery, handshake, 5 commands with `MRSP=00` and valid checksums, clean disconnect).
- `git diff --check`: checked after documentation edits.

## Not verified

- Visual confirmation that the main LED actually lit red (command returned `MRSP 00`, needs human observation).
- Actual battery runtime while rolling slowly (Q19) — robot reported `state = 4 (Critical)` at `3.70 V`, so it needs a full charge before testing runtime.
- `get charger state` (`00 26`) semantics on vs. off the inductive charging base (returned `0x42`; tracked in Q13).
- `roll` 4 vs. 5 bytes (D2), locator configuration (D3), collision parameter order (D1), motion timeout (D6), and larger MTU negotiation on Android.
- Android BLE library spike (Q1 / ADR-005).

## Decisions and questions

- Resolved **Q18** → **R8** (`docs/15-open-questions-risks.md`): GATT write properties verified on `BB-533B` (`...2bb2...` requires write with response; `...2bbd...`, `...2bbf...`, `...2ba1...` support both `write` and `write-without-response`).
- Updated **Q13** (`get charger state`): `00 26` returned `0x42` instead of `00`/`01`/`02`; re-test on and off the charger base.
- **D5** (`set main LED` 3 bytes) returned `MRSP 00` on `BB-533B`; only visual confirmation remains.

## Next steps

1. Fully charge `BB-533B` on its inductive base and re-read `get power state` and `get charger state` (on and off the base) to verify charging behavior and Q13.
2. Measure battery runtime while rolling slowly in Phase 0.1 / 0.3 (Q19).
3. Proceed with the Phase 0.2–0.3 Expo skeleton and Android BLE library spike (ADR-005).
