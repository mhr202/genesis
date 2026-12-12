import { createRequire as __genesisRequire } from "node:module"; const require = __genesisRequire(import.meta.url);
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res2) => function __init() {
  return fn && (res2 = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res2;
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};

// mcp/common.js
import crypto from "node:crypto";
function canonical(value) {
  const v = value === void 0 ? null : JSON.parse(JSON.stringify(value));
  return sortedJson(v);
}
function sortedJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(sortedJson).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + sortedJson(v[k])).join(",") + "}";
}
function correlationId(action, args2) {
  const { agent, idempotency_key, ...rest } = args2 || {};
  if (typeof idempotency_key === "string" && idempotency_key.length) return `idem:${idempotency_key}`;
  return "arg:" + sha256(action + "\n" + canonical(rest)).slice(0, 24);
}
function argsFingerprint(args2) {
  const { agent, idempotency_key, ...rest } = args2 || {};
  const kept = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== void 0 && v !== null && !(Array.isArray(v) && v.length === 0)));
  return "args:" + sha256(canonical(kept)).slice(0, 24);
}
function summarizeArgs(args2 = {}, max = 60) {
  const { agent, idempotency_key, ...rest } = args2 || {};
  return Object.entries(rest).map(([k, v]) => `${k}=${String(v).slice(0, max).replace(/\n/g, " ")}`).join(", ");
}
function redact(value, { maxString = 500, maxTotal = 2e4 } = {}) {
  const walk = (v, key) => {
    if (typeof v === "string") {
      if (key && SENSITIVE_KEY.test(key) && v.length) return `sha256:${sha256(v).slice(0, 16)}`;
      return v.length > maxString ? `${v.slice(0, 200)}\u2026[${v.length} chars]` : v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === "object") {
      const o = {};
      for (const [k, x] of Object.entries(v)) o[k] = walk(x, k);
      return o;
    }
    return v;
  };
  let out = walk(value === void 0 ? null : JSON.parse(JSON.stringify(value)), null);
  if (JSON.stringify(out).length > maxTotal) out = { _truncated: true, keys: Object.keys(out ?? {}) };
  return out;
}
var SCHEMA_VERSION, KINDS, MODES, LIFECYCLES, VERIFICATIONS, ATTRIBUTIONS, GATE_LEVELS, GATE_DECISIONS, LEVEL_TO_DECISION, nowIso, sha256, SENSITIVE_KEY;
var init_common = __esm({
  "mcp/common.js"() {
    SCHEMA_VERSION = 1;
    KINDS = ["action", "gate", "feed", "ledger", "lifecycle", "decision", "verification", "system"];
    MODES = ["simulated", "test", "live"];
    LIFECYCLES = ["planned", "attempted", "succeeded", "failed"];
    VERIFICATIONS = ["unverified", "verified", "disputed"];
    ATTRIBUTIONS = ["hook", "claimed", "system", "legacy"];
    GATE_LEVELS = ["auto", "gated", "prohibited"];
    GATE_DECISIONS = ["allow", "ask", "deny"];
    LEVEL_TO_DECISION = { auto: "allow", gated: "ask", prohibited: "deny" };
    nowIso = () => (/* @__PURE__ */ new Date()).toISOString();
    sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
    SENSITIVE_KEY = /key|secret|token|password|passwd|card|cvc|cvv|ssn|iban|authorization|bearer/i;
  }
});

