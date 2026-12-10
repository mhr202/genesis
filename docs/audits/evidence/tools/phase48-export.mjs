// Exports a Phase 4.8 Mission Control evidence file from a demo store, through the SAME HTTP read models the
// browser is served. It starts dashboard/server.js against the store on a free loopback port with a token of
// its own, fetches every /api route and the per-item detail routes, and writes the responses verbatim.
//
//   node docs/audits/evidence/tools/phase48-export.mjs <demoDir> [outFile]
//
// READ-ONLY against the store: the server it starts serves GET only, and this script appends nothing. The
// point of going through HTTP rather than re-deriving from mcp/missioncontrol.js is that the recorded bytes
// are then the bytes the UI received, so a screenshot can be checked field by field against this file.
//
// It also answers the eight demonstrations §9 of the Phase 4.8 mandate asks for, one object each, with
// `supported: true|false` decided from the fetched records and the ids to check it by. A false is reported as
// a false: a demonstration this store does not contain is not written up as one that it does.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const DIR = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!DIR) { console.error("usage: node phase48-export.mjs <demoDir> [outFile]"); process.exit(2); }
const OUT = path.resolve(process.argv[3] ?? path.join(PROJECT, "docs/audits/evidence/phase48-demo.json"));
// A demo dir written by phase48-demo.mjs keeps its store in state/; a dir written by the fixture harness keeps
// it in .genesis/. Both are accepted so the same export can be run over either kind of evidence.
const STATE = [path.join(DIR, "state"), path.join(DIR, ".genesis")].find((d) => fs.existsSync(path.join(d, "genesis.db")));
const COMPANY = path.join(DIR, "company");
if (!STATE) { console.error(`no genesis.db under ${DIR}/state or ${DIR}/.genesis`); process.exit(2); }
const DB = path.join(STATE, "genesis.db");

const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});
const PORT = await freePort();
const TOKEN = randomBytes(24).toString("hex"); // this process only; never written to the export
const child = spawn(process.execPath, ["dashboard/server.js"], { cwd: PROJECT, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, GENESIS_STATE_DIR: STATE, GENESIS_COMPANY_DIR: COMPANY, GENESIS_PORT: String(PORT), GENESIS_DASHBOARD_TOKEN: TOKEN } });
const serverLog = [];
for (const s of [child.stdout, child.stderr]) s.on("data", (d) => serverLog.push(String(d)));
const base = `http://127.0.0.1:${PORT}`;
const GET = async (p) => {
  const r = await fetch(base + p, { headers: { Authorization: `Bearer ${TOKEN}` } });
  return { path: p, status: r.status, body: await r.json().catch(() => null) };
};
const ok = async (p) => (await GET(p)).body;
// Wait for the listener rather than sleeping a guessed interval.
for (let i = 0; i < 100; i++) {
  try { const r = await fetch(base + "/api/sprints", { headers: { Authorization: `Bearer ${TOKEN}` } }); if (r.status === 200) break; } catch {}
  await new Promise((r) => setTimeout(r, 100));
}

const sprints = await ok("/api/sprints");
const overview = await ok("/api/overview");
const directory = await ok("/api/directory");
const threads = await ok("/api/threads?limit=100");
const timeline = await ok("/api/timeline?limit=500");
const artifacts = await ok("/api/artifacts");
const attention = await ok("/api/attention");
const unauthenticated = await (async () => { const r = await fetch(base + "/api/threads"); return { status: r.status, body: await r.json().catch(() => null) }; })();

const messageIds = (threads?.threads ?? []).flatMap((t) => t.messages.map((m) => m.message_id));
const messages = [];
for (const id of messageIds) messages.push((await GET(`/api/message?id=${encodeURIComponent(id)}`)).body);
const artifactDetails = [];
for (const a of artifacts?.artifacts ?? []) artifactDetails.push((await GET(`/api/artifact?id=${encodeURIComponent(a.artifact_id)}`)).body);

