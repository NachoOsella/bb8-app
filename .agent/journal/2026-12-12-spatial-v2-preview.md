# 2026-12-12 — Spatial v2 development preview

The owner chose Spatial v2 as default when explicitly starting Explore in the native development
build. Release settings/gates and runtime protections are unchanged (ADR-047). Used exactly the
geometry and spatial exports measured in PR #13; the prior GRU and model results PR were not changed.
Runtime integration test exercises the real frozen model, no motion on connect, and STOP via the
simulated transport. Physical testing remains open; follow the preview checklist.
