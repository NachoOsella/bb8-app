# 04 — Sphero v1 API protocol over BLE (BB-8)

Source of truth for all project bytes. **Every value has a source** (see "Sources" at the end). If you find a contradiction, do not resolve it silently: add it to "Discrepancies" and [`15-open-questions-risks.md`](15-open-questions-risks.md).

Legend: VERIFIED in at least one primary source or working code · CONFLICT between sources · UNVERIFIED.

---

## 1. Overview

The BB-8 (like the Ollie and Sphero 2.0/SPRK) uses Sphero's **v1 API**: binary packets beginning with `FF FF` (commands and responses) or `FF FE` (asynchronous messages). They travel over **Bluetooth LE**, by writing to one characteristic and receiving notifications on another. VERIFIED [S1]

Do not confuse it with **API v2** (`8D … D8`, with byte escaping), used by BOLT, Mini, R2-D2, BB-9E, and RVR. [S1, S7]

All multibyte integers are **big-endian**. VERIFIED [S1, S6]

---

## 2. Bluetooth LE

### 2.1 Discovery

- The advertised name starts with **`BB-`** (for example, `BB-A1B2`). VERIFIED [S1: `ToyType('BB-8', 'BB-', 'BB', .06)`; hardware probe on `BB-533B`, 2026-12-09]
- Filter scans by name prefix. On `BB-533B` (2026-12-09), the advertisement also included the Robot Control service UUID (`22bb746f-2ba0-7554-2d6f-726568705327`), but filtering by the `BB-` name prefix remains the safest default across firmware/platforms. VERIFIED (on `BB-533B`)

### 2.2 Services and characteristics

| Role | UUID | Operation / GATT properties | Status |
|---|---|---|---|
| "BLE" service (radio control) | `22bb746f-2bb0-7554-2d6f-726568705327` | — | VERIFIED [S1, hardware probe `BB-533B`] |
| Anti-DOS | `22bb746f-2bbd-7554-2d6f-726568705327` | `write`, `write-without-response` | VERIFIED [S1, hardware probe `BB-533B`] |
| TX power | `22bb746f-2bb2-7554-2d6f-726568705327` | **`write` only** (with response) | VERIFIED [S1, hardware probe `BB-533B`] |
| Wake | `22bb746f-2bbf-7554-2d6f-726568705327` | `read`, `write`, `write-without-response` | VERIFIED [S1, hardware probe `BB-533B`] |
| "Robot Control" service | `22bb746f-2ba0-7554-2d6f-726568705327` | — | VERIFIED [S1, hardware probe `BB-533B`] |
| Commands | `22bb746f-2ba1-7554-2d6f-726568705327` | `write`, `write-without-response` | VERIFIED [S1, hardware probe `BB-533B`] |
| Responses | `22bb746f-2ba6-7554-2d6f-726568705327` | `notify` | VERIFIED [S1, hardware probe `BB-533B`] |

VERIFIED (Phase 0.1, 2026-12-09 on `BB-533B` over BlueZ/bleak): **TX power (`…2bb2…`) only supports `write` (with response)** — sending `WRITE_NO_RESPONSE` there will fail on Android. Handshake writes (`Anti-DOS`, `TX power`, `Wake`) and command writes (`…2ba1…`) all succeeded with `write` (with response). Although `…2ba1…` supports both GATT write types, Phase 1A uses GATT writes with response for every command. `SOP2 = FE` still suppresses the BB-8 protocol reply for `roll` and `stop`. See doc 05 for the Android BLE issue.

### 2.3 Connection sequence VERIFIED [S1]

1. Connect to the device and discover services and characteristics.
2. **Anti-DOS:** write the ASCII bytes of `"011i3"` (`30 31 31 69 33`) to `…2bbd…`.
3. **TX power:** write `07` to `…2bb2…`.
4. **Subscribe** to notifications on `…2ba6…`.
5. **Wake:** write `01` to `…2bbf…`.
6. **Wait ~300 ms** and send a `ping`; if no response within 1 s, retry once. On `BB-533B` (2026-12-09), a 350 ms wait before `ping` succeeded on the first try; right after `Wake`, the robot emitted 2 stray non-`FF` bytes (`75 3E`) on `…2ba6…` before the first `FF FF` response, confirming that `Collector` must discard leading bytes until `FF` (section 5). VERIFIED (on `BB-533B`; re-check on Android in Phase 0)
7. Only then send other commands to `…2ba1…`. Phase 1A keeps the default ATT MTU and connection priority (doc 05).

