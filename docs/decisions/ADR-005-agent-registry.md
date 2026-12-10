# ADR-005 — Agent registry, skill catalog, and specialist selection

**Status:** accepted 2026-11-03 · **Phase:** 4.1 · **Evidence:** `docs/audits/PHASE-4.1-REPORT.md`

## Context

Genisis has nine roles defined as Claude Code subagents (`.claude/agents/*.md`), one orchestration skill, and an MCP server whose authoritative writes are bound to runtime attribution (Phase 3D). Phase 4 needs Atlas to know what expertise exists, spot gaps, and pick an approved specialist — without inventing roles, without a second copy of each definition, and without letting a definition grant itself tools.

## What was verified about the runtime (Claude Code 2.1.317)

1. Agent files with unknown, nested frontmatter keys load normally; `tools:` and `description:` still parse (probe agent `fmtest` listed `Read, Grep` as its only tools).
2. `.claude/agents/` is scanned **recursively**: a file in `.claude/agents/sub/` became a spawnable `subagent_type`. Anything under that directory is executable the moment it exists.

## Decision

| Concept | Where it lives | Format | Who reads it |
|---|---|---|---|
| **Role** (approved specialist definition) — *active* | `.claude/agents/<id>.md` | Claude Code agent file + `genesis:` frontmatter block | Claude Code (spawns it), `mcp/registry.js` (catalogues it) |
| **Role** — *approved, not activated* | `registry/specialists/<id>.md` | identical format | `mcp/registry.js` only; Claude Code cannot see it, so it cannot be spawned |
| **Skill** (reusable method) | `registry/skills/<id>.md` | frontmatter + method text; **no** tool, permission or hook keys | `mcp/registry.js`; referenced by roles via `required_skills` |
| **Capability vocabulary** | `registry/capabilities.json` | controlled ids with keywords | matcher; roles may only claim listed capabilities |
| **Instance** (running agent on a task) | — | — | **not implemented in 4.1** |

One loader (`mcp/registry.js`) parses both role directories and the skills directory, validates every definition, and exposes read-only discovery and matching to the MCP server. Validation failures exclude a definition from the catalog and are reported, never silently repaired.

Selection is an action (`select_specialist`) recorded through the existing `act()` path with the content hash of the registry it used, so every rationale is auditable. It is hook-restricted to the main session (Atlas) via `gates.json → allowed_agents`, and the server refuses it without a gate record for the exact arguments. It never returns anything that is not already an approved definition; model-supplied text is matched against the catalog, not turned into one.

## Why this fits

- **No duplicate registry**: each definition exists in exactly one file, in the format the runtime already uses. Activation in 4.2 is a reviewed move of a file, not a transformation.
- **The Phase 3D boundary is untouched**: discovery tools are read-only; `select_specialist` writes a non-authoritative action record and cannot reach `record_*`; business agents do not carry the new tools and `guard.js` already denies their writes outside `company/`, which covers `registry/` and `.claude/agents/`.
- **Definitions cannot escalate**: the validator rejects any specialist whose `tools:` include Bash, Agent, Write/Edit, any `record_*`, any gated or prohibited business action, or any key shaped like a permission grant; `disallowedTools` must name Bash and Agent.
- **Open-source ready without a marketplace**: a contributed package is a directory of the same files, lands as `status: draft`, and becomes `approved` only when a human edits its provenance after review. No fetcher, no installer, no automatic trust.

## Consequences

- Specialists in `registry/specialists/` are selectable but not executable until 4.2 defines instances, budgets, and an activation step that copies a reviewed definition into `.claude/agents/`.
- `authorize()` now accepts a main-session gate (hook attribution `system`, no `agent_type`) only for actions whose policy explicitly lists the `atlas` sentinel; the four `record_*` actions can never list it (3D guard), so judgment records are unaffected.

## Extension points for community contributions (not built in 4.1)

A community package is a directory with the same three kinds of file the core catalog uses: `specialists/<role_id>.md`, `skills/<skill_id>.md`, and (optionally) proposed additions to `capabilities.json`. Nothing else is a package. The intended path, none of which is automated yet:

1. **Land as draft.** A contributed definition is copied into `registry/specialists/` or `registry/skills/` with `status: draft` and `provenance.source: community`. The loader accepts drafts for inspection (`list_specialists` with `include_unapproved`) and never selects them.
2. **Validate before use.** `loadRegistry()` applies the same validator to every file regardless of origin: closed tool catalog (`KNOWN_TOOLS`, read-only `SPECIALIST_TOOLS` for specialists), mandatory `disallowedTools: Bash, Agent`, forbidden permission-shaped keys, no `tools:` in skills, no self-approval, duplicate ids exclude every bearer. A package that does not validate is reported under `excluded` with reasons and is otherwise inert. Top-level frontmatter keys are allow-listed (unknown runtime keys such as `mcpServers`, `memory`, `skills` are refused, not ignored), and the loader walks the agent directory recursively so a nested or symlinked file the runtime would load is reported rather than missed.
3. **Explicit human approval.** Approval is an edit to the definition's `provenance` block (`status: approved`, `approved_by`, `approved_on`, and a `review:` pointer, which the validator requires for community sources) made by a maintainer with write access. Business agents cannot write under `registry/` or `.claude/agents/` (guard hook), and the main session is denied `Edit`/`Write` there by `.claude/settings.json` (advisory only: that session has Bash, the Phase 3D "orchestrator inside the boundary" limit). There is no tool that approves a definition.
4. **Installing a skill never grants tools.** A skill file carries method text and capability tags only; the validator refuses `tools:`, `disallowedTools:`, `model:` or any permission key in a skill. Tool access is decided only by a role's own `tools:` line, which must still validate against the closed catalog.
5. **Permission changes require review.** Widening `KNOWN_TOOLS`, `SPECIALIST_TOOLS`, `PERMISSION_KEYS`, or `gates.json` is a code change under normal review; a definition cannot reference anything outside those constants.
6. **Activation is a separate, later step.** Moving an approved specialist from `registry/specialists/` into `.claude/agents/` is what makes it spawnable, and that step is deliberately not implemented (Phase 4.2+). The registry reports `executable_now: false` for everything staged.

Out of scope by design: no marketplace, no remote fetch, no package installer, no signature scheme (a future one would attach to step 3, not replace it).
