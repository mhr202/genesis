# Genisis event schema — version 1

Store: `.genesis/genesis.db` (SQLite, WAL). Module: `mcp/store.js` — the only code that writes. Decision record: `docs/decisions/ADR-001-event-store.md`.

## Principles

1. **Append-only.** `events` rows are never updated or deleted (database triggers abort both). Corrections are new events that reference the old one.
2. **Every fact has three independent states** — *how* it ran (`mode`), *where* it is in its life (`lifecycle`), and *whether anyone has checked it* (`verification`).
3. **Money is never a bare number.** Revenue and spend are reported per `mode × verification`; the dashboard may not add buckets together.
4. **Attribution comes from the harness.** `agent_type`/`agent_id` are copied from Claude Code hook payloads; what a model *says* about itself is kept separately as `claimed_agent`.
5. **Tamper-evident, not tamper-proof.** Each row's `hash` = SHA-256(`prev_hash` + "\n" + canonical JSON of the hashed fields), and after every committed append the store writes `{count, head}` to `chain.anchor.json` beside the database. `verifyChain()` detects non-privileged edits, insertions, reorders and middle deletions through the chain, and tail truncation through the anchor. A privileged editor with filesystem access can still rewrite both; anchoring outside the agent's reach is Phase 6. `legacy_events` is append-only too, and `verifyLegacy()` cross-checks raw hashes against derived evidence.

## Table `events`

| Column | Type | Required | Meaning |
|---|---|---|---|
| `seq` | integer PK | auto | Insertion order |
| `id` | text, unique | yes | UUID |
| `ts` | text | yes | ISO-8601 UTC. For legacy imports, the original timestamp. |
| `schema_version` | integer | yes | `1` |
| `sprint_id` | text | no | Sprint the event belongs to (`baseline-2026-11-01`, `sprint-<ulid>`, …) |
| `task_id` | text | no | Task within the sprint |
| `kind` | enum | yes | `action` · `gate` · `feed` · `ledger` · `lifecycle` · `decision` · `verification` · `system` |
| `action` | text | action, gate | Tool/action name (`send_email`, …) |
| `mode` | enum | action, ledger | `simulated` (effect faked) · `test` (sandbox / local environment) · `live` (real world). **Set by server code from configuration and provider responses — never from a tool argument.** |
| `lifecycle` | enum | action, ledger | `planned` · `attempted` · `succeeded` · `failed`. One event per transition, linked by `correlation_id`; `causation_id` points at the `attempted` event. |
| `verification` | enum | see rules | `unverified` · `verified` · `disputed`. Ledger rows are always stored `unverified`; their effective state is the latest `verification` event that targets them. |
| `agent_type`, `agent_id` | text | no | From the hook payload (`attribution = hook`) |
| `attribution` | enum | yes | `hook` · `claimed` · `system` · `legacy` |
| `claimed_agent` | text | no | The `agent` argument a model supplied (untrusted) |
| `idempotency_key` | text | no | Caller-supplied key for business actions |
| `correlation_id` | text | no | `idem:<key>` when a key exists, else `arg:<sha256(action + canonical args)[:24]>`. Computed identically by hooks and server so gate and action events join. |
| `causation_id` | text | verification | The event that caused this one (for `verification`: the fact being verified) |
| `artifact_hash` | text | no | SHA-256 of the produced artifact (deployed HTML, sent email body, …) |
| `evidence` | JSON array | see rules | `[{type, ref, hash?}]` — provider ids, URLs, file refs, bank records, legacy line refs |
| `payload` | JSON object | yes | Kind-specific detail (below) |
| `prev_hash`, `hash` | text | auto | Chain |

### Payloads by kind

- `action` — `attempted`: `{request (redacted), attempt, recovered}`; `succeeded`: `{result}`; `failed`: `{error}`.
- `ledger` — `{type: revenue|spend, amount ≥ 0, currency, note?, customer?}`.
- `gate` — `{level: auto|gated|prohibited, decision: allow|ask|deny, summary?, resolves?, resolution?}`. A later gate event with `resolves: <gate event id>` and `resolution: approved|denied` records the human decision.
- `feed` — `{text}`.
- `lifecycle` — `{event: SubagentStart|SubagentStop|Stop|…}` plus `agent_type/agent_id` columns.
- `decision` — `{outcome, rationale?, options?}` (used from Phase 3).
- `verification` — `verification` column + `evidence`; `causation_id` = target.
- `system` — anything operational (`{message}`), including legacy lines that could not be classified.
- `action` with `action = record_research` (Phase 3A) — a research finding. Always `mode = live`, `lifecycle = succeeded`, `verification = unverified`. `payload.request_echo` holds `{question, claim, status ∈ supported|contradicted|unsupported|unknown|none_found, confidence ∈ high|medium|low, temporal ∈ current|historical|projection|unverified_time_sensitive, as_of?, notes?, source_details[]}`; `evidence[]` holds one `{type: "source", ref: <url>, hash}` per retrieved source and one `{type: "search", ref: <query>}` per search run. Validation (`mcp/grounding.js` `validateFinding`): supported/contradicted need ≥1 http(s) source with `retrieved_at`; unsupported/unknown/none_found need ≥1 search; none_found (ADR-020, a search that came back empty) also needs `searched_where[]`, the places searched, stored in `request_echo.searched_where` and as one `{type: "searched_where", ref}` evidence entry each; `high` confidence needs a primary source or two sources. Findings never create ledger rows and cannot be verified by the research agent (it has no verification tool).
  Since 0.7.0 a finding may also cite data lookups (`measured: [<data_lookup event id>]`). The server builds one source per lookup with `tier = "measured"` and `kind = "measured"`, carrying `{provider, lookup_id, query, values, cost_usd}` copied from the lookup, and adds one `{type: "measured", ref: <lookup event id>, hash: sha256(canonical(values))}` to `evidence[]`. The evidence rank is measured > primary > secondary > tertiary (`EVIDENCE_RANK` in `mcp/grounding.js`); a measured source alone allows `high` confidence. An agent cannot set the measured tier on a source it supplies.
