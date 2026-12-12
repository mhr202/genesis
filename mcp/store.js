// Genisis system of record. See docs/decisions/ADR-001-event-store.md and docs/SCHEMA.md.
// The only module allowed to touch .genesis/genesis.db. Append-only events with a SHA-256
// chain and an on-disk anchor, an idempotency table for business actions, raw legacy imports,
// and projections. Hardened per docs/audits/evidence/phase2-c1-review.md.
import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  SCHEMA_VERSION, KINDS, MODES, LIFECYCLES, VERIFICATIONS, ATTRIBUTIONS, GATE_LEVELS, GATE_DECISIONS,
  LEVEL_TO_DECISION, canonical, sha256, nowIso, redact,
} from "./common.js";

export class StoreError extends Error { constructor(message, code, cause) { super(message, cause ? { cause } : undefined); this.code = code; } }
export class ValidationError extends StoreError { constructor(m) { super(m, "VALIDATION"); } }
export class ConflictError extends StoreError { constructor(m) { super(m, "CONFLICT"); } }
export class InProgressError extends StoreError { constructor(m) { super(m, "IN_PROGRESS"); } }
export class UncertainError extends StoreError { constructor(m, cause) { super(m, "UNCERTAIN", cause); } }

const IDEMPOTENCY_TABLE = `CREATE TABLE IF NOT EXISTS idempotency (
  key TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_progress','succeeded','failed','uncertain')),
  result TEXT,
  event_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
)`;

