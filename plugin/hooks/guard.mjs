import { createRequire as __genesisRequire } from "node:module"; const require = __genesisRequire(import.meta.url);
var __defProp = Object.defineProperty;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
};
var __export = (target2, all) => {
  for (var name in all)
    __defProp(target2, name, { get: all[name], enumerable: true });
};

// mcp/paths.js
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
var CODE_ROOT, PLUGIN, PROJECT_DIR, STATE, COMPANY, STORE_FILE, GATES_FILE, ENV_FILE, AGENTS_DIR, METHODS_DIR, ACTIVATED_DIR, PLUGIN_TOOL_PREFIX, plainTool, plainAgent;
var init_paths = __esm({
  "mcp/paths.js"() {
    CODE_ROOT = process.env.GENESIS_CODE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    PLUGIN = fs.existsSync(path.join(CODE_ROOT, ".claude-plugin", "plugin.json"));
    PROJECT_DIR = process.env.GENESIS_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || (PLUGIN ? process.cwd() : CODE_ROOT);
    STATE = process.env.GENESIS_STATE_DIR || path.join(PROJECT_DIR, ".genesis");
    COMPANY = process.env.GENESIS_COMPANY_DIR || path.join(PROJECT_DIR, "company");
    STORE_FILE = path.join(STATE, "genesis.db");
    GATES_FILE = process.env.GENESIS_GATES_FILE || path.join(CODE_ROOT, "gates.json");
    ENV_FILE = path.join(PROJECT_DIR, ".env");
    AGENTS_DIR = PLUGIN ? path.join(CODE_ROOT, "agents") : path.join(CODE_ROOT, ".claude", "agents");
    METHODS_DIR = PLUGIN ? path.join(CODE_ROOT, "methods") : path.join(CODE_ROOT, "docs", "methods");
    ACTIVATED_DIR = path.join(PROJECT_DIR, ".claude", "agents", "genesis-active");
    PLUGIN_TOOL_PREFIX = /^mcp__plugin_genesis_genesis-actions__/;
    plainTool = (name) => typeof name === "string" ? name.replace(PLUGIN_TOOL_PREFIX, "mcp__genesis-actions__") : name;
    plainAgent = (name) => typeof name === "string" && name.startsWith("genesis:") ? name.slice("genesis:".length) : name;
  }
});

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
var SCHEMA_VERSION, KINDS, MODES, LIFECYCLES, VERIFICATIONS, ATTRIBUTIONS, GATE_LEVELS, GATE_DECISIONS, LEVEL_TO_DECISION, BUSINESS_AGENTS, nowIso, sha256, SENSITIVE_KEY;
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
    BUSINESS_AGENTS = ["strategy", "product", "growth", "finance", "ops", "research"];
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
        const row2 = this.db.prepare("SELECT hash FROM events ORDER BY seq DESC LIMIT 1").get();
        return row2 ? row2.hash : null;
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
          const target2 = this.get(ev.causation_id);
          if (!target2) fail(`verification target ${ev.causation_id} does not exist`);
          if (!["action", "ledger"].includes(target2.kind)) fail("verification can only target action or ledger events");
          if (target2.lifecycle !== "succeeded") fail("verification can only target succeeded facts");
          if (ev.verification === "verified") {
            if (target2.mode === "simulated") fail("simulated facts can never be verified");
            if (target2.kind === "ledger" && target2.causation_id) {
              const cause = this.get(target2.causation_id);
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
      events({ sinceSeq = 0, kind, sprintId, correlationId, limit = 1e4 } = {}) {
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
        if (correlationId) {
          where.push("correlation_id = ?");
          params.push(correlationId);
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
      *eventPages({ sinceSeq = 0, kind, sprintId, correlationId, pageSize = 5e4 } = {}) {
        if (!Number.isInteger(pageSize) || pageSize < 1) throw new ValidationError("pageSize must be a positive integer");
        let cursor = sinceSeq;
        for (; ; ) {
          const page = this.events({ sinceSeq: cursor, kind, sprintId, correlationId, limit: pageSize });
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
          const row2 = this.db.prepare("SELECT seq, hash FROM events ORDER BY seq DESC LIMIT 1").get();
          if (!row2) return;
          const tmp = `${this.anchorPath}.${process.pid}.tmp`;
          fs2.writeFileSync(tmp, JSON.stringify({ count: row2.seq, head: row2.hash, updated_at: nowIso() }));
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
          const row2 = this.db.prepare("SELECT * FROM idempotency WHERE key = ?").get(key);
          if (!row2) {
            this.db.prepare("INSERT INTO idempotency (key, action, request_hash, status, attempts, created_at, updated_at) VALUES (?,?,?,?,1,?,?)").run(key, action, requestHash, "in_progress", now, now);
            return { claimed: true, attempt: 1 };
          }
          if (row2.request_hash !== requestHash) throw new ConflictError(`idempotency key ${key} was already used with different arguments`);
          if (row2.status === "succeeded") return { claimed: false, replay: JSON.parse(row2.result), event_id: row2.event_id, attempt: row2.attempts };
          if (row2.status === "uncertain") throw new UncertainError(`action with key ${key} executed but its result could not be recorded; reconcile manually before retrying`);
          if (row2.status === "in_progress") {
            const age = Date.parse(now) - Date.parse(row2.updated_at);
            if (age < staleMs) throw new InProgressError(`action with key ${key} is already in progress`);
            const done = this._succeededUnderKey(key);
            if (done) {
              this.db.prepare("UPDATE idempotency SET status='succeeded', result=?, event_id=?, updated_at=? WHERE key=?").run(JSON.stringify(done.result ?? null), done.event_id, now, key);
              return {
                claimed: false,
                replay: done.result ?? null,
                event_id: done.event_id,
                attempt: row2.attempts,
                recovered_from_events: true,
                succeeded_events_under_key: done.count,
                abandoned_for_ms: age,
                abandoned_at: row2.updated_at
              };
            }
          }
          const attempts = row2.attempts + 1;
          this.db.prepare("UPDATE idempotency SET status='in_progress', attempts=?, updated_at=? WHERE key=?").run(attempts, now, key);
          return { claimed: true, attempt: attempts, recovered: row2.status === "in_progress" };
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
        } catch (err2) {
          this._fail(ctx, err2);
          throw err2;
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
        } catch (err2) {
          this._fail(ctx, err2);
          throw err2;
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
      _fail(ctx, err2) {
        let failedId = null;
        try {
          failedId = this.append({ kind: "action", lifecycle: "failed", ...ctx.base, causation_id: ctx.attemptedId, payload: { error: String(err2?.message ?? err2) } }).id;
        } catch (e) {
          this._note("could not record failure", { key: ctx.key, error: e.message });
        }
        if (ctx.key) this.idempotencyFinish(ctx.key, ctx.attempt, "failed", { error: String(err2?.message ?? err2) }, failedId);
      }
      // The effect happened (or may have) but the record could not be written: never retry silently.
      _uncertain(ctx, out, err2) {
        this._note("recording failed after execution; key marked uncertain", { key: ctx.key, attempt: ctx.attempt, action: ctx.base.action, error: err2.message, result: out ? redact(out) : null });
        if (ctx.key) this.idempotencyFinish(ctx.key, ctx.attempt, "uncertain", { error: err2.message, out: out ? redact(out) : null }, null);
        throw new UncertainError(`UNCERTAIN: ${ctx.base.action} executed but could not be recorded (${err2.message}); reconcile manually`, err2);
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
        const gates = { auto: 0, gated: 0, prohibited: 0, guard: 0, approved: 0, denied: 0, pending: 0 };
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
            gates.guard++;
            continue;
          }
          gates[p.level]++;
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
          if (st === "approved") gates.approved++;
          else if (st === "denied") gates.denied++;
          else {
            gates.pending++;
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
          gates,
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

// mcp/registry.js
import fs4 from "node:fs";
import path4 from "node:path";
function parseFrontmatter(src) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(src);
  if (!m) throw new Error("missing frontmatter block");
  const lines = m[1].split(/\r?\n/);
  const root = {};
  const stack = [{ indent: -1, value: root, key: null }];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    if (/^[ ]*\t/.test(raw)) throw new Error(`line ${i + 1}: tab indentation is not allowed`);
    const indent = raw.match(/^ */)[0].length;
    const body = raw.trim();
    while (stack.length > 1 && indent <= stack.at(-1).indent) stack.pop();
    const parent = stack.at(-1).value;
    if (body.startsWith("- ")) {
      if (!Array.isArray(parent)) throw new Error(`line ${i + 1}: list item outside a list`);
      parent.push(scalar(body.slice(2)));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(body);
    if (!kv) throw new Error(`line ${i + 1}: cannot parse "${body}"`);
    if (Array.isArray(parent)) throw new Error(`line ${i + 1}: mapping inside a list is not supported`);
    const [, key, rest] = kv;
    if (Object.prototype.hasOwnProperty.call(parent, key)) throw new Error(`line ${i + 1}: duplicate key "${key}"`);
    if (rest === void 0 || rest === "") {
      const next = lines.slice(i + 1).find((l) => l.trim() && !/^\s*#/.test(l));
      const container = next && /^\s*- /.test(next) ? [] : {};
      parent[key] = container;
      stack.push({ indent, value: container, key });
    } else if (rest === "[]") parent[key] = [];
    else if (/^\[.*\]$/.test(rest)) parent[key] = rest.slice(1, -1).split(",").map((s) => scalar(s.trim())).filter((s) => s !== "");
    else {
      if (!/^(["']).*\1$/.test(rest.trim()) && /:\s/.test(rest)) throw new Error(`line ${i + 1}: unquoted value of "${key}" contains ": " \u2014 quote it (strict YAML parsers reject this and the runtime drops the agent)`);
      parent[key] = scalar(rest);
    }
  }
  return { data: root, body: m[2] };
}
function scalar(s) {
  const t = s.trim();
  if (/^"(.*)"$/.test(t)) return t.slice(1, -1);
  if (/^'(.*)'$/.test(t)) return t.slice(1, -1);
  if (t === "true") return true;
  if (t === "false") return false;
  return t;
}
function walkKeys(obj, visit, trail = []) {
  if (!obj || typeof obj !== "object") return;
  for (const [k, v] of Object.entries(obj)) {
    visit(k, [...trail, k].join("."));
    walkKeys(v, visit, [...trail, k]);
  }
}
function strList(v, { max = LIMITS.list, item = LIMITS.listItem, min = 1 } = {}) {
  if (!Array.isArray(v)) return `must be a list`;
  if (v.length < min) return `must list at least ${min}`;
  if (v.length > max) return `lists more than ${max} entries`;
  if (!v.every((s) => isStr(s, item))) return `every entry must be a non-empty string of at most ${item} characters`;
  if (new Set(v).size !== v.length) return `contains duplicates`;
  return null;
}
function validateRole(def, { id, file, activation, capabilities, skillIds }) {
  const problems = [];
  const fm = def.data ?? {};
  const g = fm.genesis;
  const p = (msg) => problems.push(msg);
  for (const k of Object.keys(fm)) if (!ROLE_TOP_KEYS.has(k)) p(`unexpected top-level key "${k}": only ${[...ROLE_TOP_KEYS].join(", ")} are allowed`);
  walkKeys(fm, (k, trail) => {
    if (PERMISSION_KEYS.has(k.toLowerCase())) p(`forbidden key "${trail}": a definition cannot carry permission grants`);
  });
  if (fm.name !== id) p(`name "${fm.name}" must equal the file name "${id}"`);
  if (!ID_RE.test(id)) p(`id "${id}" must match ${ID_RE}`);
  if (id === "atlas") p(`id "atlas" is the main-session sentinel and cannot name a role`);
  if (!isStr(fm.description, LIMITS.description)) p(`description is required (\u2264${LIMITS.description} chars)`);
  if (fm.model !== void 0 && !MODELS.has(fm.model)) p(`model "${fm.model}" is not one of ${[...MODELS].join("|")}`);
  if (!g || typeof g !== "object" || Array.isArray(g)) {
    p("missing genesis: block");
    return problems;
  }
  if (g.kind !== "role") p(`genesis.kind must be "role" (got "${g.kind}")`);
  if (g.role_id !== void 0 && g.role_id !== id) p(`genesis.role_id "${g.role_id}" must equal "${id}"`);
  if (!isStr(g.display_name, LIMITS.text)) p("genesis.display_name is required");
  if (!STATUSES.includes(g.status)) p(`genesis.status must be one of ${STATUSES.join("|")}`);
  if (typeof g.specialist !== "boolean") p("genesis.specialist must be true or false");
  if (!isStr(g.version, 20) || !SEMVER_RE.test(g.version)) p("genesis.version must be semver (x.y.z)");
  const capErr = strList(g.capabilities);
  if (capErr) p(`genesis.capabilities ${capErr}`);
  else for (const c of g.capabilities) if (!capabilities.has(c)) p(`unknown capability "${c}" (not in registry/capabilities.json)`);
  const ttErr = strList(g.task_types);
  if (ttErr) p(`genesis.task_types ${ttErr}`);
  else for (const t of g.task_types) if (!ID_RE.test(t)) p(`task type "${t}" must match ${ID_RE}`);
  const rsErr = strList(g.required_skills ?? [], { min: 0 });
  if (rsErr) p(`genesis.required_skills ${rsErr}`);
  else for (const s of g.required_skills ?? []) if (!skillIds.has(s)) p(`required skill "${s}" is not a valid skill in registry/skills`);
  if (!isStr(g.expected_output, LIMITS.text)) p("genesis.expected_output is required");
  if (!isStr(g.escalation, LIMITS.text)) p("genesis.escalation is required");
  const limErr = strList(g.limitations ?? [], { min: g.specialist === true ? 1 : 0 });
  if (limErr) p(`genesis.limitations ${limErr}`);
  if (!g.constraints || typeof g.constraints !== "object" || Array.isArray(g.constraints)) p("genesis.constraints block is required");
  else {
    const c = g.constraints;
    if (!["none", "company"].includes(c.write_scope)) p(`constraints.write_scope must be none|company`);
    if (!["none", "read"].includes(c.network)) p(`constraints.network must be none|read`);
    if (c.max_turns !== void 0 && !(Number.isInteger(Number(c.max_turns)) && Number(c.max_turns) > 0 && Number(c.max_turns) <= 200)) p("constraints.max_turns must be an integer 1..200");
    if (typeof c.spawns_agents !== "boolean" || c.spawns_agents) p("constraints.spawns_agents must be false");
  }
  if (!g.provenance || typeof g.provenance !== "object") p("genesis.provenance block is required");
  else {
    const pr = g.provenance;
    if (!["core", "community"].includes(pr.source)) p("provenance.source must be core|community");
    if (g.status === "approved") {
      if (!isStr(pr.approved_by, LIMITS.text)) p("an approved definition must name provenance.approved_by");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(pr.approved_on ?? ""))) p("an approved definition must carry provenance.approved_on (YYYY-MM-DD)");
      if (pr.approved_by === id || pr.approved_by === g.display_name) p("a definition cannot approve itself");
      if (pr.source === "community" && !isStr(pr.review, LIMITS.text)) p("an approved community definition must reference its review (provenance.review)");
    }
  }
  const tools = fm.tools === void 0 ? [] : toolList(fm.tools);
  if (fm.tools === void 0) p("tools: is required (an explicit allow-list; omitting it would inherit every tool)");
  for (const t of tools) {
    if (!KNOWN_TOOLS.has(t)) p(`tool "${t}" is not in the permitted tool catalog`);
    else if (g.specialist === true && !SPECIALIST_TOOLS.has(t)) p(`tool "${t}" is not permitted for a specialist (read-only tools only)`);
  }
  const disallowed = fm.disallowedTools === void 0 ? [] : toolList(fm.disallowedTools);
  for (const t of MUST_DISALLOW) if (!disallowed.includes(t)) p(`disallowedTools must include ${t}`);
  if (g.specialist === true && g.constraints?.write_scope === "company") p("a specialist cannot have write_scope company");
  if (g.specialist === true && tools.some((t) => ["Write", "Edit"].includes(t))) p("a specialist cannot list Write or Edit");
  if (g.constraints && g.constraints.write_scope === "none" && tools.some((t) => ["Write", "Edit"].includes(t))) p("write_scope none contradicts Write/Edit in tools");
  if (g.constraints && g.constraints.network === "none" && tools.some((t) => ["WebSearch", "WebFetch"].includes(t))) p("network none contradicts WebSearch/WebFetch in tools");
  if (g.tools !== void 0 || g.disallowedTools !== void 0) p("genesis.tools / genesis.disallowedTools are not allowed: the runtime tool list is the only tool list");
  if (activation === "staged" && g.specialist !== true) p("only specialists may be staged under registry/specialists");
  return problems;
}
function validateSkill(def, { id, capabilities }) {
  const problems = [];
  const p = (m) => problems.push(m);
  const fm = def.data ?? {};
  const g = fm.genesis;
  for (const k of Object.keys(fm)) if (!SKILL_TOP_KEYS.has(k)) p(`unexpected top-level key "${k}": only ${[...SKILL_TOP_KEYS].join(", ")} are allowed`);
  walkKeys(fm, (k, trail) => {
    if (SKILL_FORBIDDEN_KEYS.has(k.toLowerCase())) p(`forbidden key "${trail}": installing a skill cannot grant tools or permissions`);
  });
  if (fm.name !== id) p(`name "${fm.name}" must equal the file name "${id}"`);
  if (!ID_RE.test(id)) p(`id "${id}" must match ${ID_RE}`);
  if (!isStr(fm.description, LIMITS.description)) p("description is required");
  if (!g || typeof g !== "object" || Array.isArray(g)) {
    p("missing genesis: block");
    return problems;
  }
  if (g.kind !== "skill") p(`genesis.kind must be "skill"`);
  if (!isStr(g.display_name, LIMITS.text)) p("genesis.display_name is required");
  if (!STATUSES.includes(g.status)) p(`genesis.status must be one of ${STATUSES.join("|")}`);
  if (!isStr(g.version, 20) || !SEMVER_RE.test(g.version)) p("genesis.version must be semver");
  const capErr = strList(g.capabilities);
  if (capErr) p(`genesis.capabilities ${capErr}`);
  else for (const c of g.capabilities) if (!capabilities.has(c)) p(`unknown capability "${c}"`);
  if (!g.provenance || !["core", "community"].includes(g.provenance.source)) p("provenance.source must be core|community");
  if (!(def.body ?? "").trim()) p("a skill must have a method body");
  return problems;
}
function readDefs(dir, activation, { skipDir = null } = {}) {
  if (!fs4.existsSync(dir)) return [];
  const out = [];
  const anomaly = (file, id, msg) => out.push({ id, file, activation, parsed: null, parseError: null, anomaly: msg });
  const walk = (d, depth) => {
    for (const ent of fs4.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path4.join(d, ent.name);
      const id = ent.name.replace(/\.md$/, "");
      if (ent.isSymbolicLink()) {
        anomaly(file, id, "symlink: the registry only vouches for regular files");
        continue;
      }
      if (ent.isDirectory()) {
        if (skipDir && depth === 0 && path4.resolve(file) === path4.resolve(skipDir)) continue;
        walk(file, depth + 1);
        continue;
      }
      if (!ent.isFile()) {
        anomaly(file, id, "not a regular file");
        continue;
      }
      if (ent.name.startsWith(".")) continue;
      if (!ent.name.endsWith(".md")) {
        anomaly(file, id, "not a .md definition");
        continue;
      }
      if (depth > 0) {
        anomaly(file, id, "nested definition: the runtime would load it but the registry only accepts top-level files");
        continue;
      }
      let parsed = null, parseError = null;
      try {
        parsed = parseFrontmatter(fs4.readFileSync(file, "utf8"));
      } catch (e) {
        parseError = e.message;
      }
      out.push({ id, file, activation, parsed, parseError });
    }
  };
  walk(dir, 0);
  return out;
}
function injectMaxTurns(src, n) {
  if (!Number.isInteger(n) || n < 1 || n > 1e3) throw new Error(`maxTurns must be an integer in 1..1000, got ${n}`);
  const m = /^(---\r?\n[\s\S]*?)(\r?\n---\r?\n)/.exec(src);
  if (!m) throw new Error("missing frontmatter block");
  if (/^maxTurns:/m.test(m[1])) throw new Error("definition already carries maxTurns");
  return m[1] + `
maxTurns: ${n}` + src.slice(m[1].length);
}
function stripInjectedMaxTurns(src) {
  const m = /^(---\r?\n[\s\S]*?)(\r?\nmaxTurns: \d+)(\r?\n---\r?\n)/.exec(src);
  if (!m) return { src, maxTurns: null };
  return { src: m[1] + src.slice(m[1].length + m[2].length), maxTurns: Number(m[2].trim().slice("maxTurns:".length)) };
}
function readActivated(dir) {
  if (!fs4.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs4.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path4.join(dir, ent.name);
    const id = ent.name.replace(/\.md$/, "");
    if (ent.name.startsWith(".")) continue;
    if (ent.isSymbolicLink()) {
      out.push({ id, file, anomaly: "symlink in the activation directory" });
      continue;
    }
    if (ent.isDirectory()) {
      out.push({ id, file, anomaly: "subdirectory in the activation directory: the runtime would load it" });
      continue;
    }
    if (!ent.isFile() || !ent.name.endsWith(".md")) {
      out.push({ id, file, anomaly: "not a .md definition" });
      continue;
    }
    out.push({ id, file, src: fs4.readFileSync(file, "utf8") });
  }
  return out;
}
function loadCapabilities(file) {
  const raw = JSON.parse(fs4.readFileSync(file, "utf8"));
  const out = /* @__PURE__ */ new Map();
  for (const [id, v] of Object.entries(raw)) {
    if (id.startsWith("_")) continue;
    if (!ID_RE.test(id) || !v || typeof v.label !== "string" || !Array.isArray(v.keywords)) throw new Error(`capabilities.json: invalid entry "${id}"`);
    out.set(id, { id, label: v.label, keywords: v.keywords.map((k) => String(k).toLowerCase()) });
  }
  return out;
}
function loadRegistry(dirs = DEFAULT_DIRS) {
  const d = { ...DEFAULT_DIRS, ...dirs };
  if (!dirs.activated) d.activated = path4.join(d.active, "genesis-active");
  const capabilities = loadCapabilities(d.capabilities);
  const problems = [];
  const skills = /* @__PURE__ */ new Map();
  const skillDefs = readDefs(d.skills, "skill");
  const dupSkills = dupes(skillDefs.map((x) => x.id));
  for (const s of skillDefs) {
    const errs = s.anomaly ? [s.anomaly] : s.parseError ? [`parse error: ${s.parseError}`] : validateSkill(s.parsed, { id: s.id, capabilities });
    if (dupSkills.has(s.id)) errs.push(`duplicate skill id "${s.id}"`);
    if (errs.length) {
      problems.push({ kind: "skill", id: s.id, file: rel(s.file), problems: errs });
      continue;
    }
    const g = s.parsed.data.genesis;
    skills.set(s.id, {
      id: s.id,
      kind: "skill",
      display_name: g.display_name,
      description: s.parsed.data.description,
      version: g.version,
      status: g.status,
      capabilities: g.capabilities,
      provenance: g.provenance,
      file: rel(s.file)
    });
  }
  const roles = /* @__PURE__ */ new Map();
  const roleDefs = [...readDefs(d.active, "active", { skipDir: d.activated }), ...readDefs(d.staged, "staged")];
  const dupRoles = dupes(roleDefs.map((x) => x.id));
  const validSkillIds = new Set([...skills.values()].filter((s) => s.status === "approved").map((s) => s.id));
  for (const r of roleDefs) {
    const errs = r.anomaly ? [r.anomaly] : r.parseError ? [`parse error: ${r.parseError}`] : validateRole(r.parsed, { id: r.id, file: r.file, activation: r.activation, capabilities, skillIds: validSkillIds });
    if (dupRoles.has(r.id)) errs.push(`duplicate role id "${r.id}" (defined in more than one place; all copies are excluded)`);
    if (errs.length) {
      problems.push({ kind: "role", id: r.id, file: rel(r.file), activation: r.activation, problems: errs });
      continue;
    }
    const fm = r.parsed.data;
    const g = fm.genesis;
    roles.set(r.id, {
      id: r.id,
      kind: "role",
      display_name: g.display_name,
      description: fm.description,
      version: g.version,
      status: g.status,
      specialist: g.specialist,
      activation: r.activation,
      model: fm.model ?? "inherit",
      capabilities: g.capabilities,
      required_skills: g.required_skills ?? [],
      task_types: g.task_types,
      tools: toolList(fm.tools),
      disallowed_tools: toolList(fm.disallowedTools ?? []),
      constraints: { write_scope: g.constraints.write_scope, network: g.constraints.network, max_turns: g.constraints.max_turns === void 0 ? null : Number(g.constraints.max_turns), spawns_agents: false },
      limitations: g.limitations ?? [],
      expected_output: g.expected_output,
      escalation: g.escalation,
      provenance: g.provenance,
      file: rel(r.file),
      activated: false,
      activated_file: null,
      activated_max_turns: null
    });
  }
  for (const a of readActivated(d.activated)) {
    const problem = (msg) => {
      problems.push({ kind: "role", id: a.id, file: rel(a.file), activation: "activated", problems: [msg] });
      roles.delete(a.id);
    };
    if (a.anomaly) {
      problem(a.anomaly);
      continue;
    }
    const role = roles.get(a.id);
    const stagedDef = roleDefs.find((x) => x.id === a.id && x.activation === "staged" && !x.anomaly);
    if (!role || !stagedDef || role.activation !== "staged") {
      problem("activated copy without a valid staged definition (or the id belongs to an active core role)");
      continue;
    }
    const { src, maxTurns } = stripInjectedMaxTurns(a.src);
    if (maxTurns === null || src !== fs4.readFileSync(stagedDef.file, "utf8")) {
      problem("activated copy differs from the staged definition (only an injected maxTurns line is permitted)");
      continue;
    }
    roles.set(a.id, { ...role, activated: true, activated_file: rel(a.file), activated_max_turns: maxTurns });
  }
  const snapshot = { roles: [...roles.values()], skills: [...skills.values()], problems };
  const registry_hash = "reg:" + sha256(canonical(snapshot)).slice(0, 24);
  return Object.freeze({ ...snapshot, capabilities, registry_hash, dirs: d });
}
function dupes(ids) {
  const seen = /* @__PURE__ */ new Set(), out = /* @__PURE__ */ new Set();
  for (const i of ids) {
    if (seen.has(i)) out.add(i);
    seen.add(i);
  }
  return out;
}
function inferCapabilities(reg, task) {
  const t = ` ${String(task ?? "").toLowerCase().replace(/[^a-z0-9$%]+/g, " ")} `;
  const hits = [];
  for (const c of reg.capabilities.values()) {
    const kws = c.keywords.filter((k) => t.includes(` ${k.replace(/[^a-z0-9$%]+/g, " ")} `));
    if (kws.length) hits.push({ capability: c.id, keywords: kws });
  }
  return hits;
}
function selectRoles(reg, { task = "", required_capabilities = [], task_type = null, max = 5 } = {}) {
  const unknown = required_capabilities.filter((c) => !reg.capabilities.has(c));
  if (unknown.length) return { error: `unknown capabilities: ${unknown.join(", ")}`, known: [...reg.capabilities.keys()] };
  const inferred = inferCapabilities(reg, task);
  const stated = [...new Set(required_capabilities)];
  const basis = stated.length ? "stated" : inferred.length ? "inferred" : "task_type";
  const required = stated.length ? stated : inferred.map((h) => h.capability);
  const optional = stated.length ? inferred.map((h) => h.capability).filter((c) => !required.includes(c)) : [];
  if (!required.length && !task_type) {
    return { error: "no requirements: name required_capabilities, a task_type, or describe the task with recognisable terms", known: [...reg.capabilities.keys()] };
  }
  const candidates = [];
  for (const r of reg.roles) {
    if (!selectable(r)) continue;
    const matched = required.filter((c) => r.capabilities.includes(c));
    const missing = required.filter((c) => !r.capabilities.includes(c));
    const optional_matched = optional.filter((c) => r.capabilities.includes(c));
    const type_match = task_type ? r.task_types.includes(task_type) : null;
    let tier = null;
    if (required.length && !missing.length && type_match !== false) tier = "strong";
    else if (!required.length && type_match === true) tier = "strong";
    else if (matched.length) tier = "partial";
    else if (type_match === true || optional_matched.length) tier = "weak";
    if (!tier) continue;
    const reasons = [];
    if (matched.length) reasons.push(`covers ${basis === "inferred" ? "inferred" : "required"}: ${matched.join(", ")}`);
    if (missing.length) reasons.push(`missing ${basis === "inferred" ? "inferred" : "required"}: ${missing.join(", ")}`);
    if (optional_matched.length) reasons.push(`also covers (inferred from task text): ${optional_matched.join(", ")}`);
    if (type_match === true) reasons.push(`task type "${task_type}" is listed`);
    if (type_match === false) reasons.push(`task type "${task_type}" is not listed`);
    reasons.push(r.activation === "active" ? "active: spawnable now" : r.activated ? "staged: approved and currently activated for a recruited instance" : "staged: approved but not activated (activation is a reviewed step: request_specialist \u2192 review_recruitment \u2192 activate_specialist)");
    candidates.push({ role_id: r.id, display_name: r.display_name, specialist: r.specialist, activation: r.activation, tier, matched, missing, optional_matched, type_match, reasons });
  }
  const order = (t) => MATCH_TIERS.indexOf(t);
  candidates.sort((a, b) => order(a.tier) - order(b.tier) || b.matched.length - a.matched.length || a.missing.length - b.missing.length || (b.type_match === true) - (a.type_match === true) || b.optional_matched.length - a.optional_matched.length || a.role_id.localeCompare(b.role_id));
  const covered = new Set(reg.roles.filter(selectable).flatMap((r) => r.capabilities));
  const gaps = required.filter((c) => !covered.has(c));
  const shortlist = candidates.slice(0, max);
  const none_suitable = !shortlist.some((c) => c.tier === "strong");
  const caveat = basis === "inferred" ? "requirements were inferred from task text by keyword; confirm them before acting" : null;
  return {
    registry_hash: reg.registry_hash,
    requirements: { basis, required, task_type, inferred },
    shortlist,
    none_suitable,
    gaps,
    caveat,
    recommendation: shortlist[0]?.tier === "strong" ? shortlist[0].role_id : null,
    message: none_suitable ? shortlist.length ? `no approved role covers every ${basis === "inferred" ? "inferred" : "stated"} requirement; best partial match is ${shortlist[0].role_id}` : "no approved role matches these requirements" : `${shortlist[0].role_id} covers every ${basis === "inferred" ? "inferred" : "stated"} requirement`
  };
}
var FIXTURE, REG_ROOT, DEFAULT_DIRS, ID_RE, SEMVER_RE, STATUSES, MATCH_TIERS, LIMITS, KNOWN_TOOLS, SPECIALIST_TOOLS, MUST_DISALLOW, PERMISSION_KEYS, SKILL_FORBIDDEN_KEYS, ROLE_TOP_KEYS, SKILL_TOP_KEYS, MODELS, toolList, isStr, rel, selectable;
var init_registry = __esm({
  "mcp/registry.js"() {
    init_common();
    init_paths();
    FIXTURE = process.env.GENESIS_REGISTRY_ROOT || null;
    REG_ROOT = FIXTURE || CODE_ROOT;
    DEFAULT_DIRS = {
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
    ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
    SEMVER_RE = /^\d+\.\d+\.\d+$/;
    STATUSES = ["draft", "approved", "retired"];
    MATCH_TIERS = ["strong", "partial", "weak"];
    LIMITS = { description: 1200, text: 600, list: 20, listItem: 300, task: 2e3 };
    KNOWN_TOOLS = /* @__PURE__ */ new Set([
      "Read",
      "Glob",
      "Grep",
      "Write",
      "Edit",
      "WebSearch",
      "WebFetch",
      "mcp__genesis-actions__ping",
      "mcp__genesis-actions__post_feed",
      "mcp__genesis-actions__list_research",
      "mcp__genesis-actions__list_evaluations",
      "mcp__genesis-actions__list_critiques",
      "mcp__genesis-actions__list_decisions",
      "mcp__genesis-actions__grounding_check",
      "mcp__genesis-actions__check_domain",
      "mcp__genesis-actions__draft_email",
      "mcp__genesis-actions__deploy_site",
      "mcp__genesis-actions__create_stripe_product",
      "mcp__genesis-actions__record_spend",
      "mcp__genesis-actions__send_email",
      "mcp__genesis-actions__charge_customer",
      "mcp__genesis-actions__record_research",
      "mcp__genesis-actions__record_evaluation",
      "mcp__genesis-actions__record_critique",
      "mcp__genesis-actions__record_decision",
      // The substitution test (ADR-015): the substitution agent records it; the critic and decision agents read it.
      "mcp__genesis-actions__record_substitution",
      "mcp__genesis-actions__list_substitution",
      // Data providers (ADR-018): data_lookup is research-only via gates.json; the two listings are read-only.
      "mcp__genesis-actions__data_lookup",
      "mcp__genesis-actions__list_data_providers",
      "mcp__genesis-actions__list_data_lookups",
      // Comparables (ADR-019): record_comparable is research-only via gates.json; list_comparables is read-only.
      "mcp__genesis-actions__record_comparable",
      "mcp__genesis-actions__list_comparables",
      // Phase 4.2: role agents may *request* a specialist. Review/activate/cancel/retire/list/get are Atlas-only
      // via gates.json and are deliberately absent here, so no definition can list them.
      "mcp__genesis-actions__request_specialist",
      // Phase 4.3 messaging (ADR-007). list_unresolved_messages is Atlas-only via gates.json and deliberately absent.
      "mcp__genesis-actions__send_message",
      "mcp__genesis-actions__read_message",
      "mcp__genesis-actions__acknowledge_message",
      "mcp__genesis-actions__list_inbox",
      "mcp__genesis-actions__list_thread",
      "mcp__genesis-actions__lookup_agent",
      // Phase 4.5 collaboration (ADR-009). open_task, close_task and resolve_escalation are Atlas-only via gates.json and
      // are deliberately absent here, so no definition can list them: a role cannot open a task, close one, or resolve a
      // dispute it is a party to. Nothing here launches an agent, writes outside company/, or changes an authorization.
      "mcp__genesis-actions__request_contribution",
      "mcp__genesis-actions__record_revision",
      "mcp__genesis-actions__review_revision",
      "mcp__genesis-actions__report_task_outcome",
      "mcp__genesis-actions__escalate",
      "mcp__genesis-actions__collaboration_inspect"
    ]);
    SPECIALIST_TOOLS = /* @__PURE__ */ new Set([
      "Read",
      "Glob",
      "Grep",
      "WebSearch",
      "WebFetch",
      "mcp__genesis-actions__ping",
      "mcp__genesis-actions__post_feed",
      "mcp__genesis-actions__list_research",
      "mcp__genesis-actions__list_evaluations",
      "mcp__genesis-actions__list_critiques",
      "mcp__genesis-actions__list_decisions",
      "mcp__genesis-actions__grounding_check",
      // Phase 4.3: a specialist may use its own mailbox (sender/reader identity is its ACTIVE instance, resolved server-side).
      "mcp__genesis-actions__send_message",
      "mcp__genesis-actions__read_message",
      "mcp__genesis-actions__acknowledge_message",
      "mcp__genesis-actions__list_inbox",
      "mcp__genesis-actions__list_thread",
      "mcp__genesis-actions__lookup_agent",
      // Phase 4.5: a specialist may take part in a collaboration — ask for something, review a revision another agent
      // authored, report on a task it owns, escalate a deadlock, and read collaboration state. record_revision is absent:
      // a specialist has no Write tool, so it cannot author a deliverable, and must not record one as its own.
      "mcp__genesis-actions__request_contribution",
      "mcp__genesis-actions__review_revision",
      "mcp__genesis-actions__report_task_outcome",
      "mcp__genesis-actions__escalate",
      "mcp__genesis-actions__collaboration_inspect"
    ]);
    MUST_DISALLOW = ["Bash", "Agent"];
    PERMISSION_KEYS = new Set([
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
    SKILL_FORBIDDEN_KEYS = /* @__PURE__ */ new Set([...PERMISSION_KEYS, "tools", "disallowedtools", "model"]);
    ROLE_TOP_KEYS = /* @__PURE__ */ new Set(["name", "description", "model", "tools", "disallowedTools", "genesis"]);
    SKILL_TOP_KEYS = /* @__PURE__ */ new Set(["name", "description", "genesis"]);
    MODELS = /* @__PURE__ */ new Set(["opus", "sonnet", "haiku", "inherit"]);
    toolList = (v) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [String(v)]).map((s) => plainTool(String(s).trim())).filter(Boolean);
    isStr = (v, max) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
    rel = (f) => path4.relative(REG_ROOT, f);
    selectable = (r) => r.status === "approved";
  }
});

// mcp/recruitment.js
var recruitment_exports = {};
__export(recruitment_exports, {
  ACTION: () => ACTION,
  CORR: () => CORR,
  DEFAULT_POLICY: () => DEFAULT_POLICY,
  INSTANCE_RE: () => INSTANCE_RE,
  LAUNCH_ACTION: () => LAUNCH_ACTION,
  MARKER_RE: () => MARKER_RE,
  NEEDS_ACTIVATION: () => NEEDS_ACTIVATION,
  OPEN_STATES: () => OPEN_STATES,
  PHANTOM_STATES: () => PHANTOM_STATES,
  REVIEW_OUTCOMES: () => REVIEW_OUTCOMES,
  SLOT_STATES: () => SLOT_STATES,
  STATES: () => STATES,
  TASK_RE: () => TASK_RE,
  TRANSITIONS: () => TRANSITIONS,
  TURN_LIMIT_RE: () => TURN_LIMIT_RE,
  _annotate: () => _annotate,
  _reconcileStates: () => _reconcileStates,
  _transition: () => _transition,
  activateSpecialist: () => activateSpecialist,
  admitLaunch: () => admitLaunch,
  approvedInSprint: () => approvedInSprint,
  bindLaunch: () => bindLaunch,
  canTransition: () => canTransition,
  cancelSpecialist: () => cancelSpecialist,
  classifyAgentName: () => classifyAgentName,
  failLaunch: () => failLaunch,
  foldInstance: () => foldInstance,
  instanceForTask: () => instanceForTask,
  instanceIdFor: () => instanceIdFor,
  isPhantom: () => isPhantom,
  listInstances: () => listInstances,
  loadInstance: () => loadInstance,
  loadPolicy: () => loadPolicy,
  marker: () => marker,
  onSessionEnd: () => onSessionEnd,
  onSubagentStart: () => onSubagentStart,
  onSubagentStop: () => onSubagentStop,
  phantoms: () => phantoms,
  reconcile: () => reconcile,
  recordNestedLaunch: () => recordNestedLaunch,
  requestSpecialist: () => requestSpecialist,
  resumeInstance: () => resumeInstance,
  retainedForRelaunch: () => retainedForRelaunch,
  retireSpecialist: () => retireSpecialist,
  reviewRecruitment: () => reviewRecruitment,
  slotsInUse: () => slotsInUse,
  stoppedByLauncher: () => stoppedByLauncher,
  transition: () => transition,
  validateDeliverable: () => validateDeliverable
});
import fs5 from "node:fs";
import path5 from "node:path";
function retainedForRelaunch(inst, { endedSession = null } = {}) {
  if (!inst || inst.state !== "FAILED") return false;
  if (!RUNTIME_LOADING_FAILURE.test(String(inst.failure_reason ?? ""))) return false;
  if (inst.relaunch_exhausted === true) return false;
  if (endedSession && inst.session_id === endedSession) return false;
  return true;
}
function loadPolicy(gatesFile) {
  const gates = JSON.parse(fs5.readFileSync(gatesFile, "utf8"));
  const p = { ...DEFAULT_POLICY, ...gates.recruitment ?? {} };
  for (const k of ["max_concurrent", "max_per_sprint", "default_timeout_minutes", "starting_grace_seconds", "max_turns_cap", "max_budget_usd", "min_output_chars", "max_output_store_chars", "max_requests_per_sprint", "max_launch_refusals"]) {
    if (typeof p[k] !== "number" || !Number.isFinite(p[k]) || p[k] < 0) throw new Error(`recruitment policy: ${k} must be a non-negative number`);
  }
  if (!Array.isArray(p.launchers) || !p.launchers.length) throw new Error("recruitment policy: launchers must be a non-empty list");
  return p;
}
function instanceIdFor(sprintId, correlation) {
  return "inst-" + sha256(`${sprintId}|${correlation}`).slice(0, 16);
}
function foldInstance(events) {
  if (!events.length) return null;
  const inst = {
    instance_id: null,
    request_id: null,
    sprint_id: null,
    task_id: null,
    requesting_agent: null,
    state: null,
    history: [],
    annotations: [],
    role_id: null,
    definition_hash: null,
    registry_hash: null,
    constraints: null,
    budget_usd: null,
    activated_hash: null,
    activation_file: null,
    runtime_agent_id: null,
    tool_use_id: null,
    session_id: null,
    resolved_model: null,
    transcript_path: null,
    result_ref: null,
    failure_reason: null,
    requested_at: null,
    approved_at: null,
    started_at: null,
    active_at: null,
    completed_at: null,
    retired_at: null,
    updated_at: null,
    last_seq: 0
  };
  for (const e of events) {
    const p = e.payload ?? {};
    if (e.action !== ACTION || !p.instance_id) continue;
    inst.instance_id ??= p.instance_id;
    inst.sprint_id ??= e.sprint_id;
    inst.task_id ??= e.task_id;
    inst.last_seq = e.seq;
    inst.updated_at = e.ts;
    if (p.event === "instance") {
      inst.state = p.state;
      inst.history.push({ state: p.state, from: p.from ?? null, ts: e.ts, event_id: e.id, reason: p.reason ?? null, attribution: e.attribution, agent_type: e.agent_type ?? null });
      for (const [k, v] of Object.entries(p)) if (!CONTROL.has(k)) inst[k] = v;
      if (p.state === "REQUESTED") inst.requested_at = e.ts;
      if (p.state === "APPROVED") inst.approved_at ??= e.ts;
      if (p.state === "STARTING") inst.started_at = e.ts;
      if (p.state === "ACTIVE") inst.active_at = e.ts;
      if (p.state === "COMPLETED") {
        inst.completed_at = e.ts;
        inst.result_ref = e.id;
      }
      if (p.state === "RETIRED") inst.retired_at = e.ts;
      if (["FAILED", "TIMED_OUT", "CANCELLED", "DENIED", "NO_SUITABLE_SPECIALIST"].includes(p.state)) inst.failure_reason = p.reason ?? p.state;
    } else if (p.event === "instance_bind" || p.event === "instance_activation" || p.event === "instance_late_start" || p.event === "instance_stop_confirmed") {
      for (const [k, v] of Object.entries(p)) if (!CONTROL.has(k)) inst[k] = v;
      inst.annotations.push({ event: p.event, ts: e.ts, event_id: e.id });
    } else {
      inst.annotations.push({ event: p.event, ts: e.ts, event_id: e.id, reason: p.reason ?? null });
    }
  }
  if (!inst.state) return null;
  inst.request_id = inst.request_id ?? inst.instance_id.replace(/^inst-/, "req-");
  return inst;
}
function loadInstance(store, id) {
  if (!INSTANCE_RE.test(String(id))) return null;
  return foldInstance(store.events({ kind: "lifecycle", correlationId: CORR(id), limit: 1e5 }));
}
function listInstances(store, { sprintId = null } = {}) {
  const groups = /* @__PURE__ */ new Map();
  for (const e of store.eachEvent({ kind: "lifecycle" })) {
    if (e.action !== ACTION || !e.correlation_id?.startsWith("inst:")) continue;
    if (!groups.has(e.correlation_id)) groups.set(e.correlation_id, []);
    groups.get(e.correlation_id).push(e);
  }
  const out = [];
  for (const evs of groups.values()) {
    const i = foldInstance(evs);
    if (i && (!sprintId || i.sprint_id === sprintId)) out.push(i);
  }
  return out.sort((a, b) => a.last_seq - b.last_seq);
}
function row(inst, attr, payload, extra = {}) {
  return { kind: "lifecycle", action: ACTION, sprint_id: inst.sprint_id, task_id: inst.task_id, correlation_id: CORR(inst.instance_id), ...sys, ...attr ?? {}, payload, ...extra };
}
function _transition(store, id, to, { reason: reason2 = null, fields = {}, attr = null, evidence = [] } = {}) {
  if (!STATES.includes(to)) throw err("INVALID", `unknown state ${to}`);
  const inst = loadInstance(store, id);
  if (!inst) throw err("INVALID", `unknown instance ${id}`);
  if (inst.state === to) {
    const dup = store.appendInTx(row(inst, attr, { event: "instance_duplicate", instance_id: id, state: to, reason: reason2 ?? `duplicate ${to} ignored` }));
    return { noop: true, instance: inst, event: dup };
  }
  if (!canTransition(inst.state, to)) throw err("INVALID_TRANSITION", `${inst.state} \u2192 ${to} is not permitted for ${id}`);
  const ev = store.appendInTx(row(inst, attr, { event: "instance", instance_id: id, state: to, from: inst.state, reason: reason2, ...fields }, { evidence }));
  return { noop: false, instance: loadInstance(store, id), event: ev };
}
function _annotate(store, id, event, fields, attr = null) {
  const inst = loadInstance(store, id);
  if (!inst) throw err("INVALID", `unknown instance ${id}`);
  return store.appendInTx(row(inst, attr, { event, instance_id: id, ...fields }));
}
function _violation(store, { sprintId, instanceId = null, reason: reason2, attr = null, fields = {} }) {
  return store.appendInTx({
    kind: "lifecycle",
    action: LAUNCH_ACTION,
    sprint_id: sprintId,
    correlation_id: instanceId ? CORR(instanceId) : null,
    ...sys,
    ...attr ?? {},
    payload: { event: "launch_denied", instance_id: instanceId, reason: reason2, ...fields }
  });
}
function requestSpecialist(store, { args: args2, correlation, authz, policy, dirs, now = nowIso() }) {
  const d = dirsOf(dirs);
  const sprintId = store.getMeta("current_sprint");
  if (!sprintId) throw err("INVALID", "no current sprint; begin_sprint first");
  if (args2.sprint_id && args2.sprint_id !== sprintId) throw err("INVALID", `sprint_id ${args2.sprint_id} is not the current sprint (${sprintId}); recruitment is sprint-scoped`);
  if (!TASK_RE.test(String(args2.task_id ?? ""))) throw err("INVALID", "task_id must match " + TASK_RE);
  const caps = [...new Set(args2.required_capabilities ?? [])];
  if (!caps.length) throw err("INVALID", "required_capabilities must name at least one capability id");
  if (String(args2.reason ?? "").trim().length < 10) throw err("INVALID", "reason must explain the need (\u226510 chars)");
  if (String(args2.expected_deliverable ?? "").trim().length < 10) throw err("INVALID", "expected_deliverable must describe the output (\u226510 chars)");
  const refs = args2.evidence_refs ?? [];
  if (refs.length > 20 || refs.some((r) => typeof r?.type !== "string" || typeof r?.ref !== "string" || !r.type.trim() || !r.ref.trim())) throw err("INVALID", "evidence_refs must be \u226420 items of {type, ref}");
  const budget = args2.requested_budget_usd ?? null;
  if (budget !== null && (typeof budget !== "number" || budget < 0 || budget > policy.max_budget_usd)) throw err("INVALID", `requested_budget_usd must be 0..${policy.max_budget_usd} (advisory cap)`);
  const rc = args2.requested_constraints ?? {};
  if (rc.max_turns !== void 0 && (!Number.isInteger(rc.max_turns) || rc.max_turns < 1 || rc.max_turns > policy.max_turns_cap)) throw err("INVALID", `requested_constraints.max_turns must be 1..${policy.max_turns_cap}`);
  if (rc.timeout_minutes !== void 0 && (!Number.isInteger(rc.timeout_minutes) || rc.timeout_minutes < 1 || rc.timeout_minutes > policy.default_timeout_minutes)) throw err("INVALID", `requested_constraints.timeout_minutes must be 1..${policy.default_timeout_minutes}`);
  const requestingAgent = authz?.agent_type ?? "atlas";
  const reg = loadRegistry(d);
  const sel = selectRoles(reg, { task: `${args2.reason} ${args2.expected_deliverable}`, required_capabilities: caps, task_type: args2.task_type ?? null, max: 5 });
  if (sel.error) throw err("INVALID", `${sel.error}; known capabilities: ${sel.known.join(", ")}`);
  const id = instanceIdFor(sprintId, correlation);
  return store.tx(() => {
    const existing = loadInstance(store, id);
    if (existing) {
      if (existing.requesting_agent !== requestingAgent) throw err("UNAUTHORIZED", `specialist request ${id} already exists and was made by ${existing.requesting_agent}; an idempotency key is not transferable between senders`);
      return { instance: existing, created: false };
    }
    const open = listInstances(store, { sprintId }).find((i) => OPEN_STATES.includes(i.state) && i.task_id === args2.task_id && i.requesting_agent === requestingAgent && JSON.stringify([...i.required_capabilities ?? []].sort()) === JSON.stringify([...caps].sort()));
    if (open) throw err("DUPLICATE_REQUEST", `${open.instance_id} is already ${open.state} for task ${args2.task_id} by ${requestingAgent} with the same capabilities`);
    const requested = listInstances(store, { sprintId }).length;
    if (requested >= policy.max_requests_per_sprint) throw err("LIMIT", `max_requests_per_sprint (${policy.max_requests_per_sprint}) reached for ${sprintId}; no further specialist requests are recorded this sprint`);
    const ev = store.appendInTx({
      kind: "lifecycle",
      action: ACTION,
      sprint_id: sprintId,
      task_id: args2.task_id,
      correlation_id: CORR(id),
      ...sys,
      evidence: refs,
      payload: {
        event: "instance",
        instance_id: id,
        state: "REQUESTED",
        from: null,
        reason: args2.reason,
        request_id: id.replace(/^inst-/, "req-"),
        requesting_agent: requestingAgent,
        requesting_agent_id: authz?.agent_id ?? null,
        authorization_event: authz?.gate_event ?? null,
        required_capabilities: caps,
        task_type: args2.task_type ?? null,
        expected_deliverable: args2.expected_deliverable,
        evidence_refs: refs,
        requested_budget_usd: budget,
        requested_constraints: { max_turns: rc.max_turns ?? null, timeout_minutes: rc.timeout_minutes ?? null },
        shortlist: sel.shortlist.map((c) => ({ role_id: c.role_id, tier: c.tier, activation: c.activation, specialist: c.specialist, matched: c.matched, missing: c.missing })),
        none_suitable: sel.none_suitable,
        recommendation: sel.recommendation,
        selection_registry_hash: reg.registry_hash,
        requested_at: now
      }
    });
    return { instance: loadInstance(store, id), created: true, event: ev };
  });
}
function reviewRecruitment(store, { args: args2, authz, policy, dirs, now = nowIso() }) {
  const d = dirsOf(dirs);
  const id = resolveId(args2);
  if (!REVIEW_OUTCOMES.includes(args2.outcome)) throw err("INVALID", `outcome must be one of ${REVIEW_OUTCOMES.join("|")}`);
  if (String(args2.reason ?? "").trim().length < 10) throw err("INVALID", "reason must justify the outcome (\u226510 chars)");
  const reviewer = authz?.agent_type ?? "atlas";
  return store.tx(() => {
    const inst = loadInstance(store, id);
    if (!inst) throw err("INVALID", `unknown instance ${id}`);
    const sprintId = store.getMeta("current_sprint");
    if (inst.sprint_id !== sprintId) throw err("INVALID", `instance belongs to sprint ${inst.sprint_id}, current is ${sprintId}; instances never cross sprints`);
    if (!["REQUESTED", "DEFERRED"].includes(inst.state)) throw err("INVALID_TRANSITION", `cannot review an instance that is ${inst.state}`);
    const base = { reviewer, reviewer_agent_id: authz?.agent_id ?? null, review_authorization_event: authz?.gate_event ?? null, reviewed_at: now };
    if (args2.outcome !== "APPROVED") return _transition(store, id, args2.outcome, { reason: args2.reason, fields: base });
    const roleId = args2.role_id;
    if (!roleId || !ID_RE.test(roleId)) throw err("INVALID", "APPROVED requires role_id");
    const cand = (inst.shortlist ?? []).find((c) => c.role_id === roleId);
    if (!cand) throw err("INVALID", `${roleId} is not on this request's shortlist (${(inst.shortlist ?? []).map((c) => c.role_id).join(", ") || "empty"}); approval must select from the recorded selection`);
    if (!["strong", "partial"].includes(cand.tier)) throw err("INVALID", `${roleId} matched only as "${cand.tier}"; approve a strong or partial match or record NO_SUITABLE_SPECIALIST`);
    const reg = loadRegistry(d);
    const role = reg.roles.find((r) => r.id === roleId);
    if (!role) throw err("INVALID", `${roleId} is not in the registry (excluded: ${reg.problems.filter((p) => p.id === roleId).map((p) => p.problems.join("; ")).join(" | ") || "not found"})`);
    if (!role.specialist || role.activation !== "staged") throw err("INVALID", `${roleId} is a core role, not a staged specialist; recruitment only launches specialists`);
    if (role.status !== "approved") throw err("INVALID", `${roleId} has status ${role.status}; only approved definitions may be recruited`);
    const all = listInstances(store, { sprintId });
    if (approvedInSprint(all, sprintId) >= policy.max_per_sprint) throw err("LIMIT", `max_per_sprint (${policy.max_per_sprint}) reached for ${sprintId}`);
    const ov = args2.overrides ?? {};
    const rc = inst.requested_constraints ?? {};
    const nums = (...xs) => xs.filter((x) => typeof x === "number" && Number.isFinite(x) && x > 0);
    const maxTurns = Math.min(...nums(role.constraints?.max_turns, rc.max_turns, ov.max_turns, policy.max_turns_cap));
    const timeout = Math.min(...nums(rc.timeout_minutes, ov.timeout_minutes, policy.default_timeout_minutes));
    const budget = Math.min(...nums(inst.requested_budget_usd, ov.budget_usd, policy.max_budget_usd));
    return _transition(store, id, "APPROVED", { reason: args2.reason, fields: {
      ...base,
      role_id: roleId,
      definition_hash: hashFile(stagedPath(d, roleId)),
      registry_hash: reg.registry_hash,
      definition_file: role.file,
      model: role.model ?? null,
      allowed_tools: role.tools,
      disallowed_tools: role.disallowed_tools,
      constraints: { max_turns: maxTurns, timeout_minutes: timeout, enforcement: { max_turns: "hard (runtime maxTurns)", timeout_minutes: "advisory (server reconciliation; launcher must TaskStop)", budget_usd: "advisory (runtime has no cost limit)" } },
      budget_usd: budget,
      approved_at: now
    } });
  });
}
function resolveId(args2) {
  const raw = args2.instance_id ?? (args2.request_id ? String(args2.request_id).replace(/^req-/, "inst-") : null);
  if (!raw || !INSTANCE_RE.test(raw)) throw err("INVALID", "instance_id (inst-\u2026) or request_id (req-\u2026) required");
  return raw;
}
function activeTreeCollision(d, roleId) {
  const walk = (dir, out) => {
    if (!fs5.existsSync(dir)) return out;
    for (const ent of fs5.readdirSync(dir, { withFileTypes: true })) {
      const f = path5.join(dir, ent.name);
      if (path5.resolve(f) === path5.resolve(d.activated)) continue;
      if (ent.isDirectory()) walk(f, out);
      else if (ent.name === `${roleId}.md`) out.push(f);
    }
    return out;
  };
  return walk(d.active, []);
}
function activateSpecialist(store, { args: args2, authz, policy, dirs, now = nowIso() }) {
  const d = dirsOf(dirs);
  const id = resolveId(args2);
  return store.tx(() => {
    const inst = loadInstance(store, id);
    if (!inst) throw err("INVALID", `unknown instance ${id}`);
    const sprintId = store.getMeta("current_sprint");
    if (inst.sprint_id !== sprintId) throw err("INVALID", `instance belongs to sprint ${inst.sprint_id}, current is ${sprintId}`);
    if (inst.state !== "APPROVED") throw err("INVALID_TRANSITION", `only an APPROVED instance can be activated (state: ${inst.state})`);
    const roleId = inst.role_id;
    const target2 = activatedPath(d, roleId);
    const launch = (hash2, shared2) => ({
      instance: loadInstance(store, id),
      activation: { activated_hash: hash2, activation_file: path5.relative(d.active, target2), shared: shared2 },
      launch: {
        subagent_type: roleId,
        prompt_marker: marker(id),
        max_turns: inst.constraints.max_turns,
        timeout_minutes: inst.constraints.timeout_minutes,
        budget_usd: inst.budget_usd,
        allowed_tools: inst.allowed_tools,
        disallowed_tools: inst.disallowed_tools,
        model: inst.model,
        // Phase 4.9 finding S-SPEC-1: this used to read "may need one turn boundary", which a coordinator
        // reasonably read as "try now, retry if it fails". It does not work that way, and the measurement is
        // unambiguous: the runtime resolves its subagent roster at the start of a turn, so a launch in the
        // activating turn fails every time, and a launch in any later turn of the same session succeeds.
        note: 'Launch with the Agent tool: subagent_type above, and the prompt MUST contain prompt_marker. The launch must come from a LATER TURN than this activation \u2014 the runtime resolves its subagent roster at the start of a turn, so this definition is not launchable until the next turn boundary. End your turn now; launch next turn. A launch attempted in this turn will be refused with "Agent type not found"; that refusal is recorded, is not fatal, and the admission returns to APPROVED with the activation kept (B-H4), so the next turn launches THIS SAME instance_id \u2014 do not request a new specialist.'
      }
    });
    if (inst.activated_hash && fs5.existsSync(target2) && hashContent(fs5.readFileSync(target2, "utf8")) === inst.activated_hash) return launch(inst.activated_hash, inst.activation_shared ?? false);
    const fail = (reason2) => {
      _transition(store, id, "FAILED", { reason: reason2 });
      return { instance: loadInstance(store, id), failed: reason2 };
    };
    const reg = loadRegistry(d);
    const role = reg.roles.find((r) => r.id === roleId);
    if (!role || !role.specialist || role.activation !== "staged" || role.status !== "approved") return fail(`definition ${roleId} is no longer a valid approved staged specialist`);
    const staged = stagedPath(d, roleId);
    if (!fs5.existsSync(staged)) return fail(`staged definition ${roleId} missing`);
    const stagedSrc = fs5.readFileSync(staged, "utf8");
    if ("def:" + sha256(stagedSrc) !== inst.definition_hash) return fail(`definition changed after approval (approved ${inst.definition_hash}, on disk def:${sha256(stagedSrc).slice(0, 12)}\u2026); request again`);
    const collisions = activeTreeCollision(d, roleId);
    if (collisions.length) throw err("ACTIVATION_COLLISION", `${roleId}.md already exists in the agent tree (${collisions.map((f) => path5.relative(d.active, f)).join(", ")}); refusing to shadow or be shadowed`);
    const content = injectMaxTurns(stagedSrc, inst.constraints.max_turns);
    const hash = hashContent(content);
    let shared = false;
    if (fs5.existsSync(target2)) {
      const cur = fs5.readFileSync(target2, "utf8");
      if (cur !== content) {
        const curHash = hashContent(cur);
        const owners = listInstances(store).filter((i) => i.role_id === roleId && NEEDS_ACTIVATION.includes(i.state) && i.activated_hash === curHash);
        const remedy = owners.length ? `these bytes are the recorded activation of ${owners.map((i) => `${i.instance_id} (${i.state})`).join(", ")}, so reconcile will keep the file while that instance is open \u2014 cancel or retire the owning instance first.` : "these bytes match no activation any instance recorded, so cancel and retire will leave the file in place (only reconcile removes an unrecognised activation).";
        throw err("ACTIVATION_COLLISION", `${path5.relative(d.active, target2)} exists with different content (${curHash.slice(0, 16)}\u2026); another instance or a tamper owns it. ${remedy}`);
      }
      shared = true;
    } else {
      fs5.mkdirSync(d.activated, { recursive: true });
      const tmp = path5.join(d.activated, `.${roleId}.${process.pid}.${Date.now()}.tmp`);
      fs5.writeFileSync(tmp, content, { mode: 420 });
      try {
        fs5.renameSync(tmp, target2);
      } catch (e) {
        try {
          fs5.unlinkSync(tmp);
        } catch {
        }
        throw e;
      }
    }
    _annotate(store, id, "instance_activation", {
      activated_hash: hash,
      activation_file: path5.relative(d.active, target2),
      activation_shared: shared,
      max_turns: inst.constraints.max_turns,
      activated_by: authz?.agent_type ?? "atlas",
      activation_authorization_event: authz?.gate_event ?? null,
      activated_at: now
    });
    return launch(hash, shared);
  });
}
function _cleanupActivation(store, d, roleId, { orphans = false, attr = null, endedSession = null } = {}) {
  const file = activatedPath(d, roleId);
  if (!fs5.existsSync(file)) return null;
  const hash = hashContent(fs5.readFileSync(file, "utf8"));
  const all = listInstances(store);
  const mine = all.filter((i) => i.role_id === roleId && i.activated_hash === hash);
  const needed = mine.filter((i) => NEEDS_ACTIVATION.includes(i.state) && !(endedSession && i.state === "COMPLETED" && i.session_id === endedSession));
  const retained = mine.filter((i) => retainedForRelaunch(i, { endedSession }));
  if (needed.length || retained.length) return { kept: true, file: path5.relative(d.active, file), needed: needed.map((i) => i.instance_id), retained: retained.map((i) => i.instance_id) };
  const owner = all.filter((i) => i.role_id === roleId && i.activated_hash === hash).sort((a, b) => b.last_seq - a.last_seq)[0] ?? null;
  if (!owner && !orphans) return { kept: true, unrecognised: true };
  fs5.unlinkSync(file);
  const payload = { event: "instance_cleanup", instance_id: owner?.instance_id ?? null, role_id: roleId, activation_file: path5.relative(d.active, file), removed_hash: hash, reason: owner ? "no open instance needs this activation" : "unrecognised activation file" };
  store.appendInTx({ kind: "lifecycle", action: ACTION, sprint_id: owner?.sprint_id ?? store.getMeta("current_sprint"), task_id: owner?.task_id ?? null, correlation_id: owner ? CORR(owner.instance_id) : null, ...sys, ...attr ?? {}, payload });
  return { kept: false, removed: path5.relative(d.active, file), owner: owner?.instance_id ?? null };
}
function cancelSpecialist(store, { args: args2, authz, dirs, now = nowIso() }) {
  const d = dirsOf(dirs);
  const id = resolveId(args2);
  if (String(args2.reason ?? "").trim().length < 5) throw err("INVALID", "reason required");
  return store.tx(() => {
    const inst = loadInstance(store, id);
    if (!inst) throw err("INVALID", `unknown instance ${id}`);
    if (!OPEN_STATES.includes(inst.state)) throw err("INVALID_TRANSITION", `cannot cancel an instance that is ${inst.state}`);
    const stopRequired = SLOT_STATES.includes(inst.state);
    const r = _transition(store, id, "CANCELLED", { reason: args2.reason, fields: { cancelled_by: authz?.agent_type ?? "atlas", cancel_authorization_event: authz?.gate_event ?? null, stop_required: stopRequired, cancelled_at: now } });
    const cleanup = inst.role_id ? _cleanupActivation(store, d, inst.role_id) : null;
    return {
      instance: r.instance,
      stop_required: stopRequired,
      runtime_agent_id: inst.runtime_agent_id,
      cleanup,
      note: stopRequired ? `the runtime agent ${inst.runtime_agent_id ?? "(not yet bound)"} may still be running: call TaskStop with that task_id` : null
    };
  });
}
function validateDeliverable(inst, policy) {
  const problems = [];
  if (inst.state !== "COMPLETED") problems.push(`instance is ${inst.state}, not COMPLETED`);
  if (!inst.result_ref) problems.push("no completion event recorded");
  if (!inst.runtime_agent_id) problems.push("no runtime agent id bound");
  if (!inst.transcript_path) problems.push("no runtime transcript path recorded");
  if ((inst.output_chars ?? 0) < policy.min_output_chars) problems.push(`output is ${inst.output_chars ?? 0} chars, below min_output_chars ${policy.min_output_chars}`);
  if (TURN_LIMIT_RE.test(inst.output ?? "")) problems.push("output is a turn-limit stop notice, not a deliverable");
  return problems;
}
function retireSpecialist(store, { args: args2, authz, policy, dirs, now = nowIso() }) {
  const d = dirsOf(dirs);
  const id = resolveId(args2);
  return store.tx(() => {
    const inst = loadInstance(store, id);
    if (!inst) throw err("INVALID", `unknown instance ${id}`);
    const by = { retired_by: authz?.agent_type ?? "atlas", retire_authorization_event: authz?.gate_event ?? null, note: args2.note ?? null, retired_at: now };
    let outcome = "RETIRED", problems = [];
    if (inst.state === "COMPLETED") {
      problems = validateDeliverable(inst, policy);
      if (args2.accept === false) problems.push(`rejected by ${by.retired_by}: ${args2.note ?? "no note"}`);
      if (problems.length) {
        _transition(store, id, "FAILED", { reason: `deliverable rejected: ${problems.join("; ")}`, fields: by });
        outcome = "FAILED";
      }
      _transition(store, id, "RETIRED", { reason: problems.length ? "retired after rejected deliverable" : "deliverable accepted", fields: { ...by, accepted: !problems.length } });
    } else if (canTransition(inst.state, "RETIRED")) {
      _transition(store, id, "RETIRED", { reason: `retired from ${inst.state}: ${inst.failure_reason ?? "no deliverable"}`, fields: { ...by, accepted: false } });
      outcome = inst.state;
    } else throw err("INVALID_TRANSITION", `cannot retire an instance that is ${inst.state}; cancel it first`);
    let warning = null;
    if (isPhantom(inst)) {
      warning = `runtime agent ${inst.runtime_agent_id} was never confirmed stopped by the runtime (no TaskStop/SubagentStop/SessionEnd); retiring releases its slot on Atlas's attestation`;
      _annotate(store, id, "instance_stop_confirmed", { stop_confirmed: true, stop_confirmed_by: "retire_specialist", attested: true, runtime_agent_id: inst.runtime_agent_id, reason: warning });
    }
    const cleanup = inst.role_id ? _cleanupActivation(store, d, inst.role_id) : null;
    const final = loadInstance(store, id);
    return { instance: final, outcome, accepted: outcome === "RETIRED" && final.accepted === true, problems, result_ref: inst.result_ref, cleanup, warning };
  });
}
function _reconcileStates(store, { policy, dirs, now = Date.now(), attr = null }) {
  const d = dirsOf(dirs);
  const out = { failed: [], timed_out: [], stop_required: [], phantoms: [] };
  for (const i of listInstances(store)) {
    if (i.state === "STARTING" && now - Date.parse(i.started_at) > policy.starting_grace_seconds * 1e3) {
      _transition(store, i.instance_id, "FAILED", { reason: `no SubagentStart within ${policy.starting_grace_seconds}s of admission (inferred by reconciliation, not reported by the runtime)`, fields: { inferred: true, stop_required: !!i.runtime_agent_id }, attr });
      _release(store, d, i, attr);
      out.failed.push(i.instance_id);
      if (i.runtime_agent_id) out.stop_required.push({ instance_id: i.instance_id, runtime_agent_id: i.runtime_agent_id });
    } else if (i.state === "ACTIVE") {
      const limit = (i.constraints?.timeout_minutes ?? policy.default_timeout_minutes) * 6e4;
      if (now - Date.parse(i.active_at) > limit) {
        _transition(store, i.instance_id, "TIMED_OUT", { reason: `exceeded advisory timeout of ${limit / 6e4} min without SubagentStop (inferred by reconciliation)`, fields: { inferred: true, stop_required: true, advisory: true }, attr });
        _release(store, d, i, attr);
        out.timed_out.push(i.instance_id);
        if (i.runtime_agent_id) out.stop_required.push({ instance_id: i.instance_id, runtime_agent_id: i.runtime_agent_id });
      }
    }
  }
  out.phantoms = phantoms(listInstances(store));
  return out;
}
function reconcile(store, { policy, dirs, now = Date.now(), attr = null }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const r = _reconcileStates(store, { policy, dirs: d, now, attr });
    r.cleaned = [];
    if (fs5.existsSync(d.activated)) {
      for (const ent of fs5.readdirSync(d.activated, { withFileTypes: true })) {
        if (ent.name.startsWith(".") && ent.name.endsWith(".tmp")) {
          const f = path5.join(d.activated, ent.name);
          if (now - fs5.statSync(f).mtimeMs > 6e4) {
            fs5.unlinkSync(f);
            r.cleaned.push(ent.name);
          }
          continue;
        }
        if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
        const c = _cleanupActivation(store, d, ent.name.replace(/\.md$/, ""), { orphans: true, attr });
        if (c && c.kept === false) r.cleaned.push(c.removed);
      }
    }
    return r;
  });
}
function classifyAgentName(name, dirs) {
  const d = dirsOf(dirs);
  name = plainAgent(name);
  if (!ID_RE.test(String(name ?? ""))) return "other";
  if (fs5.existsSync(stagedPath(d, name)) || fs5.existsSync(activatedPath(d, name))) return "specialist";
  if (fs5.existsSync(path5.join(d.active, `${name}.md`))) return "role";
  return "other";
}
function admitLaunch(store, { target: target2, prompt, caller, sessionId, toolUseId, policy, dirs, attr = null, now = nowIso() }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    _reconcileStates(store, { policy, dirs: d, now: Date.parse(now), attr });
    const sprintId = store.getMeta("current_sprint");
    const m = MARKER_RE.exec(String(prompt ?? ""));
    const id = m?.[1] ?? null;
    const deny = (reason2, fields = {}) => {
      _violation(store, { sprintId, instanceId: id, reason: reason2, attr, fields: { target: target2, caller, session_id: sessionId, tool_use_id: toolUseId, ...fields } });
      return { allow: false, reason: reason2, instance_id: id };
    };
    if (!policy.launchers.includes(caller)) return deny(`only ${policy.launchers.join("|")} may launch a specialist (caller: ${caller})`);
    if (!id) return deny(`prompt lacks the ${marker("<instance_id>")} marker; launch through request_specialist \u2192 review_recruitment \u2192 activate_specialist`);
    const inst = loadInstance(store, id);
    if (!inst) return deny(`unknown instance ${id}`);
    if (inst.sprint_id !== sprintId) return deny(`instance ${id} belongs to sprint ${inst.sprint_id}, current is ${sprintId}`);
    if (inst.state !== "APPROVED") return deny(`instance ${id} is ${inst.state}, not APPROVED`);
    if (inst.role_id !== target2) return deny(`instance ${id} was approved for ${inst.role_id ?? "(no role)"}, not ${target2}`);
    if (!inst.activated_hash) return deny(`instance ${id} is approved but not activated`);
    const file = activatedPath(d, target2);
    if (!fs5.existsSync(file)) return deny(`activation file for ${target2} is missing`);
    if (hashContent(fs5.readFileSync(file, "utf8")) !== inst.activated_hash) return deny(`activation file for ${target2} does not match the hash recorded at activation`);
    const staged = stagedPath(d, target2);
    if (!fs5.existsSync(staged) || hashFile(staged) !== inst.definition_hash) return deny(`staged definition ${target2} changed since approval`);
    const all = listInstances(store);
    if (slotsInUse(all) >= policy.max_concurrent) return deny(`max_concurrent (${policy.max_concurrent}) specialists already STARTING/ACTIVE or not confirmed stopped`, { slots: slotsInUse(all), phantoms: phantoms(all) });
    if (all.some((i) => i.state === "STARTING" && i.role_id === target2 && i.session_id === sessionId)) return deny(`another ${target2} instance is still STARTING in this session; runtime attribution would be ambiguous \u2014 wait for it to become ACTIVE`);
    const r = _transition(store, id, "STARTING", { reason: "launch admitted by PreToolUse hook", attr, fields: { tool_use_id: toolUseId ?? null, session_id: sessionId ?? null, launcher: caller, prompt_sha256: sha256(String(prompt)), started_at: now } });
    return { allow: true, instance_id: id, event_id: r.event.id, max_turns: inst.constraints?.max_turns ?? null };
  });
}
function recordNestedLaunch(store, { caller, callerAgentId, target: target2, sessionId, toolUseId, prompt, attr = null }) {
  return store.tx(() => _violation(store, {
    sprintId: store.getMeta("current_sprint"),
    instanceId: MARKER_RE.exec(String(prompt ?? ""))?.[1] ?? null,
    attr,
    reason: `nested recruitment denied: ${caller} (${callerAgentId ?? "no id"}) attempted to launch ${target2}`,
    fields: { target: target2, caller, session_id: sessionId, tool_use_id: toolUseId }
  }));
}
function bindLaunch(store, { toolUseId, agentId, resolvedModel = null, dirs, attr = null }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const inst = findByToolUse(store, toolUseId);
    if (!inst) return null;
    if (inst.runtime_agent_id && agentId && inst.runtime_agent_id !== agentId) {
      _transition(store, inst.instance_id, "FAILED", { reason: `runtime identity mismatch: SubagentStart bound ${inst.runtime_agent_id}, Agent tool returned ${agentId}`, attr, fields: { stop_required: true, conflicting_agent_id: agentId } });
      _release(store, d, inst, attr);
      return { instance_id: inst.instance_id, mismatch: true, stop_required: [inst.runtime_agent_id, agentId] };
    }
    _annotate(store, inst.instance_id, "instance_bind", { runtime_agent_id: agentId ?? inst.runtime_agent_id ?? null, resolved_model: resolvedModel, tool_use_id: toolUseId, bound_by: "PostToolUse" }, attr);
    return { instance_id: inst.instance_id, mismatch: false };
  });
}
function _release(store, d, inst, attr) {
  return inst?.role_id ? _cleanupActivation(store, d, inst.role_id, { attr }) : null;
}
function failLaunch(store, { toolUseId, error, dirs, policy = DEFAULT_POLICY, attr = null }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const inst = findByToolUse(store, toolUseId);
    if (!inst || inst.state !== "STARTING") return null;
    const text = String(error ?? "unknown").slice(0, 300);
    const cap = policy?.max_launch_refusals ?? DEFAULT_POLICY.max_launch_refusals;
    const refusals = (inst.launch_refusals ?? 0) + 1;
    const returnable = !inst.runtime_agent_id && RUNTIME_LOADING_FAILURE.test(text);
    if (returnable && refusals <= cap) {
      _transition(store, inst.instance_id, "APPROVED", {
        attr,
        reason: `launch refused before any runtime started (refusal ${refusals} of ${cap}); the admission is returned, not spent: Agent tool failed: ${text}`,
        fields: { launch_refusals: refusals, refused_tool_use_id: toolUseId ?? null }
      });
      _annotate(store, inst.instance_id, "launch_refused", {
        role_id: inst.role_id,
        activated_hash: inst.activated_hash,
        launch_refusals: refusals,
        max_launch_refusals: cap,
        runtime_error: text,
        refused_tool_use_id: toolUseId ?? null,
        reason: "the runtime had not loaded this definition yet, which is the one launch failure a later turn fixes. The admission is still APPROVED and the activation is kept: launch THIS instance from a LATER turn. Do not request a new specialist."
      }, attr);
      return { instance_id: inst.instance_id, relaunchable: true, state: "APPROVED", launch_refusals: refusals, max_launch_refusals: cap };
    }
    const exhausted = returnable && refusals > cap;
    _transition(store, inst.instance_id, "FAILED", {
      attr,
      reason: exhausted ? `Agent tool failed: ${text} (refused ${refusals} times without ever reaching a runtime; max_launch_refusals ${cap} is exhausted, so the admission is not returned again)` : `Agent tool failed: ${text}`,
      fields: { launch_refusals: refusals, ...exhausted ? { relaunch_exhausted: true } : {} }
    });
    const cleanup = _release(store, d, inst, attr);
    if (cleanup?.retained?.includes(inst.instance_id)) {
      _annotate(store, inst.instance_id, "activation_retained", {
        role_id: inst.role_id,
        activated_hash: inst.activated_hash,
        activation_file: cleanup.file ?? null,
        reason: "the launch failed because the runtime had not loaded the definition yet, which is the one failure a later turn fixes; the activation file is kept so that turn has something to launch. Launch from a LATER turn than the activation, not from this one."
      }, attr);
    }
    return inst.instance_id;
  });
}
function instanceForTask(store, taskId) {
  return taskId ? listInstances(store).find((i) => i.runtime_agent_id === taskId) ?? null : null;
}
function _confirmStop(store, inst, by, attr, extra = {}) {
  return _annotate(store, inst.instance_id, "instance_stop_confirmed", { stop_confirmed: true, stop_confirmed_by: by, runtime_agent_id: inst.runtime_agent_id, reason: `${by} observed for ${inst.runtime_agent_id} after inferred ${inst.state}`, ...extra }, attr);
}
function stoppedByLauncher(store, { taskId, caller = "atlas", policy = DEFAULT_POLICY, dirs, attr = null }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const inst = instanceForTask(store, taskId);
    if (!inst) return null;
    if (!(policy.launchers ?? DEFAULT_POLICY.launchers).includes(caller)) {
      _violation(store, { sprintId: inst.sprint_id, instanceId: inst.instance_id, attr, reason: `TaskStop on specialist task ${taskId} issued by ${caller}, not a policy launcher; ignored`, fields: { event_override: "foreign_taskstop", task_id: taskId, caller } });
      return { instance_id: inst.instance_id, foreign: true, caller };
    }
    if (SLOT_STATES.includes(inst.state)) {
      _transition(store, inst.instance_id, "CANCELLED", { reason: "TaskStop issued by the launcher", attr, fields: { stop_required: false, stop_confirmed: true, stop_confirmed_by: "TaskStop" } });
      _release(store, d, inst, attr);
      return { instance_id: inst.instance_id, cancelled: true };
    }
    if (isPhantom(inst)) {
      _confirmStop(store, inst, "TaskStop", attr);
      return { instance_id: inst.instance_id, stop_confirmed: true };
    }
    return { instance_id: inst.instance_id, ignored: true, state: inst.state };
  });
}
function onSubagentStart(store, { agentType: agentType2, agentId, sessionId, dirs, attr = null, now = nowIso() }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const resumed = listInstances(store).find((i) => i.state === "ACTIVE" && i.runtime_agent_id === agentId && i.resumed_at);
    if (resumed) {
      if (resumed.role_id !== agentType2) {
        _violation(store, { sprintId: resumed.sprint_id, instanceId: resumed.instance_id, attr, reason: `SubagentStart for resumed ${agentId} names agent_type ${agentType2 ?? "(none)"}, instance ${resumed.instance_id} is ${resumed.role_id}`, fields: { event_override: "malformed_start", agent_id: agentId, session_id: sessionId } });
        return { bound: false, specialist: true, stop_required: true };
      }
      _annotate(store, resumed.instance_id, "instance_resumed_start", { runtime_agent_id: agentId, session_id: sessionId, started_at: now, reason: "SubagentStart observed for a resumed instance" }, attr);
      return { bound: true, resumed: true, specialist: true, instance_id: resumed.instance_id, max_turns: resumed.constraints?.max_turns ?? null, timeout_minutes: resumed.constraints?.timeout_minutes ?? null };
    }
    const starting = listInstances(store).filter((i) => i.state === "STARTING" && i.role_id === agentType2 && i.session_id === sessionId);
    let inst = starting.find((i) => i.runtime_agent_id === agentId) ?? null;
    if (!inst) {
      const unbound = starting.filter((i) => !i.runtime_agent_id);
      if (unbound.length === 1) inst = unbound[0];
    }
    if (!inst) {
      if (classifyAgentName(agentType2, d) !== "specialist") return { bound: false, specialist: false };
      const all = listInstances(store);
      const failed = all.filter((i) => i.state === "FAILED" && i.inferred === true && i.role_id === agentType2 && i.session_id === sessionId && i.stop_confirmed !== true);
      let late = failed.find((i) => i.runtime_agent_id === agentId) ?? null;
      const unboundLate = failed.filter((i) => !i.runtime_agent_id);
      if (!late && unboundLate.length === 1) late = unboundLate[0];
      if (late || unboundLate.length > 1) {
        const target2 = late?.instance_id ?? null;
        if (late && !late.runtime_agent_id) _annotate(store, late.instance_id, "instance_late_start", { runtime_agent_id: agentId, late_started_at: now, stop_required: true, reason: `SubagentStart for ${agentId} arrived after the admission had FAILED; bound for TaskStop, not admitted` }, attr);
        _violation(store, { sprintId: store.getMeta("current_sprint"), instanceId: target2, attr, reason: `specialist ${agentType2} (${agentId}) started after its admission ${target2 ?? `(ambiguous: ${unboundLate.map((i) => i.instance_id).join(",")})`} had FAILED by reconciliation; not admitted, must be stopped`, fields: { event_override: "late_start", agent_id: agentId, session_id: sessionId, candidates: unboundLate.map((i) => i.instance_id) } });
        return { bound: false, specialist: true, late: true, instance_id: target2, agent_id: agentId, stop_required: true };
      }
      _violation(store, { sprintId: store.getMeta("current_sprint"), attr, reason: `specialist ${agentType2} (${agentId}) started without an admitted STARTING instance in session ${sessionId}`, fields: { event_override: "unbound_start", agent_id: agentId, session_id: sessionId } });
      return { bound: false, specialist: true, stop_required: true };
    }
    const r = _transition(store, inst.instance_id, "ACTIVE", { reason: "SubagentStart observed", attr, fields: { runtime_agent_id: agentId, active_at: now }, evidence: [{ type: "runtime_agent", ref: agentId }] });
    return { bound: true, specialist: true, instance_id: inst.instance_id, event_id: r.event.id, max_turns: inst.constraints?.max_turns ?? null, timeout_minutes: inst.constraints?.timeout_minutes ?? null };
  });
}
function resumeInstance(store, { instanceId, agentId, claimId, sessionId, attr = null, now = nowIso() }) {
  return store.tx(() => {
    const inst = loadInstance(store, instanceId);
    if (!inst) throw err("INVALID", `unknown instance ${instanceId}`);
    if (inst.state === "ACTIVE" && inst.runtime_agent_id === agentId) return { instance: inst, already_active: true };
    if (inst.state !== "COMPLETED") throw err("INVALID_TRANSITION", `instance ${instanceId} is ${inst.state}; only a COMPLETED instance can be resumed`);
    if (!inst.runtime_agent_id || inst.runtime_agent_id !== agentId) throw err("IDENTITY_MISMATCH", `instance ${instanceId} is bound to ${inst.runtime_agent_id ?? "no runtime agent"}, not ${agentId}; a different agent cannot take over an instance`);
    if (inst.session_id && sessionId && inst.session_id !== sessionId) throw err("INVALID_TRANSITION", `instance ${instanceId} ran in session ${inst.session_id}, not ${sessionId}`);
    const r = _transition(store, instanceId, "ACTIVE", { reason: `resumed by transport claim ${claimId}`, attr, fields: { resumed_at: now, resume_claim_id: claimId, resumes: (inst.resumes ?? 0) + 1 }, evidence: [{ type: "runtime_agent", ref: agentId }] });
    return { instance: r.instance, event_id: r.event.id, resumed: true };
  });
}
function onSubagentStop(store, { agentType: agentType2, agentId, sessionId, transcriptPath, lastMessage, policy, dirs, attr = null, now = nowIso() }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const all = listInstances(store);
    let inst = all.find((i) => SLOT_STATES.includes(i.state) && i.runtime_agent_id === agentId) ?? null;
    if (!inst) {
      const u = all.filter((i) => i.state === "STARTING" && i.role_id === agentType2 && i.session_id === sessionId && !i.runtime_agent_id);
      if (u.length === 1) inst = u[0];
    }
    if (!inst) {
      const prior = all.find((i) => i.runtime_agent_id === agentId);
      if (prior && isPhantom(prior)) {
        const admitted = !!prior.active_at && !prior.late_started_at;
        const late = String(lastMessage ?? ""), lmax = policy.max_output_store_chars;
        const kept = admitted ? {
          output: late.slice(0, lmax),
          output_chars: late.length,
          output_truncated: late.length > lmax,
          output_after_timeout: true,
          late_output_note: `the deliverable arrived after the instance had already been moved to ${prior.state} by reconciliation (inferred, not observed); it is recorded here and the state is deliberately NOT revised to COMPLETED, because "finished late" and "finished" are different facts`
        } : { output_collected: false, output_not_collected_reason: `the instance was never admitted (${prior.late_started_at ? "late start" : "no ACTIVE state was ever observed"}), so nothing it emitted afterwards is an approved deliverable (ADR-006, phantom slots)` };
        _confirmStop(store, prior, "SubagentStop", attr, { transcript_path: transcriptPath ?? null, output_sha256: sha256(late), ...kept });
        return { recorded: false, stop_confirmed: true, instance_id: prior.instance_id, state: prior.state, ...admitted ? { output_chars: late.length, output_after_timeout: true } : { output_collected: false } };
      }
      if (prior) {
        _annotate(store, prior.instance_id, "instance_duplicate", { ignored_event: "SubagentStop", current_state: prior.state, reason: `duplicate SubagentStop for ${agentId} ignored (instance is ${prior.state})` }, attr);
        return { recorded: false, duplicate: true, instance_id: prior.instance_id };
      }
      if (classifyAgentName(agentType2, d) !== "specialist") return { recorded: false, specialist: false };
      _violation(store, { sprintId: store.getMeta("current_sprint"), attr, reason: `specialist ${agentType2} (${agentId}) stopped without a bound instance`, fields: { event_override: "unbound_stop", agent_id: agentId, session_id: sessionId } });
      return { recorded: false, specialist: true };
    }
    if (agentType2 !== inst.role_id) {
      _violation(store, { sprintId: inst.sprint_id, instanceId: inst.instance_id, attr, reason: `SubagentStop for ${agentId} names agent_type ${agentType2 ?? "(none)"}, instance ${inst.instance_id} is ${inst.role_id}; completion evidence rejected`, fields: { event_override: "malformed_stop", agent_id: agentId, session_id: sessionId } });
      return { recorded: false, malformed: true, instance_id: inst.instance_id };
    }
    if (inst.state === "STARTING") _transition(store, inst.instance_id, "ACTIVE", { reason: "inferred from SubagentStop (SubagentStart not observed)", attr, fields: { runtime_agent_id: agentId, active_at: now, inferred: true } });
    const output = String(lastMessage ?? "");
    const max = policy.max_output_store_chars;
    const evidence = [{ type: "runtime_agent", ref: agentId }];
    if (transcriptPath) evidence.push({ type: "runtime_transcript", ref: transcriptPath });
    const r = _transition(store, inst.instance_id, "COMPLETED", {
      reason: "SubagentStop observed",
      attr,
      evidence,
      fields: { runtime_agent_id: agentId, transcript_path: transcriptPath ?? null, output: output.slice(0, max), output_chars: output.length, output_sha256: sha256(output), output_truncated: output.length > max, completed_at: now }
    });
    const cleanup = _release(store, d, inst, attr);
    return { recorded: true, instance_id: inst.instance_id, event_id: r.event.id, output_chars: output.length, cleanup };
  });
}
function onSessionEnd(store, { sessionId, dirs, attr = null }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const hit = [], roles = /* @__PURE__ */ new Set();
    for (const i of listInstances(store)) {
      if (i.session_id !== sessionId) continue;
      if (isPhantom(i)) {
        _confirmStop(store, i, "SessionEnd", attr);
        continue;
      }
      if (i.state === "COMPLETED") {
        if (i.role_id) roles.add(i.role_id);
        continue;
      }
      if (retainedForRelaunch(i)) {
        if (i.role_id) roles.add(i.role_id);
        continue;
      }
      if (!SLOT_STATES.includes(i.state)) continue;
      _transition(store, i.instance_id, "FAILED", { reason: "session ended without completion evidence (SessionEnd)", attr, fields: { inferred: true, stop_confirmed: true, stop_confirmed_by: "SessionEnd" } });
      hit.push(i.instance_id);
      if (i.role_id) roles.add(i.role_id);
    }
    const released = [];
    for (const role of roles) {
      const c = _cleanupActivation(store, d, role, { attr, endedSession: sessionId });
      if (c && c.kept === false) released.push(c.removed);
    }
    return { failed: hit, released };
  });
}
var ACTION, LAUNCH_ACTION, CORR, INSTANCE_RE, MARKER_RE, marker, TASK_RE, STATES, TRANSITIONS, OPEN_STATES, SLOT_STATES, PHANTOM_STATES, isPhantom, NEEDS_ACTIVATION, RUNTIME_LOADING_FAILURE, REVIEW_OUTCOMES, canTransition, DEFAULT_POLICY, sys, hashFile, hashContent, activatedPath, stagedPath, dirsOf, err, CONTROL, slotsInUse, phantoms, approvedInSprint, transition, TURN_LIMIT_RE, findByToolUse;
var init_recruitment = __esm({
  "mcp/recruitment.js"() {
    init_common();
    init_registry();
    init_paths();
    ACTION = "specialist_instance";
    LAUNCH_ACTION = "specialist_launch";
    CORR = (id) => `inst:${id}`;
    INSTANCE_RE = /^inst-[a-f0-9]{16}$/;
    MARKER_RE = /\[genesis-instance:\s*(inst-[a-f0-9]{16})\]/;
    marker = (id) => `[genesis-instance: ${id}]`;
    TASK_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;
    STATES = ["REQUESTED", "APPROVED", "DENIED", "DEFERRED", "NO_SUITABLE_SPECIALIST", "STARTING", "ACTIVE", "COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED", "RETIRED"];
    TRANSITIONS = Object.freeze({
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
    OPEN_STATES = ["REQUESTED", "DEFERRED", "APPROVED", "STARTING", "ACTIVE"];
    SLOT_STATES = ["STARTING", "ACTIVE"];
    PHANTOM_STATES = ["FAILED", "TIMED_OUT"];
    isPhantom = (i) => PHANTOM_STATES.includes(i.state) && i.inferred === true && !!i.runtime_agent_id && i.stop_confirmed !== true;
    NEEDS_ACTIVATION = ["APPROVED", "STARTING", "ACTIVE", "COMPLETED"];
    RUNTIME_LOADING_FAILURE = /agent type\s+('[^']*'\s+)?not found/i;
    REVIEW_OUTCOMES = ["APPROVED", "DENIED", "DEFERRED", "NO_SUITABLE_SPECIALIST"];
    canTransition = (from, to) => (TRANSITIONS[from] ?? []).includes(to);
    DEFAULT_POLICY = Object.freeze({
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
    sys = { attribution: "system" };
    hashFile = (file) => "def:" + sha256(fs5.readFileSync(file));
    hashContent = (s) => "act:" + sha256(s);
    activatedPath = (dirs, roleId) => path5.join(dirs.activated, `${roleId}.md`);
    stagedPath = (dirs, roleId) => path5.join(dirs.staged, `${roleId}.md`);
    dirsOf = (dirs) => {
      const d = { ...DEFAULT_DIRS, ...dirs ?? {} };
      if (!dirs?.activated) d.activated = path5.join(d.active, "genesis-active");
      return d;
    };
    err = (code, msg) => {
      const e = new Error(`${code}: ${msg}`);
      e.code = code;
      return e;
    };
    CONTROL = /* @__PURE__ */ new Set(["event", "instance_id", "state", "from", "reason"]);
    slotsInUse = (instances) => instances.filter((i) => SLOT_STATES.includes(i.state) || isPhantom(i)).length;
    phantoms = (instances) => instances.filter(isPhantom).map((i) => ({ instance_id: i.instance_id, state: i.state, runtime_agent_id: i.runtime_agent_id }));
    approvedInSprint = (instances, sprintId) => instances.filter((i) => i.sprint_id === sprintId && i.history.some((h) => h.state === "APPROVED")).length;
    transition = (store, id, to, opts) => store.tx(() => _transition(store, id, to, opts));
    TURN_LIMIT_RE = /stopped at its \d+-turn limit/i;
    findByToolUse = (store, toolUseId) => toolUseId ? listInstances(store).find((i) => SLOT_STATES.includes(i.state) && i.tool_use_id === toolUseId) ?? null : null;
  }
});

// .claude/hooks/guard.js
import fs6 from "node:fs";
import path6 from "node:path";

// .claude/hooks/_shared.js
init_paths();
import fs3 from "node:fs";
import os from "node:os";
import path3 from "node:path";
var ROOT = PROJECT_DIR;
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
function fallback(record) {
  const line = JSON.stringify({ t: (/* @__PURE__ */ new Date()).toISOString(), ...record }) + "\n";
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
function decide(decision, reason2, extra = {}) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason2, ...extra } }));
}

