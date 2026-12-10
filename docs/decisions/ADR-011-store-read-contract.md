# ADR-011 — The store's read contract: unbounded paged reads and a memoised projection

**Status:** accepted · **Date:** 2026-11-05 · **Phase:** 4.9 · **Amends the read side of** [ADR-001](ADR-001-event-store.md)

## Context

ADR-001 settled how facts are *written*: SQLite via `node:sqlite`, one appending transaction, idempotency as a
`UNIQUE` index, append-only enforced by the `events_no_update` / `events_no_delete` triggers. It said almost
nothing about how the whole history is *read*, and the gap was filled by convention: every reader that needed
all of it called `events({ limit: 1_000_000 })`, with `SCAN_LIMIT` as the shared stand-in for "all of it".

Phase 4.9's independent review (finding B-H5) showed what that convention actually does. `events()` is
`ORDER BY seq … LIMIT ?`, so the cap discards the **newest** rows. Past a million matching rows a whole-history
fold would therefore quietly stop seeing new history, while the correlation-scoped point loads
(`loadMessage`, `loadInstance`, `loadDelivery`) kept resolving from their own queries — a split-brain read
model rather than a clean failure. In `exportJsonl` the same cap produces a backup that looks complete and is
not. Separately, Phase 4.9 §9 measured `projection()` at 84 ms over 2,392 events and **3,969 ms over 100,000**,
with the dashboard calling it on most routes.

Two measured facts shaped the remedy: the log is append-only **and the database enforces it**, and
`COUNT(*)` plus `MAX(seq)` are each constant-time from an index (0.06 ms for the pair at 100,000 events;
2.17 ms if asked for in one `SELECT`, which costs a full scan).

## Options

| Option | Why not |
|---|---|
| Raise `SCAN_LIMIT` | Moves the cliff; does not remove it. The failure mode stays silent. |
| `newest: true` — flip capped reads to `ORDER BY seq DESC` (reviewer B's prescribed remedy) | **Rejected on reading the call sites.** Every capped reader either folds the entire history into entities — where dropping the *oldest* rows loses the creation row and yields half-built entities, which is worse than omitting an entity outright — or looks for the earliest matching row (`sprintMeta`), or walks an ascending cursor (the dashboard feed, where the limit *is* the page size and truncation is the mechanism). No call site wanted the newest rows. The disagreement is recorded in the Phase 4.9 report §12. |
| A second database, or a queue, or a materialised projection table | Phase 4.9 §9 explicitly forbids introducing either prematurely, and the measurements did not justify it. |
| Cache the projection by timestamp or TTL | Unsound: a TTL can serve a stale fold, and a timestamp cannot distinguish "nothing appended" from "appended within the same millisecond". |

## Decision

1. **A read that must see everything pages through it and loses nothing.** `events()` keeps its `limit` and its
   documented truncation semantics — it is the right shape for a cursor feed — and three new readers sit on
   top: `eventPages({ … , pageSize = 50_000 })`, `eachEvent()` (a stream for one pass) and `allEvents()` (an
   array when it is read more than once). Because `events()` filters on `seq > ?`, the last row's `seq` is an
   **exact** cursor: no row is skipped and none is served twice. A short page is the last page, because `seq`
   is monotonic and nothing can arrive behind the cursor. Peak memory is one page, not the whole log.
2. **`SCAN_LIMIT` is demoted, not deleted.** It remains exported from `mcp/missioncontrol.js` as the value of
   an explicit cap a caller may still choose to pass. It is **no longer applied on the founder's behalf.**
   A bounded read is a legitimate request; a bounded read nobody asked for is a correctness boundary disguised
   as a safety margin.
3. **`projection()` is memoised on `(row count, max seq, anchor-file stamp)`.** The memo is sound *because*
   the append-only guarantee is enforced by the database rather than by convention: a fold over the log stays
   correct for exactly as long as `(COUNT(*), MAX(seq))` is unchanged, and that pair is one cheap aggregate
   (`head()`). The anchor stamp is in the key because `verifyChain()` reads a file, not the table. A hit is a
   ~0.02 ms check in place of the fold; a miss costs exactly what it cost before. The returned object is
   **shared** — callers must not mutate it, and `dashboard/server.js`'s `/state` route copies before taking
   `explain` off.
4. **Idempotency lookups get a partial index** — `CREATE INDEX IF NOT EXISTS events_idem ON events(idempotency_key) WHERE idempotency_key IS NOT NULL`
   (finding B-C1). Partial, because most rows have no key and should not be indexed.

## Consequences

- **No new database and no queue.** The whole change is inside `mcp/store.js` and `mcp/missioncontrol.js`.
- **The cold fold is not fixed, only paid once per append.** Phase 4.9 measured a cold `projection()` at
  ~3.9 s over 100,000 events; the memo removes repeated cost, not the fold itself. A stored or incremental
  fold is a further design decision and is named as a Phase 5 gate, not made here.
- **`verifyChain()` remains linear** (2,602.88 ms at 100,000 events) and is still called by `ping`. Carried as
  a Phase 4.9 limitation.
- **Append cost rises with log size** — 0.066 ms/event at ~2,000 events, 0.247 ms at 100,000 (3.7×).
- **A migration caveat worth knowing:** the dashboard opens the store **read-only**, so the
  `CREATE INDEX IF NOT EXISTS` statements in the schema do **not** run when the dashboard is the first process
  to touch a pre-existing store. That is why `events_idem` was absent from the 100,000-event fixture.
- **`pageSize` is settable only so paging is testable** without writing fifty thousand events. It is not a
  tuning knob the founder is expected to reach for.