In `spherov2`, steps 2–4 happen when entering the robot context, and step 5 (`wake()`) follows immediately. Wait for each write to finish before starting the next.

### 2.4 Writing

- Fragment each packet into chunks of **≤ 20 bytes** (payload with the default MTU) and write them in order. VERIFIED [S1: `payload[:20]`] If a larger MTU is negotiated (doc 05), the limit becomes `MTU − 3`.
- Leave **≥ 60 ms** between packets. VERIFIED [S1: `cmd_safe_interval = .06`] (empirical library value, not part of the specification).
- Only one write at a time (queue). See doc 05.

### 2.5 Receiving

Notifications from `…2ba6…` contain arbitrary fragments: a packet may be split across multiple notifications, and a notification may contain more than one packet. A **reassembler** is needed (section 5). VERIFIED [S1: `Packet.Collector`]

---

## 3. Packet format

### 3.1 Command (client → robot) VERIFIED [S1, S4, S5]

```
| SOP1 | SOP2 | DID | CID | SEQ | DLEN | DATA… | CHK |
|  FF  |  Fx  |     |     |     |      |       |     |
```

| Field | Meaning |
|---|---|
| SOP1 | Always `FF` |
| SOP2 | `FC` + bit 0 (`01`) = **request response** + bit 1 (`02`) = **reset inactivity timer**. Normal value: `FF` (both). |
| DID | Device ID: `00` Core, `02` Sphero |
| CID | Command ID within the DID |
| SEQ | 0–255, echoed in response for matching |
| DLEN | `len(DATA) + 1` (includes CHK) |
| CHK | `0xFF − (sum(DID…last DATA) & 0xFF)`, equivalent to `~sum & 0xFF` |

With SOP2 bit 0 unset (`FE`), the robot does not respond but still resets the inactivity timer.

**Project decision (ADR-016):**

- `roll` (including `stop` and rotate in place) → **`SOP2 = FE`**, no response. These commands are sent frequently and must not block the queue while waiting for ACKs.
- Everything else → **`SOP2 = FF`**, with response.

### 3.2 Simple response (robot → client) VERIFIED [S1, S4]

```
| FF | FF | MRSP | SEQ | DLEN | DATA… | CHK |
```

- `MRSP`: result code (table 3.4).
- `CHK` is calculated over `MRSP…last DATA`.

### 3.3 Asynchronous message (robot → client) VERIFIED [S1]

```
| FF | FE | ID | DLEN_MSB | DLEN_LSB | DATA… | CHK |
```

- `DLEN` is **16-bit** (streaming packets can be long).
- `CHK` is calculated over `ID…last DATA`.

### 3.4 Response codes (MRSP) VERIFIED [S1]

| Code | Name |
|---|---|
| `00` | OK |
| `01` | unspecified error |
| `02` | invalid checksum |
| `03` | command fragment |
| `04` | unknown CID |
| `05` | command not supported |
| `06` | incorrect message format |
| `07` | invalid parameter |
| `08` | execution failure |
| `09` | unknown DID |
| `31` | voltage too low |
| `32` | illegal page number |
| `33` | flash failure |
| `34` | main application corrupted |
| `35` | message timeout |

### 3.5 Verified examples

Calculated with the formula and checked against `spherov2.controls.v1.Packet.Request.build()`:

| Command | Bytes |
|---|---|
| Main LED red, SEQ 0 | `FF FF 02 20 00 04 FF 00 00 DA` |
| Roll speed 128, heading 90, GO mode, SEQ 1 | `FF FF 02 30 01 06 80 00 5A 01 00 EB` |
| Ping, SEQ 2 | `FF FF 00 01 02 01 FB` |
| Stop while keeping heading 90, SEQ 3 | `FF FF 02 30 03 06 00 00 5A 00 00 6A` |

Additional manual aim cases covered by the same byte test:

| Command | Bytes |
|---|---|
| Set heading 90°, SEQ 6 | `FF FF 02 01 06 03 00 5A 99` |
| Back LED at full brightness, SEQ 7 | `FF FF 02 21 07 02 FF D4` |

