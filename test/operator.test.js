// Phase 6 operator: standing authority, durable engine, commercial state machine. Mock mailbox + fake clock only;
// nothing here touches a real mailbox or a real prospect.
import { test, describe, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AUTH_SCHEMA, EXPERIMENT_SCHEMA, Operator, tick, generateFounderKeypair, signAuthorization, verifySignedAuthorization,
  validateAuthorizationDoc, checkAuthority, classifyReply, edgeAllowed, addBusinessDays, operatorSnapshot, OperatorError,
} from "../mcp/operator.js";
import { MockMailbox } from "../mcp/mail.js";

const PASS = "test-passphrase-not-real-123";
const FOUNDER = generateFounderKeypair(PASS);
const AGENT = generateFounderKeypair("agent-made-its-own-key-123");

function baseDoc(over = {}) {
  return {
    schema: AUTH_SCHEMA, authorization_id: "auth-T-1", campaign_id: "T-1", experiment_id: "E1", issued_by: "founder",
    issued_at: "2026-11-15T00:00:00Z", expires_at: "2026-12-31T00:00:00Z",
    sender: { name: "Test Founder", address: "founder@test.example" },
    audience: { description: "test agencies", recipients: [
      { recipient_id: "r1", address: "hello@alpha.test", organization: "Alpha", merge: { COMPANY: "Alpha" } },
      { recipient_id: "r2", address: "info@beta.test", organization: "Beta", merge: { COMPANY: "Beta" } },
      { recipient_id: "r3", address: "team@gamma.test", organization: "Gamma", merge: { COMPANY: "Gamma" } }] },
    content: { mode: "exact_templates", templates: {
      initial: { subject: "How do you handle accessibility at {{COMPANY}}", body: "Hi there,\n\nHow does {{COMPANY}} handle it?\n\nThanks" },
      follow_up_1: { subject: "Re: How do you handle accessibility at {{COMPANY}}", body: "Following up once." },
      interview_proposal: { subject: "Re: How do you handle accessibility at {{COMPANY}}", body: "Thank you. Would one of these work?\n{{SLOTS}}" } } },
    limits: { max_unique_recipients: 3, max_messages_per_recipient: 3, max_total_messages: 9, max_sends_per_day: 10, min_seconds_between_sends: 0 },
    follow_ups: { permitted: true, schedule: [{ template: "follow_up_1", after_business_days: 5 }], final_wait_business_days: 5 },
    window: { not_before: "2026-11-16T00:00:00Z", not_after: "2026-12-30T00:00:00Z", send_hours: { tz: "America/New_York", start: 9, end: 17, weekdays_only: true } },
    allowed_tools: ["send_initial", "send_follow_up", "check_replies", "draft_reply", "record_interest", "evaluate"],
    spending_limit_usd: 0,
    stop_conditions: { campaign: { stop_on_complaint: true, max_bounces: 2, max_opt_outs: 2 }, recipient: { stop_on_any_reply: true } },
    escalate_on: ["interested_reply", "question", "legal_or_complaint", "boundary"],
    ...over,
  };
}
const spec = (over = {}) => ({ schema: EXPERIMENT_SCHEMA, experiment_id: "E1", campaign_id: "T-1", responsible_agent: "growth",
  objective: "learn how agencies handle accessibility proof", time_horizon: { ends_at: "2026-12-29T00:00:00Z" },
  budget: { max_external_actions: 20, max_worker_tasks: 200, max_spend_usd: 0 }, evidence_requirement: "provider message ids",
  success_condition: { min_interested: 1 }, rejection_condition: { description: "no human replies" }, next_action: "founder runs calls", ...over });

