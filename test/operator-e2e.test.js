// Phase 6 §10 — unattended execution, end to end, with REAL separate OS processes and a mock mailbox.
// No Claude session drives this: the founder CLI, the operator CLI and the worker are plain node processes, and the
// only state that survives between them is on disk. No real prospect, no real mailbox, no network.
//
//   1 load a standing authorization (keygen -> sign -> import through the real CLIs)
//   2 select an allowed action, 3 execute it once (worker SIGKILLed between provider accept and record)
//   4 persist, 5 wait, 6 survive restart (reconcile, no duplicate; then graceful SIGTERM)
//   7 discover a simulated reply while the worker is down, 8 resume, 9 decide the next permitted action
//   (an interview proposal), 10 escalate only when the boundary (max_total_messages) is reached; then revoke.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Operator, AUTH_SCHEMA, EXPERIMENT_SCHEMA } from "../mcp/operator.js";
import { MockMailbox } from "../mcp/mail.js";
import { openStore } from "../mcp/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SENDER = "founder@test.example";
const PASS = "e2e-throwaway-passphrase-42";
const evidence = [];
const note = (step, detail) => evidence.push({ t: new Date().toISOString(), step, ...detail });

test("unattended: authorize once, crash, restart, wait, resume on a reply, act, escalate at the boundary", { timeout: 120_000 }, async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-e2e-"));
  const state = path.join(base, "state"), keys = path.join(base, "keys"), mbDir = path.join(base, "mailbox");
  fs.mkdirSync(state);
  openStore(path.join(state, "genesis.db")).db.close(); // an event store exists, so the worker mirrors into it
  const env = { ...process.env, GENESIS_STATE_DIR: state, GENESIS_FOUNDER_PUBKEY: path.join(keys, "founder.pub.pem") };
  const cli = (script, args, extra = {}) => {
    const r = spawnSync(process.execPath, ["--no-warnings", path.join(ROOT, "scripts", script), ...args], { env: { ...env, ...extra }, encoding: "utf8" });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  const workers = [];
  const startWorker = () => {
    const p = spawn(process.execPath, ["--no-warnings", path.join(ROOT, "scripts", "operator.js"), "run", "--interval", "0.3", "--poll-minutes", "0.01", "--lease-seconds", "3",
      "--provider", "mock", "--mailbox", mbDir, "--sender", SENDER], { env, stdio: ["ignore", "pipe", "pipe"] });
    p.log = ""; p.stdout.on("data", (d) => { p.log += d; }); p.stderr.on("data", (d) => { p.log += d; });
    p.done = new Promise((r) => p.on("exit", (code, signal) => r({ code, signal })));
    workers.push(p); return p;
  };
  const read = (fn) => { const o = new Operator(path.join(state, "operator.db"), { readonly: true }); try { return fn(o); } finally { o.close(); } };
  const until = async (what, pred, ms = 25_000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { try { if (read(pred)) return; } catch { /* db busy or not created yet */ } await new Promise((r) => setTimeout(r, 150)); }
    throw new Error(`timed out waiting for: ${what}\n${workers.map((w) => w.log.slice(-1500)).join("\n---\n")}`);
  };
  const mb = new MockMailbox(mbDir, { senderAddress: SENDER });
  try {
    // ---- 1. standing authorization, through the founder's own tool ----
    let r = cli("founder-authorize.js", ["keygen", "--out-dir", keys], { GENESIS_FOUNDER_PASSPHRASE: PASS });
    assert.equal(r.code, 0, r.err);
    const now = Date.now(), at = (ms) => new Date(now + ms).toISOString();
    const doc = {
      schema: AUTH_SCHEMA, authorization_id: "auth-E2E-1", campaign_id: "E2E-1", experiment_id: "E1", issued_by: "founder", issued_at: at(0), expires_at: at(2 * 3_600_000),
      sender: { name: "Test Founder", address: SENDER },
      audience: { description: "test-only recipients on reserved .test domains", recipients: [
        { recipient_id: "r1", address: "hello@alpha.test", organization: "Alpha", merge: { COMPANY: "Alpha" } },
        { recipient_id: "r2", address: "info@beta.test", organization: "Beta", merge: { COMPANY: "Beta" } },
        { recipient_id: "r3", address: "team@gamma.test", organization: "Gamma", merge: { COMPANY: "Gamma" } }] },
      content: { mode: "exact_templates", templates: {
        initial: { subject: "How do you handle accessibility testing at {{COMPANY}}", body: "Hi there,\n\nHow does {{COMPANY}} handle it?\n\nThanks,\nTest Founder" },
        follow_up_1: { subject: "Re: How do you handle accessibility testing at {{COMPANY}}", body: "Following up once." },
        interview_proposal: { subject: "Re: How do you handle accessibility testing at {{COMPANY}}", body: "Thank you. Would one of these times work?\n{{SLOTS}}\n\nTest Founder" } } },
      limits: { max_unique_recipients: 3, max_messages_per_recipient: 3, max_total_messages: 4, max_sends_per_day: 10, min_seconds_between_sends: 0 },
      follow_ups: { permitted: true, schedule: [{ template: "follow_up_1", after_business_days: 5 }], final_wait_business_days: 5 },
      window: { not_before: at(-60_000), not_after: at(3_600_000), send_hours: null },
      allowed_tools: ["send_initial", "send_follow_up", "check_replies", "draft_reply", "record_interest", "evaluate", "send_interview_proposal"],
      spending_limit_usd: 0,
      interview: { mode: "auto_propose_slots", timezone: "UTC", slots: [at(3 * 86_400_000), at(4 * 86_400_000)] },
      stop_conditions: { campaign: { stop_on_complaint: true, max_bounces: 2, max_opt_outs: 2 }, recipient: { stop_on_any_reply: true } },
      escalate_on: ["interested_reply", "question", "legal_or_complaint", "boundary"],
    };
    const spec = { schema: EXPERIMENT_SCHEMA, experiment_id: "E1", campaign_id: "E2E-1", responsible_agent: "growth", objective: "e2e demonstration",
      time_horizon: { ends_at: at(3_500_000) }, budget: { max_external_actions: 10, max_worker_tasks: 100, max_spend_usd: 0 },
      evidence_requirement: "provider ids", success_condition: { min_interested: 1 }, rejection_condition: { description: "no replies" }, next_action: "founder calls" };
    fs.writeFileSync(path.join(base, "proposal.json"), JSON.stringify(doc));
    fs.writeFileSync(path.join(base, "spec.json"), JSON.stringify(spec));
    r = cli("founder-authorize.js", ["sign", path.join(base, "proposal.json"), "--key", path.join(keys, "founder.key.json"), "--out", path.join(base, "signed.json")],
      { GENESIS_FOUNDER_PASSPHRASE: PASS, GENESIS_FOUNDER_CONFIRM: "E2E-1" });
    assert.equal(r.code, 0, r.err);
    // a forged copy (an agent "approving" more recipients) is refused at import
    const forged = JSON.parse(fs.readFileSync(path.join(base, "signed.json"), "utf8"));
    forged.authorization.limits.max_total_messages = 100;
    fs.writeFileSync(path.join(base, "forged.json"), JSON.stringify(forged));
    assert.equal(cli("operator.js", ["import", path.join(base, "forged.json")]).code, 1);
    assert.equal(cli("operator.js", ["import", path.join(base, "signed.json")]).code, 0);
    assert.equal(cli("operator.js", ["create-workflow", path.join(base, "spec.json")]).code, 0);
    note("1 authorization loaded", { forged_import_refused: true });

    // ---- 2-4. execute once; the worker is SIGKILLed after the provider accepted the first message ----
    mb.arm("crash-after-send", 1);
    const w1 = startWorker();
    const e1 = await w1.done;
    assert.equal(e1.signal, "SIGKILL");
    assert.equal(mb.sent().length, 1);
    assert.equal(read((o) => o.get("SELECT COUNT(*) n FROM actions WHERE status = 'in_progress'").n), 1, "the crash left one send unrecorded");
    note("2-4 crash after provider accept", { worker_pid: w1.pid, exit_signal: e1.signal, outbox: 1, unrecorded_in_progress: 1 });

    // ---- 5-6. restart: reconcile instead of resending, finish the sends, wait ----
    const w2 = startWorker();
    await until("all initial sends and waiting", (o) => o.workflow("wf-E2E-1")?.state === "WAITING_FOR_EXTERNAL_RESPONSE");
    const sent = mb.sent();
    assert.equal(sent.length, 3); assert.equal(new Set(sent.map((s) => s.to)).size, 3, "no duplicate after the crash");
    assert.equal(read((o) => o.all("SELECT detail FROM audit WHERE type = 'external_send'").filter((a) => JSON.parse(a.detail).how === "reconciled").length), 1);
    assert.equal(read((o) => o.get("SELECT COUNT(*) n FROM audit WHERE type = 'lease_reclaimed'").n), 1, "the dead worker's lease was reclaimed only after it expired");
    w2.kill("SIGTERM");
    const e2 = await w2.done;
    assert.equal(e2.code, 0); assert.match(w2.log, /"event":"worker_stopped"/);
    note("5-6 restart reconciled + graceful stop", { worker_pid: w2.pid, outbox: 3, unique_recipients: 3, reconciled: 1, exit_code: e2.code });

    // ---- 7. replies arrive while no worker (and no Claude session) is running ----
    const mid = (to) => sent.find((s) => s.to === to).message_id;
    mb.deliver("01-alpha.json", { from: "Alpha <hello@alpha.test>", subject: "Re: How do you handle accessibility testing at Alpha", body: "Sure, happy to chat.\n\n> How does Alpha handle it?", received_at: new Date().toISOString(), in_reply_to: mid("hello@alpha.test") });
    mb.deliver("02-garbled.json", `{"from": "info@beta.test", "body": <<truncated ${mid("info@beta.test")}`);
    assert.equal(read((o) => o.get("SELECT COUNT(*) n FROM inbound").n), 0);
    note("7 replies delivered while every worker is down", { inbound_recorded_before_restart: 0 });

    // ---- 8-9. resume: ingest, classify, decide the next permitted action ----
    const w3 = startWorker();
    await until("interview proposal sent", () => mb.sent().length === 4);
    const prop = mb.sent().find((s) => s.body.startsWith("Thank you. Would one of these times work?"));
    assert.equal(prop.to, "hello@alpha.test"); assert.equal(prop.in_reply_to, mid("hello@alpha.test"));
    await until("interest + malformed escalations", (o) => o.get("SELECT COUNT(*) n FROM escalations WHERE kind IN ('interested_reply','malformed_inbound')").n === 2);
    note("8-9 resumed and chose the next permitted action", { worker_pid: w3.pid, interview_proposal_to: prop.to, malformed_recorded: true });

    // ---- 10. the next interested reply would exceed max_total_messages: escalate, do not send ----
    mb.deliver("03-beta.json", { from: "Beta <info@beta.test>", subject: "Re: hi", body: "Sure, happy to talk next week.", received_at: new Date().toISOString(), in_reply_to: mid("info@beta.test") });
    await until("boundary escalation", (o) => o.all("SELECT summary FROM escalations WHERE kind = 'authorization_boundary'").some((e) => /TOTAL_LIMIT/.test(e.summary)));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(mb.sent().length, 4, "nothing beyond the authorized limit was sent");
    note("10 boundary reached -> escalated, not sent", { outbox: 4 });

    // ---- revocation takes effect on a running worker ----
    assert.equal(cli("operator.js", ["revoke", "auth-E2E-1", "--reason", "e2e"]).code, 0);
    await until("paused after revocation", (o) => o.workflow("wf-E2E-1").state === "AUTHORIZATION_REQUIRED");
    w3.kill("SIGTERM"); assert.equal((await w3.done).code, 0);
    assert.equal(cli("operator.js", ["audit-verify"]).code, 0);
    const store = openStore(path.join(state, "genesis.db"), { readonly: true });
    const mirrored = store.events({ limit: 100000 }).filter((e) => e.action === "operator_send_email");
    store.db.close();
    assert.equal(mirrored.length, 4); assert.ok(mirrored.every((e) => e.mode === "test" && e.evidence.length));
    const transitions = read((o) => o.all("SELECT from_state, to_state, trigger_type FROM transitions ORDER BY seq"));
    note("revoked on a live worker; audit chain intact; mirrored to the event store", { mirrored_sends: mirrored.length, transitions: transitions.map((t) => `${t.from_state ?? "-"}->${t.to_state} (${t.trigger_type})`) });
  } finally {
    for (const w of workers) if (w.exitCode === null && w.signalCode === null) w.kill("SIGKILL");
    if (process.env.GENESIS_E2E_EVIDENCE) fs.writeFileSync(process.env.GENESIS_E2E_EVIDENCE, JSON.stringify({ ran_at: new Date().toISOString(), node: process.version, steps: evidence }, null, 2));
  }
});
