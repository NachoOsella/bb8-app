# 03 — Sphero BB-8 hardware

> Values marked **(measure)** are approximate or unverified. They must be measured with the real robot and this document updated.

## Physical characteristics

- **Body:** sphere about 7 cm in diameter **(measure)**. Total height with the head, about 11 cm **(measure)**.
- **Internal mechanism:** a carriage with two motorized wheels rests against the inside of the sphere. Moving it shifts the center of mass and makes the sphere roll.
- **Head:** **passive**, held by magnets on top of the internal carriage. It has no motor of its own, but **follows the carriage's orientation and tilt**, allowing "head gestures" (doc 10). **Decision: map with the head attached** (according to the developer, it is unlikely to come off). Accepted risks: occasional mild false collision from head wobble and detachment in a hard collision. Mitigation: use low speed while mapping; revisit if recordings show frequent false collisions.
- **Charging:** inductive charging base. The robot goes to sleep when inactive (doc 04, *inactivity timeout*).
- **Battery:** lithium, sealed inside the sphere. **The developer's robot has been unused for years**: the battery may be severely degraded (only minutes of runtime) or unable to hold a charge. Measure it in Phase 0 before investing in the rest. If runtime is short, design mapping sessions to be brief (3–5 min, with a return home) and evaluate battery replacement separately (requires opening the sphere).
- **Sound:** **no speaker**. Sounds from the original app came from the phone.

## What the robot can sense (through the protocol)

| Data | How it arrives | Units | Use in this project |
|---|---|---|---|
| X/Y position (locator) | streaming, MASK2 | cm | Odometry for SLAM |
| X/Y velocity | streaming, MASK2 | mm/s | Motion model, stuck detection |
| X/Y/Z acceleration | streaming, MASK1 | 1/4096 g | Collision direction, detecting if lifted; possible tactile detector (later idea, not Phase 9; doc 13) |
| X/Y/Z gyroscope | streaming, MASK1 | 0.1 °/s | Detect sharp turns, gestures |
| Attitude (pitch, roll, yaw) | streaming, MASK1 | degrees | Heading and state (tilted, overturned) |
| Quaternion | streaming, MASK2 | 1/10000 | Alternative to attitude |
| Motor back-EMF | streaming, MASK1 | raw | Detect wheels slipping or blocked (investigate) |
| Collision | asynchronous message 0x07 | acceleration + axes + speed + timestamp | Primary map observation |
| Battery | command / async 0x01 | state | UI and safety (do not map with low battery) |
| Sleep warning | async 0x05 | — | Keep alive or close the session cleanly |

Byte details are in [`04-sphero-v1-protocol.md`](04-sphero-v1-protocol.md).

## What the robot **cannot** sense

- **Distance to objects.** There are no proximity sensors: it learns about an obstacle only when it touches it.
- **Object height.** It touches at one height and cannot distinguish a wall from a chair leg except by the pattern of collisions.
- **Absolute position.** The locator integrates movement since reset; it **drifts**, especially when the robot slips.
- **Absolute heading.** There is no accessible magnetometer; "0°" is arbitrary (where the robot was when calibrated).

## Design implications

1. **The map is built by contact.** Exploration must seek contact (follow obstacle boundaries), not merely cover free space.
2. **Position is a belief, not a measurement.** Hence SLAM with particles (ADR-007).
3. **Use low speed while mapping.** Less wheel slip means better odometry.
4. The **home ritual** establishes the initial pose and heading (ADR-009).
5. **Floor type matters.** It slips more on smooth tile or wood than on carpet. Measure drift on the actual floor (Phase 2).

## The heading problem ("aim")

The robot's "forward" direction depends on how the internal carriage was oriented when switched on or calibrated. The original app had a calibration mode: the back light turned on, the user rotated the robot until the light pointed toward them, and that heading was set as 0°.

In this project:

- **Manual mode:** no calibration needed: the joystick drives from BB-8's own front, and its blue back light stays on (ADR-022). To drive from where you stand instead, aim: the same ritual, with `roll` at speed 0, but confirming it changes only the joystick's frame.
- **Mapping mode:** the official Locator document recommends **not using `Set Heading`** when coordinate-system consistency matters; instead rotate with `roll` at speed 0 and maintain a **private heading offset** that is added to every command. See docs 04 and 06 for details.

## Pending measurements

Phase 0:

- [ ] **Actual battery runtime** while rolling slowly in circles (minutes). → ______ *(Initial BLE probe on `BB-533B` on 2026-12-09 reported versions `01 1E 01 04 45 48 00 06`, `state = 4 (Critical)`, voltage `3.70 V`, 95 charge cycles — charge fully before measuring runtime.)*
- [x] GATT properties of each characteristic (doc 04 §2.2) — verified on `BB-533B` (2026-12-09); notably TX power (`…2bb2…`) supports `write` (with response) only.

Phase 4 (phone GPU):

- [x] Test phone: **POCO X8 Pro** (Android, supports Vulkan → selected `react-native-skia` 3.14.0 Vulkan backend per doc 09).

Phase 2:

- [ ] Sphere diameter and total height.
- [ ] Actual speed for each `speed` value (0–255) on the home floor. → partial, `BB-533B`, 2026-12-10: at 70, median 0.37 m/s once up to speed, p90 0.58, maximum 0.78. Nominal 0.0053 m/s per unit (`shared/speed.ts`); other speeds unmeasured.
- [ ] Locator drift: drive a 1 m square and return; final error in cm and degrees.
- [ ] BLE latency from command to visible movement, and from command to response.
- [ ] Collision thresholds that detect a wall at mapping speed without triggering on rugs or uneven surfaces.
- [ ] Battery runtime in mapping mode with streaming active.
- [x] Yaw turn direction: counterclockwise (doc 15 R9).
- [ ] Does the robot stop if `roll` is no longer resent? After how many seconds? — D6/Q16.
- [ ] Rate of false collisions caused by the head at mapping speed.