These cases should be tests for `protocol/packet.ts`.

Under ADR-016, the two `roll` packets in the table are sent with `SOP2 = FE` (`FF FE 02 30 01 06 80 00 5A 01 00 EB`). The checksum does not change because SOP1 and SOP2 are not included in the sum.

---

## 4. Commands

### 4.1 Core (DID `00`) VERIFIED [S1]

| CID | Name | DATA | Response |
|---|---|---|---|
| `01` | Ping | — | empty |
| `02` | Get versions | — | 8 bytes |
| `10` | Set Bluetooth name | ASCII name + `00` | empty |
| `11` | Get Bluetooth info | — | name, address |
| `20` | Get power state | — | `>2B3H`: record version (u8), state (u8: 1 charging, 2 OK, 3 low, 4 critical), voltage (u16, hundredths of a volt — `BB-533B` returned `370` = ~3.70 V in critical state on 2026-12-09; confirm full-charge value in Phase 0/2), number of charges (u16), seconds since last charge (u16). |
| `21` | Enable power notifications | `01`/`00` | empty |
| `22` | Sleep | `wakeup u16`, `macro u8`, `orbBasicLine u16` (`spherov2`: `0,0,0` = sleep immediately) | — |
| `25` | Set inactivity timeout | `u16` seconds | empty |
| `26` | Get charger state | — | CONFLICT/UNVERIFIED: docs cite `00` not on charger, `01` charging, `02` unknown, but `BB-533B` returned `0x42` on 2026-12-09 (Q13). |

Inactivity: **600 s** by default, **60 s** minimum. VERIFIED [S8: `sphero.js` comments]

**Project decision (ADR-016):** configure **60 s**. If the app dies without disconnecting (common on Android), the robot releases itself in one minute instead of ten. During a session, `roll` commands and `ping` on `willSleep` keep it awake.

### 4.2 Sphero (DID `02`) VERIFIED [S1] unless noted

| CID | Name | DATA | Notes |
|---|---|---|---|
| `01` | Set heading | `u16` degrees | Redefines the current 0°. Affects locator (section 7). |
| `02` | Set stabilization | `01`/`00` | Turning it off releases the carriage (useful for manual "aim"). |
| `03` | Set rotation rate | `u8` | Turn speed, in units of 0.784°/s [S8], which would make `FF` about 200°/s. [S8] warns that high values may make the robot lose control. UNVERIFIED: the Sphero API PDF is said to treat `FF` as "the maximum" (a higher rate) rather than 255 × 0.784; it is not in our sources. Default not in our sources either. **Project value: `FF` (doc 06 §Joystick). UNVERIFIED on BB-8:** how fast it turns, and whether it wobbles. |
| `07` | Get chassis ID | — | |
| `09` | Self level | 4 bytes | Parameter names uncertain in `spherov2`. |
| `11` | **Set data streaming** | see section 6 | |
| `12` | **Configure collision detection** | see section 8 | CONFLICT: parameter order |
| `13` | **Configure locator** | see section 7 | |
| `16` | Get temperature | — | |
| `20` | **Set main LED (RGB)** | `R G B` | D5 (protocol verified on `BB-533B`, 2026-12-09): 3 bytes returned `MRSP 00` (`FF FF 00 00 01 FE`); API 1.x docs mention a 4th `FLAG` byte. Use 3 bytes; **never** repeatedly send `FLAG = 01` (it writes flash memory). |
| `21` | **Set back LED** | `u8` brightness | Blue back light; used for "aim." |
| `30` | **Roll** | `speed u8`, `heading u16`, `mode u8`, `reverse u8` | CONFLICT: see note |
| `31` | Boost | 3 bytes | Names uncertain. |
| `33` | Set raw motors | `leftMode u8`, `leftSpeed u8`, `rightMode u8`, `rightSpeed u8` | Modes: 0 off, 1 forward, 2 backward, 3 brake, 4 ignore. |
| `34` | Set motion timeout | `u16` ms | D6: applies only while persistent option bit 4 (`0x10`, motion timeouts) is set [S8]. The timeout defaults to 2000 ms on wakeup [S8]; it is unknown whether BB-8 ships with bit 4 set. UNVERIFIED on BB-8. See "Keep movement alive." |
| `35` / `36` | Set / Get persistent options | `u32` flags | Set writes the config block, so send it only when a bit changes. Bit 4 (`0x10`) enables motion timeouts [S8], UNVERIFIED on BB-8. The bit persists, so after this app sets it, any controller that sends a single `roll` sees BB-8 stop after the timeout. To undo it, read the flags and send `35` with bit 4 cleared. |
| `37` / `38` | Set / Get temporary options | `u32` flags | Bit 0 (`0x01`): stop on disconnect, the robot stops rolling when the BLE link drops [S8]. Does not persist across power cycles [S8]; we assume sleep clears it too, which is harmless because startup sets it on every connection. UNVERIFIED on BB-8. |
| `3A` | Get SKU | — | |
| `50`–`57` | Macros (run, save temp, save, delete, init, abort, get/set status) | — | UNVERIFIED [S9: ROS driver for Sphero 2.0]. **Not verified on BB-8.** |

