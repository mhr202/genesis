// The substitution test: could a buyer just ask a general AI assistant to do this? The substitution agent saves one
// small attempt at the core job, compares it with the product's promise on 3 to 5 outcomes, and records replaced,
// squeezed, safe or not applicable. The server checks the result against the comparison, refuses "a better
// interface" as a protection, stamps a recheck date 90 days on, and makes PROCEED name what the attempt failed to do
// when the result is replaced.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";
import { CRITERIA, FATAL_RISKS, today } from "../mcp/grounding.js";
import { proceedCriteria } from "./helpers/evaluation.js";

let n = 0; const key = (p) => `${p}-${process.pid}-${++n}-key`;
const row = (winner, i = 0) => ({ outcome: `outcome ${i}`, product_promise: "the product's promise", attempt_result: "what the attempt produced", winner });
const rows = (...w) => w.map((x, i) => row(x, i));
const JOB = "Find the riskiest clauses in a commercial lease and explain each in plain words";

describe("record_substitution", () => {
  let t, company, srv, sid, dir;
  const rec = (args, as = "substitution") => srv.call("record_substitution", { agent: as, job: JOB, summary: "One small attempt with a general assistant.", idempotency_key: key("sub"), ...args }, { as });
  before(async () => {
    t = tmpDb("genesis-subst-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-subst" } });
    sid = (await srv.call("begin_sprint", { agent: "atlas", name: "Lease review", idea: "lease risk reviews for small landlords", operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 })).data.sprint_id;
    dir = path.join(company, "ventures", sid, "substitution");
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  test("nothing is recorded without the saved attempt", async () => {
    const r = await rec({ result: "safe", outcomes: rows("product", "product", "product"), protections: ["accountability"], protection_reason: "A named reviewer signs each review and carries insurance for it." });
    assert.equal(r.ok, false); assert.match(r.text, /no attempt saved/);
  });

  test("the result must agree with the comparison", async () => {
    fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "attempt.md"), "# Attempt\n\nTen clauses found by searching and asking an assistant.\n");
    const a = await rec({ result: "replaced", outcomes: rows("product", "product", "tie") });
    assert.equal(a.ok, false); assert.match(a.text, /replaced, but the product wins 2 of 3/);
    const b = await rec({ result: "safe", outcomes: rows("product", "attempt", "product"), protections: ["accountability"], protection_reason: "A named reviewer signs each review and carries insurance for it." });
    assert.equal(b.ok, false); assert.match(b.text, /safe, but/);
    const c = await rec({ result: "replaced", outcomes: rows("tie", "attempt") });
    assert.equal(c.ok, false); assert.match(c.text, /at least 3 outcomes/);
  });

  test("squeezed and safe must name a real protection; a better interface does not count", async () => {
    const none = await rec({ result: "squeezed", outcomes: rows("attempt", "product", "tie") });
    assert.equal(none.ok, false); assert.match(none.text, /must name what protects the product/);
    const ui = await rec({ result: "squeezed", outcomes: rows("attempt", "product", "tie"), protections: ["existing_workflow"], protection_reason: "Landlords get a better interface than a chat window for reading clauses." });
    assert.equal(ui.ok, false); assert.match(ui.text, /better interface is not a protection/);
  });

  test("not applicable needs a reason", async () => {
    const r = await rec({ result: "not_applicable" });
    assert.equal(r.ok, false); assert.match(r.text, /not_applicable_reason/);
  });

  test("only the substitution agent may record it", async () => {
    const r = await rec({ result: "not_applicable", not_applicable_reason: "This is a physical cleaning service, not information work." }, "atlas");
    assert.equal(r.ok, false);
  });

  test("a valid result is stamped with today and a recheck 90 days on, and shows in list_substitution and venture_status", async () => {
    const r = await rec({ result: "squeezed", outcomes: rows("attempt", "product", "tie", "product"), protections: ["private_data", "accountability"], protection_reason: "The review uses the landlord's own signed leases and a named reviewer answers for mistakes." });
    assert.equal(r.ok, true, r.text);
    const today = (await srv.call("ping", {})).data.today;
    const plus90 = new Date(`${today}T12:00:00Z`); plus90.setUTCDate(plus90.getUTCDate() + 90);
    assert.equal(r.data.tested_on, today); assert.equal(r.data.recheck_on, plus90.toISOString().slice(0, 10));
    assert.equal(r.data.attempt.path, `company/ventures/${sid}/substitution/attempt.md`);
    const l = await srv.call("list_substitution", {});
    assert.equal(l.data.result, "squeezed"); assert.equal(l.data.job, JOB); assert.equal(l.data.recheck_due, false); assert.equal(l.data.recorded_by, "substitution");
    assert.deepEqual(l.data.protections, ["private_data", "accountability"]);
    const s = await srv.call("venture_status", {});
    assert.equal(s.data.substitution.result, "squeezed"); assert.ok(s.data.stages_done.includes("substitution test"));
  });
});