const DDL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  ts TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  sprint_id TEXT,
  task_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('action','gate','feed','ledger','lifecycle','decision','verification','system')),
  action TEXT,
  mode TEXT CHECK (mode IS NULL OR mode IN ('simulated','test','live')),
  lifecycle TEXT CHECK (lifecycle IS NULL OR lifecycle IN ('planned','attempted','succeeded','failed')),
  verification TEXT CHECK (verification IS NULL OR verification IN ('unverified','verified','disputed')),
  agent_type TEXT,
  agent_id TEXT,
  attribution TEXT CHECK (attribution IS NULL OR attribution IN ('hook','claimed','system','legacy')),
  claimed_agent TEXT,
  idempotency_key TEXT,
  correlation_id TEXT,
  causation_id TEXT,
  artifact_hash TEXT,
  evidence TEXT NOT NULL DEFAULT '[]',
  payload TEXT NOT NULL DEFAULT '{}',
  prev_hash TEXT,
  hash TEXT NOT NULL UNIQUE
);
CREATE INDEX IF NOT EXISTS events_kind ON events(kind);
CREATE INDEX IF NOT EXISTS events_sprint ON events(sprint_id);
CREATE INDEX IF NOT EXISTS events_corr ON events(correlation_id);
CREATE INDEX IF NOT EXISTS events_cause ON events(causation_id);
-- Phase 4.9 finding B-C1: the crash-recovery lookup on the idempotency begin path looks for a succeeded action
-- row by its key. Partial, so it indexes only the rows that carry a key (a small minority) rather than one entry
-- per event, and IF NOT EXISTS means an existing store gains it on the next open. (No backticks in here: this
-- string is a template literal.)
CREATE INDEX IF NOT EXISTS events_idem ON events(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS events_no_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS events_no_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
${IDEMPOTENCY_TABLE};
CREATE TABLE IF NOT EXISTS legacy_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  source_file TEXT NOT NULL,
  line_no INTEGER NOT NULL,
  raw TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  derived_event_id TEXT,
  imported_at TEXT NOT NULL,
  UNIQUE (source_file, line_no)
);
CREATE TRIGGER IF NOT EXISTS legacy_no_update BEFORE UPDATE ON legacy_events BEGIN SELECT RAISE(ABORT, 'legacy_events are append-only'); END;
CREATE TRIGGER IF NOT EXISTS legacy_no_delete BEFORE DELETE ON legacy_events BEGIN SELECT RAISE(ABORT, 'legacy_events are append-only'); END;
`;

const HASHED_FIELDS = ["id", "ts", "schema_version", "sprint_id", "task_id", "kind", "action", "mode", "lifecycle",
  "verification", "agent_type", "agent_id", "attribution", "claimed_agent", "idempotency_key", "correlation_id",
  "causation_id", "artifact_hash", "evidence", "payload"];
const EVIDENCE_TYPE = /^[a-z][a-z0-9_-]{0,31}$/i;

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const isThenable = (v) => v && typeof v.then === "function";
const inSet = (set, v) => v === undefined || v === null || set.includes(v);
const cents = (x) => Math.round(Number(x) * 100);

// Phase 4.9 finding B-L2. The "a replay was served" note is written in one place and read in three (the
// overview projection below, .claude/hooks/log.js's gate resolution, and two tests), and until now every reader
// matched the human-readable sentence as a literal string. A typo on either side would not fail: the writer would
// still record the note, the readers would silently stop recognising it, and the only visible symptom would be
// approved gates being resolved as "turn ended without execution" — a wrong answer that looks like a correct one.
// So the note now also carries a structural marker, `payload.replay === true`, which is what readers test.
//
// The string match is kept as a second clause, and deliberately: the event log is append-only, so every replay
// note written before this change has no `replay` field and never will. Dropping the string would silently
// reclassify that history. The constant makes the two sides unable to drift; the marker makes new rows readable
// without matching prose at all.
export const REPLAY_NOTE = "replay served from the record";
// Phase 4.9 finding B-C1. A replay served because the idempotency row said `succeeded` and a replay served
// because the row was abandoned mid-flight and the EVENT LOG said the effect had already happened are two
// different facts, and the second one is the report of a crash having been recovered from. It gets its own
// sentence rather than being folded into the first. It still carries `replay: true`, because for gate
// accounting it is a replay — the request was approved and served without a second effect — so `isReplayNote`
// classifies it without needing to know about this constant.
export const RECOVERED_NOTE = "replay reconstructed from the event log after an abandoned attempt";
export function isReplayNote(ev) {
  return ev.kind === "system" && (ev.payload?.replay === true || ev.payload?.message === REPLAY_NOTE);
}

export function normalizeEvent(input) {
  if (!isPlainObject(input)) throw new ValidationError("event must be an object");
  const roundTrip = (v, fallback) => (v === undefined || v === null ? fallback : JSON.parse(JSON.stringify(v)));
  const ev = {
    id: input.id ?? crypto.randomUUID(),
    ts: input.ts ?? nowIso(),
    schema_version: SCHEMA_VERSION,
    sprint_id: input.sprint_id ?? null,
    task_id: input.task_id ?? null,
    kind: input.kind,
    action: input.action ?? null,
    mode: input.mode ?? null,
    lifecycle: input.lifecycle ?? null,
    verification: input.verification ?? null,
    agent_type: input.agent_type ?? null,
    agent_id: input.agent_id ?? null,
    attribution: input.attribution ?? (input.claimed_agent ? "claimed" : "system"),
    claimed_agent: input.claimed_agent ?? null,
    idempotency_key: input.idempotency_key ?? null,
    correlation_id: input.correlation_id ?? null,
    causation_id: input.causation_id ?? null,
    artifact_hash: input.artifact_hash ?? null,
    evidence: roundTrip(input.evidence, []),
    payload: roundTrip(input.payload, {}),
  };
  if (ev.kind === "action" && ev.lifecycle === "succeeded" && !ev.verification) ev.verification = "unverified";
  if (ev.kind === "ledger" && !ev.verification) ev.verification = "unverified";
  return ev;
}

export function validateEvent(ev) {
  const fail = (m) => { throw new ValidationError(m); };
  if (!KINDS.includes(ev.kind)) fail(`invalid kind: ${ev.kind}`);
  if (typeof ev.id !== "string" || !ev.id) fail("id must be a non-empty string");
  if (Number.isNaN(Date.parse(ev.ts))) fail(`invalid ts: ${ev.ts}`);
  if (!inSet(MODES, ev.mode)) fail(`invalid mode: ${ev.mode}`);
  if (!inSet(LIFECYCLES, ev.lifecycle)) fail(`invalid lifecycle: ${ev.lifecycle}`);
  if (!inSet(VERIFICATIONS, ev.verification)) fail(`invalid verification: ${ev.verification}`);
  if (!ATTRIBUTIONS.includes(ev.attribution)) fail(`invalid attribution: ${ev.attribution}`);
  if (ev.attribution === "hook" && !ev.agent_type) fail("attribution=hook requires agent_type from the hook payload");
  if (!Array.isArray(ev.evidence)) fail("evidence must be an array");
  for (const e of ev.evidence) {
    if (!isPlainObject(e) || typeof e.type !== "string" || typeof e.ref !== "string") fail("evidence items need {type, ref}");
    if (!e.type.trim() || !e.ref.trim()) fail("evidence type and ref must be non-empty");
    if (!EVIDENCE_TYPE.test(e.type)) fail(`evidence type '${e.type}' must match ${EVIDENCE_TYPE}`);
  }
  if (!isPlainObject(ev.payload)) fail("payload must be an object");
  if (ev.kind !== "verification" && ev.verification && ev.verification !== "unverified") fail("only verification events may carry verified/disputed");

  switch (ev.kind) {
    case "action":
      if (!ev.action) fail("action events need action");
      if (!ev.mode) fail("action events need mode");
      if (!ev.lifecycle) fail("action events need lifecycle");
      break;
    case "ledger": {
      if (!ev.mode) fail("ledger events need mode");
      if (ev.lifecycle !== "succeeded") fail("ledger events must have lifecycle=succeeded");
      if (ev.verification !== "unverified") fail("ledger events are stored unverified; verification is a separate event");
      const p = ev.payload;
      if (!["revenue", "spend"].includes(p.type)) fail("ledger payload.type must be revenue|spend");
      if (typeof p.amount !== "number" || !Number.isFinite(p.amount) || p.amount < 0) fail("ledger payload.amount must be a non-negative number");
      if (typeof p.currency !== "string" || !p.currency) fail("ledger payload.currency required");
      break;
    }
    case "gate":
      if (!ev.action) fail("gate events need action");
      if (!GATE_LEVELS.includes(ev.payload.level)) fail("gate payload.level invalid");
      if (!GATE_DECISIONS.includes(ev.payload.decision)) fail("gate payload.decision invalid");
      break;
    case "verification":
      if (!ev.causation_id) fail("verification events need causation_id (the fact being verified)");
      if (!["verified", "disputed"].includes(ev.verification)) fail("verification events need verification=verified|disputed");
      if (ev.evidence.length === 0) fail("verification events need evidence");
      break;
    case "decision":
      if (typeof ev.payload.outcome !== "string") fail("decision payload.outcome required");
      break;
    default: break;
  }
  if (ev.mode === "live" && ev.lifecycle === "succeeded" && ev.evidence.length === 0) fail("a succeeded live action requires provider evidence");
  if (ev.mode === "simulated" && ev.verification === "verified") fail("simulated facts can never be verified");
  return ev;
}

export function hashBody(ev) {
  const body = {};
  for (const f of HASHED_FIELDS) body[f] = ev[f];
  return canonical(body);
}

export function openStore(dbPath, opts = {}) { return new Store(dbPath, opts); }

export class Store {
  constructor(dbPath, { readonly = false } = {}) {
    this.path = dbPath;
    this.anchorPath = path.join(path.dirname(dbPath), "chain.anchor.json");
    this.readonly = readonly;
    if (!readonly) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath, { readOnly: readonly });
    this.db.exec("PRAGMA busy_timeout = 5000"); // several chats may open a fresh store at once (tenancy)
    if (!readonly) {
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec(DDL);
      this._migrate();
      this.db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
      this.db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('created_at', ?)").run(nowIso());
    }
  }

  // Schema evolution for tables that are state (not history). Events never change shape in place.
  _migrate() {
    const sql = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='idempotency'").get()?.sql ?? "";
    if (!sql.includes("'uncertain'")) {
      this.db.exec(`BEGIN IMMEDIATE; ALTER TABLE idempotency RENAME TO idempotency_old; ${IDEMPOTENCY_TABLE};
        INSERT INTO idempotency SELECT key, action, request_hash, status, result, event_id, attempts, created_at, updated_at FROM idempotency_old;
        DROP TABLE idempotency_old; COMMIT;`);
    }
  }

  close() { this.db.close(); }

  // ---- tenancy: one venture (sprint) per chat ----
  // Several chats can run different ideas against the same store at once. Each chat's MCP server and hooks carry
  // that chat's session id (CLAUDE_CODE_SESSION_ID / the hook payload's session_id), and `current_sprint` is then
  // resolved through that session's own binding, never through a store-wide value another chat may have moved.
  // An unbound session reads no current sprint at all, so a new chat can never write into someone else's venture.
  // Without a session (scripts, the dashboard, older tests) the store-wide value is used, which is also kept as
  // "the most recently started sprint" for the dashboard's default view.
  useSession(sessionId) { this.session = sessionId ? String(sessionId) : null; return this; }
  _getMetaRaw(key) { const r = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key); return r ? r.value : null; }
  _setMetaRaw(key, value) { this.db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value)); }
  getMeta(key) {
    if (key === "current_sprint" && this.session) {
      const own = this._getMetaRaw(`session_sprint:${this.session}`);
      if (own) return own;
      // An unbound chat may follow the store-wide sprint only when no chat has claimed it: one a script, a test or
      // a pre-tenancy run started. A sprint some chat started is that chat's (and its resumers') alone.
      const g = this._getMetaRaw("current_sprint");
      if (g && !this.db.prepare("SELECT 1 FROM meta WHERE key LIKE ? LIMIT 1").get(`sprint_session:${g}:%`)) return g;
      return null;
    }
    return this._getMetaRaw(key);
  }
  setMeta(key, value) {
    if (key === "current_sprint" && this.session) {
      this._setMetaRaw(`session_sprint:${this.session}`, value);
      this._setMetaRaw(`sprint_session:${value}:${this.session}`, new Date().toISOString());
    }
    this._setMetaRaw(key, value);
  }
  sessionSprint(sessionId) { return sessionId ? this._getMetaRaw(`session_sprint:${sessionId}`) : null; }
  // {sprint_id: [{session_id, bound_at}]}: which chats have worked on which venture.
  sprintSessions() {
    const out = {};
    for (const r of this.db.prepare("SELECT key, value FROM meta WHERE key LIKE 'sprint_session:%'").all()) {
      const rest = r.key.slice("sprint_session:".length), i = rest.lastIndexOf(":");
      (out[rest.slice(0, i)] ??= []).push({ session_id: rest.slice(i + 1), bound_at: r.value });
    }
    return out;
  }

  // Serialised write transaction with bounded retry on contention (≈10 s total).
  tx(fn) {
    if (this.readonly) throw new StoreError("store opened read-only", "READONLY");
    const deadline = Date.now() + 10_000;
    while (true) {
      try { this.db.exec("BEGIN IMMEDIATE"); }
      catch (e) {
        if (/SQLITE_BUSY|locked/i.test(e.message) && Date.now() < deadline) { sleep(10 + Math.floor(Math.random() * 40)); continue; }
        throw new StoreError(`database busy: ${e.message}`, "BUSY", e);
      }
      this._appended = false;
      try {
        const r = fn();
        this.db.exec("COMMIT");
        if (this._appended) this._writeAnchor();
        return r;
      } catch (e) { try { this.db.exec("ROLLBACK"); } catch { /* already rolled back */ } throw e; }
    }
  }

  lastHash() {
    const row = this.db.prepare("SELECT hash FROM events ORDER BY seq DESC LIMIT 1").get();
    return row ? row.hash : null;
  }

  _insert(ev) {
    if (this.db.isTransaction === false) throw new StoreError("events may only be inserted inside a transaction", "NO_TX");
    this._checkReferences(ev);
    const prev = this.lastHash();
    const hash = sha256((prev ?? "") + "\n" + hashBody(ev));
    const info = this.db.prepare(`INSERT INTO events (id, ts, schema_version, sprint_id, task_id, kind, action, mode, lifecycle,
      verification, agent_type, agent_id, attribution, claimed_agent, idempotency_key, correlation_id, causation_id,
      artifact_hash, evidence, payload, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      ev.id, ev.ts, ev.schema_version, ev.sprint_id, ev.task_id, ev.kind, ev.action, ev.mode, ev.lifecycle,
      ev.verification, ev.agent_type, ev.agent_id, ev.attribution, ev.claimed_agent, ev.idempotency_key,
      ev.correlation_id, ev.causation_id, ev.artifact_hash, JSON.stringify(ev.evidence), JSON.stringify(ev.payload), prev, hash);
    this._appended = true;
    return { ...ev, seq: Number(info.lastInsertRowid), prev_hash: prev, hash };
  }

  // Cross-row rules that need the database: ledger ↔ causing action, verification ↔ target.
  _checkReferences(ev) {
    const fail = (m) => { throw new ValidationError(m); };
    if (ev.kind === "ledger" && ev.causation_id) {
      const a = this.get(ev.causation_id);
      if (!a) fail(`ledger causation ${ev.causation_id} does not exist`);
      if (a.kind !== "action") fail("ledger causation must be an action");
      if (a.mode !== ev.mode) fail(`ledger mode ${ev.mode} does not match causing action mode ${a.mode}`);
    }
    if (ev.kind === "verification") {
      const target = this.get(ev.causation_id);
      if (!target) fail(`verification target ${ev.causation_id} does not exist`);
      if (!["action", "ledger"].includes(target.kind)) fail("verification can only target action or ledger events");
      if (target.lifecycle !== "succeeded") fail("verification can only target succeeded facts");
      if (ev.verification === "verified") {
        if (target.mode === "simulated") fail("simulated facts can never be verified");
        if (target.kind === "ledger" && target.causation_id) {
          const cause = this.get(target.causation_id);
          if (cause && cause.mode === "simulated") fail("simulated facts can never be verified (via causing action)");
        }
      }
    }
  }

  append(input) { const ev = validateEvent(normalizeEvent(input)); return this.tx(() => this._insert(ev)); }
  appendInTx(input) { return this._insert(validateEvent(normalizeEvent(input))); }

  get(id) { const r = this.db.prepare("SELECT * FROM events WHERE id = ?").get(id); return r ? parseRow(r) : null; }

  // One page of the log, oldest first. `ORDER BY seq` with a `LIMIT` discards the NEWEST rows, which is worth
  // saying out loud (Phase 4.9 finding B-H5): the cap reads like a safety margin and behaves like a correctness
  // boundary. It is the right shape for a cursor feed (`sinceSeq` + `limit`, where the next call collects what
  // this one left) and the wrong shape for a read that must see everything. Those use eachEvent/allEvents below.
  events({ sinceSeq = 0, kind, sprintId, correlationId, limit = 10000 } = {}) {
    const where = ["seq > ?"]; const params = [sinceSeq];
    if (kind) { where.push("kind = ?"); params.push(kind); }
    if (sprintId) { where.push("sprint_id = ?"); params.push(sprintId); }
    if (correlationId) { where.push("correlation_id = ?"); params.push(correlationId); }
    params.push(limit);
    return this.db.prepare(`SELECT * FROM events WHERE ${where.join(" AND ")} ORDER BY seq LIMIT ?`).all(...params).map(parseRow);
  }

  // Phase 4.9 finding B-H5. Every whole-history reader used `limit: 1_000_000` as a stand-in for "all of it", so
  // past a million matching rows the fold would quietly stop seeing new history while the correlation-scoped
  // point loads (loadMessage, loadInstance, loadDelivery) kept resolving from their own queries — a split-brain
  // read model rather than a clean failure, and in exportJsonl a backup that looks complete and is not.
  //
  // Reviewer B's prescribed remedy was a `newest: true` option flipping those reads to `ORDER BY seq DESC`, and
  // I implemented something else, because on reading the call sites that remedy has no correct consumer here:
  // every capped reader either folds the entire history into entities — where dropping the OLDEST rows loses the
  // creation row and yields half-built entities, which is worse than omitting an entity outright — or looks for
  // the earliest matching row (sprintMeta's "sprint started"), or walks an ascending cursor (the dashboard feed,
  // where the limit is the page size and truncation is the mechanism). The disagreement is recorded in the
  // Phase 4.9 report; this is my own earlier disposition corrected by the code, not by reviewer B.
  //
  // So instead of choosing which end to lose, these page straight through on `seq` and lose neither. `events()`
  // filters on `seq > ?`, so the last row's seq is an exact cursor: no row is skipped and none is served twice.
  // No new database and no queue, as §9 requires. A full read is the same number of rows it always was, in
  // page-sized bites, so the peak array is pageSize rather than the whole log.
  *eventPages({ sinceSeq = 0, kind, sprintId, correlationId, pageSize = 50_000 } = {}) {
    if (!Number.isInteger(pageSize) || pageSize < 1) throw new ValidationError("pageSize must be a positive integer");
    let cursor = sinceSeq;
    for (;;) {
      const page = this.events({ sinceSeq: cursor, kind, sprintId, correlationId, limit: pageSize });
      if (!page.length) return;
      yield page;
      // A short page is the last page: `seq` is monotonic and the log is append-only, so nothing can arrive
      // behind the cursor. A page that exactly fills the window is followed by one more query returning zero.
      if (page.length < pageSize) return;
      cursor = page[page.length - 1].seq;
    }
  }

  // The whole matching history, oldest first, as a stream. Use this for a single pass; use allEvents when the
  // array is read more than once.
  *eachEvent(opts = {}) { for (const page of this.eventPages(opts)) yield* page; }

  allEvents(opts = {}) { const out = []; for (const page of this.eventPages(opts)) for (const e of page) out.push(e); return out; }

  count() { return this.db.prepare("SELECT COUNT(*) n FROM events").get().n; }

  // The cheapest honest description of the log's head: one indexed aggregate, no rows materialised. Phase 4.9 §9
  // measured projection() at 84 ms over 2,392 events and 3,969 ms over 100,000, while this measures 0.01 ms at
  // both sizes. Callers that only need a cursor read this instead of folding the whole log.
  // Two statements, not one: SQLite answers a bare COUNT(*) from the smallest index and MAX(seq) from the
  // rowid in constant time, but asking for both in one SELECT costs a full table scan (measured 2.17 ms at
  // 100,000 events against 0.06 ms for the pair).
  head() {
    const n = this.db.prepare("SELECT COUNT(*) n FROM events").get().n;
    const m = this.db.prepare("SELECT seq FROM events ORDER BY seq DESC LIMIT 1").get();
    return { events: n, last_seq: m ? m.seq : 0 };
  }

  // Phase 4.9 finding S-VIS-1. Mission Control's scan (mcp/missioncontrol.js:scan) reads kind:"lifecycle" rows
  // only, so the OUTCOME of a tool call — which lives on the call's kind:"action" row — was not in any
  // founder-facing view's data at all. The visible consequence was specific: the `gate_consumed` row recorded
  // one sequence before a refused call is byte-identical to the one recorded before a successful call, so an
  // approval spent on a call that then failed read, on screen, as the action having happened.
  //
  // This is the narrowest query that closes the gap: five columns, the kind index, and one json_extract for the
  // field that carries the refusal. It materialises no payloads and parses no JSON in JavaScript. The finding
  // asserted the action rows were "already in the same per-sprint scan" — they are not, which is why this
  // exists; the correction is recorded in the Phase 4.9 report.
  // B-H5: `limit: null` means every matching row, not a cap chosen for being large. The clause is omitted
  // rather than passed as null, which SQLite rejects as a datatype mismatch, and rather than LIMIT -1, which
  // works but reads as a magic number. An explicit positive limit still caps, for a caller that wants one.
  actionOutcomes({ sprintId = null, limit = null } = {}) {
    const where = ["kind = 'action'"]; const params = [];
    if (sprintId) { where.push("sprint_id = ?"); params.push(sprintId); }
    const capped = Number.isInteger(limit) && limit > 0;
    if (capped) params.push(limit);
    return this.db.prepare(`SELECT seq, correlation_id, action, lifecycle, json_extract(payload, '$.error') AS error
      FROM events WHERE ${where.join(" AND ")} ORDER BY seq${capped ? " LIMIT ?" : ""}`).all(...params);
  }

  // The sprint keys projection() would compute, in the same order (first appearance), without the fold. GROUP BY
  // uses events_sprint; the null sprint folds to the same "(none)" label the projection uses.
  sprintIds() {
    return this.db.prepare("SELECT sprint_id, MIN(seq) first_seq FROM events GROUP BY sprint_id ORDER BY first_seq")
      .all().map((r) => r.sprint_id ?? "(none)");
  }

  // The anchor's identity, for the projection memo. verifyChain() reads the anchor file, so a memo keyed only on
  // the event head would keep reporting a chain status computed against an anchor that has since been replaced.
  _anchorStamp() { try { const st = fs.statSync(this.anchorPath); return `${st.mtimeMs}:${st.size}`; } catch { return "absent"; } }

  // ---- chain + anchor ------------------------------------------------------------------
  _writeAnchor() {
    try {
      const row = this.db.prepare("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1").get();
      if (!row) return;
      const tmp = `${this.anchorPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ count: row.seq, head: row.hash, updated_at: nowIso() }));
      fs.renameSync(tmp, this.anchorPath);
    } catch { /* anchor is advisory; the chain itself is authoritative */ }
  }
  readAnchor() { try { return JSON.parse(fs.readFileSync(this.anchorPath, "utf8")); } catch { return null; } }

  verifyChain({ anchor = true, _retries = 3 } = {}) {
    const rows = this.db.prepare("SELECT * FROM events ORDER BY seq").all();
    let prev = null, expectedSeq = 1;
    for (const r of rows) {
      const ev = parseRow(r);
      const expected = sha256((prev ?? "") + "\n" + hashBody(ev));
      if (r.seq !== expectedSeq || r.prev_hash !== prev || r.hash !== expected) return { ok: false, count: rows.length, broken_at_seq: r.seq, event_id: r.id, reason: "chain" };
      prev = r.hash; expectedSeq++;
    }
    const result = { ok: true, count: rows.length, head: prev };
    if (anchor) {
      const a = this.readAnchor();
      if (a) {
        const at = rows.find((r) => r.seq === a.count);
        // Another process (a hook, a second chat) can append an event and move the anchor between the SELECT above
        // and this read. An anchor that is ahead of the rows we read is then a race, not tampering: read again.
        if (a.count > rows.length && _retries > 0) return this.verifyChain({ anchor, _retries: _retries - 1 });
        if (a.count > rows.length || (at && at.hash !== a.head)) return { ok: false, count: rows.length, reason: "anchor_mismatch", anchor: a, head: prev };
        result.anchor = { checked: true, count: a.count, matches: true };
      } else {
        // Phase 4.9 finding B-L1. An unreadable or absent anchor used to leave `result.anchor` undefined, so
        // `ping`'s chain report was byte-identical whether the off-database anchor had been checked and matched or
        // had never been read at all. The anchor is advisory — the chain is authoritative and was verified above,
        // which is why `ok` stays true — but "not checked" must not be served as silence. This mirrors what
        // collaboration.js's verifyTask already does with its `unchecked` list: not having looked is neither a
        // pass nor a failure, and the output must say which of the three it is.
        result.anchor = { checked: false, reason: "anchor unreadable or absent" };
      }
    }
    return result;
  }

  verifyLegacy() {
    const rows = this.db.prepare("SELECT * FROM legacy_events").all();
    const mismatches = [];
    for (const r of rows) {
      if (sha256(r.raw) !== r.sha256) mismatches.push({ seq: r.seq, reason: "raw_hash" });
      if (r.derived_event_id) {
        const d = this.get(r.derived_event_id);
        if (!d || !d.evidence.some((e) => e.type === "legacy" && e.hash === r.sha256)) mismatches.push({ seq: r.seq, reason: "derived_evidence" });
      }
    }
    return { ok: mismatches.length === 0, rows: rows.length, mismatches };
  }

  // ---- idempotency ---------------------------------------------------------------------
  // Phase 4.9 finding B-C1 (Critical in design; High in this build, where every gated mode is still
  // "simulated"). `_succeed` commits the `succeeded` event inside a transaction and then calls
  // `idempotencyFinish` OUTSIDE it. A process death between the two leaves the key `in_progress`, and the begin
  // path consulted only the `idempotency` table — nothing read `events` — so after `staleMs` a second attempt was
  // granted and the effect RAN AGAIN. The author had anticipated the race and tolerated it: `_succeed`'s "late
  // finish ignored: another attempt took over this key" note is written when two attempts both reach `_succeed`.
  //
  // The event log is the authoritative record, so ask it. If a `succeeded` action row exists under this key then
  // the effect happened and was recorded; the only thing lost was the bookkeeping row's update, which is
  // repaired here. No new database and no queue, as §9 requires.
  //
  // Asymmetry worth stating, because it is the whole correctness argument: a `failed` row means `execute()` threw
  // and the retry is CORRECT, so only `succeeded` is recovered from. A crash between the `failed` row and its
  // `idempotencyFinish` still yields a retry, which is the existing and right behaviour. `uncertain` never
  // reaches here — it is refused by status above.
  _succeededUnderKey(key) {
    const rows = this.db.prepare(`SELECT id, seq, sprint_id, payload FROM events
      WHERE idempotency_key = ? AND kind = 'action' AND lifecycle = 'succeeded' ORDER BY seq`).all(key);
    if (!rows.length) return null;
    let payload = {};
    try { payload = JSON.parse(rows[0].payload); } catch { /* an unparseable payload still proves the effect ran */ }
    // More than one `succeeded` row under one key is a PREVIOUS double execution — history this fix cannot undo
    // and must not hide. The earliest is served, because its effect happened first, and `count` is published so
    // that a reader sees the divergence instead of a single clean-looking record.
    return { event_id: rows[0].id, seq: rows[0].seq, sprint_id: rows[0].sprint_id ?? null,
      result: payload?.result ?? null, count: rows.length };
  }

  idempotencyBegin(key, action, request, { staleMs = 120_000, now = nowIso() } = {}) {
    if (typeof key !== "string" || !key) throw new ValidationError("idempotency key must be a non-empty string");
    const requestHash = sha256(action + "\n" + canonical(request));
    return this.tx(() => {
      const row = this.db.prepare("SELECT * FROM idempotency WHERE key = ?").get(key);
      if (!row) {
        this.db.prepare("INSERT INTO idempotency (key, action, request_hash, status, attempts, created_at, updated_at) VALUES (?,?,?,?,1,?,?)")
          .run(key, action, requestHash, "in_progress", now, now);
        return { claimed: true, attempt: 1 };
      }
      if (row.request_hash !== requestHash) throw new ConflictError(`idempotency key ${key} was already used with different arguments`);
      if (row.status === "succeeded") return { claimed: false, replay: JSON.parse(row.result), event_id: row.event_id, attempt: row.attempts };
      if (row.status === "uncertain") throw new UncertainError(`action with key ${key} executed but its result could not be recorded; reconcile manually before retrying`);
      if (row.status === "in_progress") {
        const age = Date.parse(now) - Date.parse(row.updated_at);
        if (age < staleMs) throw new InProgressError(`action with key ${key} is already in progress`);
        // B-C1: the key was abandoned. Before granting an attempt that would re-run the effect, ask the event
        // log whether the effect already happened. The `request_hash` equality checked above means a `succeeded`
        // row under this key is necessarily this same action with these same arguments.
        const done = this._succeededUnderKey(key);
        if (done) {
          this.db.prepare("UPDATE idempotency SET status='succeeded', result=?, event_id=?, updated_at=? WHERE key=?")
            .run(JSON.stringify(done.result ?? null), done.event_id, now, key);
          return { claimed: false, replay: done.result ?? null, event_id: done.event_id, attempt: row.attempts,
            recovered_from_events: true, succeeded_events_under_key: done.count,
            abandoned_for_ms: age, abandoned_at: row.updated_at };
        }
      }
      const attempts = row.attempts + 1;
      this.db.prepare("UPDATE idempotency SET status='in_progress', attempts=?, updated_at=? WHERE key=?").run(attempts, now, key);
      return { claimed: true, attempt: attempts, recovered: row.status === "in_progress" };
    });
  }

  // Fenced: only the holder of the current attempt may finish. Returns false when fenced out.
  idempotencyFinish(key, attempt, status, result, eventId) {
    if (!["succeeded", "failed", "uncertain"].includes(status)) throw new ValidationError("status must be succeeded|failed|uncertain");
    return this.tx(() => {
      const r = this.db.prepare("UPDATE idempotency SET status=?, result=?, event_id=?, updated_at=? WHERE key=? AND status='in_progress' AND attempts=?")
        .run(status, JSON.stringify(result ?? null), eventId ?? null, nowIso(), key, attempt);
      return r.changes === 1;
    });
  }

  idempotencyGet(key) { return this.db.prepare("SELECT * FROM idempotency WHERE key = ?").get(key) ?? null; }

  // runAction protocol (sync). execute() must be synchronous and return
  // { result, evidence?, artifact_hash?, ledger? }. Use runActionAsync for async executes.
  runAction(opts) {
    const ctx = this._start(opts);
    if (ctx.replay) return ctx.replay;
    let out;
    try { out = opts.execute(); }
    catch (err) { this._fail(ctx, err); throw err; }
    if (isThenable(out)) return this._uncertain(ctx, null, new StoreError("execute returned a promise; use runActionAsync", "ASYNC_EXECUTE"));
    return this._succeed(ctx, out);
  }

  async runActionAsync(opts) {
    const ctx = this._start(opts);
    if (ctx.replay) return ctx.replay;
    let out;
    try { out = await opts.execute(); }
    catch (err) { this._fail(ctx, err); throw err; }
    return this._succeed(ctx, out);
  }

  _start({ key = null, action, request, mode, sprintId = null, taskId = null, claimedAgent = null, staleMs, correlation = null }) {
    if (!MODES.includes(mode)) throw new ValidationError(`invalid mode ${mode}`);
    if (key !== null && (typeof key !== "string" || !key)) throw new ValidationError("idempotency key must be null or a non-empty string");
    const corr = key ? `idem:${key}` : correlation;
    const begun = key ? this.idempotencyBegin(key, action, request, { staleMs }) : { claimed: true, attempt: 1 };
    if (!begun.claimed) {
      // A replay has no effect, but the request was approved and served: record it so the gate
      // that admitted it is counted as approved rather than abandoned.
      //
      // B-C1: when the replay was reconstructed from the event log after an abandoned attempt, the note says so
      // and carries what was abandoned and for how long. A reader must be able to tell a routine replay from a
      // crash that was recovered from, and `succeeded_events_under_key > 1` from a clean one — that value is a
      // double execution that happened BEFORE this fix existed, which this note is the only place to see.
      this._note(begun.recovered_from_events ? RECOVERED_NOTE : REPLAY_NOTE,
        { replay: true, action, idempotency_key: key, correlation_id: corr, replay_of: begun.event_id, sprint_id: sprintId, claimed_agent: claimedAgent,
          ...(begun.recovered_from_events
            ? { recovered_from_events: true, abandoned_at: begun.abandoned_at, abandoned_for_ms: begun.abandoned_for_ms,
                succeeded_events_under_key: begun.succeeded_events_under_key, attempt: begun.attempt }
            : {}) });
      return { replay: { replayed: true, result: begun.replay, event_id: begun.event_id,
        ...(begun.recovered_from_events ? { recovered_from_events: true } : {}) } };
    }
    const base = { action, mode, sprint_id: sprintId, task_id: taskId, claimed_agent: claimedAgent, idempotency_key: key, correlation_id: corr };
    let attempted;
    try {
      attempted = this.append({ kind: "action", lifecycle: "attempted", ...base, payload: { request: redact(request), attempt: begun.attempt, recovered: !!begun.recovered } });
    } catch (e) {
      if (key) this.idempotencyFinish(key, begun.attempt, "failed", { error: `could not record attempt: ${e.message}` }, null);
      throw new StoreError(`could not record attempt: ${e.message}`, "RECORD", e);
    }
    return { key, attempt: begun.attempt, base, attemptedId: attempted.id };
  }

  _succeed(ctx, out) {
    out = out ?? {};
    let succeeded;
    try {
      if (!isPlainObject(out)) throw new ValidationError("execute must return an object");
      succeeded = this.tx(() => {
        const ev = this.appendInTx({ kind: "action", lifecycle: "succeeded", ...ctx.base, causation_id: ctx.attemptedId,
          artifact_hash: out.artifact_hash ?? null, evidence: out.evidence ?? [], payload: { result: out.result ?? null, ...(out.request_echo ? { request_echo: out.request_echo } : {}) } });
        if (out.ledger) {
          this.appendInTx({ kind: "ledger", mode: ctx.base.mode, lifecycle: "succeeded", sprint_id: ctx.base.sprint_id, task_id: ctx.base.task_id,
            claimed_agent: ctx.base.claimed_agent, correlation_id: ctx.base.correlation_id, causation_id: ev.id, evidence: out.evidence ?? [],
            payload: { currency: "USD", ...out.ledger } });
        }
        return ev;
      });
    } catch (e) { return this._uncertain(ctx, out, e); }
    if (ctx.key) {
      const finished = this.idempotencyFinish(ctx.key, ctx.attempt, "succeeded", out.result ?? null, succeeded.id);
      if (!finished) this._note("late finish ignored: another attempt took over this key", { key: ctx.key, attempt: ctx.attempt, event_id: succeeded.id });
    }
    return { replayed: false, result: out.result ?? null, event_id: succeeded.id };
  }

  _fail(ctx, err) {
    let failedId = null;
    try {
      failedId = this.append({ kind: "action", lifecycle: "failed", ...ctx.base, causation_id: ctx.attemptedId, payload: { error: String(err?.message ?? err) } }).id;
    } catch (e) { this._note("could not record failure", { key: ctx.key, error: e.message }); }
    if (ctx.key) this.idempotencyFinish(ctx.key, ctx.attempt, "failed", { error: String(err?.message ?? err) }, failedId);
  }

  // The effect happened (or may have) but the record could not be written: never retry silently.
  _uncertain(ctx, out, err) {
    this._note("recording failed after execution; key marked uncertain", { key: ctx.key, attempt: ctx.attempt, action: ctx.base.action, error: err.message, result: out ? redact(out) : null });
    if (ctx.key) this.idempotencyFinish(ctx.key, ctx.attempt, "uncertain", { error: err.message, out: out ? redact(out) : null }, null);
    throw new UncertainError(`UNCERTAIN: ${ctx.base.action} executed but could not be recorded (${err.message}); reconcile manually`, err);
  }

  _note(message, detail) {
    const { correlation_id = null, sprint_id = null, claimed_agent = null, ...rest } = detail ?? {};
    try { this.append({ kind: "system", correlation_id, sprint_id, claimed_agent, payload: { message, ...rest } }); } catch { /* best effort */ }
  }

  // ---- legacy import -------------------------------------------------------------------
  importLegacy(file, { sprintId, deriveEvent = deriveLegacyEvent, fromLine = 1 } = {}) {
    const abs = path.resolve(file);
    const lines = fs.readFileSync(abs, "utf8").split("\n");
    const base = path.basename(abs);
    const stats = { imported: 0, skipped: 0, derived: 0, undecodable: 0, drifted: 0 };
    for (let i = 0; i < lines.length; i++) {
      const raw = lines[i];
      if (!raw.trim() || i + 1 < fromLine) continue;
      const lineNo = i + 1;
      const hash = sha256(raw);
      const done = this.tx(() => {
        const exists = this.db.prepare("SELECT sha256 FROM legacy_events WHERE source_file=? AND line_no=?").get(abs, lineNo);
        if (exists) return exists.sha256 === hash ? "skipped" : "drifted";
        let parsed = null; try { parsed = JSON.parse(raw); } catch { parsed = null; }
        let derivedId = null, status = "raw";
        if (parsed) {
          try {
            const spec = deriveEvent(parsed, { sprintId, ref: `${base}#${lineNo}`, hash });
            if (spec) { derivedId = this.appendInTx(spec).id; status = "derived"; }
          } catch (e) {
            if (!(e instanceof ValidationError)) throw e;
            this.appendInTx({ kind: "system", sprint_id: sprintId ?? null, attribution: "legacy", evidence: [{ type: "legacy", ref: `${base}#${lineNo}`, hash }],
              payload: { message: "legacy line could not be derived", error: e.message } });
            status = "undecodable";
          }
        } else status = "undecodable";
        this.db.prepare("INSERT INTO legacy_events (source_file, line_no, raw, sha256, derived_event_id, imported_at) VALUES (?,?,?,?,?,?)")
          .run(abs, lineNo, raw, hash, derivedId, nowIso());
        return status;
      });
      if (done === "skipped") stats.skipped++;
      else if (done === "drifted") { stats.skipped++; stats.drifted++; }
      else { stats.imported++; if (done === "derived") stats.derived++; if (done === "undecodable") stats.undecodable++; }
    }
    return stats;
  }

  legacyCount() { return this.db.prepare("SELECT COUNT(*) n FROM legacy_events").get().n; }

  // ---- projections ---------------------------------------------------------------------
  // projection() is a full table scan, a quadratic gate-resolution lookup and a complete re-hash of the log
  // (verifyChain). Phase 4.9 §9 measured it as the system's only real bottleneck: 84 ms at 2,392 events,
  // 3,969 ms at 100,000, and the dashboard calls it up to twice per request.
  //
  // The memo below is sound because the event log is append-only and the database enforces that — the
  // events_no_update and events_no_delete triggers abort any UPDATE or DELETE. So a fold over the log stays
  // correct for exactly as long as (row count, max seq) is unchanged, and that pair is one aggregate query.
  // The anchor stamp is part of the key because verifyChain() reads a file, not the table. A memo hit is
  // therefore a ~0.02 ms check in place of the whole fold; a miss costs exactly what it cost before.
  //
  // The returned object is shared between callers. Do not mutate it: copy what you need (dashboard/server.js's
  // /state route takes `explain` off a copy for this reason).
  // projection({sprintId}) counts one venture's events only (money, gates, research, actions); the chain check and
  // `sprints` map stay store-wide. Without a sprintId it is the whole store, as before.
  projection({ sprintId = null } = {}) {
    const head = this.head(), anchor = this._anchorStamp();
    this._projCache ??= new Map();
    const k = sprintId ?? "", c = this._projCache.get(k);
    if (c && c.key.events === head.events && c.key.last_seq === head.last_seq && c.key.anchor === anchor) return c.p;
    const p = this._buildProjection(sprintId);
    if (this._projCache.size > 16) this._projCache.clear();
    this._projCache.set(k, { key: { ...head, anchor }, p });
    return p;
  }

  _buildProjection(sprintId = null) {
    const whole = this.allEvents();   // B-H5: the whole log, paged, not a capped read
    const all = sprintId ? whole.filter((e) => e.sprint_id === sprintId) : whole;
    const latestVerification = new Map();
    for (const ev of all) if (ev.kind === "verification") latestVerification.set(ev.causation_id, ev.verification);

    const money = () => Object.fromEntries(MODES.map((m) => [m, Object.fromEntries(VERIFICATIONS.map((v) => [v, 0]))]));
    const revenueC = money(), spendC = money();
    const customers = { simulated: new Set(), test: new Set(), live: new Set() };
    const explain = { revenue: [], spend: [] };
    for (const ev of all) {
      if (ev.kind !== "ledger") continue;
      const state = latestVerification.get(ev.id) ?? "unverified";
      const bucket = ev.payload.type === "revenue" ? revenueC : spendC;
      bucket[ev.mode][state] += cents(ev.payload.amount);
      explain[ev.payload.type].push({ event_id: ev.id, seq: ev.seq, mode: ev.mode, verification: state, amount: ev.payload.amount, customer: ev.payload.customer ?? null, note: ev.payload.note ?? null });
      if (ev.payload.type === "revenue" && ev.payload.customer && ev.payload.amount > 0 && state !== "disputed") customers[ev.mode].add(ev.payload.customer);
    }
    const toDollars = (m) => Object.fromEntries(Object.entries(m).map(([mode, v]) => [mode, Object.fromEntries(Object.entries(v).map(([k, c]) => [k, c / 100]))]));

    // Phase 4.9 finding D-H2. The four counters below count BUSINESS actions: the judgment layer's own tool calls
    // are excluded (see ANALYSIS_ACTIONS in the loop). The exclusion is defensible — an analysis tool that refuses
    // is not the same kind of event as an effect tool that refuses — but it used to be invisible: on the Scenario B
    // store, 21 action rows failed, 7 of them analysis refusals (6 record_research, 1 record_evaluation), and
    // `actions.failed` simply read 14 with nothing anywhere saying where the other 7 went. The six excluded
    // research refusals are the evidence-gathering failures a founder most needs counted.
    //
    // So the excluded rows are now counted too, in their own bucket, with the tool names that define it. The
    // remedy is the same shape as B-L1's: the right answer to a distinction the output does not state is to state
    // it, not to erase it. `actions.failed + actions.analysis.failed` is every failed action row in the store.
    const actions = { planned: 0, attempted: 0, succeeded: 0, failed: 0,
      analysis: { planned: 0, attempted: 0, succeeded: 0, failed: 0 },
      analysis_note: "The four top-level counters count business actions only. `analysis` counts the judgment layer's own calls (record_research, record_evaluation, record_critique, record_decision, verify_content, grounding_check) — recorded events with no external effect, no revenue and no spend. Add the two for every action row: a refused research call is a real failure, it is just not a failed business execution." };
    const gates = { auto: 0, gated: 0, prohibited: 0, guard: 0, approved: 0, denied: 0, pending: 0 };
    const gateState = new Map(); const pendingByCorr = new Map(); const pendingList = [];
    for (const ev of all) {
      const isReplay = isReplayNote(ev) && !!ev.correlation_id;
      if (ev.kind === "action" || isReplay) {
        // Exclude analysis/judgment-layer actions from the business-actions counter. These are
        // recorded events but not "business executions" (no external effects, no revenue, no spend).
        const ANALYSIS_ACTIONS = new Set(["record_research", "record_evaluation", "record_critique", "record_decision", "verify_content", "grounding_check"]);
        // D-H2: both buckets are kept. A replay is neither: it had no effect and ran no execute().
        if (!isReplay) (ANALYSIS_ACTIONS.has(ev.action) ? actions.analysis : actions)[ev.lifecycle]++;
        if ((ev.lifecycle === "attempted" || isReplay) && ev.correlation_id) {
          const list = pendingByCorr.get(ev.correlation_id);
          if (list?.length) { const g = list.shift(); gateState.set(g.id, "approved"); }
        }
        continue;
      }
      if (ev.kind !== "gate") continue;
      const p = ev.payload;
      if (p.resolves) {
        if (gateState.get(p.resolves) === "pending") {
          gateState.set(p.resolves, p.resolution === "approved" ? "approved" : "denied");
          const g = all.find((e) => e.id === p.resolves);
          const list = pendingByCorr.get(g?.correlation_id); if (list) { const i = list.findIndex((x) => x.id === p.resolves); if (i >= 0) list.splice(i, 1); }
        }
        continue;
      }
      if (p.guard) { gates.guard++; continue; }
      gates[p.level]++;
      if (p.level === "gated" && p.decision === "ask") {
        gateState.set(ev.id, "pending");
        if (ev.correlation_id) { if (!pendingByCorr.has(ev.correlation_id)) pendingByCorr.set(ev.correlation_id, []); pendingByCorr.get(ev.correlation_id).push(ev); }
        pendingList.push(ev);
      }
    }
    const pending_gates = [];
    for (const g of pendingList) {
      const st = gateState.get(g.id);
      if (st === "approved") gates.approved++; else if (st === "denied") gates.denied++;
      // `sprint_id` is carried so a sprint-scoped reader can tell a gate raised in THIS sprint from one left
      // unanswered in an earlier one (Mission Control, reviewer B finding 4). The projection itself stays
      // store-wide: this adds a field to each record, it does not filter the list.
      else { gates.pending++; pending_gates.push({ event_id: g.id, seq: g.seq, action: g.action, agent_type: g.agent_type, claimed_agent: g.claimed_agent, correlation_id: g.correlation_id, sprint_id: g.sprint_id ?? null, summary: g.payload.summary ?? null, ts: g.ts }); }
    }
    const research = { findings: 0, supported: 0, contradicted: 0, unsupported: 0, unknown: 0, time_sensitive_unverified: 0, sources: 0 };
    for (const ev of all) {
      if (ev.kind !== "action" || ev.action !== "record_research" || ev.lifecycle !== "succeeded") continue;
      const r = ev.payload.request_echo ?? {};
      research.findings++; if (r.status in research) research[r.status]++;
      if (r.temporal === "unverified_time_sensitive") research.time_sensitive_unverified++;
      research.sources += ev.evidence.filter((x) => x.type === "source").length;
    }
    const sprints = {};
    for (const ev of whole) {
      const s = ev.sprint_id ?? "(none)";
      sprints[s] ??= { first_ts: ev.ts, last_ts: ev.ts, events: 0 };
      sprints[s].last_ts = ev.ts; sprints[s].events++;
    }
    return {
      schema_version: SCHEMA_VERSION, sprint_id: sprintId, events: all.length, last_seq: all.length ? all[all.length - 1].seq : 0,
      revenue: toDollars(revenueC), spend: toDollars(spendC),
      customers: Object.fromEntries(Object.entries(customers).map(([m, s]) => [m, s.size])),
      actions, gates, pending_gates, research, feed: all.filter((e) => e.kind === "feed").length, sprints,
      chain: this.verifyChain(), explain,
    };
  }

  // B-H5 named this the worst instance of the cap, and it is: a backup that silently stops including new
  // history still looks complete. It pages now, and writes each page as it goes, so neither the row count nor
  // the size of the file is bounded by how much of the log fits in one array.
  // pageSize is settable only so the paging itself is testable without writing fifty thousand events; no
  // caller passes it.
  exportJsonl(outPath, { pageSize } = {}) {
    const fd = fs.openSync(outPath, "w");
    let n = 0;
    try {
      for (const page of this.eventPages(pageSize ? { pageSize } : {})) {
        fs.writeSync(fd, page.map((r) => JSON.stringify(r)).join("\n") + "\n");
        n += page.length;
      }
    } finally { fs.closeSync(fd); }
    return n;
  }
}