**Roll** (`02 30`): `mode` = `0` STOP, `1` GO, `2` CALIBRATE. `reverse` = `0`/`1`. `spherov2` sends 5 DATA bytes; the original API 1.50 documented 4 (without `reverse`). CONFLICT. Use 5 (used by the working library today) and verify in Phase 1 that it does not return `06`.

`heading` ranges from 0 to 359 and increases **clockwise** when viewed from above: 90° = +X (right). VERIFIED [S2]

**Rotate in place:** `roll` with `speed = 0`, `mode = 1` (GO), and the new heading. With `mode = 0` (STOP), the robot brakes instead of turning.

**Keep movement alive:** `spherov2` (`SpheroEduAPI` mode) **resends speed every 0.8 s** while the robot moves [S1]. This project does the same: while `speed > 0`, resend the last `roll` every 500 ms even when unchanged (doc 06). As a safety net that does not depend on the app, startup sets the motion timeout to **1500 ms** (enabling persistent bit 4 first if it is clear) and turns on temporary *stop on disconnect*: if the app hangs or the link drops, the robot stops on its own (doc 06 §Motion safety at startup).

---

## 5. Reassembly (`Collector`)

Algorithm based on `spherov2.controls.v1.Packet.Collector` [S1]:

```
buffer = []
on receiving fragment f:
  if buffer is empty: discard leading bytes until FF is found
  buffer += f
  while len(buffer) > 4:
    if buffer[0] != FF: synchronization error → clear buffer
    if buffer[1] == FF:   # response
       dlen = buffer[4]; total = 5 + dlen
    if buffer[1] == FE:   # async
       dlen = (buffer[3] << 8) | buffer[4]; total = 5 + dlen
    otherwise: synchronization error
    if len(buffer) < total: wait for more data
    packet = buffer[0:total]; validate CHK; emit; buffer = buffer[total:]
```

Improvements over the reference, to implement in `protocol/collector.ts`:

- **Validate `dlen`** before waiting for more bytes: `1 ≤ dlen ≤ MAX_DLEN` (`MAX_DLEN = 256` is enough with M = 1). If invalid, treat it as a synchronization error. Without this, a corrupt `dlen` (for example, `FF FF` read as length) makes the collector wait for bytes that never arrive and silences all streaming.
- On synchronization error, **search for the next `FF FF` or `FF FE`** instead of clearing everything.
- On invalid checksum, emit a diagnostic event and continue (do not throw an exception).
- Buffer size limit (for example, 1 KB) to prevent unbounded growth.

---

## 6. Sensor streaming

### 6.1 Command `02 11` VERIFIED [S1, S2]

| Field | Type | Meaning |
|---|---|---|
| N | u16 | Divisor of maximum sampling rate (~400 Hz). Frequency ≈ 400 / N. |
| M | u16 | Samples per packet. Use `1`. |
| MASK | u32 | Sensors (table 6.2) |
| PCNT | u8 | Packet count; `0` = infinite |
| MASK2 | u32 | Extended sensors (table 6.3) |

The Locator document recommends N between 20 and 50 and M = 1 (~8–20 packets/s); it says many Android devices tolerate N ≤ 10. [S2] Project's initial value: **N = 40 (~10 Hz)**, to be tuned.

### 6.2 MASK VERIFIED [S1]

