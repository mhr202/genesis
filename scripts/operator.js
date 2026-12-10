#!/usr/bin/env node
// Genesis operator CLI (Phase 6). The worker and its administration. Nothing here can GRANT authority: that needs a
// founder signature (scripts/founder-authorize.js). Everything here can run without an interactive Claude session.
//
//   npm run operator -- run [--once] [--interval 60] [--provider mock|gmail] [--mailbox DIR] [--sender ADDR]
//   npm run operator -- create-workflow SPEC.json      Level 1: register an experiment (no external effect)
//   npm run operator -- import SIGNED.json             load a founder-signed authorization (verified on import)
//   npm run operator -- render PROPOSAL.json           print exactly what each recipient would receive
//   npm run operator -- status [--json]
//   npm run operator -- escalations | resolve ESC_ID [--note TEXT]
//   npm run operator -- revoke AUTH_ID [--reason TEXT] | stop | resume
//   npm run operator -- audit-verify | gmail-setup
//   npm run operator -- probe CAMPAIGN [--at ISO]       would the next action be allowed at that instant? (sends nothing)
//   npm run operator -- classify INBOUND_ID CLASS       founder records what a reply said (metadata-only mailboxes)
//   npm run operator -- drafts                          reply drafts waiting for founder review (never sent by the worker)
// Worker flags: --credentials FILE (0600 credential file; production) | Keychain (dev); --read-mode metadata|full;
// --snapshot-out FILE (read-only view for the dashboard); --mirror-store GENESIS_DB; --lock FILE.
// Common: --state-dir DIR (default GENESIS_STATE_DIR or ./.genesis), --pubkey FILE (default GENESIS_FOUNDER_PUBKEY
// or config/founder-authority.pub.pem).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Operator, tick, operatorSnapshot, render, mergeFor, validateAuthorizationDoc, probeAuthority, OperatorError } from "../mcp/operator.js";
import { MockMailbox, GmailProvider, keychainCredentials, fileCredentials } from "../mcp/mail.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const cmd = argv[0];
const flag = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[i + 1] : true) : d; };
const pos = argv.filter((a, i) => i > 0 && !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));
const stateDir = path.resolve(flag("state-dir", process.env.GENESIS_STATE_DIR || path.join(ROOT, ".genesis")));
const pubPath = flag("pubkey", process.env.GENESIS_FOUNDER_PUBKEY || path.join(ROOT, "config", "founder-authority.pub.pem"));
const publicKeyPem = fs.existsSync(pubPath) ? fs.readFileSync(pubPath, "utf8") : null;
const log = (o) => process.stdout.write(JSON.stringify({ t: new Date().toISOString(), ...o }) + "\n");

// The event store is the system of record the dashboard already reads; operator audit rows are mirrored into it so
// Mission Control's feed shows them. operator.db stays authoritative for workflow state.
async function makeMirror() {
  const db = flag("mirror-store", path.join(stateDir, "genesis.db"));
  if (!fs.existsSync(db) || flag("no-mirror")) return null;
  const { openStore } = await import("../mcp/store.js");
  let store = null;
  return (row) => {
    store ??= openStore(db);
    const send = row.type === "external_send";
    store.append({
      kind: send ? "action" : "lifecycle", action: send ? "operator_send_email" : `operator_${row.type}`,
      mode: row.detail?.mode ?? null, lifecycle: "succeeded", attribution: "system", sprint_id: store.getMeta("current_sprint"),
      correlation_id: row.workflow_id ? `op:${row.workflow_id}` : null, idempotency_key: null,
      evidence: send ? [{ type: "provider_message", ref: String(row.detail.provider_message_id) }] : [],
      payload: { source: "operator", ...row },
    });
  };
}

function openOp(extra = {}) { return Operator.open(stateDir, { publicKeyPem, ...extra }); }
function readJson(f) { if (!f) throw new OperatorError("USAGE", "a JSON file argument is required"); return JSON.parse(f === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(f, "utf8")); }

