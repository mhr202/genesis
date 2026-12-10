// Mission control server. Reads ONLY from the store (read-only connection); never writes, and exposes no route
// that mutates anything: every handler below is a GET, and any other method is refused before it is dispatched.
// Serves the pages, /state (projection), /events (since a sequence number), /api/* (the Mission Control read
// models) and the deployed site.
//
// Access control. Phases 4.3-4.5 put private agent-to-agent mail, runtime agent ids and gate records in the
// store, and /state and /events hand back raw event payloads. Until Phase 4.8 this server had no authentication
// of any kind and bound every interface, so anything that could reach the port could read all of it. It now
// binds loopback by default and requires a shared token on every data route. This is a boundary around a local
// viewer, not an identity system: one token means one trust level, and it is the founder's.
import "../mcp/env.js";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { openStore } from "../mcp/store.js";
import * as MC from "../mcp/missioncontrol.js";
import * as M from "../mcp/messaging.js";
import * as C from "../mcp/collaboration.js";
import * as T from "../mcp/transport.js";
import { loadRegistry } from "../mcp/registry.js";
import { Operator, operatorSnapshot } from "../mcp/operator.js";
import * as OUT from "../mcp/outreach.js";
import * as DESK from "../mcp/desk.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE = process.env.GENESIS_STATE_DIR || path.join(ROOT, ".genesis");
const COMPANY = process.env.GENESIS_COMPANY_DIR || path.join(ROOT, "company");
const GATES_FILE = process.env.GENESIS_GATES_FILE || path.join(ROOT, "gates.json");
const PORT = Number(process.env.GENESIS_PORT || 4747);
// Loopback unless the operator says otherwise. Running on localhost is not a security boundary by itself, but
// binding every interface by default made one impossible, and widening it is now a deliberate, visible act.
// Deliberate is not the same as safe: there is no TLS here, so a non-loopback bind puts private agent mail and a
// bearer token on the wire in cleartext. One env var was too cheap a way to ask for that, so widening the bind
// now needs a second, explicit opt-in and is otherwise refused back to loopback with the reason said out loud.
const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const WANT_HOST = process.env.GENESIS_HOST || "127.0.0.1";
export const bindRefusal = !LOOPBACK.has(WANT_HOST) && process.env.GENESIS_ALLOW_NETWORK_BIND !== "1"
  ? `GENESIS_HOST=${WANT_HOST} is not loopback and GENESIS_ALLOW_NETWORK_BIND=1 was not set. There is no TLS here: `
    + `a non-loopback bind sends private agent messages and the dashboard token over the network in cleartext. `
    + `Bound to 127.0.0.1 instead.`
  : null;
const HOST = bindRefusal ? "127.0.0.1" : WANT_HOST;
// A-L4: true only when the bind actually left loopback, which is the only case a Secure cookie helps and the
// only case a browser would still accept one (the dashboard speaks plain http).
export const SECURE_COOKIE = !LOOPBACK.has(HOST);
const DB = path.join(STATE, "genesis.db");
const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".png": "image/png", ".svg": "image/svg+xml" };

let store = null;
function getStore() {
  if (!fs.existsSync(DB)) return null;
  if (!store) store = openStore(DB, { readonly: true });
  return store;
}
const EMPTY = { events: 0, last_seq: 0, revenue: null, spend: null, customers: null, actions: null, gates: null, pending_gates: [], chain: { ok: null, count: 0 }, sprints: {}, note: "no store yet — run a sprint or `npm run migrate`" };

// ---------- the trust boundary ----------
// 32 random bytes, kept in a credential directory at mode 0600 and printed once at startup. An env var overrides
// it so a test or a deployment can supply its own. If the credential directory cannot be written the token still
// exists, in memory only, because serving private mail unauthenticated is never the fallback.

// Console output only: a path inside the project is shown relative to it, one outside it is shown as it is,
// because "../../../../private/tmp/…" is harder to read than the absolute path it resolves to.
const shortPath = (p) => { const r = path.relative(ROOT, p); return r.startsWith("..") ? p : r; };

