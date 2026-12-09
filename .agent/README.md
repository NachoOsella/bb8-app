# .agent/

Materials for coding agents. All files are Markdown.

```
.agent/
├── skills/        # reusable procedures (Agent Skills format: SKILL.md with frontmatter)
├── templates/     # templates: ADR, task, manual test, session report
└── journal/       # journal: one entry per work session (memory between sessions)
```

## Skills

Each folder in `skills/` contains a `SKILL.md` with `name` and `description` frontmatter according to <https://agentskills.io/specification>. The `name` matches the folder name. Skills **do not duplicate** the docs: they provide procedures and point to `docs/` for details.

### Compatibility with different tools

Each tool looks for skills in a different location. To avoid duplicating files, use symlinks from the repository root:

```bash
# Claude Code
mkdir -p .claude && ln -s ../.agent/skills .claude/skills
# Tools that use .agents/skills
mkdir -p .agents && ln -s ../.agent/skills .agents/skills
```

If a tool does not support skills, the agent can read `SKILL.md` directly when `AGENTS.md` points to it.

## Templates

| Template | Use |
|---|---|
| [`templates/adr.md`](templates/adr.md) | New architecture decision (added to `docs/01-decisions.md`) |
| [`templates/task.md`](templates/task.md) | Define a task ready for an agent |
| [`templates/manual-test.md`](templates/manual-test.md) | Instructions for the person to test on the phone with the BB-8 |
| [`templates/session-report.md`](templates/session-report.md) | Final report for an agent session (and journal entry) |

## Journal

See [`journal/README.md`](journal/README.md).