async function makeProvider() {
  const kind = flag("provider", "mock");
  const sender = flag("sender", process.env.GENESIS_SENDER);
  if (kind === "mock") {
    const dir = path.resolve(flag("mailbox", path.join(stateDir, "mock-mailbox")));
    return new MockMailbox(dir, { senderAddress: sender || null, metadataOnly: flag("read-mode") === "metadata" });
  }
  if (kind === "gmail") {
    if (!sender) throw new OperatorError("USAGE", "--sender is required for gmail");
    const creds = flag("credentials") ? fileCredentials(path.resolve(flag("credentials"))) : keychainCredentials("genesis-gmail-oauth", sender);
    return new GmailProvider({ senderAddress: sender, credentials: creds, readMode: flag("read-mode", "metadata") });
  }
  throw new OperatorError("USAGE", `unknown provider ${kind}`);
}

// One active worker per state directory. launchd already runs one instance per label; this lock also stops a second
// copy started by hand. A lock left by a dead process (its pid no longer exists) is taken over.
function acquireLock(file) {
  for (let i = 0; i < 2; i++) {
    try { const fd = fs.openSync(file, "wx", 0o644); fs.writeSync(fd, String(process.pid)); fs.closeSync(fd); return true; }
    catch (e) {
      if (e.code !== "EEXIST") throw e;
      const pid = Number(fs.readFileSync(file, "utf8").trim());
      let alive = false;
      if (pid > 0) { try { process.kill(pid, 0); alive = true; } catch (k) { alive = k.code === "EPERM"; } }
      if (alive && pid !== process.pid) return false;
      fs.rmSync(file, { force: true });
    }
  }
  return false;
}
function writeSnapshot(op, file, extra) {
  if (!file) return;
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ available: true, founder_key_pinned: !!publicKeyPem, ...operatorSnapshot(op), ...extra }), { mode: 0o644 });
  fs.renameSync(tmp, file);
}

async function run() {
  const workerId = flag("worker-id", `${os.hostname().split(".")[0]}-${process.pid}`);
  const lockFile = path.resolve(flag("lock", path.join(stateDir, "worker.lock")));
  fs.mkdirSync(stateDir, { recursive: true });
  if (!acquireLock(lockFile)) { log({ event: "worker_refused", reason: "another worker holds the lock", lock: lockFile, holder_pid: fs.readFileSync(lockFile, "utf8").trim() }); process.exitCode = 3; return; }
  const releaseLock = () => { try { if (fs.readFileSync(lockFile, "utf8").trim() === String(process.pid)) fs.rmSync(lockFile, { force: true }); } catch { /* gone */ } };
  process.on("exit", releaseLock);
  const snapshotOut = flag("snapshot-out") ? path.resolve(flag("snapshot-out")) : null;
  const interval = Number(flag("interval", 60)) * 1000;
  const options = {};
  if (flag("poll-minutes")) options.poll_interval_ms = Number(flag("poll-minutes")) * 60_000;
  if (flag("lease-seconds")) options.lease_ms = Number(flag("lease-seconds")) * 1000;
  const op = openOp({ mirror: await makeMirror(), options });
  const provider = await makeProvider();
  let stopping = false, wake = null, ready = !provider.init;
  const stop = (sig) => { if (!stopping) log({ event: "shutdown_requested", signal: sig, worker_id: workerId }); stopping = true; wake?.(); };
  process.on("SIGTERM", () => stop("SIGTERM")); process.on("SIGINT", () => stop("SIGINT"));
  const status = (o) => { op.run("INSERT INTO meta(key, value) VALUES ('worker_status', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", JSON.stringify({ worker_id: workerId, pid: process.pid, at: new Date().toISOString(), ...o })); };
  log({ event: "worker_started", worker_id: workerId, pid: process.pid, provider: provider.mode, state_dir: stateDir, founder_key_pinned: !!publicKeyPem });
  while (!stopping) {
    if (!ready) {
      // A missing or wrong mailbox connection is a state to report, not a crash loop: nothing external runs until it is fixed.
      try { const acct = await provider.init(); ready = true; log({ event: "provider_ready", account: acct, scopes: provider.grantedScopes, read_mode: provider.readMode }); }
      catch (e) { status({ state: "provider_unavailable", error: e.message }); log({ event: "provider_unavailable", worker_id: workerId, error: e.message });
        op.run("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", `heartbeat:${workerId}`, new Date().toISOString()); }
    }
    if (ready) {
      try { const s = await tick(op, { provider, workerId }); status({ state: "running", provider: provider.mode, account: provider.senderAddress ?? null, scopes: provider.grantedScopes ?? null, last_tick: s }); log({ event: "tick", worker_id: workerId, ...s }); }
      catch (e) { status({ state: "tick_error", error: e.message }); log({ event: "tick_error", worker_id: workerId, error: e.message }); }
    }
    try { writeSnapshot(op, snapshotOut); } catch (e) { log({ event: "snapshot_error", error: e.message }); }
    if (flag("once")) break;
    await new Promise((r) => { wake = r; setTimeout(r, ready ? interval : Math.max(interval, 60_000)); });
  }
  status({ state: "stopped" });
  try { writeSnapshot(op, snapshotOut); } catch { /* best effort */ }
  const released = op.releaseLeases(workerId);
  log({ event: "worker_stopped", worker_id: workerId, leases_released: released });
  op.close();
}