// ---------- credential custody policy (Phase 4.9s fallback hardening) ----------
// Two startup modes decide WHERE the credential may live and whether that location is trustworthy. The default
// is the safe one: nothing infers "secure" from an env var being set, and an accidentally launched dashboard
// fails closed rather than silently minting a live credential into an agent-readable directory.
//
//   service      (DEFAULT, fail-closed) — any real/shared deployment. REQUIRES an explicit GENESIS_TOKEN_DIR and
//                refuses to start unless that directory is genuinely isolated from the agent at the OS level:
//                it must exist, be owned by THIS process's own uid, be mode 0700 (no group/other access), and
//                NOT be custodied by the same uid as the agent execution identity. A 0700 directory is not
//                isolation when the dashboard and the agent run as the same user, so that case is refused — it
//                is exactly the single-uid posture Step 1 proved is not a boundary. No credential is created,
//                read, or rotated until every check passes.
//   development  (explicit opt-in) — single-uid local dev and the test suite. Keeps the historical
//                GENESIS_TOKEN_DIR || STATE behaviour so `npm run dashboard` and the tests work unchanged, but
//                says out loud, every start, that the credential has NO OS isolation on this host.
//
// GENESIS_TOKEN_DIR still points the launchd service (docs/deploy/dashboard-service/) at its isolated dir; the
// installed daemon runs as a dedicated uid whose GENESIS_TOKEN_DIR it owns 0700 and whose agent identity (the
// store owner) is a different uid, so it passes service mode without any plist change.
const MODE = (() => {
  const raw = (process.env.GENESIS_DASHBOARD_MODE || "service").trim().toLowerCase();
  if (raw === "service" || raw === "production" || raw === "prod") return "service";
  if (raw === "development" || raw === "dev" || raw === "test") return "development";
  console.error(`[genesis] refusing to start: GENESIS_DASHBOARD_MODE=${JSON.stringify(process.env.GENESIS_DASHBOARD_MODE)} is not one of service | development.`);
  throw new Error("invalid GENESIS_DASHBOARD_MODE");
})();
// The agent execution identity is whoever owns the store the agent writes. An explicit GENESIS_AGENT_UID wins
// (testable, and unambiguous in a deployment); otherwise it is the owner of the state directory.
// NOTE: both inputs are operator-asserted, not cross-validated — a deliberately false GENESIS_AGENT_UID, or a
// GENESIS_STATE_DIR pointed at a dir owned by some other uid, can defeat the same-uid refusal below. That is
// outside the threat this gate targets (an ACCIDENTAL launch with nothing set, which still fails closed): it
// is a known limitation, documented in docs/audits/.../credential-fallback-analysis.md. The installer sets
// GENESIS_AGENT_UID to the real founder uid, so the deployed service is unaffected.
function agentIdentityUid() {
  const envUid = process.env.GENESIS_AGENT_UID;
  if (envUid !== undefined && envUid !== "") {
    const n = Number(envUid);
    if (Number.isInteger(n) && n >= 0) return n;
    console.error(`[genesis] refusing to start: GENESIS_AGENT_UID=${JSON.stringify(envUid)} is not a non-negative integer.`);
    throw new Error("invalid GENESIS_AGENT_UID");
  }
  try { return fs.statSync(STATE).uid; } catch { return null; }
}
// Resolve the credential directory under the active mode, performing every safety check BEFORE any token is
// minted. Returns { dir, createParent }; createParent is false in service mode so the service never creates the
// credential directory itself (it must be provisioned, owned, and locked down by the installer out of band).
function resolveTokenDir() {
  const explicit = process.env.GENESIS_TOKEN_DIR;
  const procUid = typeof process.getuid === "function" ? process.getuid() : null;
  if (MODE === "development") {
    const dir = explicit || STATE;
    console.error(
      `[genesis] DEVELOPMENT MODE — the dashboard credential at ${shortPath(path.join(dir, "dashboard.token"))} has NO OS isolation: `
      + `the dashboard and local agents run as the same uid (${procUid ?? "n/a"}), so any process at that uid can read it. `
      + `This is a single-uid development posture, not a boundary. For a shared or production deployment run the dashboard as a `
      + `dedicated service user with GENESIS_DASHBOARD_MODE=service and an isolated GENESIS_TOKEN_DIR (docs/deploy/dashboard-service/).`);
    return { dir, createParent: true };
  }
  // service mode — fail closed. Mint nothing until every check passes; never print the credential.
  const fail = (why) => { console.error(`[genesis] refusing to start (service mode): ${why}`); throw new Error("unsafe credential custody"); };
  if (!explicit) fail("GENESIS_TOKEN_DIR is required in service mode; it must name a directory owned by this service's own OS user, mode 0700, and unreadable by the agent uid. Refusing to mint a credential in the shared store directory. Set GENESIS_DASHBOARD_MODE=development for a single-uid local run.");
  let st;
  try { st = fs.statSync(explicit); } catch (e) { return fail(`GENESIS_TOKEN_DIR does not exist (${e.code ?? e.message}); it must be created, owned by this service user, mode 0700, before the service starts.`); }
  if (!st.isDirectory()) fail("GENESIS_TOKEN_DIR is not a directory.");
  if (procUid === null) fail("cannot determine this process's uid to validate credential custody.");
  if (st.uid !== procUid) fail(`GENESIS_TOKEN_DIR is owned by uid ${st.uid}, not by this service's uid ${procUid}; the directory that holds the credential must be owned by the service that mints it.`);
  if ((st.mode & 0o077) !== 0) fail(`GENESIS_TOKEN_DIR is mode ${(st.mode & 0o777).toString(8)}; it must be 0700 (no group or other access) so no other account can read the credential.`);
  const agentUid = agentIdentityUid();
  if (agentUid === null) fail("cannot determine the agent execution identity (set GENESIS_AGENT_UID, or ensure GENESIS_STATE_DIR exists) to prove the credential directory is isolated from the agent.");
  if (agentUid === procUid) fail(`the credential directory and the agent execution identity are the same uid (${procUid}); mode 0700 is NOT OS isolation when the dashboard and the agent run as the same user. Run the dashboard as a dedicated service user whose uid differs from the agent's, or use GENESIS_DASHBOARD_MODE=development for a single-uid local run.`);
  return { dir: explicit, createParent: false };
}
const { dir: TOKEN_DIR, createParent: TOKEN_DIR_CREATE } = resolveTokenDir();
const TOKEN_FILE = path.join(TOKEN_DIR, "dashboard.token");
function loadToken() {
  const env = process.env.GENESIS_DASHBOARD_TOKEN;
  // Held to the same 32 characters as a token file. A 16-character token was the weakest path into a server that
  // has no failed-attempt throttling, and it was inconsistent with both the generated token and the file.
  if (env && env.length >= 32) return { token: env, source: "GENESIS_DASHBOARD_TOKEN" };
  if (env) console.error(`  GENESIS_DASHBOARD_TOKEN ignored: ${env.length} characters, 32 required.`);
  try {
    const t = fs.readFileSync(TOKEN_FILE, "utf8").trim();
    if (t.length >= 32) return { token: t, source: shortPath(TOKEN_FILE) };
  } catch { /* no token yet */ }
  const t = crypto.randomBytes(32).toString("hex");
  try {
    // Development mode may create the credential dir (the historical convenience). Service mode never does: the
    // directory was validated to already exist, owned 0700 by this service, before we reached a mint.
    if (TOKEN_DIR_CREATE) fs.mkdirSync(path.dirname(TOKEN_FILE), { recursive: true });
    fs.writeFileSync(TOKEN_FILE, `${t}\n`, { mode: 0o600 });
    fs.chmodSync(TOKEN_FILE, 0o600);
    return { token: t, source: shortPath(TOKEN_FILE) };
  } catch (e) { return { token: t, source: `memory only (${TOKEN_FILE} is not writable: ${e.code ?? e.message})` }; }
}
let AUTH = loadToken();
const COOKIE = "genesis_mc";
// S4: rotation. SIGHUP re-mints the token and writes it back, so the previous credential — the old
// file contents and any cookie carrying it — stops validating at once (tokenOk compares to the new
// AUTH.token). Restart is unchanged: loadToken reuses the file, so the founder's session survives a
// restart but not an explicit rotation, which is the distinction the mandate asks for.
function rotateToken() {
  const t = crypto.randomBytes(32).toString("hex");
  try { fs.writeFileSync(TOKEN_FILE, `${t}\n`, { mode: 0o600 }); fs.chmodSync(TOKEN_FILE, 0o600); AUTH = { token: t, source: shortPath(TOKEN_FILE) }; }
  catch (e) { AUTH = { token: t, source: `memory only (${e.code ?? e.message})` }; }
  return AUTH;
}
// Registered at module scope, not inside the listen callback, so the signal is handled the moment the module is
// loaded (a server run as `node dashboard/server.js`, a launchd service, or an import under test). Sending the
// process SIGHUP with no handler installed would terminate it, which is the opposite of a rotation.
// S1/Phase 4.9s: the raw token is NOT printed to stdout. Under the Option A LaunchDaemon stdout is captured to
// a log file, and a credential written there is a second on-disk copy whose only protection is the log dir's
// mode \u2014 too fragile a basis for the isolation claim. We print the /auth URL and the token-file path instead;
// the holder reads the value from that file (0600, service user), never from a log.
process.on("SIGHUP", () => { rotateToken(); console.log(`  token rotated (SIGHUP) \u2192 http://${HOST}:${PORT}/auth   new token in ${AUTH.source}`); });

