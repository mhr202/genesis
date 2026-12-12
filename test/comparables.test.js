// Comparables (ADR-019): real products like the idea and what happened to them. record_comparable refuses products
// that do not match on buyer, channel and price, facts without sources and numbers the source does not state; the
// base rate is computed in code and refused below four comparables; the critique waits for the step (including a
// search for failures); and the decision must state the base rate, and say what is different this time when it
// proceeds against a poor one.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";
import { CRITERIA, FATAL_RISKS } from "../mcp/grounding.js";
import * as CMP from "../mcp/comparables.js";

let n = 0; const key = (p = "k") => `${p}-${process.pid}-${++n}-key`;
const TODAY = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })();
const ago = (months) => { const d = new Date(`${TODAY}T12:00:00Z`); d.setUTCMonth(d.getUTCMonth() - months); return d.toISOString().slice(0, 7); };
const src = (u, excerpt) => ({ url: `https://example.com/${u}`, retrieved_at: TODAY, ...(excerpt ? { excerpt } : {}) });
const MATCH = { buyer: true, channel: true, price: true };
// A comparable as the research agent would record it; overrides per test.
const comp = (name, status, extra = {}) => ({
  agent: "research", name, url: `https://example.com/${name.toLowerCase().replace(/\W+/g, "-")}`,
  buyer: "independent landlords with 1 to 10 units", channel: "direct online sales", price: "$49 to $99 per lease", matches: MATCH,
  launch_year: { value: 2019, source: src(`${name}-about`) }, status,
  ...(status === "abandoned" ? { last_update: { date: ago(24), source: src(`${name}-changelog`) } } : status === "unknown" ? { searches: [`${name} status`] } : { status_source: src(`${name}-status`) }),
  found_by: ["shut_down", "abandoned"].includes(status) ? "failure_search" : "success_search", idempotency_key: key("cmp"), ...extra,
});