// .claude/hooks/guard.js
init_common();
var input = readInput();
var agentType = input.agent_type ?? null;
if (!agentType) process.exit(0);
var business = BUSINESS_AGENTS.includes(agentType);
if (!business) {
  try {
    const R = await Promise.resolve().then(() => (init_recruitment(), recruitment_exports));
    business = ["specialist", "role"].includes(R.classifyAgentName(agentType));
  } catch {
    business = true;
  }
}
if (!business) process.exit(0);
function realResolve(p) {
  let cur = path6.resolve(p), rest = [];
  while (!fs6.existsSync(cur)) {
    const parent = path6.dirname(cur);
    if (parent === cur) break;
    rest.unshift(path6.basename(cur));
    cur = parent;
  }
  try {
    cur = fs6.realpathSync(cur);
  } catch {
  }
  return path6.join(cur, ...rest);
}
var tool = input.tool_name || "";
var args = input.tool_input ?? {};
var reason = null;
var target = null;
if (tool === "Bash") {
  reason = `GUARD: ${agentType} agents cannot execute shell commands (ADR-002). Use the genesis-actions tools instead.`;
} else if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool)) {
  const p = args.file_path ?? args.notebook_path ?? "";
  target = p ? realResolve(path6.resolve(input.cwd || ROOT, p)) : "";
  const allowedRoot = realResolve(COMPANY) + path6.sep;
  const siteRoot = realResolve(path6.join(COMPANY, "site")) + path6.sep;
  if (!p) reason = `GUARD: ${agentType} agents may only write under ${allowedRoot} (no path was given).`;
  else if (!target.startsWith(allowedRoot)) reason = `GUARD: ${agentType} agents may only write under ${allowedRoot} (attempted ${target}, from the argument ${p}).`;
  else if (target.startsWith(siteRoot) || /[\\/]ventures[\\/][^\\/]+[\\/]site[\\/]/.test(target)) reason = `GUARD: ${siteRoot} is the directory that holds the published page (as does every venture's site/ folder), and publishing is founder-gated. ${agentType} agents may not write there directly (attempted ${target}). Write the page anywhere else under ${allowedRoot} and pass its HTML to deploy_site; Atlas publishes it with publish_site, which asks the founder.`;
}
if (!reason && target) {
  const ventures = realResolve(path6.join(COMPANY, "ventures")) + path6.sep;
  const bound = await withStore((store) => store.getMeta("current_sprint"));
  const mine = bound.ok ? bound.value : null;
  if (mine && fs6.existsSync(path6.join(COMPANY, "ventures", mine))) {
    const own = realResolve(path6.join(COMPANY, "ventures", mine)) + path6.sep;
    if (!target.startsWith(own)) reason = `GUARD: this chat's venture is ${mine}; ${agentType} agents may only write under ${own} (attempted ${target}). Put the file in the venture folder.`;
  } else if (target.startsWith(ventures)) reason = `GUARD: this chat has no venture bound (call begin_sprint or use_venture first), so it may not write into ${ventures} (attempted ${target}).`;
}
if (reason) {
  const record = {
    kind: "gate",
    action: tool,
    ...attribution(input),
    correlation_id: null,
    payload: { level: "prohibited", decision: "deny", summary: target ? `path=${target}` : `cmd=${String(args.command ?? "").slice(0, 120)}`, session_id: input.session_id ?? null, guard: true }
  };
  const res = await withStore((store) => {
    record.sprint_id = store.getMeta("current_sprint");
    return store.append(record).id;
  });
  if (!res.ok) fallback({ hook: "guard", error: res.error, record });
  decide("deny", reason);
}
