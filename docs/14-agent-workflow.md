# 14 — Agent workflow

This repository is designed for most code to be written by **coding agents** guided by a person. This document defines how work is divided, what context an agent loads, how it verifies its work, and how it hands work off to the next session.

## 1. Roles

| Role | Does | Does not |
|---|---|---|
| **Person** | Sets priorities, approves ADRs, runs tests with the robot and phone, records sessions, reviews changes | Write all code by hand (can, but not required) |
| **Implementing agent** | Takes a task, loads context and skills, implements, tests on Linux, updates docs, leaves manual test instructions | Claim something works on hardware without evidence; change decisions without an ADR |
| **Reviewing agent** (optional, another session) | Reviews a change **without having seen its implementation**: checks bytes against doc 04, layer rules, tests, docs | Rewrite the change; approve without running tests |

Independent review is **mandatory** for changes to `protocol/` and `brain/slam/`: these are the areas where subtle errors may not become apparent until the robot behaves strangely.

## 2. Task cycle

```
Define ─▶ Load context ─▶ Plan ─▶ Implement ─▶ Verify ─▶ Document ─▶ Deliver
                                             ▲           │
                                             └── fail ───┘
```

### 2.1 Define (person or agent)

Use the [`.agent/templates/task.md`](../.agent/templates/task.md) template. A task is **ready to start** when it has:

- A one-sentence goal and roadmap phase.
- Verifiable acceptance criteria.
- Layers it touches.
- Whether it needs hardware.

Tasks should fit in one agent session: if they touch more than two layers or ~500 lines, split them. **Roadmap phases are not tasks:** before assigning agents to a phase, split it into template-based tasks (for example, Phase 1A splits into minimal `protocol/`, `NativeBleTransport`, `CommandQueue`, and screens).

### 2.2 Load context (agent)

Read in this order:

1. `AGENTS.md`.
2. Recent **journal** entries (`.agent/journal/`, the latest 2–3 entries).
3. Docs for the layers the task touches.
4. Skills whose descriptions match the task.
5. Existing code and tests in those layers.

Do not read the whole repository "just in case": it consumes context and distracts.

### 2.3 Plan

Before writing code, the agent writes a short plan (in the conversation or task):

- Files to create or change.
- If the change touches something critical (doc 12, test policy): which **single** test covers it. If nothing critical is touched, explicitly say "no new tests."
- Risks or questions. If a question changes the design, **ask** before proceeding; otherwise choose a reasonable option and record it.

### 2.4 Implement

- Tests only for critical cases; when required, write them first. Prefer a table-driven test with a few representative cases over many similar tests.
- Small changes in the correct layer.
- No magic values: use named constants with sources.

### 2.5 Verify (evidence ladder)

Every change climbs as far up the ladder as possible. The agent reports **the highest level reached**:

| Level | Evidence | Can an agent do it? |
|---|---|---|
| 1 | Compiles (`bun run typecheck`) and lint passes | Yes |
| 2 | `bun test` passes (< 10 s) | Yes |
| 3 | `bun run check:sim`: metrics do not worsen (only if `brain/` was touched) | Yes |
| 4 | `bun run check:replay`: no unexpected differences (only if `protocol/` or `brain/` was touched) | Yes |
| 5 | Result reviewed in the HTML viewer (`tools/viewer/`) when maps or trajectories are affected | Yes, if browser is available |
| 6 | Manual test on phone + BB-8 with report and recorded session | **No**: leave instructions |

### 2.6 Document

- If behavior or an interface changed: update the relevant doc **in the same change**.
- If a significant decision was made: ADR (skill `docs-and-adr`).
- If an open question or discrepancy was resolved: move it to "resolved" with evidence.

### 2.7 Deliver

Final summary using the [`.agent/templates/session-report.md`](../.agent/templates/session-report.md) template:

- What changed and why.
- Verification level reached.
- What **could not** be verified and how to verify it.
- Suggested next steps.

Add a new journal entry as well.

## 3. Journal (`.agent/journal/`)

Agents do not remember earlier sessions. The journal is the project's memory between sessions:

- One file per work session: `YYYY-MM-DD-<topic>.md`.
- Contents: the session report (2.7), plus anything the next agent needs to know (a failed experiment, a parameter not to touch, a suspicion).
- Keep it short: permanent information belongs in a doc, not the journal.

## 4. Tasks involving hardware

The agent never has access to the robot. For tasks marked PHONE:

1. Implement and verify through level 5.
2. Write a **manual test** using [`.agent/templates/manual-test.md`](../.agent/templates/manual-test.md): numbered steps, what to observe, record, and measure.
3. Mark the task **pending hardware test**, not complete.
4. When the person reports the result (and uploads the recorded session to `recordings/`), an agent can analyze the session with replay and close or reopen the task.

## 5. Using subagents

Use them when work can be split without one agent depending immediately on another's result:

- **Parallel research:** for example, verify a protocol command against multiple sources while another agent writes tests.
- **Independent review:** a reviewer subagent that did not see the implementation (section 1).
- **Parameter sweep:** run the simulator with many seeds or parameters and summarize.

Do not use them for small sequential tasks: the cost of explaining the context again outweighs the benefit.

## 6. Prohibitions

- Inventing bytes, UUIDs, or robot behavior.
- Disabling or deleting tests to make something pass.
- Inflating the suite: UI tests, sound recipe tests, getter tests, or variations of the same case. If a test does not meet doc 12 policy, do not add it.
- Introducing `Math.random()` or `Date.now()` into pure code.
- Adding heavy dependencies without an ADR (especially ML or mapping libraries).
- Committing local configuration files, keys, or sessions containing personal data.
- Using Star Wars / Lucasfilm assets.

## 7. Example prompts

Examples of well-formed agent requests:

> **Protocol:** "Implement `protocol/async.ts` for the collision message (doc 04 §8.3). Load the `sphero-protocol` skill. One test with a hand-built 16-byte example that includes negative values. Do not touch other layers."

> **SLAM:** "Implement systematic resampling and N_eff from doc 07 §6 in `brain/slam/resample.ts`, with injected RNG. One test: with known weights and a fixed seed, resampled proportions match expectations."

> **Session analysis:** "Analyze `recordings/20261215-1830-living.ndjson` with replay. Report apparent drift, likely false collisions, and any streaming anomalies. Do not change code."

> **Review:** "Review the diff of `protocol/commands.ts` without reading the conversation that produced it. Check each DID/CID/byte order against doc 04 and its sources. Report discrepancies; do not fix them."
