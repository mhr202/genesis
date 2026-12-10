// Phase 6.1: stop after any inbound, metadata-only replies, provider scope binding, authority probe, sealed founder key,
// single active worker, dashboard snapshot. Mock mailbox and fake clock only.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { AUTH_SCHEMA, EXPERIMENT_SCHEMA, Operator, tick, generateFounderKeypair, generateSealedFounderKey, signAuthorization, verifySignedAuthorization,
  openPrivateKey, probeAuthority, providerProblem } from "../mcp/operator.js";
import { MockMailbox, GMAIL_SCOPES } from "../mcp/mail.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PASS = "test-passphrase-not-real-123";
const K = generateFounderKeypair(PASS);
const doc = (o = {}) => ({
  schema: AUTH_SCHEMA, authorization_id: "auth-S-1", campaign_id: "S-1", experiment_id: "E1", issued_by: "founder", issued_at: "2026-11-15T00:00:00Z", expires_at: "2026-12-31T00:00:00Z",
  sender: { name: "Test Founder", address: "founder@test.example", allowed_scopes: [GMAIL_SCOPES.send, GMAIL_SCOPES.metadata] },
  audience: { description: "t", recipients: [{ recipient_id: "r1", address: "hello@alpha.test", organization: "Alpha", merge: { COMPANY: "Alpha" } },
    { recipient_id: "r2", address: "info@beta.test", organization: "Beta", merge: { COMPANY: "Beta" } }] },
  content: { mode: "exact_templates", templates: { initial: { subject: "Question for {{COMPANY}}", body: "Hi there, how does {{COMPANY}} do it?" },
    follow_up_1: { subject: "Re: Question for {{COMPANY}}", body: "Following up once." },
    reply_draft: { subject: "Re: Question for {{COMPANY}}", body: "Thank you for getting back to me. [FOUNDER: reply here]" } } },
  limits: { max_unique_recipients: 2, max_messages_per_recipient: 2, max_total_messages: 4, max_sends_per_day: 10, min_seconds_between_sends: 0 },
  follow_ups: { permitted: true, schedule: [{ template: "follow_up_1", after_business_days: 5 }], final_wait_business_days: 5 },
  window: { not_before: "2026-11-16T00:00:00Z", not_after: "2026-12-30T00:00:00Z", send_hours: null },
  allowed_tools: ["send_initial", "send_follow_up", "check_replies", "draft_reply", "record_interest", "evaluate"], spending_limit_usd: 0,
  stop_conditions: { campaign: { stop_on_complaint: true, max_bounces: 2, max_opt_outs: 2 }, recipient: { stop_on_any_reply: true, stop_on_any_inbound: true } },
  escalate_on: ["reply_needs_human"], ...o });
const spec = { schema: EXPERIMENT_SCHEMA, experiment_id: "E1", campaign_id: "S-1", responsible_agent: "growth", objective: "o", time_horizon: { ends_at: "2026-12-29T00:00:00Z" },
  budget: { max_external_actions: 4, max_worker_tasks: 100, max_spend_usd: 0 }, evidence_requirement: "ids", success_condition: { min_interested: 1 }, rejection_condition: { description: "none" }, next_action: "calls" };