// ---------------------------------------------------------------------------
// The eight demonstrations §9 asks for, each decided from the records above.
// A specialist does not send under its instance id: it sends under its staged definition name, with the
// instance on the envelope. So "did an instance speak?" is answered by the resolved sender, not by the address.
const sentByInstance = (m) => m?.sender?.kind === "instance" || Boolean(m?.sender?.instance_id);
const claim = (id, question, supported, evidence) => ({ id, question, supported, evidence });

const multiSender = (threads?.threads ?? []).filter((t) => new Set(t.messages.map((m) => m.sender?.address)).size > 1);
const withClaims = messages.filter((m) => (m?.transport?.claims ?? []).some((c) => c.requested_at && c.runtime_agent_id));
const deliveredByReader = messages.filter((m) => ["DELIVERED", "ACKNOWLEDGED"].includes(m?.delivery?.label));
const instanceSenders = messages.filter(sentByInstance);
const revised = (artifacts?.artifacts ?? []).filter((a) => a.revision_count > 1);
const nonAuthorAccepted = (artifacts?.artifacts ?? []).filter((a) => a.acceptance?.accepted_by);
const drifted = (artifacts?.artifacts ?? []).filter((a) => ["stale", "superseded"].includes(a.acceptance?.state));
const escalated = (attention?.items ?? []).filter((i) => i.kind === "unsettled_escalation" || i.severity === "founder_decision");

const demonstrations = [
  claim("real-conversation", "Does a thread hold messages written by more than one agent?", multiSender.length > 0,
    multiSender.map((t) => ({ thread_id: t.thread_id, participants: t.participants, initiated_as: t.initiated_as, initiated_by: t.initiated_by,
      messages: t.messages.map((m) => ({ message_id: m.message_id, seq: m.seq, from: m.sender?.address, to: m.recipient?.address, type: m.type, label: m.delivery?.label })) }))),
  claim("transport-wake-up", "Was a wake-up actually requested of a runtime, with a runtime id recorded?", withClaims.length > 0,
    withClaims.map((m) => ({ message_id: m.message_id, claims: m.transport.claims.map((c) => ({ claim_id: c.claim_id, attempt: c.attempt, mechanism: c.mechanism, state: c.state, runtime_agent_id: c.runtime_agent_id, requested_at: c.requested_at, started_at: c.started_at, accepted_at: c.accepted_at })) }))),
  claim("authenticated-retrieval", "Did a recipient's own read_message move a message to DELIVERED or ACKNOWLEDGED?", deliveredByReader.length > 0,
    deliveredByReader.map((m) => ({ message_id: m.message_id, to: m.recipient?.address, label: m.delivery.label, message_state: m.delivery.message_state, transport_state: m.delivery.transport_state, delivered_at: m.delivery.delivered_at ?? null, acknowledged_at: m.delivery.acknowledged_at ?? null }))),
  claim("specialist-instance", "Is a recruited specialist instance on record, with a lifecycle state?", (directory?.instances ?? []).length > 0,
    (directory?.instances ?? []).map((i) => ({ instance_id: i.instance_id, role_id: i.role_id, task_id: i.task_id, state: i.state,
      requested_by: i.requested_by, runtime_agent_id: i.runtime_agent_id, reachable: i.reachable, phantom: i.phantom }))),
  claim("specialist-participation", "Did a recruited specialist instance author a message of its own?", instanceSenders.length > 0,
    instanceSenders.map((m) => ({ message_id: m.message_id, from: m.sender?.address, sender_kind: m.sender?.kind,
      instance_id: m.sender?.instance_id ?? null, runtime_agent_id: m.sender?.runtime_agent_id ?? null, to: m.recipient?.address, type: m.type }))),
  claim("artifact-revision", "Does an artifact hold more than one recorded revision?", revised.length > 0,
    revised.map((a) => ({ artifact_id: a.artifact_id, path: a.path, revision_count: a.revision_count, current_revision: a.current_revision,
      revisions: (artifactDetails.find((d) => d?.artifact_id === a.artifact_id)?.revisions ?? []).map((r) => ({ revision: r.revision, author: r.author, ts: r.ts })) }))),
  claim("non-author-acceptance", "Did an agent other than the author accept a revision?", nonAuthorAccepted.length > 0,
    nonAuthorAccepted.map((a) => ({ artifact_id: a.artifact_id, accepted_revision: a.acceptance.accepted_revision, accepted_by: a.acceptance.accepted_by,
      accepted_at: a.acceptance.accepted_at, accepted_event: a.acceptance.accepted_event, current_revision: a.acceptance.current_revision, current_author: a.acceptance.current_author }))),
  claim("acceptance-drift", "Is there an acceptance the UI must not present as covering the current file?", drifted.length > 0,
    drifted.map((a) => ({ artifact_id: a.artifact_id, path: a.path, state: a.acceptance.state, label: a.acceptance.label, reason: a.acceptance.reason,
      accepted_revision: a.acceptance.accepted_revision, current_revision: a.acceptance.current_revision, drifted: a.acceptance.drifted, superseded: a.acceptance.superseded }))),
  claim("unresolved-or-escalated", "Is an escalation unsettled, or is something waiting on the founder?", escalated.length > 0,
    { escalations: escalated.map((i) => ({ id: i.id, kind: i.kind, severity: i.severity, what_happened: i.what_happened ?? null,
      why_it_needs_attention: i.why_it_needs_attention ?? null, agents: i.agents ?? null, evidence: i.evidence ?? null,
      control_available_in_ui: i.control_available_in_ui ?? null, reason_no_control: i.reason_no_control ?? null })),
      all_attention_items: (attention?.items ?? []).map((i) => ({ id: i.id, kind: i.kind, severity: i.severity })),
      counts: attention?.counts ?? null }),
];

