---
name: docs-and-adr
description: Write or update project documentation (docs/*.md, AGENTS.md, skills) and record architecture decisions (ADRs), open questions, and journal entries while keeping documents consistent. Use after any task that changes behavior or interfaces, when making a significant technical decision, or when resolving an open question.
metadata:
  project: bb8-app
  docs: docs/01-decisions.md, docs/14-agent-workflow.md
---

# Documentation and ADRs

The docs are the project's source of truth. If code and a doc do not agree, one of them is wrong and must be fixed in the same change.

## When to write an ADR

- Choosing or changing a library.
- Changing a persistent format (sessions, maps).
- Changing a central algorithm (SLAM, planner) or a layer rule.
- Reversing or replacing an existing ADR.

No ADR is needed for parameter values (add them to the relevant doc's table and the journal), internal refactors, or names.

## ADR procedure

1. Copy `.agent/templates/adr.md` to the end of `docs/01-decisions.md` with the next number.
2. Include factual context (sessions, metrics, links), not opinions.
3. Include at least one rejected alternative and its reason.
4. If replacing another ADR, change its status to `Superseded by ADR-XXX` (never delete it).
5. Update all affected docs in the same change and list them in the ADR.

## Open questions

- A new question that cannot be resolved now → add a row to `docs/15-open-questions-risks.md` with how to resolve it and in which phase.
- When resolved → move it to "Resolved" with evidence and update the affected doc (and remove `UNVERIFIED` marks from doc 04 if applicable).

## Style

- English, direct sentences, no filler.
- Tables for comparable data; lists for steps; prose for reasoning.
- Always specify units (cm, m, ms, °, rad).
- Mark unverified values as such.
- Use relative links between docs.
- Number headings in long docs so sections can be referenced (`doc 07 §5.2`).

## At the end of a session

- Add an entry to `.agent/journal/` using the `session-report.md` template.
- If something changed that a new agent needs to know up front (commands, rules), update `AGENTS.md`.
- If a skill became outdated, update it (valid frontmatter: `name` = folder name, lowercase and hyphenated; `description` ≤ 1024 characters and describes what it does and when to use it).