let dir, op, mb, clock;
const now = () => new Date(clock);
const advance = (ms) => { clock = new Date(clock.getTime() + ms); };
const run = (n = 1) => (async () => { const out = []; for (let i = 0; i < n; i++) out.push(await tick(op, { provider: mb, workerId: "w1", now })); return out; })();
const wf = () => op.workflow("wf-T-1");
const esc = (kind) => op.all("SELECT * FROM escalations WHERE kind = ?", kind);
function setup({ doc = baseDoc(), sign = true, key = FOUNDER, options = {} } = {}) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-op-"));
  op = Operator.open(dir, { publicKeyPem: FOUNDER.publicKeyPem, options: { poll_interval_ms: 60_000, backoff_ms: 1000, ...options } });
  mb = new MockMailbox(path.join(dir, "mb"), { senderAddress: "founder@test.example" });
  clock = new Date("2026-11-16T15:00:00Z"); // Monday 10:00 New York
  op.createWorkflow(spec(), { now: now() });
  if (sign) op.importAuthorization(signAuthorization(doc, key.privateKeyPem, key === FOUNDER ? PASS : "agent-made-its-own-key-123"), { now: now() });
}
const reply = (name, from, body, extra = {}) => {
  const first = mb.sent().find((s) => s.to === from.replace(/.*</, "").replace(">", ""));
  mb.deliver(name, { from, subject: "Re: hi", body, received_at: now().toISOString(), in_reply_to: first?.message_id ?? "", ...extra });
};

describe("standing authority: signatures", () => {
  test("a founder-signed authorization verifies; any edit breaks it", () => {
    const s = signAuthorization(baseDoc(), FOUNDER.privateKeyPem, PASS);
    assert.equal(verifySignedAuthorization(s, FOUNDER.publicKeyPem).ok, true);
    const t = structuredClone(s); t.authorization.audience.recipients.push({ recipient_id: "r9", address: "x@evil.test" });
    assert.match(verifySignedAuthorization(t, FOUNDER.publicKeyPem).reason, /forged or altered/);
    const u = structuredClone(s); u.authorization.limits.max_total_messages = 999;
    assert.equal(verifySignedAuthorization(u, FOUNDER.publicKeyPem).ok, false);
  });
  test("an agent's self-made key cannot grant authority, even with a perfect document", () => {
    const s = signAuthorization(baseDoc(), AGENT.privateKeyPem, "agent-made-its-own-key-123");
    const v = verifySignedAuthorization(s, FOUNDER.publicKeyPem);
    assert.equal(v.ok, false); assert.match(v.reason, /pinned founder key/);
    setup({ sign: false });
    assert.throws(() => op.importAuthorization(s, { now: now() }), (e) => e.code === "AUTHORIZATION_REFUSED");
    assert.equal(op.all("SELECT * FROM audit WHERE type = 'authorization_refused'").length, 1);
  });
  test("an unsigned claim of approval is not authority", () => {
    setup({ sign: false });
    assert.throws(() => op.importAuthorization({ authorization: baseDoc(), signature: { alg: "ed25519", key_id: "x", value: "approved-by-founder" } }));
    assert.throws(() => op.importAuthorization(baseDoc()));
  });
  test("wrong passphrase cannot sign", () => assert.throws(() => signAuthorization(baseDoc(), FOUNDER.privateKeyPem, "guess-guess-guess")));
  test("no pinned key means nothing verifies", () => assert.equal(verifySignedAuthorization(signAuthorization(baseDoc(), FOUNDER.privateKeyPem, PASS), null).ok, false));
  test("Level 3 actions and any spending can never be delegated", () => {
    assert.ok(validateAuthorizationDoc(baseDoc({ allowed_tools: ["send_initial", "charge_customer"] })).some((p) => /Level 3/.test(p)));
    assert.ok(validateAuthorizationDoc(baseDoc({ allowed_tools: ["send_initial", "spend_money"] })).some((p) => /Level 3/.test(p)));
    assert.ok(validateAuthorizationDoc(baseDoc({ spending_limit_usd: 50 })).some((p) => /spending_limit_usd/.test(p)));
    assert.throws(() => signAuthorization(baseDoc({ allowed_tools: ["send_initial", "accept_contract"] }), FOUNDER.privateKeyPem, PASS), /Level 3/);
  });
  test("limits must be internally consistent", () => {
    assert.ok(validateAuthorizationDoc(baseDoc({ limits: { ...baseDoc().limits, max_unique_recipients: 2 } })).some((p) => /more recipients/.test(p)));
    assert.ok(validateAuthorizationDoc(baseDoc({ limits: { ...baseDoc().limits, max_messages_per_recipient: 1 } })).some((p) => /exceed max_messages_per_recipient/.test(p)));
  });
  test("re-importing the same id with different content is refused", () => {
    setup();
    const changed = baseDoc({ limits: { ...baseDoc().limits, max_sends_per_day: 1 } });
    assert.throws(() => op.importAuthorization(signAuthorization(changed, FOUNDER.privateKeyPem, PASS), { now: now() }), (e) => e.code === "AUTHORIZATION_CONFLICT");
    assert.equal(op.importAuthorization(signAuthorization(baseDoc(), FOUNDER.privateKeyPem, PASS), { now: now() }).duplicate, true);
  });
  test("a stored authorization edited inside operator.db is no longer trusted", async () => {
    setup();
    const row = op.get("SELECT signed FROM authorizations");
    const t = JSON.parse(row.signed); t.authorization.limits.max_sends_per_day = 1000;
    op.run("UPDATE authorizations SET signed = ?", JSON.stringify(t));
    await run(2);
    assert.equal(mb.sent().length, 0);
    assert.equal(wf().state, "AUTHORIZATION_REQUIRED");
  });
});