function setup({ d = doc(), metadataOnly = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-61-"));
  const op = Operator.open(dir, { publicKeyPem: K.publicKeyPem, options: { poll_interval_ms: 60_000 } });
  const mb = new MockMailbox(path.join(dir, "mb"), { senderAddress: "founder@test.example", metadataOnly });
  const c = { t: new Date("2026-11-16T15:00:00Z") };
  op.createWorkflow(spec, { now: c.t });
  op.importAuthorization(signAuthorization(d, K.privateKeyPem, PASS), { now: c.t });
  const run = async (n = 1) => { for (let i = 0; i < n; i++) { await tick(op, { provider: mb, workerId: "w", now: () => new Date(c.t) }); c.t = new Date(c.t.getTime() + 60_000); } };
  const reply = (name, to, extra) => mb.deliver(name, { from: `X <${to}>`, subject: "Re: Question", body: "Sure, happy to chat.", received_at: c.t.toISOString(), in_reply_to: mb.sent().find((s) => s.to === to).message_id, ...extra });
  return { dir, op, mb, c, run, reply };
}

test("an out-of-office stops the follow-up when the founder's rule is stop_on_any_inbound", async () => {
  const { op, mb, c, run, reply } = setup({ metadataOnly: false });
  await run(1);
  reply("1.json", "hello@alpha.test", { subject: "Automatic reply: Question", body: "I am away" });
  await run(2);
  assert.equal(op.contact("wf-S-1", "r1").stopped_reason, "any_inbound:auto_reply");
  c.t = new Date("2026-11-24T15:00:00Z"); await run(2);
  assert.deepEqual(mb.sent().filter((s) => s.body === "Following up once.").map((s) => s.to), ["info@beta.test"]);
});

test("metadata-only: a reply is detected without reading it, follow-ups stop, a draft waits, the founder is told", async () => {
  const { op, mb, c, run, reply } = setup();
  await run(1); reply("1.json", "hello@alpha.test"); await run(2);
  const m = op.get("SELECT * FROM inbound");
  assert.equal(m.class, "reply_unread"); assert.equal(m.excerpt, "", "no body was available, none stored");
  assert.equal(op.all("SELECT * FROM escalations WHERE kind = 'reply_needs_human'").length, 1);
  const d = op.get("SELECT * FROM drafts");
  assert.match(d.body, /Thank you for getting back to me/);
  c.t = new Date("2026-11-24T15:00:00Z"); await run(2);
  assert.equal(mb.sent().filter((s) => s.to === "hello@alpha.test").length, 1, "no follow-up after a reply");
  assert.equal(mb.sent().length, 3, "Beta got its single follow-up; total 3 of max 4");
});

test("unread replies make the evaluation ESCALATE until the founder classifies them", async () => {
  const { op, c, run, reply } = setup();
  await run(1); reply("1.json", "hello@alpha.test"); await run(2);
  const id = op.get("SELECT inbound_id FROM inbound").inbound_id;
  assert.throws(() => op.classifyInbound(id, "made_up"), /class must be one of/);
  op.classifyInbound(id, "interested");
  c.t = new Date("2026-12-29T15:00:00Z"); await run(2);
  assert.equal(op.workflow("wf-S-1").state, "CONTINUE");
  const { op: op2, c: c2, run: run2, reply: reply2 } = setup();
  await run2(1); reply2("1.json", "hello@alpha.test"); await run2(2);
  c2.t = new Date("2026-12-29T15:00:00Z"); await run2(2);
  assert.equal(op2.workflow("wf-S-1").state, "ESCALATE");
  assert.equal(JSON.parse(op2.workflow("wf-S-1").outcome).metrics.unread_replies, 1);
});

test("a live provider whose token is broader than the signed scopes, or the wrong account, cannot act", () => {
  const d = doc();
  assert.equal(providerProblem(d, { mode: "live", senderAddress: "founder@test.example", grantedScopes: [GMAIL_SCOPES.send, GMAIL_SCOPES.metadata] }), null);
  assert.equal(providerProblem(d, { mode: "live", senderAddress: "founder@test.example", grantedScopes: [GMAIL_SCOPES.send, GMAIL_SCOPES.readonly] }).code, "SCOPE_TOO_BROAD");
  assert.equal(providerProblem(d, { mode: "live", senderAddress: "founder@test.example" }).code, "SCOPES_UNKNOWN");
  assert.equal(providerProblem(d, { mode: "live", senderAddress: "other@test.example", grantedScopes: [] }).code, "SENDER_MISMATCH");
});
test("scope mismatch pauses an active campaign", async () => {
  const { op, mb, run } = setup();
  await run(1);
  mb.mode = "live"; mb.grantedScopes = [GMAIL_SCOPES.send, GMAIL_SCOPES.readonly];
  await run(1);
  assert.equal(op.workflow("wf-S-1").state, "AUTHORIZATION_REQUIRED");
  assert.equal(op.all("SELECT * FROM escalations WHERE kind = 'scope_too_broad'").length, 1);
});

test("probe answers without acting: OK now, EXPIRED at a future instant, REVOKED after revocation", async () => {
  const { op, mb } = setup();
  assert.equal(probeAuthority(op, "S-1", { at: new Date("2026-11-20T15:00:00Z") }).code, "OK");
  assert.equal(probeAuthority(op, "S-1", { at: new Date("2027-01-02T00:00:00Z") }).code, "EXPIRED");
  op.revoke("auth-S-1");
  assert.equal(probeAuthority(op, "S-1", { at: new Date("2026-11-20T15:00:00Z") }).code, "REVOKED");
  assert.equal(probeAuthority(op, "NOPE").code, "NO_AUTHORIZATION");
  assert.equal(mb.sent().length, 0);
});

test("sealed founder key: scrypt-hardened, signs, wrong passphrase fails, weak passphrase refused", () => {
  const s = generateSealedFounderKey("correct horse battery staple x");
  assert.equal(s.sealed.kdf, "scrypt"); assert.equal(s.sealed.N, 2 ** 17);
  const signed = signAuthorization(doc(), s.sealed, "correct horse battery staple x");
  assert.equal(verifySignedAuthorization(signed, s.publicKeyPem).ok, true);
  assert.throws(() => openPrivateKey(s.sealed, "wrong horse battery staple x"), /wrong passphrase/);
  assert.throws(() => generateSealedFounderKey("short"), /at least 16/);
});

test("single active worker: a second worker on the same state refuses to start; a stale lock is taken over", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-lock-"));
  const args = ["--no-warnings", path.join(ROOT, "scripts", "operator.js"), "run", "--state-dir", dir, "--provider", "mock", "--sender", "founder@test.example", "--interval", "0.2", "--no-mirror"];
  const a = spawn(process.execPath, args, { stdio: ["ignore", "pipe", "pipe"] });
  let alog = ""; a.stdout.on("data", (d) => { alog += d; });
  for (let i = 0; i < 100 && !alog.includes("worker_started"); i++) await new Promise((r) => setTimeout(r, 50));
  const b = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 20_000 });
  assert.equal(b.status, 3); assert.match(b.stdout, /another worker holds the lock/);
  a.kill("SIGKILL"); await new Promise((r) => a.on("exit", r));
  assert.equal(fs.readFileSync(path.join(dir, "worker.lock"), "utf8").trim(), String(a.pid), "SIGKILL leaves the lock behind");
  const c = spawnSync(process.execPath, [...args, "--once"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(c.status, 0, c.stderr); assert.match(c.stdout, /worker_stopped/);
  assert.equal(fs.existsSync(path.join(dir, "worker.lock")), false, "released on clean exit");
});

test("the worker publishes a read-only snapshot and reports a missing mailbox as a state, not a crash", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-snap-"));
  const snap = path.join(dir, "public", "operator-snapshot.json"); fs.mkdirSync(path.dirname(snap));
  const r = spawnSync(process.execPath, ["--no-warnings", path.join(ROOT, "scripts", "operator.js"), "run", "--once", "--state-dir", dir, "--provider", "gmail",
    "--sender", "founder@test.example", "--credentials", path.join(dir, "secrets", "gmail-oauth.json"), "--snapshot-out", snap, "--no-mirror"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /provider_unavailable/);
  const s = JSON.parse(fs.readFileSync(snap, "utf8"));
  assert.equal(s.worker_status.state, "stopped");
  assert.equal(fs.statSync(snap).mode & 0o777, 0o644);
});