// A credential reaches a data route as a bearer header or as the cookie /auth issues — never as ?t=. A token in
// a query string lands in every intermediary's access log and in the browser's history; /auth exists precisely so
// that the one URL-borne token is spent once and exchanged. Nothing in the UI or the evidence tools used ?t= on a
// data route, so removing it costs nothing.
function presented(req) {
  const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? "");
  if (bearer) return bearer[1].trim();
  const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]*)`).exec(req.headers.cookie ?? "");
  // An invalid percent sequence makes decodeURIComponent throw, and this runs before the auth gate: attacker
  // input must not be able to reach throwing code ahead of authentication. A cookie that will not decode is
  // simply not a credential.
  if (cookie) { try { return decodeURIComponent(cookie[1]); } catch { return null; } }
  return null;
}
function tokenOk(given) {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given), b = Buffer.from(AUTH.token);
  // Length is compared first because timingSafeEqual throws on a mismatch. The token's length is not a secret.
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ---------- the network boundary (A-M2 / T3a) ----------
// A request's Host is validated before any branch, so the pre-auth /site and /auth surfaces are no longer
// reachable under a foreign name. The threat is DNS rebinding: an attacker points evil.example at 127.0.0.1
// and the founder's browser then speaks to this server as a same-site client of evil.example. The gate is an
// ALLOW-LIST of exact host literals. It is not canonicalisation: 0177.0.0.1, 127.0.0.1. and 0x7f.0.0.1 are
// rejected precisely because none of them is literally an allowed string, which is the safe way to handle
// alternate representations. Origin and Sec-Fetch-Site are secondary signals checked only when present;
// Host is primary, because Origin is absent on top-level navigation and forgeable off-browser.
const ALLOWED_HOSTS = new Set([
  "127.0.0.1", "localhost", "::1", "[::1]",
  ...(LOOPBACK.has(HOST) ? [] : [HOST.toLowerCase(), HOST.replace(/^\[|\]$/g, "").toLowerCase(), `[${HOST.replace(/^\[|\]$/g, "").toLowerCase()}]`]),
  ...String(process.env.GENESIS_ALLOWED_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
]);
// A forwarded host header is believed ONLY behind an explicitly declared trusted proxy. Absent that opt-in it
// is never read, so it cannot grant access it would not otherwise have — the real connection's Host governs.
const TRUST_PROXY = process.env.GENESIS_TRUSTED_PROXY === "1";
function hostName(raw) {
  if (raw === undefined || raw === null) return null;
  let h = String(raw).trim().toLowerCase().replace(/\.$/, "");
  if (h === "") return null;
  if (h.startsWith("[")) { const i = h.indexOf("]"); return i === -1 ? h : h.slice(0, i + 1); }
  const c = h.indexOf(":"); return c === -1 ? h : h.slice(0, c);
}
function hostAllowed(h) { return h !== null && (ALLOWED_HOSTS.has(h) || ALLOWED_HOSTS.has(`[${h}]`) || ALLOWED_HOSTS.has(h.replace(/^\[|\]$/g, ""))); }
// Returns a refusal reason, or null when the request may proceed.
function networkRefusal(req) {
  let hostCount = 0;
  for (let i = 0; i < req.rawHeaders.length; i += 2) if (req.rawHeaders[i].toLowerCase() === "host") hostCount++;
  if (hostCount > 1) return "duplicate Host header";
  const host = TRUST_PROXY && req.headers["x-forwarded-host"]
    ? hostName(String(req.headers["x-forwarded-host"]).split(",")[0])
    : hostName(req.headers.host);
  if (host === null) return "missing Host header";
  if (!hostAllowed(host)) return `Host ${host} is not an allowed host`;
  const origin = req.headers.origin;
  if (origin && origin !== "null") { const oh = hostName(origin.replace(/^[a-z]+:\/\//, "")); if (!hostAllowed(oh)) return `Origin ${origin} is cross-origin`; }
  if (req.headers["sec-fetch-site"] === "cross-site") return "Sec-Fetch-Site: cross-site";
  return null;
}

// ---------- bounded, validated query parameters ----------
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9:._@-]{0,120}$/;
class BadRequest extends Error {}
function id(url, name, { required = false } = {}) {
  const v = url.searchParams.get(name);
  if (v === null || v === "") { if (required) throw new BadRequest(`${name} is required`); return null; }
  if (!ID_RE.test(v)) throw new BadRequest(`${name} is not a valid identifier`);
  return v;
}
function num(url, name, dflt, max) {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === "") return dflt;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new BadRequest(`${name} must be a positive integer`);
  return Math.min(n, max); // clamped, never refused: a caller asking for too much gets the maximum page
}
function cursor(url) {
  const raw = url.searchParams.get("cursor");
  if (raw === null || raw === "") return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new BadRequest("cursor must be a non-negative integer");
  return n;
}
function oneOf(url, name, allowed) {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return null;
  if (!allowed.includes(v)) throw new BadRequest(`${name} must be one of ${allowed.join(", ")}`);
  return v;
}

// ---------- one cached snapshot per (sprint, store length) ----------
// Every view is a projection of the same scan, so a page that opens six panels scans once. The key is the
// store's own row count: the store is append-only, so a changed count is the only way the answer can change.
let snapCache = null;
// The gate file's modification time is part of the key. The snapshot is keyed on the store's row count, which is
// sound for recorded rows, but a policy is read from disk and can change while the store is idle — and a view
// that reports "within policy" against a policy that no longer exists is a misleading record.
const gatesStamp = () => { try { return fs.statSync(GATES_FILE).mtimeMs; } catch { return 0; } };
function policies() {
  const read = (f) => { try { return f(GATES_FILE); } catch { return undefined; } };
  return { messaging: read(M.loadPolicy) ?? M.DEFAULT_POLICY, collaboration: read(C.loadPolicy) ?? C.DEFAULT_POLICY, transport: read(T.loadPolicy) ?? T.DEFAULT_POLICY };
}
function views(url) {
  const s = getStore();
  if (!s) return null;
  const sprint = selectedSprint(url, s);
  const count = s.count();
  const gates = gatesStamp();
  if (!snapCache || snapCache.count !== count || snapCache.sprint !== sprint || snapCache.gates !== gates) {
    snapCache = { count, sprint, gates, snap: MC.snapshot(s, { sprintId: sprint }), meta: MC.sprintMeta(s, sprint), policies: policies() };
  }
  return { store: s, ...snapCache };
}
// ---------- tenancy: which venture a request is about ----------
// ?sprint=<id> picks a venture; without it, the most recently started one. Each venture's files live in
// company/ventures/<id>/; ventures from before that layout (no such folder) read the company root.
const SPRINT_RE = /^sprint-[A-Za-z0-9-]{1,80}$/;
// A malformed ?sprint is a 400 (id() throws); a well-formed one that names nothing is an empty venture, never
// a fallback to another venture's data.
function selectedSprint(url, s = getStore()) {
  const q = id(url, "sprint");
  if (q) return q;
  return s ? s.getMeta("current_sprint") ?? null : null;
}
const ventureRoot = (sprint) => {
  if (!sprint || !SPRINT_RE.test(sprint)) return { dir: COMPANY, legacy: true };
  const d = path.join(COMPANY, "ventures", sprint);
  return fs.existsSync(d) ? { dir: d, legacy: false } : { dir: COMPANY, legacy: true };
};
function venturesApi() {
  const s = getStore(); if (!s) return [200, { current: null, ventures: [] }];
  const starts = new Map(), bound = s.sprintSessions();
  for (const e of s.events({ kind: "system", limit: 10000 })) if (e.payload?.message === "sprint started" && !starts.has(e.sprint_id)) starts.set(e.sprint_id, e);
  const p = s.projection();
  const ventures = s.sprintIds().filter((id) => id !== "(none)").map((id) => {
    const st = starts.get(id), x = p.sprints[id] ?? {}, vp = s.projection({ sprintId: id });
    return { sprint_id: id, name: st?.payload?.name ?? id, idea: st?.payload?.idea ?? null, run_mode: s.getMeta(`sprint_mode:${id}`) ?? st?.payload?.run_mode ?? null, started_at: st?.ts ?? x.first_ts ?? null,
      last_activity_at: x.last_ts ?? null, events: x.events ?? 0, chats: (bound[id] ?? []).length, has_folder: !ventureRoot(id).legacy,
      revenue_verified: vp.revenue?.live?.verified ?? 0, pending_gates: vp.gates?.pending ?? 0 };
  }).sort((a, b) => String(b.last_activity_at).localeCompare(String(a.last_activity_at)));
  return [200, { current: s.getMeta("current_sprint") ?? null, ventures }];
}
// Staged landing pages for one venture (deploy_site rows) and whether each digest is the one being served.
function sitesApi(url) {
  const s = getStore(); if (!s) return [200, { sprint: null, sites: [] }];
  const sprint = selectedSprint(url, s), v = ventureRoot(sprint);
  const served = (() => { try { return crypto.createHash("sha256").update(fs.readFileSync(path.join(v.legacy ? COMPANY : v.dir, "site", "index.html"))).digest("hex"); } catch { return null; } })();
  const sites = s.events({ kind: "action", sprintId: sprint ?? undefined, limit: 5000 })
    .filter((e) => e.action === "deploy_site" && e.lifecycle === "succeeded" && e.payload?.result?.artifact_hash)
    .map((e) => ({ digest: e.payload.result.artifact_hash, bytes: e.payload.result.bytes ?? null, staged_at: e.ts, event_id: e.id, live: e.payload.result.artifact_hash === served }));
  return [200, { sprint, served_digest: served, url: served ? (v.legacy ? "/site/" : `/site/${sprint}/`) : null, sites: sites.reverse(),
    public_hosting: Boolean(netlifyToken()), public_url: sprint ? readSites()[sprint]?.url ?? null : null }];
}

// ---------- the Morning Desk ----------
// Read side: the desk rows in the store plus the board's decisions that the MCP server has not ingested yet, so a
// click shows at once. Write side: /desk/decide, /desk/undo and /desk/autonomy below, founder token only; they
// append to state/desk/decisions.jsonl and never touch the store.
function deskRead() {
  const s = getStore();
  const events = s ? s.events({ kind: "lifecycle", limit: 100_000 }).filter((e) => e.action === DESK.DESK_ACTION) : [];
  const ingested = new Set(events.map((e) => e.payload?.line_id).filter(Boolean));
  const pending = DESK.readDecisions(STATE).filter((d) => d.line_id && !ingested.has(d.line_id));
  return DESK.deskView(events, { now: new Date(), pending });
}
function deskWrite(route, b) {
  const v = deskRead();
  const find = (id) => [...v.open, ...v.scheduled].find((p) => p.id === id);
  if (route === "/desk/autonomy") {
    if (!DESK.DESK_KINDS.includes(b.kind)) return [400, { error: "BAD_REQUEST", detail: "unknown kind" }];
    if (DESK.riskOf(b.kind) === "high") return [400, { error: "BAD_REQUEST", detail: "high-risk kinds always ask" }];
    if (!["ask", "auto"].includes(b.mode)) return [400, { error: "BAD_REQUEST", detail: "mode must be ask or auto" }];
    return [200, { recorded: DESK.appendDecision(STATE, { type: "autonomy", kind: b.kind, mode: b.mode, via: "board" }).line_id }];
  }
  const p = typeof b.proposal_id === "string" ? find(b.proposal_id) : null;
  if (!p) return [404, { error: "NOT_FOUND", detail: "no open or scheduled proposal with that id" }];
  if (b.content_hash !== p.content_hash) return [409, { error: "CONTENT_CHANGED", detail: "the proposal changed since you saw it; reload the desk" }];
  if (route === "/desk/undo") {
    if (p.status !== "scheduled") return [409, { error: "NOT_SCHEDULED", detail: "only a scheduled item inside its undo window can be undone" }];
    return [200, { recorded: DESK.appendDecision(STATE, { proposal_id: p.id, decision: "undo", content_hash: p.content_hash, via: "board" }).line_id }];
  }
  if (!["approve", "edit", "reject"].includes(b.decision)) return [400, { error: "BAD_REQUEST", detail: "decision must be approve, edit or reject" }];
  let payload;
  if (b.decision === "edit") {
    if (!b.payload || typeof b.payload !== "object" || Array.isArray(b.payload)) return [400, { error: "BAD_REQUEST", detail: "an edit needs payload fields" }];
    // Only the text a person edits on the desk: who it goes to and the thread stay as proposed.
    payload = Object.fromEntries(Object.entries(b.payload).filter(([k, val]) => ["subject", "body", "note", "title"].includes(k) && typeof val === "string" && val.length <= 6000));
    if (!Object.keys(payload).length) return [400, { error: "BAD_REQUEST", detail: "an edit may change subject, body, note or title" }];
  }
  return [200, { recorded: DESK.appendDecision(STATE, { proposal_id: p.id, decision: b.decision, content_hash: p.content_hash, payload, via: "board" }).line_id }];
}

let registryCache = null;
function registry() {
  if (registryCache === null) { try { registryCache = loadRegistry(); } catch { registryCache = false; } }
  return registryCache === false ? null : registryCache;
}

// --- Server-Sent Events: push new events to every open dashboard the instant they land. ---
// Each client tracks its own lastSent so a reconnect (Last-Event-ID) resumes without gaps.
const sseClients = new Set();
function pumpClient(c) {
  const s = getStore(); if (!s) return;
  const evs = s.events({ sinceSeq: c.lastSent, limit: 5000 });
  for (const e of evs) {
    // A venture-scoped client hears only its venture (and rows no venture owns, such as store-wide notices).
    if (!c.sprint || !e.sprint_id || e.sprint_id === c.sprint) c.res.write(`id: ${e.seq}\nevent: evt\ndata: ${JSON.stringify(c.lean ? lean(e) : e)}\n\n`);
    c.lastSent = e.seq;
  }
}
// Mission Control needs to know THAT something landed, not what was in it: it refetches the views it is showing,
// which keeps one ordering authority and makes a duplicate timeline entry impossible. So its stream carries no
// payload — no message bodies, no runtime ids — only the row's identity and shape.
const lean = (e) => ({ seq: e.seq, id: e.id, ts: e.ts, kind: e.kind, action: e.action ?? null, sprint_id: e.sprint_id ?? null, task_id: e.task_id ?? null, event: e.payload?.event ?? null });
function startSsePump() {
  const timer = setInterval(() => {
    if (!sseClients.size) return;
    for (const c of sseClients) { try { pumpClient(c); } catch { try { c.res.end(); } catch { /* gone */ } sseClients.delete(c); } }
  }, 350);
  timer.unref?.();
}

// Two pages: the Morning Desk (the daily approval inbox, and where "/" and a sign-in land) and the toon office.
const PAGES = { "/": "desk.html", "/desk": "desk.html", "/toon": "toon.html" };
// Only the Mission Control page gets the strict policy: it has no inline script or style, so nothing it renders
// from the store — a message body, an artifact preview, an agent's own words — can execute. The older pages
// predate this phase and are full of inline script; tightening them is not in this phase's scope.
// The toon page carries its script and style inline, so 'unsafe-inline' is allowed for those two and nothing else:
// no remote script, no eval, fonts from Google Fonts only, and fetches back to this origin only. Everything it
// renders from the store goes through esc(), which escapes quotes as well as markup (test/dashboard.test.js).
const TOON_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self' data:; connect-src 'self'; media-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
// The deployed company site is agent-authored content on the same origin as the private API. `sandbox` with no
// allow-same-origin gives the page an opaque origin, so nothing it fetches carries the founder's cookie;
// allow-scripts keeps a landing page working, and connect-src 'none' means it has no fetch to make anyway.
// Phase 4.9 finding A-L3. The policy above was correct about what it set out to deny — an opaque origin and
// `connect-src 'none'` mean this page cannot read one byte of dashboard data, which was the threat the Phase
// 4.8 comment was written against — but it named no fetch directive other than `connect-src`, so an
// agent-authored page could still pull an external script, beacon through an `<img>` to an off-box collector,
// and present a form that POSTs the founder's input somewhere else. None of that reaches store data; all of it
// reaches the founder. The residual risk A named is phishing and beaconing, and these four directives are what
// close it:
//
//   default-src 'self'   nothing loads from another origin, which is the one that matters
//   script-src           'unsafe-inline' so an agent's own inline script still works; no remote script
//   img-src 'self' data: a data: image renders; a tracking pixel to another host does not
//   form-action 'none'   a form on this page has nowhere to post, so it cannot collect anything
//
// What `'self'` actually does here, measured in a real browser in Phase 4.9 step 8 and not assumed:
// `sandbox` without allow-same-origin gives this page an opaque origin (`window.origin === "null"`), and
// `'self'` matches no origin at all from inside one. So the three `'self'` fetch directives above are, on this
// surface, stricter than they read: the page cannot load its OWN same-origin files either. A probe served from
// company/site/ with <link href="/site/style.css">, <script src="/site/app.js"> and <img src="/site/pixel.png">
// had all three blocked before they reached the network, while the identical page under the identical policy
// with the `sandbox` clause removed loaded all three. An agent-authored site served here must therefore be
// self-contained: inline <style> and <script>, and data: images. That is what the product agent writes today
// (one company/site/index.html), so this is a constraint to state, not a reason to relax the policy -- adding
// allow-same-origin would hand the page back the origin that the cookie and the API hang off, which is the
// whole threat this directive exists to deny. Evidence:
// docs/audits/evidence/phase49/frontend/browser-verification.md.
//
// `'unsafe-inline'` is deliberate and is not a weakening: `sandbox` already denies this page the origin it
// would need to do anything with what a script could read, and the pages this serves are written inline by an
// agent. The interaction with A-M1 is worth stating — the reason agent-authored HTML is on this surface at all
// is the write path A-M1 describes, so fixing that shrinks this page's exposure to sites the founder approved.
const SITE_CSP = "sandbox allow-scripts allow-forms allow-popups; default-src 'self'; script-src 'self' 'unsafe-inline'; "
  + "style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'none'; "
  + "form-action 'none'; base-uri 'none'; frame-ancestors 'none'";
const NO_SITE = "<h1>No site deployed yet</h1><p>Product will request approval to deploy one during the sprint.</p>";
const UNLOCK = `<!doctype html><meta charset="utf-8"><title>Genesis — locked</title>
<style>body{font:15px/1.6 ui-sans-serif,system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1.5rem;color:#1a1a1a;background:#fafaf8}code{background:#eee;padding:.15rem .35rem;border-radius:3px}</style>
<h1>This dashboard is locked</h1>
<p>Genesis holds private agent-to-agent messages, runtime identifiers and gate records. The dashboard will not
serve them to an unauthenticated request.</p>
<p>Open the link printed in the server's console: <code>/auth?t=&lt;token&gt;</code> exchanges the token once for a
session cookie. A token in a query string is not accepted anywhere else. The token is in
<code>.genesis/dashboard.token</code>, readable only by the account that runs the server.</p>`;

// ---------- protected publication boundary (Phase 4.9s) ----------
// deploy_site (uid 501) only STAGES content, to a content-addressed file under SITE_STAGE_DIR. The agent cannot
// publish: the served directory (SITE_SERVE_DIR) is owned by this daemon's uid after the cutover, and the only
// route that writes it is POST /promote, authenticated with the dashboard token the agent provably cannot read.
// A promote names a digest; this function re-hashes the staged BYTES under O_NOFOLLOW and refuses unless they
// hash to that exact digest, so whatever reaches the served directory is byte-for-byte what the founder approved
// — symlink substitution and content TOCTOU are defeated regardless of file-type tricks.
const SITE_STAGE_DIR = process.env.GENESIS_SITE_STAGE_DIR || path.join(STATE, "pending-site");
const SITE_SERVE_DIR_ROOT = path.join(COMPANY, "site");
const SITE_MAX_BYTES = 5 * 1024 * 1024; // a self-contained landing page is small; cap hard to bound the copy.
const PROMOTE_BODY_MAX = 1024;          // a promote body is a tiny JSON object { digest }.
// The promotion audit log lives in the token directory: 0700, owned by the dashboard uid, unreadable by the
// agent. The dashboard's store connection stays read-only; promotions are never written back to the event store.
const PROMOTE_LOG = path.join(TOKEN_DIR, "promotions.jsonl");

// Digest-bound atomic publish. Returns { code, body } — never throws for an expected failure. Touches only the
// filesystem (staging read, served-dir write, promotion log append); it does not open or mutate the store.
function publishDigest(digest, sprint = null) {
  const SITE_SERVE_DIR = sprint ? path.join(COMPANY, "ventures", sprint, "site") : SITE_SERVE_DIR_ROOT;
  // Locate the staged file by its digest name, inside the realpathed staging directory.
  let stageRoot;
  try { stageRoot = fs.realpathSync(SITE_STAGE_DIR); }
  catch { return { code: 404, body: { error: "NOT_STAGED", detail: "no staging directory; stage with deploy_site first" } }; }
  const staged = path.join(stageRoot, `${digest}.html`);
  // Read under O_NOFOLLOW so a symlink planted (or swapped in after a check) at the final component cannot
  // redirect the read to another file. ELOOP here means exactly that attempt.
  let fd;
  try { fd = fs.openSync(staged, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); }
  catch (e) {
    if (e.code === "ENOENT") return { code: 404, body: { error: "NOT_STAGED", detail: `no staged artifact for digest ${digest}` } };
    return { code: 404, body: { error: "NOT_STAGED", detail: `staged artifact unreadable (${e.code ?? e.message})` } };
  }
  let buf;
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { code: 404, body: { error: "NOT_STAGED", detail: "staged path is not a regular file" } };
    if (st.size > SITE_MAX_BYTES) return { code: 413, body: { error: "PAYLOAD_TOO_LARGE", detail: "staged artifact is too large to publish" } };
    buf = fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
  // The decisive check: the bytes we are about to publish must hash to the founder-approved digest.
  const actual = crypto.createHash("sha256").update(buf).digest("hex");
  if (actual !== digest) return { code: 409, body: { error: "DIGEST_MISMATCH", detail: "staged bytes do not hash to the requested digest", expected: digest, actual } };
  // Atomic publish into the realpathed served directory: write a temp file beside the target, then rename over
  // index.html. The served dir is created if absent (first publish); after the cutover it is daemon-owned.
  let serveRoot;
  try { serveRoot = fs.realpathSync(SITE_SERVE_DIR); }
  catch (e) {
    if (e.code !== "ENOENT") return { code: 500, body: { error: "PUBLISH_FAILED", detail: `served directory unavailable (${e.code ?? e.message})` } };
    try { fs.mkdirSync(SITE_SERVE_DIR, { recursive: true }); serveRoot = fs.realpathSync(SITE_SERVE_DIR); }
    catch (e2) { return { code: 500, body: { error: "PUBLISH_FAILED", detail: `could not create served directory (${e2.code ?? e2.message})` } }; }
  }
  const target = path.join(serveRoot, "index.html");
  const tmp = path.join(serveRoot, `.promote-${digest.slice(0, 16)}-${process.pid}-${Date.now()}.tmp`);
  try { fs.writeFileSync(tmp, buf, { mode: 0o644 }); fs.renameSync(tmp, target); }
  catch (e) { try { fs.unlinkSync(tmp); } catch { /* best effort */ } return { code: 500, body: { error: "PUBLISH_FAILED", detail: `could not write served site (${e.code ?? e.message})` } }; }
  // Audit record in the dashboard-owned log. Best-effort: publication already succeeded and the served file is
  // the source of truth; we report whether the log write landed rather than rolling back a good publish.
  let logged = false;
  try { fs.appendFileSync(PROMOTE_LOG, JSON.stringify({ t: new Date().toISOString(), digest, bytes: buf.length, target: path.relative(ROOT, target) }) + "\n", { mode: 0o600 }); logged = true; }
  catch { /* logged stays false */ }
  return { code: 200, body: { published: true, digest, bytes: buf.length, sprint, url: `http://${HOST}:${PORT}/site/${sprint ? sprint + "/" : ""}`, logged } };
}