describe("authority check (pure)", () => {
  const doc = baseDoc();
  const ctx = (o = {}) => ({ now: new Date("2026-11-16T15:00:00Z"), stopped: false, revoked: new Set(), counters: { unique_contacted: new Set(), total: 0, today: 0 }, contact: {}, ...o });
  const msg = { to: "hello@alpha.test", subject: "How do you handle accessibility at Alpha", body: "Hi there,\n\nHow does Alpha handle it?\n\nThanks" };
  test("the exact signed message to an approved recipient passes", () => assert.equal(checkAuthority(doc, { action: "send_initial", recipient_id: "r1", template: "initial", message: msg }, ctx()).ok, true));
  test("any content change is refused", () => assert.equal(checkAuthority(doc, { action: "send_initial", recipient_id: "r1", template: "initial", message: { ...msg, body: msg.body + " PS buy now" } }, ctx()).code, "CONTENT_MISMATCH"));
  test("an unapproved recipient is refused", () => assert.equal(checkAuthority(doc, { action: "send_initial", recipient_id: "r9", template: "initial", message: { ...msg, to: "ceo@else.test" } }, ctx()).code, "RECIPIENT_NOT_APPROVED"));
  test("a swapped address is refused", () => assert.equal(checkAuthority(doc, { action: "send_initial", recipient_id: "r1", template: "initial", message: { ...msg, to: "other@alpha.test" } }, ctx()).code, "ADDRESS_MISMATCH"));
  test("an action outside allowed_tools is a boundary", () => {
    const r = checkAuthority(doc, { action: "send_interview_proposal", recipient_id: "r1", template: "interview_proposal", message: msg }, ctx());
    assert.equal(r.code, "TOOL_NOT_ALLOWED"); assert.equal(r.kind, "boundary");
  });
  test("Level 3 is always a boundary", () => assert.equal(checkAuthority(doc, { action: "charge_customer" }, ctx()).code, "LEVEL3"));
  test("expired, revoked, stopped", () => {
    assert.equal(checkAuthority(doc, { action: "check_replies" }, ctx({ now: new Date("2027-01-02T00:00:00Z") })).code, "EXPIRED");
    assert.equal(checkAuthority(doc, { action: "check_replies" }, ctx({ revoked: new Set(["auth-T-1"]) })).code, "REVOKED");
    assert.equal(checkAuthority(doc, { action: "check_replies" }, ctx({ stopped: true })).code, "STOPPED");
  });
  test("before the window opens is a deferral, not a boundary", () => {
    const r = checkAuthority(doc, { action: "check_replies" }, ctx({ now: new Date("2026-11-15T12:00:00Z") }));
    assert.equal(r.kind, "defer"); assert.equal(r.code, "NOT_YET");
  });
  test("unique-recipient and total limits", () => {
    const d = baseDoc({ limits: { ...baseDoc().limits, max_total_messages: 3 } });
    assert.equal(checkAuthority(d, { action: "send_initial", recipient_id: "r1", template: "initial", message: msg }, ctx({ counters: { unique_contacted: new Set(["r2", "r3"]), total: 3, today: 0 } })).code, "TOTAL_LIMIT");
  });
});