function parseRow(r) { return { ...r, evidence: JSON.parse(r.evidence), payload: JSON.parse(r.payload) }; }

// Mode assigned to each legacy tool. Explicit, documented in docs/SCHEMA.md.
export const LEGACY_TOOL_MODE = {
  check_domain: "live", draft_email: "test", deploy_site: "test",
  create_stripe_product: "simulated", send_email: "simulated", charge_customer: "simulated", record_spend: "simulated",
};

export function deriveLegacyEvent(e, { sprintId, ref, hash }) {
  const base = { ts: e.t ?? nowIso(), sprint_id: sprintId ?? null, attribution: "legacy", evidence: [{ type: "legacy", ref, hash }] };
  const tsMissing = e.t ? {} : { ts_missing: true };
  switch (e.kind) {
    case "feed":
      return { ...base, kind: "feed", claimed_agent: e.agent ?? null, payload: { text: e.text ?? "", ...tsMissing } };
    case "action":
      return { ...base, kind: "action", action: e.tool, mode: LEGACY_TOOL_MODE[e.tool] ?? "simulated", lifecycle: "succeeded", verification: "unverified",
        claimed_agent: e.agent ?? null, payload: { summary: e.summary ?? "", ...tsMissing } };
    case "ledger": {
      const note = e.note ?? "";
      const customer = /^[^\s@]+@[^\s@]+/.test(note) ? note.split(" — ")[0].trim() : undefined;
      return { ...base, kind: "ledger", mode: "simulated", lifecycle: "succeeded", verification: "unverified",
        claimed_agent: e.agent ?? null, payload: { type: e.type, amount: Number(e.amount) || 0, currency: "USD", note, ...(customer ? { customer } : {}), ...tsMissing } };
    }
    case "gate":
      // legacy lines recorded only the level; the decision is synthesised from it (documented in SCHEMA.md)
      return { ...base, kind: "gate", action: e.tool, claimed_agent: e.agent ?? null,
        payload: { level: e.level, decision: LEVEL_TO_DECISION[e.level] ?? "ask", summary: e.summary ?? "", decision_synthesised: true, ...tsMissing } };
    case "hook":
      return { ...base, kind: "lifecycle", action: e.tool ?? null, agent_type: e.agent_type ?? null, agent_id: e.agent_id ?? null,
        attribution: e.agent_type ? "hook" : "legacy", claimed_agent: e.agent ?? null, payload: { event: e.event ?? "unknown", ...tsMissing } };
    default:
      return { ...base, kind: "system", payload: { legacy_kind: e.kind ?? null, ...tsMissing } };
  }
}
