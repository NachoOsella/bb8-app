# 22 — Looking for a several-times better experience: process, short experiments and one training run

Status: 2026-12-11. Simulator only; nothing in this document was tried on the BB-8 or on a phone.

The owner found little difference between classic Explore and the Phase 9 RL policy (doc 19) and asked for
machine learning that changes the experience several times over, in any area (driving, exploration, return home).
The method he set: short experiments first, keep the best idea, train the full model only once, a bigger model is
fine if it runs on a mid-range phone, measure against classic in the simulator, and ship nothing on by default unless
it passes its own safety and simulator gates.

## 1. Process

1. **Three research tracks in parallel**, each with a budget of short simulator experiments and no change to tracked
   files: A localization and return home, B exploration and mapping, C driving (joystick and Tap-to-Go).
2. **Pick**: the two tracks with a measured several-times gain went to implementation; B's gain needs A first.
3. **Implementation** with each simulator gate written down **before** the final run (doc 20 §5.1, doc 21 §6).
4. **One full training run** for the only learned model that survived the experiments (the dynamics estimator).
5. **Gate, document, ship inactive or behind a switch.**

## 2. Short experiments

| Track | Best idea | Short-experiment result vs classic | Record |
| --- | --- | --- | --- |
| A — localization and return home | Heading-drift fit from wall hits (rule) + a return home that keeps trying | Return home 62.5% → 97.9%, actually at home 50% → 93.8%, final distance 0.70 → 0.08 m | [21a](21a-research-a-localization-experiments.md) |
| B — exploration | Perimeter-first "sawtooth trace" gait (rule) | 1.4× faster to an 80% map; RL and learned gaits added little | [22a](22a-research-b-exploration-experiments.md) |
| C — driving | Predictive joystick assist + learned dynamics estimator | 2.11 → 0.16 bumps per minute (13×), but with the true map and pose; RL Tap-to-Go only 1.5× | [20a](20a-research-c-driving-experiments.md) |

What the experiments taught:

- Most map error, and every Phase 9 return-home failure, comes from **heading drift** and from ReturnHome giving up,
  not from the exploration order or from wheel slip. No learned model has headroom there in the simulator; a rule
  does, so track A ships a rule.
- The shipped simulator is too ideal to rank driving aids: no command latency and braking about 5× harder than the
  robot. Track C built an opt-in randomized realistic drive model to get an honest number.
- RL over exploration actions stays near 1×, as in Phase 9: the order is not the bottleneck.

## 3. Implemented

- **Better localization & return home** (ADR-030, [doc 21](21-localization-return-home.md)). One switch (Menu → Experimental → Better return home), off by
  default. Gate **passed** on 120 held-out episodes: return home 63.3% → 96.7%, actually at home 35.0% → 88.3%, pose
  error 0.465 → 0.191 m, wall coverage ×1.14, contacts ×0.87. No training; costs a fraction of a millisecond per sample.
- **Assisted driving** (ADR-029, [doc 20](20-assisted-driving.md)). Trained once: an MLP 210 → 128 → 128 → 11
  (44,939 parameters, 175.5 KB), 1.17M windows, 60 epochs, best epoch 53, 614 s on 4 CPU cores. Gate **failed**:
  with the app's own maps and pose, bumps went to 0.87× of the raw stick on a saved room and about 0.99× on a live
  map (0.29× with the true map). Shipped inactive and hidden; the estimator costs 0.04 ms per call in Bun.
- **Autonomy that stood still on the robot** (ADR-031). On v0.5.0 Explore, Tap-to-Go and Return home stayed still on
  the robot with no message, while they move in the simulator (`tools/ml/runs/bugrepro/`). Any 500 ms freeze of the
  phone's JS thread ended them silently as a sensor or brain timeout. With the JIT off on the PC, one Explore step
  reaches 230 ms. The loop now survives a freeze and shows why it stopped; the cause on the robot is not confirmed.

## 4. Against classic, in one place

| Measure (simulator) | Classic | New | Source |
| --- | --- | --- | --- |
| Return home succeeds | 63.3% | 96.7% | doc 21 §6.1 |
| Actually back at home | 35.0% | 88.3% | doc 21 §6.1 |
| With the Phase 9 RL policy: return home | 43.3% | 100% | doc 21 §6.2 |
| Under randomized realistic dynamics: actually home | 11.7% | 70.8% | doc 21 §6.3 |
| Bumps with the assist (saved room) | 1× | 0.87× (failed) | doc 20 §5.2 |

## 5. What the APK needs

Everything in this work is TypeScript and bundled models: no new native module, so a JS update or a normal rebuild
carries it. The phone tests are open: [localization and return home](manual-tests/localization-return-home.md),
doc 20 §11 for the assist, and the brain-loop notices in the Phase 6 autonomy test.

## 6. Next

1. On the robot: record one session with each mode; the `diag brain-late` lines and the Map notice show whether the
   phone freezes, and the `loc` lines show whether the impact direction is good enough for the drift fit.
2. With real drift data, revisit a learned drift estimator (track A's open question) and the trace gait (track B).