const sha = (f) => fs.existsSync(f) ? createHash("sha256").update(fs.readFileSync(f)).digest("hex") : null;
const out = {
  phase: "4.8",
  generated_at: new Date().toISOString(),
  what_this_is: "Every /api response Mission Control serves from the demo store below, verbatim, plus the eight demonstrations §9 of the Phase 4.8 mandate asks for, each decided from those responses. Nothing here is derived by hand.",
  how_to_check: "Re-run: node docs/audits/evidence/tools/phase48-export.mjs <demoDir>. The server is started read-only-by-construction (GET only) on a free loopback port with a one-process token, which is not recorded here.",
  demo: { dir: DIR, store: DB, store_sha256: sha(DB), store_bytes: fs.existsSync(DB) ? fs.statSync(DB).size : null,
    session_id: fs.existsSync(path.join(DIR, "session_id")) ? fs.readFileSync(path.join(DIR, "session_id"), "utf8").trim() : null,
    company_files: fs.existsSync(COMPANY) ? fs.readdirSync(COMPANY).sort() : [],
    turns: fs.existsSync(path.join(DIR, "turns.json")) ? JSON.parse(fs.readFileSync(path.join(DIR, "turns.json"), "utf8")).map((t) => t.name) : null },
  security_check: { unauthenticated_api_threads: unauthenticated, note: "A data route without the token is refused by the same server that served everything below." },
  demonstrations,
  api: { sprints, overview, directory, threads, timeline, artifacts, attention, messages, artifact_details: artifactDetails },
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + "\n");
child.kill("SIGTERM");
console.log(`wrote ${OUT} (${(fs.statSync(OUT).size / 1024).toFixed(0)} KB)`);
for (const d of demonstrations) console.log(`  ${d.supported ? "YES" : "NO "}  ${d.id.padEnd(26)} ${d.question}`);
console.log(`  unauthenticated /api/threads → ${unauthenticated.status}`);
setTimeout(() => process.exit(0), 200);