// ---------- public hosting (Netlify), founder-triggered only ----------
// A venture's landing page goes on the public internet only from /promote, which only the founder's dashboard
// token reaches, and only when the founder asks for it (`public: true`). The Netlify token is read from the
// environment or the project's .env by this process; it is never returned, logged or written to the store. The
// site id per venture is kept beside the promotion log, in the dashboard's own token directory.
const NETLIFY_API = (process.env.NETLIFY_API_BASE || "https://api.netlify.com").replace(/\/$/, "");
function netlifyToken() {
  if (process.env.NETLIFY_AUTH_TOKEN) return process.env.NETLIFY_AUTH_TOKEN;
  try {
    const m = /^\s*NETLIFY_AUTH_TOKEN\s*=\s*["']?([^"'\s]+)["']?\s*$/m.exec(fs.readFileSync(path.join(ROOT, ".env"), "utf8"));
    return m ? m[1] : null;
  } catch { return null; }
}
const NETLIFY_SITES = path.join(TOKEN_DIR, "netlify-sites.json");
const readSites = () => { try { return JSON.parse(fs.readFileSync(NETLIFY_SITES, "utf8")); } catch { return {}; } };
async function netlifyDeploy(sprint, buf) {
  const token = netlifyToken();
  if (!token) return { ok: false, detail: "no NETLIFY_AUTH_TOKEN in the environment or .env" };
  const call = async (method, url, body, type = "application/json") => {
    const r = await fetch(`${NETLIFY_API}${url}`, { method, headers: { Authorization: `Bearer ${token}`, "Content-Type": type }, body, signal: AbortSignal.timeout(30_000) });
    const text = await r.text();
    let j = null; try { j = JSON.parse(text); } catch { /* not JSON */ }
    if (!r.ok) throw new Error(`Netlify ${method} ${url.split("?")[0]} answered ${r.status}${j?.message ? `: ${String(j.message).slice(0, 160)}` : ""}`);
    return j;
  };
  try {
    const sites = readSites();
    let site = sites[sprint];
    if (!site) {
      const created = await call("POST", "/api/v1/sites", JSON.stringify({}));
      site = { id: created.id, url: created.ssl_url || created.url };
      sites[sprint] = site;
      fs.writeFileSync(NETLIFY_SITES, JSON.stringify(sites, null, 2), { mode: 0o600 });
    }
    const sha1 = crypto.createHash("sha1").update(buf).digest("hex");
    const deploy = await call("POST", `/api/v1/sites/${encodeURIComponent(site.id)}/deploys`, JSON.stringify({ files: { "/index.html": sha1 } }));
    if ((deploy.required ?? []).includes(sha1)) await call("PUT", `/api/v1/deploys/${encodeURIComponent(deploy.id)}/files/index.html`, buf, "application/octet-stream");
    return { ok: true, url: deploy.ssl_url || site.url, site_id: site.id, deploy_id: deploy.id };
  } catch (e) { return { ok: false, detail: e.message }; }
}