describe("a replaced result constrains PROCEED", () => {
  let t, company, srv, evalRef, critRef;
  const fatals = Object.fromEntries(FATAL_RISKS.map((r) => [r, false]));
  const decide = (extra) => srv.call("record_decision", { agent: "decision", idea: "lease risk reviews", outcome: "PROCEED", rationale: "Evidence supports building it now; no comparables were found, so there is no base rate.", evaluation_ref: evalRef, critique_ref: critRef, idempotency_key: key("dec"), ...extra });
  before(async () => {
    t = tmpDb("genesis-subst-dec-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-subst-dec" } });
    const sid = (await srv.call("begin_sprint", { agent: "atlas", name: "Lease review two", idea: "lease risk reviews", operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 })).data.sprint_id;
    const d = path.join(company, "ventures", sid, "substitution"); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, "attempt.md"), "An assistant listed the clauses well.\n");
    const sub = await srv.call("record_substitution", { agent: "substitution", job: JOB, result: "replaced", outcomes: rows("tie", "attempt", "tie"), summary: "The assistant did it about as well.", idempotency_key: key("sub") }, { as: "substitution" });
    assert.equal(sub.ok, true, sub.text);
    await srv.call("record_research", { agent: "research", question: "Is there demand?", claim: "Landlords ask for lease reviews", status: "supported", confidence: "medium", temporal: "current", sources: [], searches: ["lease review demand"], idempotency_key: key("rr") });
    // The comparables step (ADR-019): a search for failed products that found none.
    await srv.call("record_research", { agent: "research", question: "Comparables (failures): which lease review services shut down?", claim: "No failed comparables were found", status: "unknown", confidence: "low", temporal: "current", searches: ["lease review service shut down", "lease review startup closed"], idempotency_key: key("rr") });
    const critR = (await srv.call("record_critique", { agent: "critic", idea: "lease risk reviews", challenges: [{ dimension: "assumption", challenge: "A general assistant may already do this job well enough.", severity: "significant", missing_evidence_for: "what buyers need beyond a chat answer" }], overall_recommendation: "VALIDATE CHEAPLY", overall_rationale: "Substitution risk is high.", idempotency_key: key("crit") })); critRef = critR.data?.event_id;
    // A sourced finding the evaluation rests on, scored to clear the PROCEED floor (ADR-020), so the substitution rule is what decides.
    const paid = await srv.call("record_research", { agent: "research", question: "Do landlords pay for lease reviews?", claim: "Landlord lease reviews sell at $99 each.", status: "supported", confidence: "low", temporal: "current", sources: [{ url: "https://example.com/lease-reviews", retrieved_at: today() }], idempotency_key: key("rr") });
    assert.equal(paid.ok, true, paid.text);
    const evalR = await srv.call("record_evaluation", { agent: "evaluator", idea: "lease risk reviews", summary: "Middling evidence throughout.", criteria: proceedCriteria([paid.data.event_id]), fatal_risks: fatals, recommendation: "VALIDATE CHEAPLY", recommendation_rationale: "Demand is unclear and unproven.", idempotency_key: key("eval") });
    evalRef = evalR.data?.event_id;
    assert.ok(critRef && evalRef);
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  test("a critique may cite the substitution test as evidence", async () => {
    const subId = (await srv.call("list_substitution", {})).data.event_id;
    const r = await srv.call("record_critique", { agent: "critic", idea: "lease risk reviews", challenges: [{ dimension: "assumption", challenge: "The substitution test found a general assistant does this job about as well.", severity: "significant", evidence_ref: subId }], overall_recommendation: "PIVOT", overall_rationale: "Replaced by a general assistant.", idempotency_key: key("crit2") });
    assert.equal(r.ok, true, r.text);
    const bad = await srv.call("record_critique", { agent: "critic", idea: "lease risk reviews", challenges: [{ dimension: "assumption", challenge: "Cites an id that does not exist in this venture.", severity: "minor", evidence_ref: "00000000-0000-0000-0000-000000000000" }], overall_recommendation: "PIVOT", overall_rationale: "Bad reference.", idempotency_key: key("crit3") });
    assert.equal(bad.ok, false); assert.match(bad.text, /unknown event IDs/);
  });

  test("PROCEED without naming what the attempt failed to do is refused", async () => {
    const r = await decide({});
    assert.equal(r.ok, false); assert.match(r.text, /substitution test.*\(replaced\).*substitution_gap/);
  });

  test("PROCEED that names the gap is accepted, and other outcomes need no gap", async () => {
    const r = await decide({ substitution_gap: "The assistant could not check the lease against the landlord's local rent-control rules or sign for its advice." });
    assert.equal(r.ok, true, r.text);
    const v = await decide({ outcome: "VALIDATE CHEAPLY", rationale: "Test demand first with a deposit page; no comparables were found.", validation_experiments: [{ hypothesis: "Landlords pay $99 a lease", method: "A deposit page sent to 100 landlords", cost_estimate_usd: 0, time_estimate_days: 14, success_criterion: "5 deposits" }] });
    assert.equal(v.ok, true, v.text);
  });
});

describe("the substitution agent stays blind", () => {
  test("it cannot read the venture's files or the findings, cannot message, and can only record its own result", async () => {
    const { loadRegistry } = await import("../mcp/registry.js");
    const r = loadRegistry().roles.find((x) => x.id === "substitution");
    assert.ok(r, "the substitution role is defined");
    for (const t of ["Read", "Glob", "Grep", "Bash", "Agent", "Edit"]) assert.ok(!r.tools.includes(t), `must not have ${t}`);
    assert.ok(!r.tools.some((t) => /list_research|list_critiques|list_evaluations|list_decisions|send_message|read_message|list_inbox/.test(t)), r.tools.join(","));
    assert.deepEqual(r.tools.filter((t) => /record_/.test(t)), ["mcp__genesis-actions__record_substitution"]);
    for (const id of ["critic", "decision"]) assert.ok(loadRegistry().roles.find((x) => x.id === id).tools.includes("mcp__genesis-actions__list_substitution"), `${id} reads the result`);
  });
});