| Bit | Field | Scale |
|---|---|---|
| `0x00040000` | Attitude pitch | degrees |
| `0x00020000` | Attitude roll | degrees |
| `0x00010000` | Attitude yaw | degrees, −179…180 [S1]; increases **counterclockwise** seen from above, opposite to `roll` headings. VERIFIED on `BB-533B` (2026-12-10, doc 15 R9) |
| `0x00008000` | Accelerometer X | ÷ 4096 → g |
| `0x00004000` | Accelerometer Y | ÷ 4096 → g |
| `0x00002000` | Accelerometer Z | ÷ 4096 → g |
| `0x00001000` | Gyroscope X | × 0.1 → °/s |
| `0x00000800` | Gyroscope Y | × 0.1 → °/s |
| `0x00000400` | Gyroscope Z | × 0.1 → °/s |
| `0x00000040` | Left back-EMF | raw |
| `0x00000020` | Right back-EMF | raw |

The specification has more bits (raw and filtered values); this project uses only those in the table.

### 6.3 MASK2 VERIFIED [S1, S2]

| Bit | Field | Scale |
|---|---|---|
| `0x80000000` | Quaternion X | ÷ 10000 |
| `0x40000000` | Quaternion Y | ÷ 10000 |
| `0x20000000` | Quaternion Z | ÷ 10000 |
| `0x10000000` | Quaternion W | ÷ 10000 |
| `0x08000000` | **Locator X** | cm |
| `0x04000000` | **Locator Y** | cm |
| `0x02000000` | Accel one (acceleration magnitude) | raw |
| `0x01000000` | **Velocity X** | mm/s (`spherov2` × 0.1 → cm/s) |
| `0x00800000` | **Velocity Y** | mm/s |
| `0x00400000` | Speed | raw (only in `spherov2`) UNVERIFIED |

### 6.4 Data format (async `03`) VERIFIED [S1]

- `DATA` is a sequence of **signed big-endian int16 values**.
- Order: all active **MASK** fields in descending bit order, then **MASK2** fields in descending bit order. If M > 1, repeat the block M times.
- No timestamp: estimate the interval as `N / 400` s rather than measuring the time between BLE notifications, which have irregular latency. [S2]
- `spherov2` swaps locator X/Y only for the Ollie (`2B-`), **not** the BB-8.

### 6.5 Project's initial configuration

```
N=40, M=1, PCNT=0
MASK  = yaw | accel X | accel Y | accel Z
MASK2 = locator X | locator Y | velocity X | velocity Y
```

→ 8 int16 values = 16 bytes of DATA per packet, ~10 packets/s.

**Over-the-air size:** 5-byte header + 16 DATA bytes + 1 CHK = **22 bytes**, same as a collision message. With the default MTU (20-byte payload), each packet arrives split across two notifications. On Android, keep the default ATT MTU and connection priority and let the collector reassemble these notifications (doc 05).

---

## 7. Locator (odometry) VERIFIED [S2]

- Treat the floor as a **2D plane**; position `(X, Y)` in **cm**.
- On wake: `(0, 0)` and heading 0.
- By default, **heading 0 points toward +Y** and **+X is to the right**; heading 90 moves along +X.
- Conversion to a mathematical angle (counterclockwise from +X): `θ = 90° − heading`. To go from `(x, y)` to `(x′, y′)`: `heading = 90° − atan2(y′ − y, x′ − x)` in degrees, normalized to [0, 359].

### 7.1 Configure locator (`02 13`)

DATA: `flags u8`, `X i16`, `Y i16`, `yawTare i16`. VERIFIED [S1, S2]

- `flags` bit 0 = **automatic yaw tare correction** (enabled by default): when `Set heading` is used, the locator adjusts the tare so the Y axis continues pointing in the same physical direction.
- `yawTare` rotates the locator plane relative to `roll` headings.
- The Locator document says `DLEN = 02h`, but the fields total 7 bytes; CONFLICT. Trust the 7 bytes (what `spherov2` sends).

### 7.2 Recommended mapping configuration [S2]

> "Full setup": `flags` bit 0 = **0**, yaw tare = 0, **do not use `Set heading`**. To reorient, rotate using `roll` at speed 0 and maintain a **private offset** added to all sent headings.

This keeps the locator coordinate system fixed for the entire session, which SLAM requires. `spherov2` also starts with `set_locator_flags(False)` and `configure_locator(0,0,0,0)`. [S1]

### 7.3 Limitations [S2]