- `action` with `action = data_lookup` (0.7.0, ADR-018) — one request to a data provider. Always `mode = live`. `attempted.payload.request` holds `{provider, query: {terms[], country?, language?, site?}}` (never a key). On success, `succeeded.payload.result` holds `{ok: true, provider, title, query, paid, retrieved_at, values, summary, source_url, cost_usd, cost_basis, cached?}` and `evidence[]` one `{type: "lookup", ref: <source_url>, hash: sha256(canonical(values))}`. A paid call that may have been charged but returned nothing (a timeout, a dropped connection, or an error the provider charged for) is also `succeeded`, with `{ok: false, error, cost_usd, cost_basis}` and evidence `{type: "lookup_failed", ref: <provider>}`. Any other failure, and every refusal before a request is sent (`PROVIDER_OFF`, `QUERY_REFUSED`, `NO_CONSENT`, `ALLOWANCE`, `SPEND_CAP`, `PAID_REFUSED`), is a `failed` event whose `payload.error` starts with that code or with `LOOKUP_FAILED: <provider>: …`. A paid lookup with a cost above zero adds a `ledger` row `{type: "spend", amount: cost_usd}` in the same transaction, so it counts against the venture's spend cap. Provider keys are scrubbed from every error and result before anything is recorded.
- `action` with `action = record_comparable` (ADR-019) — one real product comparable to the idea, recorded by the research agent. `mode = live`. `payload.request_echo` holds `{name, url, buyer, channel, price, matches: {buyer, channel, price} (all true), launch_year: {value|null, source?}, status ∈ active|shut_down|acquired|abandoned|unknown, status_source?, last_update?: {date, source}, numbers[]: {metric ∈ revenue|reviews|installs|team_size|customers|downloads|other, label?, value, unit?, as_of, source: {url, retrieved_at, excerpt}}, paying_customers?: {evidence ∈ yes|no|unknown, source?}, found_by ∈ success_search|failure_search, searches?, source_checks[]}`; `payload.result` holds `{name, status, paying, missing[], replaces, comparables, base_rate_ready}`; `evidence[]` holds one `{type: "product", ref: url}`, one `{type: "source", ref, hash?}` per source and one `{type: "search", ref}` per search. Refused (failed event) when it does not match on all three, a fact has no source, a number is not in its source's excerpt, or abandoned is claimed with an update in the last 18 months. A later record of the same product (same address) replaces the earlier one in every count. A `record_research` finding whose `question` starts `Comparables (failures):` records a search for failed products. The base rate is never stored: `mcp/comparables.js` computes it from these events (active and paying counts, failed = shut down + abandoned; refused below 4 comparables).
- `action` with `action = record_evaluation` (ADR-020, from 0.9.0) — an opportunity evaluation on the current scale. `payload.request_echo` holds `{idea, summary, recommendation, recommendation_rationale, criteria, fatal_risks, scoring_version: 2, score (0-100 or null), scorable, known_count, total (14), score_line, score_note, missing_requirements[], not_known[]: {criterion, missing}, band ∈ PROCEED|VALIDATE CHEAPLY|PIVOT|REJECT|NOT ENOUGH EVIDENCE, proceed_ok, proceed_blockers[], aggregate_score (= score), rescore_of?, previous_score?, previous_line?, warnings}`. Each of the 14 `criteria` (`mcp/scoring.js` `CRITERIA`) is `{score 0-5, evidence_refs[] (≥1), basis? (willingness_to_pay only: direct|same_offer|substitute|searched_none), notes?}` or `{known: false, missing}`. No event id may be cited under both willingness_to_pay and paying_market_proof. `score` = round(100 × points on known criteria ÷ (5 × known criteria)); null unless ≥7 criteria are known and demand_evidence, one of willingness_to_pay/paying_market_proof, and one of customer_acquisition_feasibility/distribution_channels are known. `evidence[]` holds one `{type: "causation", ref}` per cited event and, for a rescore, `{type: "rescore_of", ref}`. Evaluations recorded before 0.9.0 carry only `aggregate_score` (13 criteria, unknowns scored 1 to 2, out of 65) and read as "old scale".
- `action` with `action = record_decision`, since ADR-019, may carry `request_echo.different_this_time` and `different_refs` (required for PROCEED when most comparables failed). Since ADR-020, PROCEED is refused unless `evaluation_ref` is a current-scale evaluation with `proceed_ok`.
- Venture metadata `sprint_data_allowance:<sprint id>` — the founder's paid-lookup allowance in USD (0, 1, 3 or 5), set only by `configure_venture` (founder-gated). Absent means the founder has not been asked.