export const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (code, body, type = "application/json", extra = {}) => {
    res.writeHead(code, { "Content-Type": type, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer", ...extra });
    res.end(body);
  };
  const json = (code, obj) => send(code, JSON.stringify(obj));
  try {
    // A-M2 / T3a: the network boundary runs FIRST, before any method branch, /auth, /site or /promote, so a
    // foreign-Host (DNS-rebinding) request can neither read the deployed site nor spend a token nor reach the
    // publication route. Safe default is loopback only; widening it is the explicit GENESIS_ALLOWED_HOSTS /
    // GENESIS_TRUSTED_PROXY opt-in, never automatic.
    const netBad = networkRefusal(req);
    if (netBad) return send(403, `forbidden: ${netBad}`, "text/plain");

    // The publication boundary (Phase 4.9s). POST is accepted on exactly one route — the founder-authenticated,
    // digest-bound /promote — and nowhere else. Everything below /promote stays strictly read-only: this is the
    // only handler that writes anything, and it writes the served directory, never the store.
    if (url.pathname === "/desk/decide" || url.pathname === "/desk/undo" || url.pathname === "/desk/autonomy") {
      if (req.method !== "POST") return send(405, "method not allowed", "text/plain", { Allow: "POST" });
      if (!tokenOk(presented(req))) return json(401, { error: "UNAUTHORIZED", detail: "desk decisions require the dashboard token (bearer or session cookie)" });
      let size = 0; const chunks = []; let over = false;
      req.on("data", (c) => { size += c.length; if (size > 16_384) { over = true; req.destroy(); } else chunks.push(c); });
      req.on("end", () => {
        if (over) return json(413, { error: "PAYLOAD_TOO_LARGE" });
        let b; try { b = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); } catch { return json(400, { error: "BAD_REQUEST", detail: "body must be JSON" }); }
        try { const [code, body] = deskWrite(url.pathname, b); json(code, body); } catch (e) { console.error("desk write:", e); json(500, { error: "INTERNAL" }); }
      });
      return;
    }
    if (url.pathname === "/promote") {
      if (req.method !== "POST") return send(405, "method not allowed", "text/plain", { Allow: "POST" });
      // The dashboard token is the one secret the agent (uid 501) provably cannot read; it is the anchor that a
      // forgeable store event can never be. A terminal "yes" cannot bind this separate uid, so publication
      // requires this one token-bearing action.
      if (!tokenOk(presented(req))) return json(401, { error: "UNAUTHORIZED", detail: "promote requires the dashboard token (bearer or session cookie)" });
      let replied = false; const done = (code, obj) => { if (replied) return; replied = true; json(code, obj); };
      let size = 0; const chunks = [];
      req.on("data", (c) => {
        if (replied) return;
        size += c.length;
        if (size > PROMOTE_BODY_MAX) { done(413, { error: "PAYLOAD_TOO_LARGE", detail: `promote body exceeds ${PROMOTE_BODY_MAX} bytes` }); req.destroy(); return; }
        chunks.push(c);
      });
      req.on("end", () => {
        if (replied) return;
        let digest, sprint = null, publicly = false;
        try { const b = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"); digest = b.digest; sprint = b.sprint ?? null; publicly = b.public === true; }
        catch { return done(400, { error: "BAD_REQUEST", detail: "body must be JSON { digest, sprint? }" }); }
        if (sprint !== null && (typeof sprint !== "string" || !SPRINT_RE.test(sprint) || !getStore()?.sprintIds().includes(sprint)))
          return done(400, { error: "BAD_REQUEST", detail: "sprint must name a venture recorded in the store" });
        if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest)) return done(400, { error: "BAD_REQUEST", detail: "digest must be a 64-character lowercase hex sha256" });
        let r;
        try { r = publishDigest(digest, sprint); }
        catch (e) { return done(500, { error: "PUBLISH_FAILED", detail: e.code ?? e.message }); }
        if (r.code !== 200 || !publicly) return done(r.code, r.body);
        if (!sprint) return done(400, { error: "BAD_REQUEST", detail: "publishing to the internet needs a venture (sprint)" });
        // The bytes published locally are the ones sent: re-read the served file, which publishDigest just wrote.
        const served = fs.readFileSync(path.join(COMPANY, "ventures", sprint, "site", "index.html"));
        netlifyDeploy(sprint, served).then((n) => done(n.ok ? 200 : 502, { ...r.body, public: n.ok ? { url: n.url } : { error: n.detail } }))
          .catch((e) => done(502, { ...r.body, public: { error: e.message } }));
      });
      req.on("error", () => done(400, { error: "BAD_REQUEST", detail: "request stream error" }));
      return;
    }

    // Nothing else here writes, so nothing else answers a write. Refusing the method outright is cheaper than
    // trusting every handler to be read-only forever.
    if (req.method !== "GET" && req.method !== "HEAD") return send(405, "method not allowed", "text/plain", { Allow: "GET, HEAD" });

    // The one place a token in the URL is accepted for a page: it is exchanged for a cookie and dropped from the
    // address bar, so it is not re-sent on every later request and does not sit in the page's own history entry.
    if (url.pathname === "/auth") {
      if (!tokenOk(url.searchParams.get("t"))) return send(401, UNLOCK, MIME[".html"]);
      // Object.hasOwn, not a truthiness test: `next=__proto__` and `next=constructor` are inherited keys and
      // passed a plain-object lookup. Neither was an open redirect — a value starting with // or a scheme never
      // matched — but a redirect to a nonsense relative path is still a redirect the allowlist was meant to deny.
      const next = url.searchParams.get("next") ?? "";
      const to = Object.hasOwn(PAGES, next) ? next : "/desk";
      // Phase 4.9 finding A-L4: `Secure` was absent. It is added only when the operator has opted into a
      // non-loopback bind, because that is the only configuration with a network hop for it to protect — and
      // setting it unconditionally would break the ordinary `http://127.0.0.1` case, since a browser will not
      // store a Secure cookie sent over plain http. Note what this does NOT fix: there is still no TLS here,
      // so on a widened bind the token is already in cleartext in the request that sets it. `Secure` keeps the
      // cookie from being sent back over plaintext afterwards; the warning at the top of this file about what a
      // non-loopback bind costs stands unchanged.
      return send(302, "", "text/plain", { Location: to, "Set-Cookie": `${COOKIE}=${encodeURIComponent(AUTH.token)}; Path=/; HttpOnly; SameSite=Strict${SECURE_COOKIE ? "; Secure" : ""}; Max-Age=86400` });
    }

    // The deployed site is the company's own public artifact and carries no store data, so it stays open. Two
    // things follow from that, and an independent security review proved both of them the hard way.
    //
    // First, `company/site/` is written by an agent, so a symlink planted there is inside the threat model. A
    // lexical prefix check follows such a link straight out of the directory: the reviewer read /etc/passwd, the
    // raw SQLite file, and — fatally — the dashboard token itself through this route, with no credential. Both
    // ends are now realpathed and the containment test carries the trailing separator, which is the same guard
    // mcp/collaboration.js:resolveArtifactPath already applies to artifact previews.
    //
    // Second, this content is agent-authored HTML served from the same origin as the private API. HttpOnly and
    // SameSite=Strict do not help: a script here never needs to read the session cookie, only to cause a
    // same-origin fetch, and a same-origin request is same-site by definition. The reviewer's page read private
    // message bodies, both mailbox addresses and runtime agent ids out of /api/* through the founder's own
    // session. `sandbox` without allow-same-origin puts the page in an opaque origin, so its fetches carry no
    // cookie at all, and connect-src 'none' stops it making them in the first place.
    if (url.pathname.startsWith("/site")) {
      // /site/<sprint id>/... serves that venture's published page; plain /site/ serves the pre-venture one.
      const vm = /^\/site\/(sprint-[A-Za-z0-9-]{1,80})(\/|$)/.exec(url.pathname);
      const rel = (vm ? url.pathname.slice(vm[0].length) : url.pathname.replace(/^\/site\/?/, "")) || "index.html";
      const siteDir = vm ? path.join(COMPANY, "ventures", vm[1], "site") : path.join(COMPANY, "site");
      const file = path.join(siteDir, path.normalize(rel).replace(/^(\.\.[\/\\])+/, ""));
      let real, root;
      try { root = fs.realpathSync(siteDir); real = fs.realpathSync(file); } catch { return send(404, NO_SITE, MIME[".html"]); }
      if (real !== root && !real.startsWith(root + path.sep)) return send(403, "forbidden", "text/plain");
      try {
        if (!fs.statSync(real).isFile()) return send(403, "forbidden", "text/plain");
        return send(200, fs.readFileSync(real), MIME[path.extname(real)] || "application/octet-stream", { "Content-Security-Policy": SITE_CSP });
      } catch { return send(404, NO_SITE, MIME[".html"]); }
    }

    const authed = tokenOk(presented(req));

    if (PAGES[url.pathname]) {
      const page = PAGES[url.pathname];
      // A page is a shell with no data in it, but serving it to an unauthenticated browser only produces a
      // screen of failed fetches. The lock screen says what to do instead, and still hands over nothing.
      if (!authed) return send(401, UNLOCK, MIME[".html"]);
      return send(200, fs.readFileSync(path.join(ROOT, "dashboard", page)), MIME[".html"], { "Content-Security-Policy": TOON_CSP });
    }

    // The refusal names no path: an unauthenticated caller learns that a token exists and where to look for it
    // by convention, never where this deployment actually keeps its state directory.
    if (!authed) return json(401, { error: "UNAUTHORIZED", detail: "this endpoint serves private store data and requires the dashboard token", token_file: ".genesis/dashboard.token (inside the configured state directory)" });

    if (url.pathname === "/state") {
      const s = getStore(); if (!s) return json(200, EMPTY);
      // The store memoises the projection (mcp/store.js), so this route must not mutate the object it is handed:
      // `explain` comes off a copy. Deleting it in place stripped the field from every later reader.
      const sel = url.searchParams.get("all") === "1" ? null : selectedSprint(url, s);
      const { explain, ...rest } = s.projection({ sprintId: sel });
      const p = url.searchParams.get("explain") ? { ...rest, explain } : rest;
      // The file name, not the path: with GENESIS_STATE_DIR pointing outside the repo — the documented shape and
      // the one the project's own start command uses — path.relative() produced the full absolute path.
      return json(200, { ...p, current_sprint: s.getMeta("current_sprint"), selected_sprint: sel, store: path.basename(DB) });
    }
    if (url.pathname === "/events") {
      const s = getStore(); if (!s) return json(200, { last_seq: 0, events: [] });
      const since = cursor(url) ?? Number(url.searchParams.get("since") || 0);
      const events = s.events({ sinceSeq: Number.isInteger(since) && since >= 0 ? since : 0, limit: num(url, "limit", 2000, 5000) });
      return json(200, { last_seq: events.length ? events[events.length - 1].seq : since, total: s.count(), events });
    }
    if (url.pathname === "/events/stream" || url.pathname === "/api/stream") {
      const s = getStore();
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache, no-transform", Connection: "keep-alive", "X-Accel-Buffering": "no" });
      res.write("retry: 2000\n\n");
      const lean = url.pathname === "/api/stream";
      const resume = Number(req.headers["last-event-id"]) || Number(url.searchParams.get("since")) || 0;
      // The legacy feed page builds its whole view out of this stream, so it still backfills from the beginning.
      // Mission Control does not: the stream is only a "something changed" nudge and every value it shows comes
      // from an /api/* read model, so a fresh lean connection starts at the current head instead of replaying the
      // sprint. A reconnection sends Last-Event-ID and is backfilled from exactly where it stopped.
      // store.head() is one aggregate query; projection() was a full scan plus a full re-hash to obtain this
      // one integer (Phase 4.9 §9).
      const head = lean && !resume ? (s ? Number(s.head().last_seq ?? 0) : 0) : resume;
      const qs = url.searchParams.get("sprint");
      const client = { res, lastSent: head, lean, sprint: qs && SPRINT_RE.test(qs) ? qs : null };
      sseClients.add(client);
      if (lean) res.write(`event: hello\ndata: ${JSON.stringify({ from_seq: head, resumed: resume > 0 })}\n\n`);
      try { pumpClient(client); } catch { /* backfill best-effort */ }
      if (!s) res.write(`event: nostore\ndata: {}\n\n`);
      const hb = setInterval(() => { try { res.write(": hb\n\n"); } catch { /* closed */ } }, 15000);
      hb.unref?.();
      req.on("close", () => { clearInterval(hb); sseClients.delete(client); });
      return;
    }

    if (url.pathname.startsWith("/api/")) return json(...api(url));
    send(404, "not found", "text/plain");
  } catch (e) {
    if (e instanceof BadRequest) return json(400, { error: "BAD_REQUEST", detail: e.message });
    // A fixed body. Node's fs and SQLite errors embed absolute paths, and this handler catches every route — the
    // 401 above is careful to name no path, and a 500 must not undo that. The detail goes to the console instead.
    console.error("dashboard 500:", e);
    send(500, JSON.stringify({ error: "INTERNAL", detail: "the request failed; see the server console" }));
  }
});