- 16-bit integer values (1 cm resolution, ±327 m range).
- No timestamps.
- Drift due to slipping; odometer distance is arc length, not straight-line distance.

---

## 8. Collision detection

### 8.1 How it works [S3]

Firmware calculates the accelerometer signal "power" on X and Y and emits an asynchronous message when it exceeds a speed-dependent threshold. Z is not evaluated. Axes are in the **robot frame**: **+Y forward, +X right**.

### 8.2 Configure collision detection (`02 12`)

| Parameter | Meaning [S3] |
|---|---|
| Meth | `01` enabled (only method); `00` disabled |
| Xt, Yt | Per-axis base threshold at speed 0; typically 100–140; `00` disables the axis |
| Xspd, Yspd | Added to threshold at maximum speed |
| Dead | Post-collision dead time, in **10 ms units** (100 ≈ 1 s) |

**Conflicting byte order:**

- Official document [S3]: `Meth, Xt, Xspd, Yt, Yspd, Dead`.
- `spherov2` [S1]: signature `(method, x_threshold, y_threshold, x_speed, y_speed, dead_time)` and called with `(90, 130, 90, 130, 1)`, which under the official order means `Xt=90, Xspd=130, Yt=90, Yspd=130, Dead=1 (10 ms)`.

**Provisional decision:** use official order and values `Meth=01, Xt=50, Xspd=70, Yt=50, Yspd=70, Dead=30` (300 ms). The first values, 90 and 130, reported **no** collisions on `BB-533B` (2026-12-10, speed ≤ 70) across three bumps and a corner, with accelerations up to 4 g. The new ones are below the typical range, so check on hardware that they neither miss walls nor fire while driving (Q12). The order (D1) stays open; only the threshold values changed.

Example, SEQ 10: `FF FF 02 12 0A 07 01 32 46 32 46 1E CB`.

### 8.3 Collision message (async `07`) VERIFIED [S1, S3]

16 DATA bytes, format `>3h B 2h B L`:

| Offset | Field | Type | Scale |
|---|---|---|---|
| 0 | Acceleration X | i16 | ÷ 4096 → g |
| 2 | Acceleration Y | i16 | ÷ 4096 → g |
| 4 | Acceleration Z | i16 | (always 0 according to [S3]) |
| 6 | Axes | u8 | bit 0 = X exceeded threshold, bit 1 = Y |
| 7 | Magnitude X | i16 | power, not a vector |
| 9 | Magnitude Y | i16 | |
| 11 | Speed at impact | u8 | |
| 12 | Timestamp | u32 | ms on internal clock |

**Impact direction** in the robot frame: the angle of vector `(accX, accY)` measured from the front toward the right is `atan2(accX, accY)`. However, when hitting an object in front, the robot **decelerates**, so measured acceleration points **backward**: the obstacle would be at `atan2(−accX, −accY)`. UNVERIFIED: **the sign must be checked in Phase 2** (controlled frontal collision: check the sign of `accY`). In the meantime, SLAM uses recent movement as its primary direction and acceleration only as refinement (doc 07). In strong collisions, the non-triggering axis can also have nonzero values. [S3]

---

## 9. Other asynchronous messages VERIFIED [S1, S9]

| ID | Message | DATA |
|---|---|---|
| `01` | Battery state change | `u8`: 1 charging, 2 OK, 3 low, 4 critical |
| `03` | Sensor streaming | see 6.4 |
| `05` | Warning that it is about to sleep (~10 s beforehand) | — |
| `06` | Macro markers | UNVERIFIED |
| `07` | Collision | see 8.3 |
| `0C` | Gyroscope exceeded range | `u8` flags |
| `14` | Went to sleep | — |

On `05`, `spherov2` sends a `ping` to keep it awake. [S1] This project does the same if a session is active.

---

## 10. Recommended startup sequence for this project

1. Connect and handshake (2.3), including wait and `ping` after wake.
2. `get versions` → record in session header (doc 11).
3. `get power state` → record; if battery is low, warn and do not start mapping.
4. `set inactivity timeout` → **60 s** (ADR-016).
4b. Motion safety, best effort (a failure is logged and startup goes on): `set temporary options` → `01` (stop on disconnect); `get persistent options` and, only if bit `0x10` is clear, `set persistent options` with it set; `set motion timeout` → 1500 ms.
4c. `set heading` → 0: wherever BB-8 faces now becomes heading 0, even if it stayed awake, turned, since the last connection. Before the locator, so both agree (ADR-022).
5. `configure locator` → `flags=0, x=0, y=0, tare=0`.
6. `configure collision detection` → values from 8.2.
7. `enable power notifications` → `01`.
8. `set data streaming` → 6.5.
9. Set LED to a "ready" color.