// mcp/store.js
var store_exports = {};
__export(store_exports, {
  ConflictError: () => ConflictError,
  InProgressError: () => InProgressError,
  LEGACY_TOOL_MODE: () => LEGACY_TOOL_MODE,
  RECOVERED_NOTE: () => RECOVERED_NOTE,
  REPLAY_NOTE: () => REPLAY_NOTE,
  Store: () => Store,
  StoreError: () => StoreError,
  UncertainError: () => UncertainError,
  ValidationError: () => ValidationError,
  deriveLegacyEvent: () => deriveLegacyEvent,
  hashBody: () => hashBody,
  isReplayNote: () => isReplayNote,
  normalizeEvent: () => normalizeEvent,
  openStore: () => openStore,
  validateEvent: () => validateEvent
});
import { DatabaseSync } from "node:sqlite";
import fs2 from "node:fs";
import path2 from "node:path";
import crypto2 from "node:crypto";
function isReplayNote(ev) {
  return ev.kind === "system" && (ev.payload?.replay === true || ev.payload?.message === REPLAY_NOTE);
}
function normalizeEvent(input2) {
  if (!isPlainObject(input2)) throw new ValidationError("event must be an object");
  const roundTrip = (v, fallback2) => v === void 0 || v === null ? fallback2 : JSON.parse(JSON.stringify(v));
  const ev = {
    id: input2.id ?? crypto2.randomUUID(),
    ts: input2.ts ?? nowIso(),
    schema_version: SCHEMA_VERSION,
    sprint_id: input2.sprint_id ?? null,
    task_id: input2.task_id ?? null,
    kind: input2.kind,
    action: input2.action ?? null,
    mode: input2.mode ?? null,
    lifecycle: input2.lifecycle ?? null,
    verification: input2.verification ?? null,
    agent_type: input2.agent_type ?? null,
    agent_id: input2.agent_id ?? null,
    attribution: input2.attribution ?? (input2.claimed_agent ? "claimed" : "system"),
    claimed_agent: input2.claimed_agent ?? null,
    idempotency_key: input2.idempotency_key ?? null,
    correlation_id: input2.correlation_id ?? null,
    causation_id: input2.causation_id ?? null,
    artifact_hash: input2.artifact_hash ?? null,
    evidence: roundTrip(input2.evidence, []),
    payload: roundTrip(input2.payload, {})
  };
  if (ev.kind === "action" && ev.lifecycle === "succeeded" && !ev.verification) ev.verification = "unverified";
  if (ev.kind === "ledger" && !ev.verification) ev.verification = "unverified";
  return ev;
}
function validateEvent(ev) {
  const fail = (m) => {
    throw new ValidationError(m);
  };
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
    default:
      break;
  }
  if (ev.mode === "live" && ev.lifecycle === "succeeded" && ev.evidence.length === 0) fail("a succeeded live action requires provider evidence");
  if (ev.mode === "simulated" && ev.verification === "verified") fail("simulated facts can never be verified");
  return ev;
}
function hashBody(ev) {
  const body = {};
  for (const f of HASHED_FIELDS) body[f] = ev[f];
  return canonical(body);
}
function openStore(dbPath, opts = {}) {
  return new Store(dbPath, opts);
}
function parseRow(r) {
  return { ...r, evidence: JSON.parse(r.evidence), payload: JSON.parse(r.payload) };
}
function deriveLegacyEvent(e, { sprintId, ref, hash }) {
  const base = { ts: e.t ?? nowIso(), sprint_id: sprintId ?? null, attribution: "legacy", evidence: [{ type: "legacy", ref, hash }] };
  const tsMissing = e.t ? {} : { ts_missing: true };
  switch (e.kind) {
    case "feed":
      return { ...base, kind: "feed", claimed_agent: e.agent ?? null, payload: { text: e.text ?? "", ...tsMissing } };
    case "action":
      return {
        ...base,
        kind: "action",
        action: e.tool,
        mode: LEGACY_TOOL_MODE[e.tool] ?? "simulated",
        lifecycle: "succeeded",
        verification: "unverified",
        claimed_agent: e.agent ?? null,
        payload: { summary: e.summary ?? "", ...tsMissing }
      };
    case "ledger": {
      const note = e.note ?? "";
      const customer = /^[^\s@]+@[^\s@]+/.test(note) ? note.split(" \u2014 ")[0].trim() : void 0;
      return {
        ...base,
        kind: "ledger",
        mode: "simulated",
        lifecycle: "succeeded",
        verification: "unverified",
        claimed_agent: e.agent ?? null,
        payload: { type: e.type, amount: Number(e.amount) || 0, currency: "USD", note, ...customer ? { customer } : {}, ...tsMissing }
      };
    }
    case "gate":
      return {
        ...base,
        kind: "gate",
        action: e.tool,
        claimed_agent: e.agent ?? null,
        payload: { level: e.level, decision: LEVEL_TO_DECISION[e.level] ?? "ask", summary: e.summary ?? "", decision_synthesised: true, ...tsMissing }
      };
    case "hook":
      return {
        ...base,
        kind: "lifecycle",
        action: e.tool ?? null,
        agent_type: e.agent_type ?? null,
        agent_id: e.agent_id ?? null,
        attribution: e.agent_type ? "hook" : "legacy",
        claimed_agent: e.agent ?? null,
        payload: { event: e.event ?? "unknown", ...tsMissing }
      };
    default:
      return { ...base, kind: "system", payload: { legacy_kind: e.kind ?? null, ...tsMissing } };
  }
}
var StoreError, ValidationError, ConflictError, InProgressError, UncertainError, IDEMPOTENCY_TABLE, DDL, HASHED_FIELDS, EVIDENCE_TYPE, sleep, isPlainObject, isThenable, inSet, cents, REPLAY_NOTE, RECOVERED_NOTE, Store, LEGACY_TOOL_MODE;
var init_store = __esm({
  "mcp/store.js"() {
    init_common();
    StoreError = class extends Error {
      constructor(message, code, cause) {
        super(message, cause ? { cause } : void 0);
        this.code = code;
      }
    };
    ValidationError = class extends StoreError {
      constructor(m) {
        super(m, "VALIDATION");
      }
    };
    ConflictError = class extends StoreError {
      constructor(m) {
        super(m, "CONFLICT");
      }
    };
    InProgressError = class extends StoreError {
      constructor(m) {
        super(m, "IN_PROGRESS");
      }
    };
    UncertainError = class extends StoreError {
      constructor(m, cause) {
        super(m, "UNCERTAIN", cause);
      }
    };
    IDEMPOTENCY_TABLE = `CREATE TABLE IF NOT EXISTS idempotency (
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
    DDL = `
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
    HASHED_FIELDS = [
      "id",
      "ts",
      "schema_version",
      "sprint_id",
      "task_id",
      "kind",
      "action",
      "mode",
      "lifecycle",
      "verification",
      "agent_type",
      "agent_id",
      "attribution",
      "claimed_agent",
      "idempotency_key",
      "correlation_id",
      "causation_id",
      "artifact_hash",
      "evidence",
      "payload"
    ];
    EVIDENCE_TYPE = /^[a-z][a-z0-9_-]{0,31}$/i;
    sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
    isThenable = (v) => v && typeof v.then === "function";
    inSet = (set, v) => v === void 0 || v === null || set.includes(v);
    cents = (x) => Math.round(Number(x) * 100);
    REPLAY_NOTE = "replay served from the record";
    RECOVERED_NOTE = "replay reconstructed from the event log after an abandoned attempt";
    Store = class {
      constructor(dbPath, { readonly = false } = {}) {
        this.path = dbPath;
        this.anchorPath = path2.join(path2.dirname(dbPath), "chain.anchor.json");
        this.readonly = readonly;
        if (!readonly) fs2.mkdirSync(path2.dirname(dbPath), { recursive: true });
        this.db = new DatabaseSync(dbPath, { readOnly: readonly });
        this.db.exec("PRAGMA busy_timeout = 5000");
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
      close() {
        this.db.close();
      }
      // ---- tenancy: one venture (sprint) per chat ----
      // Several chats can run different ideas against the same store at once. Each chat's MCP server and hooks carry
      // that chat's session id (CLAUDE_CODE_SESSION_ID / the hook payload's session_id), and `current_sprint` is then
      // resolved through that session's own binding, never through a store-wide value another chat may have moved.
      // An unbound session reads no current sprint at all, so a new chat can never write into someone else's venture.
      // Without a session (scripts, the dashboard, older tests) the store-wide value is used, which is also kept as
      // "the most recently started sprint" for the dashboard's default view.
      useSession(sessionId) {
        this.session = sessionId ? String(sessionId) : null;
        return this;
      }
      _getMetaRaw(key) {
        const r = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
        return r ? r.value : null;
      }
      _setMetaRaw(key, value) {
        this.db.prepare("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
      }
      getMeta(key) {
        if (key === "current_sprint" && this.session) {
          const own = this._getMetaRaw(`session_sprint:${this.session}`);
          if (own) return own;
          const g = this._getMetaRaw("current_sprint");
          if (g && !this.db.prepare("SELECT 1 FROM meta WHERE key LIKE ? LIMIT 1").get(`sprint_session:${g}:%`)) return g;
          return null;
        }
        return this._getMetaRaw(key);
      }
      setMeta(key, value) {
        if (key === "current_sprint" && this.session) {
          this._setMetaRaw(`session_sprint:${this.session}`, value);
          this._setMetaRaw(`sprint_session:${value}:${this.session}`, (/* @__PURE__ */ new Date()).toISOString());
        }
        this._setMetaRaw(key, value);
      }
      sessionSprint(sessionId) {
        return sessionId ? this._getMetaRaw(`session_sprint:${sessionId}`) : null;
      }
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
        const deadline = Date.now() + 1e4;
        while (true) {
          try {
            this.db.exec("BEGIN IMMEDIATE");
          } catch (e) {
            if (/SQLITE_BUSY|locked/i.test(e.message) && Date.now() < deadline) {
              sleep(10 + Math.floor(Math.random() * 40));
              continue;
            }
            throw new StoreError(`database busy: ${e.message}`, "BUSY", e);
          }
          this._appended = false;
          try {
            const r = fn();
            this.db.exec("COMMIT");
            if (this._appended) this._writeAnchor();
            return r;
          } catch (e) {
            try {
              this.db.exec("ROLLBACK");
            } catch {
            }
            throw e;
          }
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
          ev.id,
          ev.ts,
          ev.schema_version,
          ev.sprint_id,
          ev.task_id,
          ev.kind,
          ev.action,
          ev.mode,
          ev.lifecycle,
          ev.verification,
          ev.agent_type,
          ev.agent_id,
          ev.attribution,
          ev.claimed_agent,
          ev.idempotency_key,
          ev.correlation_id,
          ev.causation_id,
          ev.artifact_hash,
          JSON.stringify(ev.evidence),
          JSON.stringify(ev.payload),
          prev,
          hash
        );
        this._appended = true;
        return { ...ev, seq: Number(info.lastInsertRowid), prev_hash: prev, hash };
      }
      // Cross-row rules that need the database: ledger ↔ causing action, verification ↔ target.
      _checkReferences(ev) {
        const fail = (m) => {
          throw new ValidationError(m);
        };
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
      append(input2) {
        const ev = validateEvent(normalizeEvent(input2));
        return this.tx(() => this._insert(ev));
      }
      appendInTx(input2) {
        return this._insert(validateEvent(normalizeEvent(input2)));
      }
      get(id) {
        const r = this.db.prepare("SELECT * FROM events WHERE id = ?").get(id);
        return r ? parseRow(r) : null;
      }
      // One page of the log, oldest first. `ORDER BY seq` with a `LIMIT` discards the NEWEST rows, which is worth
      // saying out loud (Phase 4.9 finding B-H5): the cap reads like a safety margin and behaves like a correctness
      // boundary. It is the right shape for a cursor feed (`sinceSeq` + `limit`, where the next call collects what
      // this one left) and the wrong shape for a read that must see everything. Those use eachEvent/allEvents below.
      events({ sinceSeq = 0, kind, sprintId, correlationId: correlationId2, limit = 1e4 } = {}) {
        const where = ["seq > ?"];
        const params = [sinceSeq];
        if (kind) {
          where.push("kind = ?");
          params.push(kind);
        }
        if (sprintId) {
          where.push("sprint_id = ?");
          params.push(sprintId);
        }
        if (correlationId2) {
          where.push("correlation_id = ?");
          params.push(correlationId2);
        }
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
      *eventPages({ sinceSeq = 0, kind, sprintId, correlationId: correlationId2, pageSize = 5e4 } = {}) {
        if (!Number.isInteger(pageSize) || pageSize < 1) throw new ValidationError("pageSize must be a positive integer");
        let cursor = sinceSeq;
        for (; ; ) {
          const page = this.events({ sinceSeq: cursor, kind, sprintId, correlationId: correlationId2, limit: pageSize });
          if (!page.length) return;
          yield page;
          if (page.length < pageSize) return;
          cursor = page[page.length - 1].seq;
        }
      }
      // The whole matching history, oldest first, as a stream. Use this for a single pass; use allEvents when the
      // array is read more than once.
      *eachEvent(opts = {}) {
        for (const page of this.eventPages(opts)) yield* page;
      }
      allEvents(opts = {}) {
        const out = [];
        for (const page of this.eventPages(opts)) for (const e of page) out.push(e);
        return out;
      }
      count() {
        return this.db.prepare("SELECT COUNT(*) n FROM events").get().n;
      }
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
        const where = ["kind = 'action'"];
        const params = [];
        if (sprintId) {
          where.push("sprint_id = ?");
          params.push(sprintId);
        }
        const capped = Number.isInteger(limit) && limit > 0;
        if (capped) params.push(limit);
        return this.db.prepare(`SELECT seq, correlation_id, action, lifecycle, json_extract(payload, '$.error') AS error
      FROM events WHERE ${where.join(" AND ")} ORDER BY seq${capped ? " LIMIT ?" : ""}`).all(...params);
      }
      // The sprint keys projection() would compute, in the same order (first appearance), without the fold. GROUP BY
      // uses events_sprint; the null sprint folds to the same "(none)" label the projection uses.
      sprintIds() {
        return this.db.prepare("SELECT sprint_id, MIN(seq) first_seq FROM events GROUP BY sprint_id ORDER BY first_seq").all().map((r) => r.sprint_id ?? "(none)");
      }
      // The anchor's identity, for the projection memo. verifyChain() reads the anchor file, so a memo keyed only on
      // the event head would keep reporting a chain status computed against an anchor that has since been replaced.
      _anchorStamp() {
        try {
          const st = fs2.statSync(this.anchorPath);
          return `${st.mtimeMs}:${st.size}`;
        } catch {
          return "absent";
        }
      }
      // ---- chain + anchor ------------------------------------------------------------------
      _writeAnchor() {
        try {
          const row = this.db.prepare("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1").get();
          if (!row) return;
          const tmp = `${this.anchorPath}.${process.pid}.tmp`;
          fs2.writeFileSync(tmp, JSON.stringify({ count: row.seq, head: row.hash, updated_at: nowIso() }));
          fs2.renameSync(tmp, this.anchorPath);
        } catch {
        }
      }
      readAnchor() {
        try {
          return JSON.parse(fs2.readFileSync(this.anchorPath, "utf8"));
        } catch {
          return null;
        }
      }
      verifyChain({ anchor = true, _retries = 3 } = {}) {
        const rows = this.db.prepare("SELECT * FROM events ORDER BY seq").all();
        let prev = null, expectedSeq = 1;
        for (const r of rows) {
          const ev = parseRow(r);
          const expected = sha256((prev ?? "") + "\n" + hashBody(ev));
          if (r.seq !== expectedSeq || r.prev_hash !== prev || r.hash !== expected) return { ok: false, count: rows.length, broken_at_seq: r.seq, event_id: r.id, reason: "chain" };
          prev = r.hash;
          expectedSeq++;
        }
        const result = { ok: true, count: rows.length, head: prev };
        if (anchor) {
          const a = this.readAnchor();
          if (a) {
            const at = rows.find((r) => r.seq === a.count);
            if (a.count > rows.length && _retries > 0) return this.verifyChain({ anchor, _retries: _retries - 1 });
            if (a.count > rows.length || at && at.hash !== a.head) return { ok: false, count: rows.length, reason: "anchor_mismatch", anchor: a, head: prev };
            result.anchor = { checked: true, count: a.count, matches: true };
          } else {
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
        try {
          payload = JSON.parse(rows[0].payload);
        } catch {
        }
        return {
          event_id: rows[0].id,
          seq: rows[0].seq,
          sprint_id: rows[0].sprint_id ?? null,
          result: payload?.result ?? null,
          count: rows.length
        };
      }
      idempotencyBegin(key, action, request, { staleMs = 12e4, now = nowIso() } = {}) {
        if (typeof key !== "string" || !key) throw new ValidationError("idempotency key must be a non-empty string");
        const requestHash = sha256(action + "\n" + canonical(request));
        return this.tx(() => {
          const row = this.db.prepare("SELECT * FROM idempotency WHERE key = ?").get(key);
          if (!row) {
            this.db.prepare("INSERT INTO idempotency (key, action, request_hash, status, attempts, created_at, updated_at) VALUES (?,?,?,?,1,?,?)").run(key, action, requestHash, "in_progress", now, now);
            return { claimed: true, attempt: 1 };
          }
          if (row.request_hash !== requestHash) throw new ConflictError(`idempotency key ${key} was already used with different arguments`);
          if (row.status === "succeeded") return { claimed: false, replay: JSON.parse(row.result), event_id: row.event_id, attempt: row.attempts };
          if (row.status === "uncertain") throw new UncertainError(`action with key ${key} executed but its result could not be recorded; reconcile manually before retrying`);
          if (row.status === "in_progress") {
            const age = Date.parse(now) - Date.parse(row.updated_at);
            if (age < staleMs) throw new InProgressError(`action with key ${key} is already in progress`);
            const done = this._succeededUnderKey(key);
            if (done) {
              this.db.prepare("UPDATE idempotency SET status='succeeded', result=?, event_id=?, updated_at=? WHERE key=?").run(JSON.stringify(done.result ?? null), done.event_id, now, key);
              return {
                claimed: false,
                replay: done.result ?? null,
                event_id: done.event_id,
                attempt: row.attempts,
                recovered_from_events: true,
                succeeded_events_under_key: done.count,
                abandoned_for_ms: age,
                abandoned_at: row.updated_at
              };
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
          const r = this.db.prepare("UPDATE idempotency SET status=?, result=?, event_id=?, updated_at=? WHERE key=? AND status='in_progress' AND attempts=?").run(status, JSON.stringify(result ?? null), eventId ?? null, nowIso(), key, attempt);
          return r.changes === 1;
        });
      }
      idempotencyGet(key) {
        return this.db.prepare("SELECT * FROM idempotency WHERE key = ?").get(key) ?? null;
      }
      // runAction protocol (sync). execute() must be synchronous and return
      // { result, evidence?, artifact_hash?, ledger? }. Use runActionAsync for async executes.
      runAction(opts) {
        const ctx = this._start(opts);
        if (ctx.replay) return ctx.replay;
        let out;
        try {
          out = opts.execute();
        } catch (err) {
          this._fail(ctx, err);
          throw err;
        }
        if (isThenable(out)) return this._uncertain(ctx, null, new StoreError("execute returned a promise; use runActionAsync", "ASYNC_EXECUTE"));
        return this._succeed(ctx, out);
      }
      async runActionAsync(opts) {
        const ctx = this._start(opts);
        if (ctx.replay) return ctx.replay;
        let out;
        try {
          out = await opts.execute();
        } catch (err) {
          this._fail(ctx, err);
          throw err;
        }
        return this._succeed(ctx, out);
      }
      _start({ key = null, action, request, mode, sprintId = null, taskId = null, claimedAgent = null, staleMs, correlation = null }) {
        if (!MODES.includes(mode)) throw new ValidationError(`invalid mode ${mode}`);
        if (key !== null && (typeof key !== "string" || !key)) throw new ValidationError("idempotency key must be null or a non-empty string");
        const corr = key ? `idem:${key}` : correlation;
        const begun = key ? this.idempotencyBegin(key, action, request, { staleMs }) : { claimed: true, attempt: 1 };
        if (!begun.claimed) {
          this._note(
            begun.recovered_from_events ? RECOVERED_NOTE : REPLAY_NOTE,
            {
              replay: true,
              action,
              idempotency_key: key,
              correlation_id: corr,
              replay_of: begun.event_id,
              sprint_id: sprintId,
              claimed_agent: claimedAgent,
              ...begun.recovered_from_events ? {
                recovered_from_events: true,
                abandoned_at: begun.abandoned_at,
                abandoned_for_ms: begun.abandoned_for_ms,
                succeeded_events_under_key: begun.succeeded_events_under_key,
                attempt: begun.attempt
              } : {}
            }
          );
          return { replay: {
            replayed: true,
            result: begun.replay,
            event_id: begun.event_id,
            ...begun.recovered_from_events ? { recovered_from_events: true } : {}
          } };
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
            const ev = this.appendInTx({
              kind: "action",
              lifecycle: "succeeded",
              ...ctx.base,
              causation_id: ctx.attemptedId,
              artifact_hash: out.artifact_hash ?? null,
              evidence: out.evidence ?? [],
              payload: { result: out.result ?? null, ...out.request_echo ? { request_echo: out.request_echo } : {} }
            });
            if (out.ledger) {
              this.appendInTx({
                kind: "ledger",
                mode: ctx.base.mode,
                lifecycle: "succeeded",
                sprint_id: ctx.base.sprint_id,
                task_id: ctx.base.task_id,
                claimed_agent: ctx.base.claimed_agent,
                correlation_id: ctx.base.correlation_id,
                causation_id: ev.id,
                evidence: out.evidence ?? [],
                payload: { currency: "USD", ...out.ledger }
              });
            }
            return ev;
          });
        } catch (e) {
          return this._uncertain(ctx, out, e);
        }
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
        } catch (e) {
          this._note("could not record failure", { key: ctx.key, error: e.message });
        }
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
        try {
          this.append({ kind: "system", correlation_id, sprint_id, claimed_agent, payload: { message, ...rest } });
        } catch {
        }
      }
      // ---- legacy import -------------------------------------------------------------------
      importLegacy(file, { sprintId, deriveEvent = deriveLegacyEvent, fromLine = 1 } = {}) {
        const abs = path2.resolve(file);
        const lines = fs2.readFileSync(abs, "utf8").split("\n");
        const base = path2.basename(abs);
        const stats = { imported: 0, skipped: 0, derived: 0, undecodable: 0, drifted: 0 };
        for (let i = 0; i < lines.length; i++) {
          const raw = lines[i];
          if (!raw.trim() || i + 1 < fromLine) continue;
          const lineNo = i + 1;
          const hash = sha256(raw);
          const done = this.tx(() => {
            const exists = this.db.prepare("SELECT sha256 FROM legacy_events WHERE source_file=? AND line_no=?").get(abs, lineNo);
            if (exists) return exists.sha256 === hash ? "skipped" : "drifted";
            let parsed = null;
            try {
              parsed = JSON.parse(raw);
            } catch {
              parsed = null;
            }
            let derivedId = null, status = "raw";
            if (parsed) {
              try {
                const spec = deriveEvent(parsed, { sprintId, ref: `${base}#${lineNo}`, hash });
                if (spec) {
                  derivedId = this.appendInTx(spec).id;
                  status = "derived";
                }
              } catch (e) {
                if (!(e instanceof ValidationError)) throw e;
                this.appendInTx({
                  kind: "system",
                  sprint_id: sprintId ?? null,
                  attribution: "legacy",
                  evidence: [{ type: "legacy", ref: `${base}#${lineNo}`, hash }],
                  payload: { message: "legacy line could not be derived", error: e.message }
                });
                status = "undecodable";
              }
            } else status = "undecodable";
            this.db.prepare("INSERT INTO legacy_events (source_file, line_no, raw, sha256, derived_event_id, imported_at) VALUES (?,?,?,?,?,?)").run(abs, lineNo, raw, hash, derivedId, nowIso());
            return status;
          });
          if (done === "skipped") stats.skipped++;
          else if (done === "drifted") {
            stats.skipped++;
            stats.drifted++;
          } else {
            stats.imported++;
            if (done === "derived") stats.derived++;
            if (done === "undecodable") stats.undecodable++;
          }
        }
        return stats;
      }
      legacyCount() {
        return this.db.prepare("SELECT COUNT(*) n FROM legacy_events").get().n;
      }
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
        this._projCache ??= /* @__PURE__ */ new Map();
        const k = sprintId ?? "", c = this._projCache.get(k);
        if (c && c.key.events === head.events && c.key.last_seq === head.last_seq && c.key.anchor === anchor) return c.p;
        const p = this._buildProjection(sprintId);
        if (this._projCache.size > 16) this._projCache.clear();
        this._projCache.set(k, { key: { ...head, anchor }, p });
        return p;
      }
      _buildProjection(sprintId = null) {
        const whole = this.allEvents();
        const all = sprintId ? whole.filter((e) => e.sprint_id === sprintId) : whole;
        const latestVerification = /* @__PURE__ */ new Map();
        for (const ev of all) if (ev.kind === "verification") latestVerification.set(ev.causation_id, ev.verification);
        const money = () => Object.fromEntries(MODES.map((m) => [m, Object.fromEntries(VERIFICATIONS.map((v) => [v, 0]))]));
        const revenueC = money(), spendC = money();
        const customers = { simulated: /* @__PURE__ */ new Set(), test: /* @__PURE__ */ new Set(), live: /* @__PURE__ */ new Set() };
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
        const actions = {
          planned: 0,
          attempted: 0,
          succeeded: 0,
          failed: 0,
          analysis: { planned: 0, attempted: 0, succeeded: 0, failed: 0 },
          analysis_note: "The four top-level counters count business actions only. `analysis` counts the judgment layer's own calls (record_research, record_evaluation, record_critique, record_decision, verify_content, grounding_check) \u2014 recorded events with no external effect, no revenue and no spend. Add the two for every action row: a refused research call is a real failure, it is just not a failed business execution."
        };
        const gates2 = { auto: 0, gated: 0, prohibited: 0, guard: 0, approved: 0, denied: 0, pending: 0 };
        const gateState = /* @__PURE__ */ new Map();
        const pendingByCorr = /* @__PURE__ */ new Map();
        const pendingList = [];
        for (const ev of all) {
          const isReplay = isReplayNote(ev) && !!ev.correlation_id;
          if (ev.kind === "action" || isReplay) {
            const ANALYSIS_ACTIONS = /* @__PURE__ */ new Set(["record_research", "record_evaluation", "record_critique", "record_decision", "verify_content", "grounding_check"]);
            if (!isReplay) (ANALYSIS_ACTIONS.has(ev.action) ? actions.analysis : actions)[ev.lifecycle]++;
            if ((ev.lifecycle === "attempted" || isReplay) && ev.correlation_id) {
              const list = pendingByCorr.get(ev.correlation_id);
              if (list?.length) {
                const g = list.shift();
                gateState.set(g.id, "approved");
              }
            }
            continue;
          }
          if (ev.kind !== "gate") continue;
          const p = ev.payload;
          if (p.resolves) {
            if (gateState.get(p.resolves) === "pending") {
              gateState.set(p.resolves, p.resolution === "approved" ? "approved" : "denied");
              const g = all.find((e) => e.id === p.resolves);
              const list = pendingByCorr.get(g?.correlation_id);
              if (list) {
                const i = list.findIndex((x) => x.id === p.resolves);
                if (i >= 0) list.splice(i, 1);
              }
            }
            continue;
          }
          if (p.guard) {
            gates2.guard++;
            continue;
          }
          gates2[p.level]++;
          if (p.level === "gated" && p.decision === "ask") {
            gateState.set(ev.id, "pending");
            if (ev.correlation_id) {
              if (!pendingByCorr.has(ev.correlation_id)) pendingByCorr.set(ev.correlation_id, []);
              pendingByCorr.get(ev.correlation_id).push(ev);
            }
            pendingList.push(ev);
          }
        }
        const pending_gates = [];
        for (const g of pendingList) {
          const st = gateState.get(g.id);
          if (st === "approved") gates2.approved++;
          else if (st === "denied") gates2.denied++;
          else {
            gates2.pending++;
            pending_gates.push({ event_id: g.id, seq: g.seq, action: g.action, agent_type: g.agent_type, claimed_agent: g.claimed_agent, correlation_id: g.correlation_id, sprint_id: g.sprint_id ?? null, summary: g.payload.summary ?? null, ts: g.ts });
          }
        }
        const research = { findings: 0, supported: 0, contradicted: 0, unsupported: 0, unknown: 0, time_sensitive_unverified: 0, sources: 0 };
        for (const ev of all) {
          if (ev.kind !== "action" || ev.action !== "record_research" || ev.lifecycle !== "succeeded") continue;
          const r = ev.payload.request_echo ?? {};
          research.findings++;
          if (r.status in research) research[r.status]++;
          if (r.temporal === "unverified_time_sensitive") research.time_sensitive_unverified++;
          research.sources += ev.evidence.filter((x) => x.type === "source").length;
        }
        const sprints = {};
        for (const ev of whole) {
          const s = ev.sprint_id ?? "(none)";
          sprints[s] ??= { first_ts: ev.ts, last_ts: ev.ts, events: 0 };
          sprints[s].last_ts = ev.ts;
          sprints[s].events++;
        }
        return {
          schema_version: SCHEMA_VERSION,
          sprint_id: sprintId,
          events: all.length,
          last_seq: all.length ? all[all.length - 1].seq : 0,
          revenue: toDollars(revenueC),
          spend: toDollars(spendC),
          customers: Object.fromEntries(Object.entries(customers).map(([m, s]) => [m, s.size])),
          actions,
          gates: gates2,
          pending_gates,
          research,
          feed: all.filter((e) => e.kind === "feed").length,
          sprints,
          chain: this.verifyChain(),
          explain
        };
      }
      // B-H5 named this the worst instance of the cap, and it is: a backup that silently stops including new
      // history still looks complete. It pages now, and writes each page as it goes, so neither the row count nor
      // the size of the file is bounded by how much of the log fits in one array.
      // pageSize is settable only so the paging itself is testable without writing fifty thousand events; no
      // caller passes it.
      exportJsonl(outPath, { pageSize } = {}) {
        const fd = fs2.openSync(outPath, "w");
        let n = 0;
        try {
          for (const page of this.eventPages(pageSize ? { pageSize } : {})) {
            fs2.writeSync(fd, page.map((r) => JSON.stringify(r)).join("\n") + "\n");
            n += page.length;
          }
        } finally {
          fs2.closeSync(fd);
        }
        return n;
      }
    };
    LEGACY_TOOL_MODE = {
      check_domain: "live",
      draft_email: "test",
      deploy_site: "test",
      create_stripe_product: "simulated",
      send_email: "simulated",
      charge_customer: "simulated",
      record_spend: "simulated"
    };
  }
});

// .claude/hooks/gate.js
import fs5 from "node:fs";

// .claude/hooks/_shared.js
import fs3 from "node:fs";
import os from "node:os";
import path3 from "node:path";

// mcp/paths.js
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
var CODE_ROOT = process.env.GENESIS_CODE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
var PLUGIN = fs.existsSync(path.join(CODE_ROOT, ".claude-plugin", "plugin.json"));
var PROJECT_DIR = process.env.GENESIS_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || (PLUGIN ? process.cwd() : CODE_ROOT);
var STATE = process.env.GENESIS_STATE_DIR || path.join(PROJECT_DIR, ".genesis");
var COMPANY = process.env.GENESIS_COMPANY_DIR || path.join(PROJECT_DIR, "company");
var STORE_FILE = path.join(STATE, "genesis.db");
var GATES_FILE = process.env.GENESIS_GATES_FILE || path.join(CODE_ROOT, "gates.json");
var ENV_FILE = path.join(PROJECT_DIR, ".env");
var AGENTS_DIR = PLUGIN ? path.join(CODE_ROOT, "agents") : path.join(CODE_ROOT, ".claude", "agents");
var METHODS_DIR = PLUGIN ? path.join(CODE_ROOT, "methods") : path.join(CODE_ROOT, "docs", "methods");
var ACTIVATED_DIR = path.join(PROJECT_DIR, ".claude", "agents", "genesis-active");
var PLUGIN_TOOL_PREFIX = /^mcp__plugin_genesis_genesis-actions__/;
var plainTool = (name) => typeof name === "string" ? name.replace(PLUGIN_TOOL_PREFIX, "mcp__genesis-actions__") : name;
var plainAgent = (name) => typeof name === "string" && name.startsWith("genesis:") ? name.slice("genesis:".length) : name;

// .claude/hooks/_shared.js
var MCP_PREFIX = "mcp__genesis-actions__";
var INPUT = null;
function readInput() {
  try {
    INPUT = JSON.parse(fs3.readFileSync(0, "utf8"));
  } catch {
    INPUT = {};
  }
  if (INPUT && typeof INPUT === "object") {
    if (INPUT.tool_name) INPUT.tool_name = plainTool(INPUT.tool_name);
    if (INPUT.agent_type) INPUT.agent_type = plainAgent(INPUT.agent_type);
    if (INPUT.tool_input && typeof INPUT.tool_input.subagent_type === "string") INPUT.tool_input.subagent_type = plainAgent(INPUT.tool_input.subagent_type);
  }
  return INPUT;
}
function fallback(record2) {
  const line = JSON.stringify({ t: (/* @__PURE__ */ new Date()).toISOString(), ...record2 }) + "\n";
  for (const p of [path3.join(STATE, "hook-fallback.jsonl"), path3.join(os.tmpdir(), "genisis-hook-fallback.jsonl")]) {
    try {
      fs3.mkdirSync(path3.dirname(p), { recursive: true });
      fs3.appendFileSync(p, line);
      return p;
    } catch {
    }
  }
  return null;
}
async function withStore(fn) {
  let mod, store;
  try {
    mod = await Promise.resolve().then(() => (init_store(), store_exports));
    store = mod.openStore(STORE_FILE);
    store.useSession?.(INPUT?.session_id ?? process.env.GENESIS_SESSION_ID ?? null);
  } catch (e) {
    return { ok: false, error: `store unavailable: ${e.message}` };
  }
  try {
    return { ok: true, value: fn(store, mod) };
  } catch (e) {
    return { ok: false, error: `store write failed: ${e.message}` };
  } finally {
    try {
      store.close();
    } catch {
    }
  }
}
function attribution(input2) {
  return { agent_type: input2.agent_type ?? null, agent_id: input2.agent_id ?? null, attribution: input2.agent_type ? "hook" : "system" };
}
function decide(decision2, reason, extra = {}) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision2, permissionDecisionReason: reason, ...extra } }));
}