// ---------- the Mission Control read models ----------
// Each route is one call into mcp/missioncontrol.js over the cached snapshot. No route derives a status of its
// own: what the browser renders is what the read model computed from the recorded rows.
const NO_STORE = { error: "NO_STORE", detail: "no store yet — run a sprint or `npm run migrate`" };
// ---------- the desk: Markdown the agents write under the company directory ----------
// Not every piece of agent work is a store row: a session without the genesis-actions MCP mounted still writes
// its deliverables as files under GENESIS_COMPANY_DIR. This read-only route lists the most recently modified
// Markdown files there (and serves one by its relative path) so a dashboard can show that work as it lands.
// It never leaves COMPANY, follows no symlinks out of it, and serves text only.
const DESK_MAX_FILES = 60, DESK_MAX_BYTES = 120_000;
function deskList(ROOTDIR = COMPANY, skipVentures = false) {
  const out = [];
  const walk = (dir, depth) => {
    if (depth > 6) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const full = path.join(dir, e.name);
      if (skipVentures && dir === ROOTDIR && e.name === "ventures") continue;
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) { walk(full, depth + 1); continue; }
      if (!/\.(md|txt|json|csv)$/i.test(e.name)) continue;
      let st; try { st = fs.statSync(full); } catch { continue; }
      let title = null;
      if (/\.md$/i.test(e.name)) {
        try { const head = fs.readFileSync(full, "utf8").slice(0, 4000); const m = /^#\s+(.+)$/m.exec(head); title = m ? m[1].trim().slice(0, 160) : null; } catch { /* unreadable */ }
      }
      out.push({ path: path.relative(ROOTDIR, full).split(path.sep).join("/"), size: st.size, mtime: st.mtime.toISOString(), title });
    }
  };
  walk(ROOTDIR, 0);
  out.sort((a, b) => (a.mtime < b.mtime ? 1 : a.mtime > b.mtime ? -1 : a.path.localeCompare(b.path)));
  return { company_dir: path.relative(path.dirname(COMPANY), ROOTDIR), total: out.length, files: out.slice(0, DESK_MAX_FILES),
    note: "Files under the company directory, newest modification first. These are what agents wrote to disk; they are not store rows and carry no gate record or hash-chain position." };
}
function deskFile(rel, ROOTDIR = COMPANY) {
  if (typeof rel !== "string" || !rel || rel.includes("\0")) return [400, { error: "BAD_REQUEST", detail: "file is required" }];
  const full = path.resolve(ROOTDIR, rel);
  if (full !== ROOTDIR && !full.startsWith(ROOTDIR + path.sep)) return [404, { error: "NOT_FOUND", detail: "no such file under the company directory" }];
  let st; try { st = fs.lstatSync(full); } catch { return [404, { error: "NOT_FOUND", detail: "no such file under the company directory" }]; }
  if (!st.isFile() || st.isSymbolicLink() || !/\.(md|txt|json|csv)$/i.test(full)) return [404, { error: "NOT_FOUND", detail: "no such file under the company directory" }];
  const buf = fs.readFileSync(full);
  return [200, { path: rel, size: st.size, mtime: st.mtime.toISOString(), truncated: buf.length > DESK_MAX_BYTES, text: buf.subarray(0, DESK_MAX_BYTES).toString("utf8") }];
}