On disconnect: stop streaming (`MASK=0, MASK2=0`), `roll` STOP, and optionally `sleep`.

---

## Open discrepancies

| # | Topic | Details | How to resolve |
|---|---|---|---|
| D1 | Collision parameter order | See 8.2 | Phase 2: configure asymmetric values (e.g. high Xt, low Yt) and see which axis triggers |
| D2 | `roll` DATA bytes | 4 vs 5 | Phase 1: send 5 bytes and check for MRSP `00` |
| D3 | Configure locator DLEN | Document says 2, fields total 7 | Phase 2: send 7 bytes and verify MRSP `00` and locator reset |
| D4 | Macros on BB-8 | Only documented for Sphero 2.0 | Ideas for later: `get macro status` and see whether it returns `04`/`05` |
| D5 | `set main LED` bytes | 3 (`spherov2`) vs 4 with `FLAG` (API 1.x) | **Resolved (protocol)** on `BB-533B` (2026-12-09): 3 bytes returned `MRSP 00`; confirm visual color change in Phase 0/1B |
| D6 | Motion timeout | Enabled by default? Does `34` take effect on BB-8? | Startup now sets bit 4 and 1500 ms (section 10, 4b). Phone test: kill the app while BB-8 rolls and check it stops within ~1.5 s (doc 15 Q16) |
| D7 | `get charger state` (`00 26`) byte value | Docs cite `00`/`01`/`02`, but `BB-533B` returned `0x42` (2026-12-09) | Read on and off the inductive charging base (Q13) |

---

## Sources

- **[S1]** `spherov2` 0.12.1 (PyPI, MIT license), source: `toy/__init__.py` (UUIDs, handshake, fragmentation, interval), `toy/sphero.py` (masks, wake), `toy/bb8.py`, `controls/v1.py` (packets, collector, streaming), `commands/core.py`, `commands/sphero.py`, `commands/async_.py`, `utils.py` (initial configuration). Read directly from the downloaded package.
- **[S2]** Orbotix, *Sphero Locator 1.1* (PDF): `https://s3.amazonaws.com/docs.gosphero.com/api/Sphero%20Locator%201.1.pdf`
- **[S3]** Orbotix, *Sphero Collision Detection Feature* rev 1.0 (PDF): `https://s3.amazonaws.com/docs.gosphero.com/api/Collision%20detection.pdf`
- **[S4]** `sphero_ros` (Python driver documentation): response format `FF FF MRSP SEQ DLEN`. `https://mmwise.github.io/sphero_ros/api.html`
- **[S5]** Alistair Buxton's BB-8 Python driver and derivatives: building SOP2 with response and timeout-reset bits. `https://gist.github.com/ali1234/5e5758d9c591090291d6`
- **[S6]** `sphero-pwn` (npm): SOP2 and big-endian integers.
- **[S7]** Sphero SDK, *Details on the Sphero API* (API v2, for contrast): `https://sdk.sphero.com/documentation/api-documents`
- **[S8]** `orbotix/sphero.js` (`lib/devices/sphero.js`, `lib/commands/sphero.js`): command comments (default and minimum inactivity timeout; motion timeout CID `34`; persistent option bits, bit 4 motion timeouts; temporary option bit 0 stop on disconnect; set rotation rate CID `03`, units of 0.784°/s and the loss-of-control warning; `u16`/`u32` big-endian arguments). `https://github.com/orbotix/sphero.js`
- **[S9]** ROS `sphero_driver` (source): asynchronous message IDs and macro CIDs. `https://docs.ros.org/en/groovy/api/sphero_driver/html/sphero__driver_8py_source.html`
- General specification: *Sphero API 1.20/1.50* (Orbotix PDF, cited by `spherov2` and gobot). The original `orbotix/DeveloperResources` repository was unavailable during research; if the PDF is found, cross-check tables 4.x and 6.x.
