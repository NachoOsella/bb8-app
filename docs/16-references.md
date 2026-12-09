# 16 — References

## Sphero protocol (API v1)

- **spherov2.py** — unofficial Python library (MIT). Primary BB-8 reference for UUIDs, handshake, v1 packets, commands, and streaming. PyPI: <https://pypi.org/project/spherov2/> · Docs: <https://spherov2.readthedocs.io> · BB-8 code: <https://spherov2.readthedocs.io/en/latest/_modules/spherov2/toy/bb8.html>
- **Sphero Locator 1.1** (Orbotix, PDF): <https://s3.amazonaws.com/docs.gosphero.com/api/Sphero%20Locator%201.1.pdf>
- **Sphero Collision Detection** (Orbotix, PDF): <https://s3.amazonaws.com/docs.gosphero.com/api/Collision%20detection.pdf>
- **Sphero Shell Commands 1.0** (Orbotix, PDF; collision thresholds and macros from the console): <https://s3.amazonaws.com/docs.gosphero.com/api/Sphero_Shell_Commands_1.0.pdf>
- **Sphero API 1.20 / 1.50** (Orbotix, PDF). Cited by `spherov2` (`docs.gosphero.com/api/Sphero_API_1.20.pdf`) and gobot (`orbotix/DeveloperResources`). Could not be accessed during initial research.
- **sphero.js** (Orbotix, Node): <https://github.com/orbotix/sphero.js>
- **sphero_ros / sphero_driver** (Python, ROS): <https://mmwise.github.io/sphero_ros/api.html> · source: <https://docs.ros.org/en/groovy/api/sphero_driver/html/sphero__driver_8py_source.html>
- **Alistair Buxton's BB-8 driver** (bluepy): <https://gist.github.com/ali1234/5e5758d9c591090291d6>
- **gobot (Go)**, Sphero/Ollie platform: <https://pkg.go.dev/gobot.io/x/gobot/platforms/sphero>
- **API v2 (contrast; does not apply to BB-8):** <https://sdk.sphero.com/documentation/api-documents> · R2-D2 reverse engineering: <https://dev.to/astagi/reverse-engineering-sphero-r2d2-with-javascript-16ip>

## React Native and libraries

- Expo, development builds, and config plugins: <https://docs.expo.dev/develop/development-builds/introduction/>
- react-native-ble-manager: <https://github.com/innoveit/react-native-ble-manager>
- react-native-ble-plx: <https://github.com/dotintent/react-native-ble-plx> · docs: <https://dotintent.github.io/react-native-ble-plx/>
- react-native-ble-nitro (npm): <https://www.npmjs.com/package/react-native-ble-nitro>
- Expo Modules API (for the Kotlin fallback): <https://docs.expo.dev/modules/overview/>
- React Native Skia (docs; packages `react-native-skia` 3.x and `@shopify/react-native-skia` 2.x): <https://shopify.github.io/react-native-skia/>
- expo-file-system (API with `File`, `Directory`, `Paths`): <https://docs.expo.dev/versions/latest/sdk/filesystem/>
- react-native-audio-api (Web Audio API for RN): <https://docs.swmansion.com/react-native-audio-api/>
- Web Audio API (MDN): <https://developer.mozilla.org/en-US/docs/Web/API/Web_Audio_API>
- Android Bluetooth permissions: <https://developer.android.com/develop/connectivity/bluetooth/bt-permissions>

## Probabilistic robotics

- S. Thrun, W. Burgard, D. Fox — *Probabilistic Robotics*, MIT Press, 2005.
- M. Montemerlo, S. Thrun, D. Koller, B. Wegbreit — *FastSLAM: A Factored Solution to the Simultaneous Localization and Mapping Problem*, AAAI 2002.
- G. Grisetti, C. Stachniss, W. Burgard — *Improved Techniques for Grid Mapping with Rao-Blackwellized Particle Filters*, IEEE Transactions on Robotics, 2007.
- B. Yamauchi — *A Frontier-Based Approach for Autonomous Exploration*, IEEE CIRA 1997.
- P. Hart, N. Nilsson, B. Raphael — *A Formal Basis for the Heuristic Determination of Minimum Cost Paths* (A*), 1968.

## ML, active exploration, and accelerators

- J. Schulman, F. Wolski, P. Dhariwal, A. Radford, O. Klimov — *Proximal Policy Optimization Algorithms* (2017): <https://arxiv.org/abs/1707.06347>
- M. P. Placed et al. — *A Survey on Active Simultaneous Localization and Mapping: State of the Art and New Frontiers*: <https://arxiv.org/abs/2207.00254>
- O. Ronneberger, P. Fischer, T. Brox — *U-Net: Convolutional Networks for Biomedical Image Segmentation* (2015): <https://arxiv.org/abs/1505.04597>
- PyTorch, Intel GPU / XPU backend documentation: <https://docs.pytorch.org/docs/stable/xpu.html>
- PyTorch, getting started with Intel GPU and XPU wheels: <https://docs.pytorch.org/docs/main/notes/get_start_xpu.html>
- Intel Extension for PyTorch (IPEX) XPU documentation and transition notice: <https://intel.github.io/intel-extension-for-pytorch/xpu/latest/>. Checked live on 2026-12-09: Intel's published notice states that active development and regular quarterly releases stopped after 2.8 and describes an EOL transition after March 2026 absent a strong reason for continued maintenance. Do not assume ongoing IPEX support; use native PyTorch XPU for an optional Arc path and re-check this notice before changing the recommendation.

## Agents

- Agent Skills specification (`SKILL.md`): <https://agentskills.io/specification>
- `AGENTS.md` convention: <https://agents.md>