// ---------- the operator (Phase 6) ----------
// Read-only view of operator.db, the durable workflow state the background worker keeps. Opened read-only per
// request; the snapshot is computed by mcp/operator.js and nothing here derives a status of its own.
const OPERATOR_DB = path.join(STATE, "operator.db");
const FOUNDER_PUB = process.env.GENESIS_FOUNDER_PUBKEY || path.join(ROOT, "config", "founder-authority.pub.pem");
// Production (Phase 6.1): operator.db belongs to the operator service user and nobody else can open it. The worker
// publishes a read-only JSON snapshot after every tick; the dashboard serves that file and says how old it is.
const OPERATOR_SNAPSHOT = process.env.GENESIS_OPERATOR_SNAPSHOT || null;
function operatorApi() {
  if (OPERATOR_SNAPSHOT) {
    let st, body;
    try { st = fs.statSync(OPERATOR_SNAPSHOT); body = JSON.parse(fs.readFileSync(OPERATOR_SNAPSHOT, "utf8")); }
    catch (e) { return [200, { available: false, note: `The operator worker has not published a snapshot (${e.code ?? e.message}). If it is installed, it is not running.` }]; }
    return [200, { ...body, source: "snapshot", snapshot_written_at: st.mtime.toISOString(), snapshot_age_seconds: Math.round((Date.now() - st.mtimeMs) / 1000) }];
  }
  if (!fs.existsSync(OPERATOR_DB)) return [200, { available: false, note: "No operator.db yet: no commercial workflow has been registered with the operator." }];
  let op;
  try {
    op = new Operator(OPERATOR_DB, { readonly: true, publicKeyPem: fs.existsSync(FOUNDER_PUB) ? fs.readFileSync(FOUNDER_PUB, "utf8") : null, stopFile: path.join(STATE, "operator.STOP") });
    return [200, { available: true, founder_key_pinned: fs.existsSync(FOUNDER_PUB), ...operatorSnapshot(op) }];
  } catch (e) { return [200, { available: false, note: `operator.db could not be read: ${e.message}` }]; }
  finally { op?.close(); }
}

// ---------- outreach (the ledger of real emails sent, and the scoreboard against the Quality Bar) ----------
// Read-only. company/outreach/ledger.json is written by scripts/outreach.js and the reply watcher; this route only
// computes the scoreboard from its rows (mcp/outreach.js) and never touches a mailbox.
function outreachApi(url) {
  const v = ventureRoot(selectedSprint(url));
  const dir = path.join(v.dir, "outreach");
  try {
    const ledger = OUT.readLedger(dir), policy = OUT.readPolicy(dir);
    return [200, { ...OUT.scoreboard(ledger, policy), policy: { postal_address_set: Boolean(policy.postal_address), require_named_recipient: policy.require_named_recipient, watcher_stale_minutes: policy.watcher_stale_minutes } }];
  } catch (e) { return [200, { available: false, note: `The outreach ledger could not be read: ${e.message}` }]; }
}