describe("the engine", () => {
  beforeEach(() => setup());

  test("no authorization: the workflow waits and asks once, sends nothing", async () => {
    setup({ sign: false });
    await run(3);
    assert.equal(wf().state, "AUTHORIZATION_REQUIRED");
    assert.equal(esc("authorization_request").length, 1);
    assert.equal(mb.sent().length, 0);
  });

  test("authorized: sends each approved message exactly once, then waits", async () => {
    await run(1);
    assert.equal(mb.sent().length, 3);
    assert.equal(wf().state, "WAITING_FOR_EXTERNAL_RESPONSE");
    const tr = op.all("SELECT to_state, trigger_type, evidence FROM transitions WHERE workflow_id = 'wf-T-1' ORDER BY seq").map((t) => `${t.to_state}:${t.trigger_type}`);
    assert.deepEqual(tr, ["OPPORTUNITY_SELECTED:workflow_created", "EXPERIMENT_PREPARED:experiment_spec_validated", "AUTHORIZED:signed_authorization_verified",
      "EXECUTING:first_action_dispatched", "WAITING_FOR_EXTERNAL_RESPONSE:initial_sends_complete"]);
    const ev = JSON.parse(op.get("SELECT evidence FROM transitions WHERE to_state = 'WAITING_FOR_EXTERNAL_RESPONSE'").evidence);
    assert.equal(ev.length, 3); assert.ok(ev.every((e) => e.type === "provider_message" && e.ref.startsWith("mock-")));
    // duplicate prevention: more ticks, re-planning, a second worker — still three
    await run(3);
    await tick(op, { provider: mb, workerId: "w2", now });
    assert.equal(mb.sent().length, 3);
    assert.equal(op.get("SELECT COUNT(*) n FROM actions WHERE status = 'succeeded'").n, 3);
  });

  test("outside send hours nothing is sent; it goes at the next permitted hour", async () => {
    clock = new Date("2026-11-21T15:00:00Z"); // Saturday
    await run(1);
    assert.equal(mb.sent().length, 0);
    const t = op.get("SELECT run_at FROM tasks WHERE kind = 'send' AND status = 'queued' LIMIT 1");
    assert.equal(new Date(t.run_at).getUTCDay(), 1); // Monday
    clock = new Date("2026-11-23T15:00:00Z");
    await run(1);
    assert.equal(mb.sent().length, 3);
  });

  test("daily send limit spreads sends across days", async () => {
    setup({ doc: baseDoc({ limits: { ...baseDoc().limits, max_sends_per_day: 2 } }) });
    await run(1);
    assert.equal(mb.sent().length, 2);
    advance(24 * 3_600_000);
    await run(1);
    assert.equal(mb.sent().length, 3);
  });

  test("follow-ups go only to non-repliers, only when due, only once", async () => {
    await run(1);
    advance(60_000); reply("r1.json", "Alpha <hello@alpha.test>", "Not interested, thanks.");
    await run(2);
    advance(4 * 24 * 3_600_000); await run(1);
    assert.equal(mb.sent().length, 3, "not due yet");
    clock = addBusinessDays(new Date("2026-11-16T15:00:00Z"), 5); clock = new Date(clock.getTime() + 60_000);
    await run(2);
    const fu = mb.sent().filter((s) => s.body === "Following up once.");
    assert.deepEqual(fu.map((s) => s.to).sort(), ["info@beta.test", "team@gamma.test"]);
    assert.ok(fu.every((s) => s.in_reply_to && s.in_reply_to.startsWith("<genesis.")), "follow-ups thread under the first message");
    await run(3);
    assert.equal(mb.sent().filter((s) => s.body === "Following up once.").length, 2);
  });

  test("replies are matched, classified and handled; none gets an autonomous answer", async () => {
    await run(1); advance(60_000);
    reply("1.json", "Alpha <hello@alpha.test>", "Sure, happy to chat next week.");
    reply("2.json", "Beta <info@beta.test>", "What exactly are you selling?\n\n> How does Beta handle it?");
    reply("3.json", "Gamma <team@gamma.test>", "Please remove me from your list.");
    await run(2);
    const cls = Object.fromEntries(op.all("SELECT recipient_id, class FROM inbound").map((r) => [r.recipient_id, r.class]));
    assert.deepEqual(cls, { r1: "interested", r2: "question", r3: "opt_out" });
    assert.equal(esc("interested_reply").length, 1);
    assert.equal(esc("reply_needs_human").length, 1);
    assert.equal(op.get("SELECT COUNT(*) n FROM drafts").n, 2);
    assert.equal(op.contact("wf-T-1", "r3").stopped_reason, "opted_out");
    assert.equal(mb.sent().length, 3, "no reply was sent by the worker");
    assert.ok(op.all("SELECT trigger_type FROM transitions").some((t) => t.trigger_type === "inbound_matched"));
    assert.equal(op.all("SELECT * FROM audit WHERE type = 'interview_interest_recorded'").length, 1);
  });

  test("mail from outside the campaign is never stored", async () => {
    await run(1); advance(60_000);
    mb.deliver("x.json", { from: "Stranger <someone@unrelated.test>", subject: "hello", body: "private", received_at: now().toISOString() });
    await run(1);
    assert.equal(op.get("SELECT COUNT(*) n FROM inbound").n, 0);
  });

  test("a malformed message is recorded and escalated, not acted on, and does not crash the worker", async () => {
    await run(1); advance(60_000);
    mb.deliver("bad.json", "{ this is not json, from hello@alpha.test");
    mb.deliver("nobody.json", { from: "hello@alpha.test", subject: "Re", received_at: now().toISOString() }); // no body
    const out = await run(2);
    assert.ok(out.every((o) => o.ran >= 0));
    assert.equal(op.get("SELECT COUNT(*) n FROM inbound WHERE class = 'malformed'").n, 2);
    assert.equal(esc("malformed_inbound").length, 2);
    assert.equal(op.contact("wf-T-1", "r1").replied_at, null, "a malformed message is not counted as a human reply");
  });

  test("a complaint revokes the campaign's authority and pauses it", async () => {
    await run(1); advance(60_000);
    reply("1.json", "Alpha <hello@alpha.test>", "This is spam. I will report you as spam.");
    await run(3);
    assert.equal(op.revokedSet().has("auth-T-1"), true);
    assert.equal(wf().state, "AUTHORIZATION_REQUIRED");
    assert.equal(esc("legal_or_complaint").length, 1);
    clock = addBusinessDays(now(), 6); await run(2);
    assert.equal(mb.sent().length, 3, "no follow-ups after the stop");
  });

  test("expiry mid-campaign pauses at the boundary and asks once", async () => {
    setup({ doc: baseDoc({ expires_at: "2026-11-20T00:00:00Z", window: { ...baseDoc().window, not_after: "2026-11-20T00:00:00Z" } }) });
    await run(1);
    clock = new Date("2026-11-24T15:00:00Z");
    await run(3);
    assert.equal(wf().state, "AUTHORIZATION_REQUIRED");
    assert.equal(mb.sent().length, 3);
    assert.ok(esc("authorization_request").length >= 1);
    assert.equal(op.get("SELECT COUNT(*) n FROM tasks WHERE kind = 'send' AND status = 'queued' AND run_at <= ?", now().toISOString()).n, 0);
  });

  test("founder revocation and the STOP file halt every external action", async () => {
    const d = baseDoc({ limits: { ...baseDoc().limits, max_sends_per_day: 1 } });
    setup({ doc: d });
    await run(1); assert.equal(mb.sent().length, 1);
    fs.writeFileSync(op.stopFile, "stop");
    advance(24 * 3_600_000); await run(2);
    assert.equal(mb.sent().length, 1);
    fs.rmSync(op.stopFile);
    advance(24 * 3_600_000); await run(1);
    assert.equal(mb.sent().length, 2);
    op.revoke("auth-T-1", { now: now() });
    advance(24 * 3_600_000); await run(2);
    assert.equal(mb.sent().length, 2);
    assert.equal(wf().state, "AUTHORIZATION_REQUIRED");
  });

  test("a new founder authorization resumes a paused campaign without resending", async () => {
    setup({ doc: baseDoc({ limits: { ...baseDoc().limits, max_sends_per_day: 1 } }) });
    await run(1);
    op.revoke("auth-T-1", { now: now() });
    advance(24 * 3_600_000); await run(2);
    assert.equal(mb.sent().length, 1);
    op.importAuthorization(signAuthorization(baseDoc({ authorization_id: "auth-T-1b", limits: { ...baseDoc().limits, max_sends_per_day: 5 } }), FOUNDER.privateKeyPem, PASS), { now: now() });
    await run(2);
    assert.equal(mb.sent().length, 3);
    assert.equal(new Set(mb.sent().map((s) => s.to)).size, 3);
  });

  test("provider failures retry with backoff, then succeed", async () => {
    mb.arm("fail-next-send", 2);
    await run(1);
    assert.equal(mb.sent().length, 1, "r1 and r2 failed, r3 went");
    advance(5_000); await run(1);
    assert.equal(mb.sent().length, 3);
    assert.equal(op.all("SELECT * FROM audit WHERE type = 'task_retry_scheduled'").length, 2);
  });

  test("persistent failure is dead-lettered and escalated", async () => {
    mb.arm("fail-next-send", 50);
    for (let i = 0; i < 8; i++) { await run(1); advance(60_000); }
    assert.equal(mb.sent().length, 0);
    assert.equal(op.get("SELECT COUNT(*) n FROM tasks WHERE status = 'dead'").n, 3);
    assert.equal(esc("dead_letter").length, 3);
  });

  test("an unknown provider outcome is escalated and never resent", async () => {
    mb.arm("timeout-next-send", 1);
    await run(3);
    assert.equal(mb.sent().length, 3, "two clean sends + one whose outcome was unknown (it did land in the mock outbox)");
    assert.equal(op.get("SELECT COUNT(*) n FROM actions WHERE status = 'uncertain'").n, 1);
    assert.equal(esc("uncertain_send").length, 1);
    advance(3_600_000); await run(3);
    assert.equal(mb.sent().length, 3, "no duplicate");
  });

  test("an abandoned in-progress send is reconciled against the provider, not resent", async () => {
    await run(1);
    // simulate a worker that died after the provider accepted r1's message but before recording it
    const key = "send:wf-T-1:r1:initial";
    op.run("UPDATE actions SET status = 'in_progress', owner = 'dead-worker', provider_ref = NULL, evidence = '[]' WHERE action_key = ?", key);
    op.run("UPDATE contacts SET messages_sent = 0, first_message_id = NULL, thread_ref = NULL, next_template = 'initial', next_due_at = NULL, state = 'pending' WHERE recipient_id = 'r1'");
    op.run("UPDATE tasks SET status = 'leased', lease_owner = 'dead-worker', lease_until = ? WHERE dedupe_key = ?", new Date(now().getTime() - 1000).toISOString(), key);
    await run(1);
    assert.equal(op.get("SELECT status FROM actions WHERE action_key = ?", key).status, "succeeded");
    assert.equal(mb.sent().filter((s) => s.to === "hello@alpha.test").length, 1);
    assert.equal(op.all("SELECT * FROM audit WHERE type = 'lease_reclaimed'").length, 1);
    assert.equal(op.contact("wf-T-1", "r1").messages_sent, 1, "the reconciled send is counted once");
  });

  test("a lease is exclusive until it expires", () => {
    op.enqueue({ workflow_id: "wf-T-1", kind: "evaluate", dedupe_key: "e1", payload: {} }, now());
    const other = Operator.open(dir, { publicKeyPem: FOUNDER.publicKeyPem });
    const a = op.claim("A", now());
    assert.ok(a);
    assert.equal(other.claim("B", now()), null);
    const b = other.claim("B", new Date(now().getTime() + 61_000));
    assert.equal(b.task_id, a.task_id);
    assert.equal(op.complete(a, "A", now()), false, "the original owner lost the lease");
    other.close();
  });

  test("graceful shutdown releases leases without consuming an attempt", () => {
    op.enqueue({ workflow_id: "wf-T-1", kind: "evaluate", dedupe_key: "e2", payload: {} }, now());
    op.claim("A", now());
    assert.equal(op.releaseLeases("A", now()), 1);
    assert.equal(op.get("SELECT attempts, status FROM tasks WHERE dedupe_key = 'e2'").attempts, 0);
  });

  test("evaluation counts only real provider events and picks the rule's outcome", async () => {
    await run(1); advance(60_000);
    reply("1.json", "Alpha <hello@alpha.test>", "Sure, happy to chat.");
    reply("2.json", "Beta <info@beta.test>", "No thanks, we're all set.");
    await run(2);
    clock = new Date("2026-12-29T15:00:00Z");
    await run(2);
    assert.equal(wf().state, "CONTINUE");
    const o = JSON.parse(wf().outcome);
    assert.equal(o.metrics.interested, 1); assert.equal(o.metrics.contacted, 3); assert.equal(o.metrics.mode, "test");
    assert.match(o.note, /not willingness to pay/);
    assert.equal(esc("experiment_evaluated").length, 1);
  });

  test("no human replies at all evaluates to REJECT", async () => {
    setup({ doc: baseDoc({ follow_ups: { permitted: false, schedule: [], final_wait_business_days: 2 } }) });
    await run(1);
    clock = addBusinessDays(now(), 3); await run(2);
    assert.equal(wf().state, "REJECT");
  });

  test("auto-proposed interview times are sent once; exceeding a limit escalates at the boundary", async () => {
    const d = baseDoc({ allowed_tools: [...baseDoc().allowed_tools, "send_interview_proposal"],
      interview: { mode: "auto_propose_slots", timezone: "America/New_York", slots: ["2026-11-24T15:00:00Z", "2026-11-25T19:00:00Z"] },
      limits: { ...baseDoc().limits, max_total_messages: 4 } });
    setup({ doc: d });
    await run(1); advance(60_000);
    reply("1.json", "Alpha <hello@alpha.test>", "Sure, happy to chat.");
    await run(2);
    const prop = mb.sent().filter((s) => s.body.startsWith("Thank you. Would one of these work?"));
    assert.equal(prop.length, 1); assert.equal(prop[0].to, "hello@alpha.test"); assert.match(prop[0].body, /Tuesday, November 24/);
    advance(60_000); reply("2.json", "Beta <info@beta.test>", "Sure, happy to talk.");
    await run(2);
    assert.equal(mb.sent().length, 4, "the second proposal would exceed max_total_messages");
    assert.ok(op.all("SELECT * FROM escalations WHERE kind = 'authorization_boundary'").some((e) => /TOTAL_LIMIT/.test(e.summary)));
  });

  test("the audit chain verifies and cannot be rewritten", async () => {
    await run(1);
    assert.equal(op.verifyAudit().ok, true);
    assert.throws(() => op.run("UPDATE audit SET type = 'x' WHERE seq = 1"), /append-only/);
    assert.throws(() => op.run("DELETE FROM audit"), /append-only/);
  });

  test("the snapshot separates test from live and invents no outcomes", async () => {
    await run(1);
    const s = operatorSnapshot(op, now());
    assert.deepEqual(s.workflows[0].sends_succeeded_by_mode, { test: 3 });
    assert.deepEqual(s.workflows[0].responses_by_mode, {});
    assert.equal(s.commitments_and_payments.verified_payments, 0);
    assert.equal(s.resources.llm_calls, 0);
  });
});

