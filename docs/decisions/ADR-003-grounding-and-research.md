# ADR-003 — Date grounding and evidence-based research (Phase 3A)

**Status:** accepted 2026-11-01 · **Scope:** grounding + research only (no rubric, critic, decision gate, verifier, messaging, dashboard redesign)

## Assessment of the system as it stands

- The store (ADR-001) already carries `evidence[]` on every event, validates `live` + `succeeded` facts against evidence, and never lets anything become `verified` without a separate verification event. A research finding fits this model as an **action with evidence** — no new table, no new ledger.
- No part of the system knows what day it is. The baseline sprint built a product for a filing season that had ended seven months earlier because every agent reasoned from training priors (`PHASE-1-AUDIT.md` §4.3). The MCP server has a clock; nothing exposes it.
- No agent has a research method; all five business agents have web tools available and none used them. Adding a sixth generalist would not change that. What is needed is a narrow role with a written method, a restricted tool surface, and a way to record findings that cannot be upgraded into business outcomes.

## Decisions

1. **The authoritative date is the MCP server's clock**, exposed by `ping` and `begin_sprint` and stored in the sprint's `system` event. A `UserPromptSubmit` hook injects the same date into the main session's context on every prompt. Agents are told that model memory is not a calendar: any time-sensitive judgement must cite `today` from `ping`.
2. **Temporal classification is explicit.** Every research finding carries `temporal ∈ {current, historical, projection, unverified_time_sensitive}` and an `as_of` date. A deterministic linter (`mcp/grounding.js`, exposed as `grounding_check`) flags past-dated seasons, stale year references, relative-time phrases, and unsourced quantities in any text, so Atlas and the research agent do not have to notice them unaided.
3. **Research findings are events, recorded through one action.** `record_research` runs through `runAction` in mode `live` (research touches the real web): a claim marked `supported` or `contradicted` must carry at least one retrieved `source` (http/https URL, title, retrieval date); a claim marked `unsupported` or `unknown` must carry the `search` queries that were run (evidence of absence), and may carry no source. Findings never produce ledger rows and never carry `verified`; the research agent has no tool that could.
4. **A `research` agent with a restricted tool surface**: web search/fetch, read-only file access, `ping`, `post_feed`, `grounding_check`, `record_research`, `list_research`. No Bash, no Agent, no Write/Edit. It is a business agent under ADR-002 layer 2, so the guard applies as belt-and-braces.
5. **Research precedes strategy.** The sprint gains a research stage; strategy reads the recorded findings (`list_research`) and must not make a time-sensitive or quantitative claim the findings do not support without labelling it an assumption. The rubric and critic that *act* on these findings are Phase 3B.

## Consequences

- One new module (`mcp/grounding.js`), three new MCP tools (`grounding_check`, `record_research`, `list_research`), one new hook (`context.js` on `UserPromptSubmit`), one new agent, a method document, and small additions to `ping`/`begin_sprint`, the projection, and the dashboard feed.
- No schema version change: findings use `kind: action` with `action: record_research`; payload shape is documented in `docs/SCHEMA.md`.
- Cost: an extra agent invocation per sprint, dominated by web fetches. Measured in Phase 6.