function renderProposal(file) {
  const p = readJson(file);
  const doc = p.authorization ?? p;
  const problems = validateAuthorizationDoc(doc);
  const out = [`# ${doc.campaign_id}: exactly what could be sent (${doc.authorization_id})`, ""];
  if (problems.length) out.push(`INVALID: ${problems.join("; ")}`, "");
  const style = []; // founder rule: no hyphens or dashes in any subject or body
  const check = (where, m) => { for (const [k, v] of [["subject", m.subject], ["body", m.body]]) if (/[-‐-―−]/.test(v.replace(/\S+@\S+/g, ""))) style.push(`${where} ${k}`); };
  for (const r of doc.audience.recipients) {
    for (const name of ["initial", ...(doc.follow_ups?.permitted ? doc.follow_ups.schedule ?? [] : []).map((s) => s.template)]) {
      const action = name === "initial" ? "send_initial" : "send_follow_up";
      const m = render(doc.content.templates[name], mergeFor(doc, r, action, new Date()));
      check(`${r.recipient_id}/${name}`, m);
      out.push(`=== ${r.organization ?? r.recipient_id} <${r.address}> · ${name === "initial" ? "initial email" : "follow-up (only if no response of any kind)"}`, `Subject: ${m.subject}`, "", m.body, "");
    }
  }
  if (doc.content.templates.reply_draft) {
    const m = render(doc.content.templates.reply_draft, doc.audience.recipients[0].merge ?? {});
    check("reply_draft", m);
    out.push("=== REPLY DRAFT (prepared for the founder's review; the worker never sends it)", `Subject: ${m.subject}`, "", m.body, "");
  }
  out.push(`Messages that can be sent: ${doc.audience.recipients.length * (1 + (doc.follow_ups?.permitted ? (doc.follow_ups.schedule ?? []).length : 0))} (limit ${doc.limits.max_total_messages}).`);
  out.push(style.length ? `STYLE PROBLEM: hyphen or dash in ${style.join(", ")}` : "Style check: no hyphens or dashes in any subject or body.");
  console.log(out.join("\n"));
  if (style.length || problems.length) process.exitCode = 1;
}

function status(json) {
  const op = openOp();
  const s = operatorSnapshot(op);
  op.close();
  if (json) return console.log(JSON.stringify(s, null, 2));
  console.log(`operator.db: ${path.join(stateDir, "operator.db")}   founder key pinned: ${publicKeyPem ? "yes" : "NO (nothing can be authorized)"}   STOP: ${s.stopped ? "PRESENT" : "absent"}`);
  console.log(`worker: ${s.worker_status ? `${s.worker_status.state} (pid ${s.worker_status.pid}, ${s.worker_status.at})${s.worker_status.error ? ` — ${s.worker_status.error}` : ""}` : "never run"}`);
  console.log(`audit chain: ${s.audit.ok ? `intact (${s.audit.rows} rows)` : `BROKEN at seq ${s.audit.broken_at}`}`);
  for (const w of s.workflows) {
    console.log(`\n${w.campaign_id}  state=${w.state}  owner=${w.accountability.responsible_agent}  ends=${w.accountability.ends_at}`);
    console.log(`  authorization: ${w.authorization.valid ? `${w.authorization.authorization_id} valid until ${w.authorization.expires_at}` : `NONE VALID — ${w.authorization.reason}`}`);
    console.log(`  sends by mode: ${JSON.stringify(w.sends_succeeded_by_mode)}  human responses by mode: ${JSON.stringify(w.responses_by_mode)}  interested: ${JSON.stringify(w.interested_by_mode)}`);
    for (const c of w.contacts) console.log(`   - ${c.recipient_id} ${c.address} ${c.state} sent=${c.messages_sent} next=${c.next_template ?? "-"}@${c.next_due_at ?? "-"}${c.stopped_reason ? ` stopped=${c.stopped_reason}` : ""}`);
    if (w.outcome) console.log(`  outcome: ${JSON.stringify(w.outcome)}`);
  }
  console.log(`\nawaiting founder (${s.awaiting_founder.length}):`); for (const e of s.awaiting_founder) console.log(`  ${e.escalation_id} [${e.kind}] ${e.summary}`);
  console.log(`scheduled (${s.scheduled.length}):`); for (const t of s.scheduled) console.log(`  ${t.kind} ${t.status} at ${t.run_at}${t.last_error ? ` (${t.last_error})` : ""}`);
  if (s.dead_letters.length) { console.log("dead letters:"); for (const t of s.dead_letters) console.log(`  ${t.task_id} ${t.kind} ${t.last_error}`); }
}