describe("state machine and classifier", () => {
  test("only declared edges with declared triggers are legal", () => {
    assert.equal(edgeAllowed("WAITING_FOR_EXTERNAL_RESPONSE", "RESPONSE_RECEIVED", "inbound_matched"), true);
    assert.equal(edgeAllowed("WAITING_FOR_EXTERNAL_RESPONSE", "RESPONSE_RECEIVED", "agent_says_so"), false);
    assert.equal(edgeAllowed("EXPERIMENT_PREPARED", "EXECUTING", "first_action_dispatched"), false);
    assert.equal(edgeAllowed("CONTINUE", "EXECUTING", "sends_outstanding"), false);
  });
  test("external transitions refuse to happen without evidence", () => {
    setup({ sign: false });
    op.run("UPDATE workflows SET state = 'WAITING_FOR_EXTERNAL_RESPONSE'");
    assert.throws(() => op.tx(() => op._transition("wf-T-1", "RESPONSE_RECEIVED", { type: "inbound_matched", ref: "made-up" }, now())), (e) => e.code === "NO_EVIDENCE");
    assert.throws(() => op.tx(() => op._transition("wf-T-1", "CONTINUE", { type: "evaluation_rule" }, now())), (e) => e.code === "ILLEGAL_TRANSITION");
  });
  test("an incomplete experiment spec never reaches EXPERIMENT_PREPARED", () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-op-"));
    op = Operator.open(dir, { publicKeyPem: FOUNDER.publicKeyPem });
    const r = op.createWorkflow(spec({ success_condition: undefined, budget: { max_external_actions: 5, max_worker_tasks: 5, max_spend_usd: 10 } }));
    assert.ok(r.problems.length >= 2);
    assert.equal(op.workflow("wf-T-1").state, "OPPORTUNITY_SELECTED");
  });
  test("classifier", () => {
    const c = (body, extra = {}) => classifyReply({ from: "x@y.test", subject: "Re: hi", body, ...extra }).class;
    assert.equal(c("Sure, happy to chat Tuesday."), "interested");
    assert.equal(c("Happy to chat, but what does it cost?"), "question");
    assert.equal(c("No thank you."), "decline");
    assert.equal(c("Please unsubscribe me"), "opt_out");
    assert.equal(c("We will contact our attorney."), "legal_or_complaint");
    assert.equal(c("I am out of office", { subject: "Automatic reply: hi" }), "auto_reply");
    assert.equal(c("x", { from: "MAILER-DAEMON@mx.test", subject: "Undeliverable" }), "bounce");
    assert.equal(c("Sounds good.\n\nOn Mon, Pat wrote:\n> Do you test in house?"), "interested", "quoted question marks are ignored");
    assert.equal(c("ok"), "unclear");
    assert.equal(classifyReply({ from: "x@y.test" }).class, "malformed");
    assert.equal(classifyReply(null).class, "malformed");
  });
});