function api(url) {
  if (url.pathname === "/api/operator") return operatorApi();
  if (url.pathname === "/api/outreach") return outreachApi(url);
  if (url.pathname === "/api/ventures") return venturesApi();
  if (url.pathname === "/api/morning") return [200, deskRead()];
  if (url.pathname === "/api/sites") return sitesApi(url);
  if (url.pathname === "/api/desk") { const v = ventureRoot(selectedSprint(url)); return [200, { sprint: selectedSprint(url), ...deskList(v.dir, v.legacy) }]; }
  if (url.pathname === "/api/desk/file") return deskFile(url.searchParams.get("file"), ventureRoot(selectedSprint(url)).dir);
  const v = views(url);
  if (url.pathname === "/api/sprints") {
    const s = getStore(); if (!s) return [200, NO_STORE];
    // store.sprintIds() returns the same keys in the same order as the projection's `sprints` map, from an
    // indexed GROUP BY. Phase 4.9 §9 measured this route at 4,310 ms to return 75 bytes over a 100,000-event
    // store, all of it inside projection().
    return [200, { current: s.getMeta("current_sprint") ?? null, sprints: s.sprintIds() }];
  }
  if (!v) return [200, NO_STORE];
  const { snap, meta, store: s } = v;
  switch (url.pathname) {
    case "/api/overview": {
      const o = MC.overview(snap, { projection: s.projection({ sprintId: v.sprint }), meta, policies: v.policies });
      return [200, { sprint: v.sprint, meta, overview: o }];
    }
    case "/api/directory":
      return [200, { sprint: v.sprint, ...MC.directory(snap, { registry: registry() }) }];
    case "/api/threads": {
      const filters = { agent: id(url, "agent"), instance: id(url, "instance"), task: id(url, "task"), thread: id(url, "thread"),
        type: oneOf(url, "type", M.TYPES), state: oneOf(url, "state", M.STATES), label: oneOf(url, "label", MC.DELIVERY_LABELS) };
      for (const k of Object.keys(filters)) if (filters[k] === null) delete filters[k];
      // Reviewer B, B15 / reviewer C, C10: the browser had its own hand-written copy of these vocabularies, and it
      // had drifted — it offered a "RUNTIME REQUESTED" delivery label that no read model produces, so selecting it
      // returned an empty list that looked like a fact about the sprint. The server that validates a filter now
      // also declares its accepted values, and the UI builds its controls from this rather than from a literal.
      const vocabulary = { type: M.TYPES, state: M.STATES, label: MC.DELIVERY_LABELS };
      return [200, { sprint: v.sprint, filters, vocabulary, ...MC.threadList(snap, { filters, cursor: cursor(url), limit: num(url, "limit", 25, 100), perThread: num(url, "per_thread", 50, 200), policy: v.policies.messaging }) }];
    }
    case "/api/message": {
      const d = MC.messageDetail(snap, id(url, "id", { required: true }), { policy: v.policies.messaging });
      return d ? [200, d] : [404, { error: "NOT_FOUND", detail: "no message with that id is recorded in this sprint" }];
    }
    case "/api/timeline":
      // The accepted categories are declared by the endpoint that validates them, for the same reason the thread
      // filters are (B15): a hand-copied list in the browser had already drifted once.
      return [200, { sprint: v.sprint, categories: MC.TIMELINE_CATEGORIES, ...MC.timeline(snap, { cursor: cursor(url), limit: num(url, "limit", 100, 500),
        categories: url.searchParams.has("category") ? [oneOf(url, "category", MC.TIMELINE_CATEGORIES)] : null,
        taskId: id(url, "task"), decisionsOnly: url.searchParams.get("decisions") === "1" }) }];
    case "/api/artifacts": {
      // Reviewer B, B11: this endpoint paged by truncation and reported a true `total`, so an artifact beyond the
      // first page was counted and then unreachable — a drifted acceptance could be reported in the total and
      // never appear in any list. It now pages like /api/threads: newest recorded activity first, cursor on the
      // artifact's own last_seq, which is immutable in an append-only store, so a page boundary cannot shift
      // under a reader the way an offset into a growing list would.
      const limit = num(url, "limit", 50, 100);
      const cur = cursor(url);
      const ordered = [...snap.artifacts].sort((a, b) => b.last_seq - a.last_seq || String(a.artifact_id).localeCompare(String(b.artifact_id)));
      const after = cur === null ? ordered : ordered.filter((a) => a.last_seq < cur);
      const page = after.slice(0, limit);
      // The disk check is per page, never per store: the list reads at most `limit` files, and says which.
      const artifacts = page.map((a) => {
        // S-OBJ-1: the mailbox is passed too. It costs no file read — the objection is a store row the snapshot
        // already holds — so the list's label agrees with the detail's instead of saying a bare "ACCEPTED" for a
        // revision that has a recorded objection against it.
        const acceptance = MC.acceptanceState(a, C.diskStateOf(ventureRoot(v.sprint).dir, a, v.policies.collaboration), { messages: snap.messages });
        return { artifact_id: a.artifact_id, path: a.path, task_id: a.task_id ?? null, registered_by: a.registered_by ?? null,
          revision_count: a.revisions.length, current_revision: acceptance.current_revision, acceptance, last_seq: a.last_seq };
      });
      return [200, { sprint: v.sprint, artifacts, total: snap.artifacts.length, returned: artifacts.length,
        files_read: artifacts.length, cursor: cur,
        next_cursor: after.length > page.length ? page.at(-1).last_seq : null,
        ordered_by: "the sequence number of each artifact's most recent recorded event, newest first; the cursor is that number and never an offset" }];
    }
    case "/api/artifact": {
      const d = MC.artifactDetail(snap, id(url, "id", { required: true }), { companyDir: ventureRoot(v.sprint).dir, policy: v.policies.collaboration });
      return d ? [200, d] : [404, { error: "NOT_FOUND", detail: "no artifact with that id is recorded in this sprint" }];
    }
    // Phase 4.9 findings D-H5 and S-CITE-1, which are the same defect from opposite ends. Agents cite evidence
    // by event id — record_decision's evaluation_ref and critique_ref, every evidence_refs entry — and the store
    // validates those citations on write, but until now the api() switch served nine routes and not one of them
    // accepted an event id, so a citation the store had checked was unresolvable at the founder's screen. §2's
    // "all decisions must have evidence" held in the store and failed in the browser.
    //
    // This route discloses nothing new: /events above already serves whole rows of every kind to this same
    // authenticated caller, and this is a by-id narrowing of it. What it adds is (1) sprint scoping, so a cited
    // id belonging to another sprint does not resolve here and the refusal does not disclose whether it exists
    // elsewhere, and (2) the timeline's own reading of the row when the timeline covers it, so a chip in Mission
    // Control resolves to the same entry the timeline shows rather than to a payload the reader must interpret.
    // Rows the timeline does not cover — the kind:"action" rows that record_research and record_evaluation write,
    // which is exactly what a decision's evidence_refs point at — resolve with the row and an explicit statement
    // that this view has no entry for them, rather than a 404 that would read as "that evidence does not exist".
    case "/api/event": {
      const row = s.get(id(url, "id", { required: true }));
      if (!row || (v.sprint && row.sprint_id !== v.sprint)) return [404, { error: "NOT_FOUND", detail: "no event with that id is recorded in this sprint" }];
      // S-VIS-1: the same outcome join the timeline does, so an approval row resolved by id does not read as a
      // success when the call it approved was refused.
      const entry = MC.timelineEntry(row, { outcomes: snap.action_outcomes ?? null });
      return [200, { sprint: v.sprint, event_id: row.id, seq: row.seq, covered_by_timeline: entry !== null,
        entry, event: row, note: entry ? null : MC.EVENT_NOT_IN_TIMELINE }];
    }
    case "/api/attention":
      return [200, { sprint: v.sprint, ...MC.attention(s, snap, { projection: s.projection({ sprintId: v.sprint }), policies: v.policies, companyDir: ventureRoot(v.sprint).dir }) }];
    default:
      return [404, { error: "NOT_FOUND", detail: `no such endpoint: ${url.pathname}` }];
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startSsePump();
  server.listen(PORT, HOST, () => {
    // The raw token is deliberately not printed (see the SIGHUP handler above): under the Option A service it
    // would land in a captured log. We print only the /auth URL and the token-file source; the operator reads
    // the value from that file.
    console.log(`Genesis toon board → http://${HOST}:${PORT}/auth`);
    console.log(`  token: ${AUTH.source}   store: ${fs.existsSync(DB) ? DB : "none yet"}`);
    if (bindRefusal) console.error(`  REFUSED: ${bindRefusal}`);
    else if (!LOOPBACK.has(HOST)) console.log(`  WARNING: bound to ${HOST}, not loopback, over plain HTTP. Private agent mail is reachable from the network to anyone holding the token.`);
  });
}