// .claude/hooks/gate.js
init_common();

// mcp/recruitment.js
init_common();
import fs4 from "node:fs";
import path5 from "node:path";

// mcp/registry.js
init_common();
import path4 from "node:path";
var FIXTURE = process.env.GENESIS_REGISTRY_ROOT || null;
var REG_ROOT = FIXTURE || CODE_ROOT;
var DEFAULT_DIRS = {
  active: FIXTURE ? path4.join(FIXTURE, ".claude", "agents") : AGENTS_DIR,
  // spawnable by Claude Code
  // Server-written activation directory (ADR-006). The runtime loads it like any nested agent dir; the registry
  // accepts a file here only when it is byte-identical to the staged definition plus one injected maxTurns line.
  // It is always in the user's project, so Claude Code can spawn what it holds.
  activated: FIXTURE ? path4.join(FIXTURE, ".claude", "agents", "genesis-active") : ACTIVATED_DIR,
  staged: path4.join(REG_ROOT, "registry", "specialists"),
  // approved definitions, not spawnable until activated
  skills: path4.join(REG_ROOT, "registry", "skills"),
  capabilities: path4.join(REG_ROOT, "registry", "capabilities.json")
};
var ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
var PERMISSION_KEYS = new Set([
  "permissions",
  "allowed_agents",
  "hooks",
  "gates",
  "settings",
  "allow",
  "deny",
  "approve",
  "enabledmcpjsonservers",
  "permissionmode",
  "allowedtools",
  "mcpservers",
  "mcp_servers",
  "memory",
  "skills",
  "isolation",
  "maxturns",
  "max_turns_override",
  "env",
  "command",
  "args"
].map((k) => k.toLowerCase()));
var SKILL_FORBIDDEN_KEYS = /* @__PURE__ */ new Set([...PERMISSION_KEYS, "tools", "disallowedtools", "model"]);

