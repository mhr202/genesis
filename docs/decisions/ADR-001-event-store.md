# ADR-001 — System of record: SQLite via `node:sqlite`

**Status:** accepted 2026-11-01 · **Phase:** 2 · **Supersedes:** roadmap 2.1/2.2 ("append-only JSONL with a single writer")

## Context

Genisis has three processes that must write facts about the business: the MCP action server (long-lived, one per Claude Code session), hook processes (short-lived, one per tool call, possibly concurrent with the server and with each other), and — read-only — the dashboard. The record must give: reliable concurrent appends, idempotency lookups, provenance per fact, crash recovery, and a projection the dashboard can trust. The Phase 1 audit found three unreconciled writers, no schema, no idempotency, and simulated revenue indistinguishable from real.

## Options

| | Append-only JSONL, single writer | SQLite (`node:sqlite`, built in to Node 22) |
|---|---|---|
| Concurrency | Needs a single writer process plus IPC from hooks (socket or queue) — new infrastructure. Raw multi-process appends are not atomic for records larger than a page. | Built in: WAL mode, `BEGIN IMMEDIATE`, file locks. Hooks and the server open the same file. |
| Idempotency | Full scan or a side index file; race between check and append without the IPC layer. | `UNIQUE` index + transaction: check-and-insert is atomic. |
| Provenance / constraints | Validation only in code; nothing stops a malformed or edited line. | Column constraints, `CHECK`s, append-only triggers (`RAISE(ABORT)` on UPDATE/DELETE). |
| Recovery | Tolerant parser for a torn last line; no transactions. | Journaled; a crash mid-write leaves a consistent DB. |
| Projections | Re-parse the whole file per request (the current dashboard does this every second). | SQL `GROUP BY mode, verification`. |
| Dependencies | none | none (`node:sqlite` ships with Node ≥ 22.13; prints one `ExperimentalWarning`) |
| Inspectability | `cat` | `sqlite3` CLI or a one-line Node script; an export-to-JSONL command keeps the `cat` path |
| Risk | Writing the IPC layer correctly is more code than the store itself. | `node:sqlite` API is marked experimental; surface used is small (`exec`, `prepare`, `run`, `get`, `all`). |

## Decision

**SQLite through `node:sqlite`.** One file, `.genesis/genesis.db`, WAL mode. One module, `mcp/store.js`, is the only code that touches it; the MCP server and the hooks both import it. The dashboard opens the file read-only. No new dependency, no daemon, no IPC.

Append-only is enforced in the database (triggers), not by convention. Every event carries a SHA-256 of its canonical content chained to the previous event's hash, and an anchor `{count, head}` is written beside the database after each append. `store.verifyChain()` detects non-privileged edits, insertions, reorders and middle deletions through the chain, and tail truncation through the anchor; a privileged editor with filesystem access can rewrite both (see ADR-002 residual risk; external anchoring is Phase 6). An export command writes the table back out as JSONL for grep-ability and archival.

Mitigation for the experimental API: the store exposes seven functions; if `node:sqlite` changes, only `store.js` changes.

## Event model (summary — full definition in `docs/SCHEMA.md`)

Three orthogonal states on every business fact, as the brief requires:

- **mode** — `simulated` | `test` | `live` — set by the **server** from its configuration and the provider's response, never from a tool argument.
- **lifecycle** — `planned` | `attempted` | `succeeded` | `failed` — one event per transition, linked by `correlation_id`.
- **verification** — `unverified` | `verified` | `disputed` — changed only by a verification event that references evidence; a `live` + `succeeded` fact is still `unverified` until evidence is attached.

Revenue is therefore a triple `(mode, lifecycle, verification)`; the dashboard shows `verified live revenue` as a separate number from everything else and may not add them.

Attribution: `agent_type`/`agent_id` are taken from the hook payload (`attribution: "hook"`); the model-supplied `agent` argument is kept only as `claimed_agent`. Correlation: hooks and the server compute the same `correlation_id` from the tool name and canonical arguments (or the caller's `idempotency_key`), so a gate decision and the action it governed join without shared process state.

## Consequences

- Hooks gain a dependency on `store.js` (an `import`), and must **fail safe**: if the store is unavailable, the gate still returns `ask` for gated and `deny` for prohibited tools, and `ask` (not `allow`) for auto tools.
- Legacy JSONL (the baseline and this session's test events) is imported into a `legacy_events` table unchanged; normalised events derived from it carry `derived_from` and `mode: simulated` explicitly. The original files remain under `runs/2026-11-01-baseline/`.
- `npm run reset` becomes an archive (`scripts/archive.js`) followed by a fresh DB; nothing is deleted.