const GMAIL_SETUP = `Gmail setup for the operator (founder only; an agent must never hold these values).
1. In Google Cloud Console, create an OAuth client (Desktop app) in a project you control.
2. Grant ONLY these scopes: https://www.googleapis.com/auth/gmail.send and https://www.googleapis.com/auth/gmail.readonly
3. Obtain a refresh token for the sender account (e.g. with Google's OAuth playground using your own client).
4. Store it in your login Keychain — never in a file:
   security add-generic-password -s genesis-gmail-oauth -a <sender address> -w '{"client_id":"…","client_secret":"…","refresh_token":"…"}'
5. Start the worker: npm run operator -- run --provider gmail --sender <sender address>
The worker refuses to act if the authenticated Gmail account differs from the authorization's sender.`;

try {
  switch (cmd) {
    case "run": await run(); break;
    case "create-workflow": { const op = openOp(); log({ event: "workflow", ...op.createWorkflow(readJson(pos[0])) }); op.close(); break; }
    case "import": { const op = openOp(); log({ event: "imported", ...op.importAuthorization(readJson(pos[0])) }); op.close(); break; }
    case "render": renderProposal(pos[0]); break;
    case "status": status(!!flag("json")); break;
    case "escalations": { const op = openOp(); for (const e of operatorSnapshot(op).awaiting_founder) console.log(`${e.escalation_id}\t${e.kind}\t${e.summary}`); op.close(); break; }
    case "resolve": { const op = openOp(); op.resolveEscalation(pos[0], { note: flag("note", "") }); op.close(); log({ event: "resolved", escalation_id: pos[0] }); break; }
    case "revoke": { const op = openOp(); op.revoke(pos[0], { reason: flag("reason", "revoked by founder") }); op.close(); log({ event: "revoked", authorization_id: pos[0] }); break; }
    case "stop": { fs.mkdirSync(stateDir, { recursive: true }); fs.writeFileSync(path.join(stateDir, "operator.STOP"), `stopped ${new Date().toISOString()}\n`); log({ event: "stopped" }); break; }
    case "resume": { fs.rmSync(path.join(stateDir, "operator.STOP"), { force: true }); log({ event: "resumed", note: "only already-signed, unexpired, unrevoked authority applies" }); break; }
    case "probe": { const op = openOp(); const r = probeAuthority(op, pos[0], { at: flag("at") ? new Date(flag("at")) : new Date() }); op.close(); log({ event: "probe", campaign_id: pos[0], ...r }); process.exitCode = r.ok ? 0 : 4; break; }
    case "classify": { const op = openOp(); log({ event: "classified", ...op.classifyInbound(pos[0], pos[1]) }); op.close(); break; }
    case "drafts": { const op = openOp(); for (const d of operatorSnapshot(op).drafts) console.log(`--- ${d.draft_id} for ${d.recipient_id} (reply ${d.inbound_id}, ${d.created_at})\nSubject: ${d.subject}\n\n${d.body}\n`); op.close(); break; }
    case "audit-verify": { const op = openOp(); const v = op.verifyAudit(); op.close(); log({ event: "audit", ...v }); process.exitCode = v.ok ? 0 : 1; break; }
    case "gmail-setup": console.log(GMAIL_SETUP); break;
    default: console.error("usage: operator <run|create-workflow|import|render|status|escalations|resolve|revoke|stop|resume|probe|classify|drafts|audit-verify|gmail-setup>"); process.exitCode = 2;
  }
} catch (e) { console.error(`operator: ${e.code ? `${e.code}: ` : ""}${e.message}`); process.exitCode = 1; }
