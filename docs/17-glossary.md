# 17 — Glossary

| Term | Meaning in this project |
|---|---|
| **A\*** | Shortest-path search algorithm over the grid. |
| **Active SLAM** | Exploration planning that accounts for both map-building and localization uncertainty. In this project, the Phase 9 policy selects high-level actions and leaves execution to classical behaviors. |
| **ADR** | *Architecture Decision Record*: record of a decision, its context, and alternatives (doc 01). |
| **Aim / heading calibration** | Set the robot's "forward" direction using the back light. |
| **ATE** | *Absolute Trajectory Error*: mean error between estimated and ground-truth trajectories. |
| **Async (asynchronous message)** | Packet sent by the robot without being requested: streaming, collisions, battery, sleep. |
| **Journal** | Per-agent-session notes in `.agent/journal/`, for continuity between sessions. |
| **Wall following / WallFollow** | Behavior that traces an obstacle boundary through intermittent contact. |
| **Chunk** | A block of 16 × 16 map cells; unit of memory, copying, and rendering. |
| **CID / DID** | *Command ID* / *Device ID* in the Sphero v1 API. |
| **Copy-on-write** | Share data among particles and copy only when modifying it. |
| **Development build** | Expo build that includes custom native modules (unlike Expo Go). |
| **Drift** | Accumulated odometry error over time. |
| **Domain randomization** | Vary simulator room geometry, furniture, floor slip, sensor errors, and battery conditions during training to improve robustness. |
| **Evidence ladder** | Verification levels for a change, from compilation to hardware testing (doc 14). |
| **Frontier** | Known free cell adjacent to an unknown cell; a natural exploration target. |
| **Home** | Fixed place and orientation where each mapping session starts (ADR-009). |
| **Inflation** | Expand obstacles in the planning map according to robot radius (1 hard + 1 soft cell). |
| **Keepalive** | Periodic resend of the last `roll` (every 500 ms) to prevent the robot from stopping on its own. |
| **Baseline** | Occupancy map using raw odometry, without particles; reference for evaluating SLAM (doc 07 §12). |
| **Re-anchoring** | Reset the robot pose to home (button or `ReturnHome`). |
| **Wall segment** | Occupied segment marked between two consecutive wall-following collisions. |
| **Viewer** | HTML page in `tools/viewer/` to inspect sessions, replays, and simulations on a PC. |
| **Locator** | Sphero firmware function that estimates position and velocity on the plane. |
| **Log-odds (L)** | `log(p / (1 − p))`; additive representation of occupancy probability. |
| **MRSP** | Result code in a v1 API response. |
| **N_eff** | Effective number of particles, `1 / Σ wᵢ²`; determines when to resample. |
| **NDJSON** | Newline-delimited JSON: one object per line. Session format. |
| **Particle** | A hypothesis about the robot trajectory together with its own map. |
| **PPO** | *Proximal Policy Optimization*: policy-gradient algorithm used for offline Phase 9 exploration-policy training. |
| **RBPF** | *Rao-Blackwellized Particle Filter*: particle filter where each particle carries an analytically calculated map. |
| **Systematic resampling** | O(N) resampling method with low variance. |
| **U-Net** | Encoder-decoder convolutional network with skip connections; used as the proposed supervised map completer. |
| **Replay** | Reprocess a recorded session using current code. |
| **Roughening** | Add a small amount of noise to duplicate particles to maintain diversity. |
| **SEQ** | Sequence number that matches a command with its response. |
| **SLAM** | *Simultaneous Localization and Mapping*: estimate map and pose at the same time. |
| **SOP1 / SOP2** | Packet start bytes (`FF` and `FF`/`FE`/`FC`…). |
| **Snapshot** | Copy of state that runtime publishes for the UI. |
| **Spread** | Particle dispersion; measure of pose uncertainty. |
| **Spike** | Short experiment to make a technical decision. |
| **Streaming** | Periodic transmission of sensor data by the robot (async `03`). |
| **XPU** | PyTorch device/backend interface for supported Intel GPUs. Optional for offline training; not used for app inference. |