describe("the base rate, in code", () => {
  const rec = (status, paying = false) => ({ status, paying });
  test("fewer than four comparables: no base rate, and it says so", () => {
    const br = CMP.baseRate([rec("active"), rec("active", true), rec("shut_down")]);
    assert.equal(br.computed, false); assert.equal(br.n, 3);
    assert.equal(br.reason, "No base rate: only 3 comparables were found, and at least 4 are needed.");
    assert.equal(CMP.baseRate([]).reason, "No base rate: no comparables were found.");
  });
  test("active and paying are counted; failed is shut down plus abandoned; acquired is neither", () => {
    const br = CMP.baseRate([rec("active", true), rec("active"), rec("shut_down"), rec("abandoned"), rec("acquired", true), rec("unknown")]);
    assert.deepEqual([br.computed, br.n, br.active, br.paying, br.failed, br.poor], [true, 6, 2, 2, 2, false]);
    assert.equal(br.sentence, "2 of 6 similar products are still active (33%), and 2 of 6 show evidence of paying customers; 2 failed (1 shut down, 1 abandoned), 1 was acquired, 1 unknown.");
    assert.equal(CMP.baseRate([rec("active"), rec("shut_down"), rec("shut_down"), rec("abandoned")]).poor, true, "3 of 4 failed is poor");
  });
  test("all survivors: the base rate warns that failures may not have been findable", () => {
    const list = ["A", "B", "C", "D"].map((x) => ({ name: x, url: `https://example.com/${x}`, status: "active", paying: true, launch_year: { value: 2020 }, numbers: [] }));
    const br = CMP.baseRate(list);
    assert.equal(br.failed, 0); assert.equal(br.no_failures_note, "No failed comparables found, which may mean they were not findable.");
    const sec = CMP.comparablesSection(list, br, { failure_search: true });
    assert.match(sec, /^## What happened to similar products\n\nBase rate: 4 of 4 similar products are still active/);
    assert.match(sec, /No failed comparables found, which may mean they were not findable\. This is not good news by itself\./);
    assert.match(sec, /\| \[A\]\(https:\/\/example\.com\/A\) \| Active \| 2020 \| missing: revenue, reviews, installs, team size \|/);
  });
  test("a number counts only when its excerpt states it", () => {
    assert.ok(CMP.numberInExcerpt(12000, "trusted by 12,000 landlords"));
    assert.ok(CMP.numberInExcerpt(1200000, "$1.2M in annual revenue"));
    assert.ok(CMP.numberInExcerpt(45000, "45k installs"));
    assert.ok(!CMP.numberInExcerpt(15000, "trusted by 12,000 landlords"));
    assert.equal(CMP.monthsSince(ago(24), TODAY), 24);
  });
});

describe("record_comparable through the server", () => {
  let t, company, srv;
  const rec = (args, as = "research") => srv.call("record_comparable", { ...args, agent: as }, { as });
  before(async () => {
    t = tmpDb("genesis-cmp-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-cmp" } });
    await srv.call("begin_sprint", { agent: "atlas", name: "Lease review", idea: "lease risk reviews for small landlords", operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 });
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  test("a comparable with no source is refused", async () => {
    const r = await rec(comp("LeaseCheck", "shut_down", { status_source: undefined }));
    assert.equal(r.ok, false); assert.match(r.text, /^INVALID comparable: status shut_down needs status_source/);
    const y = await rec(comp("LeaseCheck", "active", { launch_year: { value: 2018 } }));
    assert.match(y.text, /launch_year 2018 needs a source; record value null when it was not found/);
    const p = await rec(comp("LeaseCheck", "active", { paying_customers: { evidence: "yes" } }));
    assert.match(p.text, /paying_customers yes needs a source/);
    const stale = await rec(comp("LeaseCheck", "active", { status_source: { url: "https://example.com/s", retrieved_at: "2020-01-01" } }));
    assert.match(stale.text, /must be today .* cite only what this run retrieved/);
    assert.equal((await srv.call("list_comparables", {})).data.count, 0);
  });
  test("a product that matches on only one thing is not a comparable", async () => {
    const r = await rec(comp("BigLegal", "active", { matches: { buyer: true, channel: false, price: false } }));
    assert.match(r.text, /^NOT_COMPARABLE: "BigLegal" matches the idea on buyer only\. A comparable has the same kind of buyer, the same sales channel and a similar price range; leave this one out\./);
  });
  test("numbers must be stated by the source, never estimated; missing ones are recorded as missing", async () => {
    const est = await rec(comp("RentReady", "active", { numbers: [{ metric: "customers", value: 15000, as_of: TODAY.slice(0, 7), source: src("rr-home", "trusted by thousands of landlords") }] }));
    assert.match(est.text, /customers 15000: the source excerpt does not contain that number/);
    const ok = await rec(comp("RentReady", "active", { numbers: [{ metric: "reviews", value: 1240, unit: "reviews on Capterra", as_of: TODAY.slice(0, 7), source: src("rr-reviews", "4.6 stars from 1,240 reviews") }],
      paying_customers: { evidence: "yes", source: src("rr-pricing", "Plans from $49") } }));
    assert.equal(ok.ok, true, ok.text);
    assert.deepEqual(ok.data.missing, ["revenue", "installs", "team_size"]); assert.equal(ok.data.paying, true);
  });
  test("abandoned means no update in 18 months, and an active product with an older update is refused", async () => {
    const young = await rec(comp("LeaseLens", "abandoned", { last_update: { date: ago(6), source: src("ll-blog") } }));
    assert.match(young.text, /abandoned means no update in 18 months, but the last update found is 6 months old/);
    const stale = await rec(comp("LeaseLens", "active", { last_update: { date: ago(30), source: src("ll-blog") } }));
    assert.match(stale.text, /30 months old .* that is abandoned/);
    assert.equal((await rec(comp("LeaseLens", "abandoned"))).ok, true);
  });
  test("only the research agent records comparables, and a second record of the same product replaces the first", async () => {
    assert.equal((await rec(comp("Clausewise", "active"), "critic")).ok, false);
    const a = await rec(comp("Clausewise", "active")), b = await rec(comp("Clausewise", "acquired"));
    assert.equal(b.data.replaces, a.data.event_id);
    const l = (await srv.call("list_comparables", {})).data;
    assert.equal(l.count, 3); assert.equal(l.comparables.find((c) => c.name === "Clausewise").status, "acquired");
  });
  test("fewer than four comparables: no base rate, in the list, the report section and the status", async () => {
    const l = (await srv.call("list_comparables", {})).data;
    assert.equal(l.base_rate.computed, false);
    assert.match(l.section, /^## What happened to similar products\n\nNo base rate: only 3 comparables were found, and at least 4 are needed\./);
    const st = (await srv.call("venture_status", {})).data;
    assert.deepEqual([st.comparables.count, st.comparables.base_rate], [3, null]); assert.match(st.comparables.says, /^No base rate: only 3/);
    assert.ok(st.stages_done.includes("comparables"));
  });
  test("with four, the base rate is computed and shown in /genesis:status", async () => {
    assert.equal((await rec(comp("TenantDocs", "shut_down"))).ok, true);
    const l = (await srv.call("list_comparables", {})).data;
    assert.equal(l.base_rate.computed, true); assert.equal(l.base_rate.sentence, "1 of 4 similar products are still active (25%), and 1 of 4 show evidence of paying customers; 2 failed (1 shut down, 1 abandoned), 1 was acquired.");
    assert.match(l.section, /\| \[LeaseLens\]\(https:\/\/example\.com\/leaselens\) \| Abandoned \(last update \d{4}-\d{2}\) \| 2019 \|/);
    const st = (await srv.call("venture_status", {})).data.comparables;
    assert.deepEqual(st.base_rate, { active: 1, paying: 1, failed: 2, of: 4 });
    const status = fs.readFileSync(".claude/skills/genesis-status/SKILL.md", "utf8");
    assert.match(status, /comparables/i, "the status skill shows them");
  });
});

describe("the critique waits for the comparables, including a search for failures", () => {
  let t, company, srv;
  const critique = () => srv.call("record_critique", { agent: "critic", idea: "lease risk reviews", challenges: [{ dimension: "assumption", challenge: "Demand is unproven beyond one forum.", severity: "minor", missing_evidence_for: "payment" }], overall_recommendation: "VALIDATE CHEAPLY", overall_rationale: "Thin evidence so far.", idempotency_key: key("crit") });
  before(async () => {
    t = tmpDb("genesis-cmp-order-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-cmp-order" } });
    await srv.call("begin_sprint", { agent: "atlas", name: "Order", idea: "lease risk reviews for small landlords", operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 });
  });
  after(async () => { await srv.stop(); t.cleanup(); });
  test("none recorded, then survivors only, then a failure search", async () => {
    assert.match((await critique()).text, /PIPELINE_ORDER: record the comparables/);
    for (const x of ["A", "B", "C", "D"]) await srv.call("record_comparable", comp(`Survivor ${x}`, "active"), { as: "research" });
    assert.match((await critique()).text, /PIPELINE_ORDER: no search for failed or abandoned comparables is on record/);
    await srv.call("record_research", { agent: "research", question: "Comparables (failures): which lease review services shut down or went quiet?", claim: "No failed comparables were found", status: "unknown", confidence: "low", temporal: "current", searches: ["lease review service shut down", "lease review app discontinued"], idempotency_key: key("rr") }, { as: "research" });
    const l = (await srv.call("list_comparables", {})).data;
    assert.equal(l.step_done, true); assert.match(l.section, /No failed comparables found, which may mean they were not findable/);
    assert.match((await critique()).text, /PIPELINE_ORDER: record the substitution test/, "the next step is the substitution test");
  });
});