// mcp/recruitment.js
var TRANSITIONS = Object.freeze({
  REQUESTED: ["APPROVED", "DENIED", "DEFERRED", "NO_SUITABLE_SPECIALIST", "CANCELLED"],
  DEFERRED: ["APPROVED", "DENIED", "NO_SUITABLE_SPECIALIST", "CANCELLED"],
  APPROVED: ["STARTING", "FAILED", "CANCELLED"],
  // APPROVED: a launch the runtime refused before any runtime started returns the admission instead of
  // spending it (Phase 4.9 finding B-H4, scoped in failLaunch). Never from a bound runtime id.
  STARTING: ["ACTIVE", "FAILED", "CANCELLED", "APPROVED"],
  ACTIVE: ["COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED"],
  COMPLETED: ["RETIRED", "FAILED", "ACTIVE"],
  // ACTIVE: resumed by an admitted transport claim (ADR-008); never by a fresh launch
  DENIED: ["RETIRED"],
  NO_SUITABLE_SPECIALIST: ["RETIRED"],
  FAILED: ["RETIRED"],
  TIMED_OUT: ["RETIRED"],
  CANCELLED: ["RETIRED"],
  RETIRED: []
});
var DEFAULT_POLICY = Object.freeze({
  launchers: ["atlas"],
  max_concurrent: 2,
  max_per_sprint: 5,
  default_timeout_minutes: 20,
  starting_grace_seconds: 120,
  max_turns_cap: 40,
  max_budget_usd: 5,
  min_output_chars: 200,
  max_output_store_chars: 2e4,
  max_requests_per_sprint: 20,
  // B-H4: how many times a launch may be refused before the runtime starts and still have its admission
  // returned. A returned admission is relaunchable, so an unbounded count is a loop with no new information
  // in it; 3 covers the one legitimate next-turn retry with margin.
  max_launch_refusals: 3
});
var activatedPath = (dirs, roleId) => path5.join(dirs.activated, `${roleId}.md`);
var stagedPath = (dirs, roleId) => path5.join(dirs.staged, `${roleId}.md`);
var dirsOf = (dirs) => {
  const d = { ...DEFAULT_DIRS, ...dirs ?? {} };
  if (!dirs?.activated) d.activated = path5.join(d.active, "genesis-active");
  return d;
};
function classifyAgentName(name, dirs) {
  const d = dirsOf(dirs);
  name = plainAgent(name);
  if (!ID_RE.test(String(name ?? ""))) return "other";
  if (fs4.existsSync(stagedPath(d, name)) || fs4.existsSync(activatedPath(d, name))) return "specialist";
  if (fs4.existsSync(path5.join(d.active, `${name}.md`))) return "role";
  return "other";
}