### Validation rules (enforced in `validateEvent` / `_insert`)

- Enum membership on every state column; `evidence` items need non-empty `{type, ref}` with `type` matching `^[a-z][a-z0-9_-]{0,31}$`; `payload` and `evidence` are JSON-round-tripped before validation so what is hashed is exactly what is stored.
- `attribution = hook` requires `agent_type`; without an explicit attribution an event is `claimed` (if it names a `claimed_agent`) or `system`. Only `verification` events may carry `verified`/`disputed`.
- `action` needs `action`, `mode`, `lifecycle`. `ledger` needs `mode`, `lifecycle = succeeded`, `verification = unverified`, a valid `payload`.
- `gate` needs `action` and a valid `level`/`decision`.
- `verification` needs `causation_id`, `verification ∈ {verified, disputed}`, non-empty `evidence`, and a target that exists, is a **succeeded** `action` or `ledger`, and — for `verified` — is **not** `simulated`, nor caused by a simulated action.
- A `ledger` with `causation_id` must point at an `action` with the **same `mode`**.
- `verified` anywhere requires evidence. A `live` + `succeeded` action requires evidence (the provider's response). **A `simulated` fact can never be `verified`.**

## Table `idempotency`

`key` (PK), `action`, `request_hash`, `status ∈ {in_progress, succeeded, failed, uncertain}`, `result`, `event_id`, `attempts`, `created_at`, `updated_at`. This table *is* updated (it is state, not history). Protocol in `Store.runAction` / `runActionAsync`: claim the key in a transaction (returns the `attempt` number) → append `attempted` → execute → append `succeeded` (+ `ledger` if the action produced money) or `failed` → finish the key **with the attempt number** (fenced: a finish from a superseded attempt is ignored and noted as a `system` event).

- **Replay**: a `succeeded` key returns the stored result and appends nothing.
- **Conflict**: same key with different arguments → `CONFLICT`, no execution.
- **Failed**: `execute()` threw → `failed` event, key `failed`, retry allowed under the same key.
- **Uncertain**: `execute()` returned but the record could not be written (validation of its output, database error, or a promise handed to the sync API) → `system` event with the raw result, key `uncertain`, and **no automatic retry** — a later call with the same key raises `UNCERTAIN` until a human reconciles. This is what keeps a completed side effect from being executed twice.
- **Interrupted**: a key still `in_progress` after `staleMs` (default 120 s) may be taken over (`recovered: true`). If the original attempt is in fact still running, both can execute; callers therefore keep provider timeouts far below `staleMs` and pass the key to providers that support idempotency keys (Stripe).

## Table `legacy_events`

Raw lines from pre-schema JSONL logs: `source_file`, `line_no`, `raw`, `sha256`, `derived_event_id`, `imported_at`, unique on (file, line). Importing never modifies the source. Derived events are explicit and documented:

| Legacy `kind` | Derived | Mode |
|---|---|---|
| `feed` | `feed` | — |
| `action` | `action`, `lifecycle = succeeded` | by tool: `check_domain → live` (real read-only DNS lookup); `draft_email`, `deploy_site → test` (local files/server); `create_stripe_product`, `send_email`, `charge_customer`, `record_spend → simulated` |
| `ledger` | `ledger`, `unverified` | `simulated` (the baseline had no real money) |
| `gate` | `gate` | — |
| `hook` | `lifecycle` (with `agent_type/agent_id` when present) | — |

Every derived event has `attribution = legacy` (or `hook` where the line carried hook attribution) and `evidence = [{type: "legacy", ref: "<file>#<line>", hash}]`. Source paths are resolved before dedupe. A line that cannot be derived is kept raw with `derived_event_id = NULL` plus a `system` event (`undecodable`); a re-import whose line content changed is reported as `drifted` and not re-derived. Legacy gates recorded only a level, so `decision` is synthesised (`decision_synthesised: true`); lines without a timestamp get `ts_missing: true`.

## Projections (`Store.projection()`)

`revenue` and `spend` as `{simulated|test|live} × {unverified|verified|disputed}`; `customers` per mode; `actions` per lifecycle; `gates` per level plus `approved` (a gated gate followed by an attempted action with the same `correlation_id`, or an explicit resolution), `denied`, `pending`; `pending_gates` list; `feed` count; `sprints`; `chain` (`verifyChain()`); `explain` (every ledger event with id, mode, state, amount).

## Export

`Store.exportJsonl(path)` writes every event as one JSON line (chain fields included) for grep-ability and archival.