describe("the decision states the base rate, and PROCEED against a poor one must say what is different", () => {
  let t, company, srv, evalRef, critRef, findingId;
  const scores = Object.fromEntries(CRITERIA.map((c) => [c, { score: 3, evidence_refs: [], unverified_assumption: true }]));
  const fatals = Object.fromEntries(FATAL_RISKS.map((r) => [r, false]));
  const decide = (extra) => srv.call("record_decision", { agent: "decision", idea: "lease risk reviews", outcome: "PROCEED", evaluation_ref: evalRef, critique_ref: critRef, idempotency_key: key("dec"), ...extra });
  before(async () => {
    t = tmpDb("genesis-cmp-dec-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-cmp-dec" } });
    await srv.call("begin_sprint", { agent: "atlas", name: "Decide", idea: "lease risk reviews for small landlords" });
    for (const [x, s] of [["One", "active"], ["Two", "shut_down"], ["Three", "shut_down"], ["Four", "abandoned"], ["Five", "acquired"]]) {
      const r = await srv.call("record_comparable", comp(`Lease ${x}`, s), { as: "research" }); assert.equal(r.ok, true, r.text);
    }
    findingId = (await srv.call("record_research", { agent: "research", question: "What is different now?", claim: "New state rules require a written lease risk notice from 2027.", status: "supported", confidence: "medium", temporal: "current",
      sources: [{ url: "https://example.com/rule", retrieved_at: TODAY, tier: "primary", excerpt: "landlords must give a written notice", excerpt_kind: "verbatim" }], idempotency_key: key("rr") }, { as: "research" })).data.event_id;
    critRef = (await srv.call("record_critique", { agent: "critic", idea: "lease risk reviews", challenges: [{ dimension: "assumption", challenge: "Three of five similar products failed.", severity: "significant", missing_evidence_for: "why this one would last" }], overall_recommendation: "VALIDATE CHEAPLY", overall_rationale: "Poor base rate.", idempotency_key: key("crit") })).data?.event_id;
    evalRef = (await srv.call("record_evaluation", { agent: "evaluator", idea: "lease risk reviews", summary: "Middling evidence throughout.", criteria: scores, fatal_risks: fatals, recommendation: "VALIDATE CHEAPLY", recommendation_rationale: "Most comparables failed.", idempotency_key: key("eval") })).data?.event_id;
    assert.ok(critRef && evalRef);
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  test("a rationale that does not state the base rate is refused", async () => {
    const r = await decide({ outcome: "VALIDATE CHEAPLY", rationale: "Test demand first with a deposit page.", validation_experiments: [{ hypothesis: "Landlords pay $49", method: "deposit page", cost_estimate_usd: 0, time_estimate_days: 14, success_criterion: "5 deposits" }] });
    assert.equal(r.ok, false); assert.match(r.text, /state the base rate in the rationale, as "1 of 5 similar products are still active"/);
  });
  test("PROCEED that ignores a poor base rate is refused", async () => {
    const r = await decide({ rationale: "1 of 5 similar products are still active, but demand looks strong." });
    assert.equal(r.ok, false); assert.match(r.text, /3 of 5 similar products failed\. PROCEED must say in different_this_time/);
    const vague = await decide({ rationale: "1 of 5 similar products are still active.", different_this_time: "We will execute better than they did and market harder.", different_refs: ["00000000-dead-beef"] });
    assert.match(vague.text, /must cite at least one research finding of this venture/);
  });
  test("PROCEED that says what is different, citing a finding, is accepted; other outcomes only state the base rate", async () => {
    const ok = await decide({ rationale: "1 of 5 similar products are still active; the new notice rule changes demand.", different_this_time: "A state rule from 2027 makes a written lease risk notice mandatory, which none of the failed products had.", different_refs: [findingId] });
    assert.equal(ok.ok, true, ok.text);
    const rej = await decide({ outcome: "REJECT", rationale: "Only 1 out of 5 similar products are still active." });
    assert.equal(rej.ok, true, rej.text);
  });
});