// .claude/hooks/gate.js
var input = readInput();
var tool = String(input.tool_name || "").replace(MCP_PREFIX, "");
var args = input.tool_input ?? {};
var gates = null;
var policyError = null;
try {
  gates = JSON.parse(fs5.readFileSync(GATES_FILE, "utf8"));
} catch (e) {
  policyError = e.message;
}
var level = gates ? gates[tool] ?? "gated" : "gated";
var decision = policyError ? level === "prohibited" ? "deny" : "ask" : LEVEL_TO_DECISION[level] ?? "ask";
var allowedAgents = gates?.allowed_agents?.[tool];
var forged = input.agent_type === "atlas";
var caller = forged ? "forged:atlas" : input.agent_type ?? "atlas";
var agentDenied = null;
var permitted = (list, who) => list.includes(who) || list.includes("@specialists") && who !== "atlas" && !forged && classifyAgentName(who) === "specialist";
if (Array.isArray(allowedAgents) && !permitted(allowedAgents, caller)) {
  decision = "deny";
  agentDenied = `only ${allowedAgents.join("|")} may call ${tool} (caller: ${forged ? "subagent claiming atlas" : input.agent_type ?? "atlas/main session"})`;
}
var DECISION_BLOCKED = ["deploy_site", "publish_site", "send_email", "charge_customer", "send_email_batch", "record_payment"];
var VALIDATE_CHEAPLY_BLOCKED = ["deploy_site", "publish_site", "charge_customer"];
var rejectBlock = null;
if (DECISION_BLOCKED.includes(tool) && decision !== "deny") {
  const decisionCheck = await withStore((store) => {
    const sid = store.getMeta("current_sprint");
    if (!sid) return { block: null };
    const decisions = store.events({ sprintId: sid, limit: 1e5 }).filter((e) => e.action === "record_decision" && e.lifecycle === "succeeded");
    if (!decisions.length) {
      return { block: "NO_DECISION", sprint: sid, eventId: null };
    }
    const latest = decisions[decisions.length - 1];
    if (!latest || typeof latest.payload !== "object" || latest.payload === null) {
      return { block: "MALFORMED_DECISION", sprint: sid, eventId: latest?.id ?? null };
    }
    const outcome = latest.payload?.result?.outcome ?? latest.payload?.request_echo?.outcome;
    if (outcome === "REJECT") return { block: "REJECT", sprint: sid, eventId: latest.id };
    const build = store.getMeta(`sprint_op:${sid}`) === "build";
    if (build && (outcome === "PROCEED" || outcome === "VALIDATE CHEAPLY" || outcome === "PIVOT")) return { block: null };
    if (outcome === "PIVOT") return { block: "PIVOT", sprint: sid, eventId: latest.id };
    if (outcome === "VALIDATE CHEAPLY" && VALIDATE_CHEAPLY_BLOCKED.includes(tool)) return { block: "VALIDATE CHEAPLY", sprint: sid, eventId: latest.id };
    if (outcome !== "PROCEED" && outcome !== "VALIDATE CHEAPLY") return { block: `UNKNOWN_OUTCOME:${outcome}`, sprint: sid, eventId: latest.id };
    return { block: null };
  });
  if (decisionCheck.ok && decisionCheck.value?.block) {
    const { block, sprint: sid, eventId } = decisionCheck.value;
    if (block === "NO_DECISION") {
      rejectBlock = `sprint ${sid} has no recorded decision \u2014 record_decision must be called before ${tool}; a missing decision is not permission to proceed`;
    } else if (block === "MALFORMED_DECISION") {
      rejectBlock = `sprint ${sid} decision record is malformed (event ${eventId}) \u2014 cannot confirm outcome; ${tool} blocked`;
    } else if (block === "REJECT") {
      rejectBlock = `sprint ${sid} has a REJECT decision (event ${eventId}) \u2014 ${tool} is blocked; in build mode, start a reshaped venture (begin_sprint with a new name) instead of continuing this one`;
    } else if (block === "PIVOT") {
      rejectBlock = `sprint ${sid} has a PIVOT decision (event ${eventId}) \u2014 ${tool} is blocked until the revised plan is evaluated and authorized`;
    } else if (block === "VALIDATE CHEAPLY") {
      rejectBlock = `sprint ${sid} outcome is VALIDATE CHEAPLY (event ${eventId}) \u2014 ${tool} is blocked; only approved validation experiments are permitted; charge_customer and deploy_site require a PROCEED decision`;
    } else if (block?.startsWith("UNKNOWN_OUTCOME:")) {
      rejectBlock = `sprint ${sid} decision has an unrecognized outcome "${block.slice(16)}" (event ${eventId}) \u2014 ${tool} is blocked; only PROCEED or VALIDATE CHEAPLY allow business actions`;
    }
    decision = "deny";
  } else if (!decisionCheck.ok && decision === "allow") {
    decision = "ask";
    rejectBlock = `could not confirm decision status (${decisionCheck.error}); asking founder`;
  }
}
var summary = summarizeArgs(args);
var reasons = {
  allow: `Genesis: ${tool} is an auto action.`,
  ask: policyError ? `Genesis gate \u2014 policy file unavailable (${policyError}); treating "${tool}" as founder-gated (${summary}).` : `Genesis gate \u2014 "${tool}" is founder-gated (${summary}). Approve to proceed.`,
  deny: rejectBlock ? `Genesis policy: ${rejectBlock}.` : agentDenied ? `Genesis policy: ${agentDenied}.` : `Genesis policy: ${tool} is prohibited in this version (it would spend real money).`
};
var record = {
  kind: "gate",
  action: tool,
  ...attribution(input),
  claimed_agent: args.agent ?? null,
  idempotency_key: args.idempotency_key ?? null,
  correlation_id: correlationId(tool, args),
  payload: {
    level,
    decision,
    summary,
    args_hash: argsFingerprint(args),
    session_id: input.session_id ?? null,
    permission_mode: input.permission_mode ?? null,
    policy_error: policyError,
    agent_restriction: agentDenied
  }
};
var res = await withStore((store) => {
  record.sprint_id = store.getMeta("current_sprint");
  return store.append(record).id;
});
var suffix = "";
if (!res.ok) {
  const p = fallback({ hook: "gate", error: res.error, record });
  suffix = ` [decision unrecorded: ${res.error}${p ? `; fallback ${p}` : ""}]`;
}
var finalDecision = !res.ok && decision === "allow" ? "ask" : decision;
decide(finalDecision, (finalDecision === decision ? reasons[decision] : `Genesis gate \u2014 "${tool}" is normally auto, but its record could not be written; asking instead.`) + suffix);
