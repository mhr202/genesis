// /genesis:discover. Ideas come from recorded signals, held to the founder's profile:
//  1. every profile answer is required before research ("nothing" is an answer; silence is not);
//  2. conflicting constraints are caught in code before research, naming the one to relax;
//  3. ideas that break the profile are filtered with reasons, never silently dropped;
//  4. every idea that passes needs an incumbent check, and one offered free or built in goes no further;
//  5. the server picks finalists, at most one per signal type unless other types have nothing;
//  6. validate, discover and start share one validation pipeline;
//  7. when nothing fits, the summary says so first, names the blocking constraint and the closest idea;
//  8. one score scale (out of 100), and no ids in what is meant for the chat.
// The founder in most tests: part time, $2,000 budget, income within 30 days, software skills, no audience.
import { test, describe, before, after } from "node:test";
import { today } from "../mcp/grounding.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";
import { genericFlag, resolveSignal, checkCandidates, overlap, SCREEN_CRITERIA, screenWeights, weightedScore, profileViolations, profileConflicts, relaxFirst, fitSummary } from "../mcp/discovery.js";

let n = 0; const key = (p) => `${p}-${process.pid}-${++n}-key`;
const IDS = /\b[0-9a-f]{8}-[0-9a-f]{4}-|\b[0-9a-f]{8}\b/i; // event ids or 8-character prefixes
const PROFILE = { commitment: "part_time", model: "commercial", business_types: ["software"], budget_usd: 2000, ambition: "income_soon", income_goal: "$2,000 a month",
  risk: "low", customers: ["any"], country: "United States", fields: ["software"], reach: ["Nobody yet"], skills: ["software"], wont_do: ["nothing"] };
const finding = (claim, { status = "supported", question = "Signal (spending): what do owners already pay freelancers for?", temporal = "current" } = {}) => ({
  agent: "research", question, claim, status, confidence: "medium", temporal,
  sources: status === "supported" ? [{ url: "https://example.com/jobs", title: "Jobs", retrieved_at: today(), tier: "primary", excerpt: "posted 40 times this month", excerpt_kind: "verbatim" }] : [],
  searches: status === "supported" ? [] : ["query tried"], idempotency_key: key("rr"),
});
const FIT = { kind: "software", model: "commercial", customer: "businesses", startup_cost_usd: 100, hours_per_week: 10, revenue_path: "monthly subscription", involves: [], skills_required: ["software"] };
const idea = (id, title, signals, extra = {}) => ({ id, title, buyer: "independent dental practice owners in the US", offer: `${title}: a monthly report delivered by email`, price: "$99 a month", delivery: "agents compile it from public data and send it", signals, ...FIT, ...extra });
const screen = (s, refs = []) => Object.fromEntries(SCREEN_CRITERIA.map((k) => [k, { score: s, refs }]));

// Pure findings for checkCandidates: three signal types plus incumbent checks.
const F = (id, question, status = "supported", temporal = "current") => ({ id, question, status, temporal });
const pureFindings = [
  F("aaaaaaaa-0001", "Signal (spending): a"), F("aaaaaaaa-0002", "Signal (spending): b"), F("bbbbbbbb-0001", "Signal (voice): c"), F("bbbbbbbb-0002", "Signal (voice): d"),
  F("cccccccc-0001", "Signal (forced): e"), F("cccccccc-0002", "Signal (forced): f"),
  ...["c1", "c2", "c3", "c4", "c5"].map((c, i) => F(`dddddddd-000${i + 1}`, `Incumbent (${c}): is it offered?`)),
];
const inc = (i, offered = "none") => ({ ref: `dddddddd-000${i}`, offered });
const READY = { ...PROFILE, ambition: "side_income" };

describe("1-2. profile answers and conflicts (pure)", () => {
  test("the recorded profile (part time, $2,000, income in 30 days, software, no audience) is a conflict, and the timeline is what to relax", () => {
    const c = profileConflicts(PROFILE);
    assert.deepEqual(c.map((x) => x.id), ["quick_income_no_audience_part_time"]);
    assert.match(c[0].message, /rarely works/);
    assert.equal(relaxFirst(c).constraint, "the 30-day income timeline");
    assert.deepEqual(profileConflicts({ ...PROFILE, ambition: "side_income" }), [], "relaxing the timeline removes it");
    assert.deepEqual(profileConflicts({ ...PROFILE, reach: ["Past clients or my industry"] }), [], "an audience removes it too");
  });
  test("other combinations that rarely work are caught", () => {
    assert.ok(profileConflicts({ ...READY, wont_do: ["selling"] }).some((x) => x.id === "no_selling_no_audience"));
    assert.ok(profileConflicts({ ...READY, commitment: "side", ambition: "big" }).some((x) => x.id === "big_on_side_hours"));
    assert.ok(profileConflicts({ ...READY, model: "open_source", ambition: "income_soon", reach: ["An online community"] }).some((x) => x.id === "quick_income_open_source"));
  });
});

describe("3. hard filters (pure)", () => {
  test("business type, the won't-do list, missing skills and the budget each filter an idea, with the change that would let it fit", () => {
    const p = { ...READY, wont_do: ["selling"] };
    const v = (extra) => profileViolations({ ...FIT, ...extra }, p);
    assert.equal(v({ kind: "service" })[0].constraint, "business_type"); assert.match(v({ kind: "service" })[0].text, /a service, not software/);
    assert.equal(v({ involves: ["selling"] })[0].constraint, "wont_do:selling");
    assert.equal(v({ skills_required: ["sales"] })[0].constraint, "skills:sales");
    assert.match(v({ startup_cost_usd: 5000 })[0].change, /\$5,000/);
    assert.deepEqual(v({}), []);
  });
  test("filtered ideas stay in the list with their reasons; nothing is dropped", () => {
    const r = checkCandidates({ stage: "generated", candidates: [idea("c1", "Fits", ["aaaaaaaa-0001"]), idea("c2", "A service", ["aaaaaaaa-0002"], { kind: "service" })] }, pureFindings, READY);
    assert.deepEqual(r.errors, []);
    assert.equal(r.candidates.length, 2);
    assert.equal(r.candidates[1].status, "filtered"); assert.match(r.candidates[1].reason, /^Does not fit: it is a service, not software\./);
  });
});

describe("4-5. incumbent check and source balance (pure)", () => {
  const scr = (id, title, signals, s, i, extra) => idea(id, title, signals, { screen: screen(s), incumbent: inc(i), ...extra });
  test("every passing idea needs an incumbent check, and one offered free or built in is not a finalist", () => {
    const missing = checkCandidates({ stage: "screened", candidates: [idea("c1", "No check", ["aaaaaaaa-0001", "aaaaaaaa-0002"], { screen: screen(4) })] }, pureFindings, READY);
    assert.match(missing.errors.join(), /no incumbent check/);
    const wrong = checkCandidates({ stage: "screened", candidates: [idea("c1", "Wrong ref", ["aaaaaaaa-0001", "aaaaaaaa-0002"], { screen: screen(4), incumbent: { ref: "aaaaaaaa-0001", offered: "none" } })] }, pureFindings, READY);
    assert.match(wrong.errors.join(), /not an incumbent check for c1/);
    const r = checkCandidates({ stage: "screened", candidates: [scr("c1", "Built in already", ["aaaaaaaa-0001", "aaaaaaaa-0002"], 5, 1, { incumbent: { ...inc(1), offered: "built_in", who: "Shopify" } }), scr("c2", "Open field", ["bbbbbbbb-0001", "bbbbbbbb-0002"], 3, 2)] }, pureFindings, READY);
    assert.deepEqual(r.finalists, ["c2"]);
    assert.equal(r.candidates.find((c) => c.id === "c1").status, "incumbent"); assert.match(r.candidates.find((c) => c.id === "c1").reason, /already offers this built in \(Shopify\)/);
  });
  test("at most one finalist per signal type, and the output says when that changed the result", () => {
    const r = checkCandidates({ stage: "screened", candidates: [
      scr("c1", "Spending best", ["aaaaaaaa-0001", "aaaaaaaa-0002"], 5, 1), scr("c2", "Spending second", ["aaaaaaaa-0002", "aaaaaaaa-0001"], 4, 2),
      scr("c3", "Voice idea", ["bbbbbbbb-0001", "bbbbbbbb-0002"], 2, 3), scr("c4", "Forced idea", ["cccccccc-0001", "cccccccc-0002"], 1, 4)] }, pureFindings, READY);
    assert.deepEqual(r.finalists.sort(), ["c1", "c3", "c4"]);
    assert.equal(r.balance.applied, true); assert.match(r.balance.note, /One finalist per signal type changed the result/);
    assert.match(r.candidates.find((c) => c.id === "c2").reason, /one finalist per signal type/);
  });
  test("the cap lifts when the other signal types produced nothing that passed, and says why", () => {
    const r = checkCandidates({ stage: "screened", candidates: [scr("c1", "Spending best", ["aaaaaaaa-0001", "aaaaaaaa-0002"], 5, 1), scr("c2", "Spending second", ["aaaaaaaa-0002", "aaaaaaaa-0001"], 4, 2)] }, pureFindings, READY);
    assert.deepEqual(r.finalists, ["c1", "c2"]);
    assert.match(r.balance.note, /no idea from the other signal types passed screening/);
  });
});

describe("7. the honest ending (pure)", () => {
  test("when nothing fits, the summary says so first, names the constraint that blocked most, and labels the closest idea", () => {
    const list = [idea("c1", "Agency tool", ["aaaaaaaa-0001"], { startup_cost_usd: 6000 }), idea("c2", "Sales desk", ["aaaaaaaa-0002"], { startup_cost_usd: 3000, kind: "service" }), idea("c3", "Big platform", ["bbbbbbbb-0001"], { startup_cost_usd: 9000, hours_per_week: 40 })];
    const r = checkCandidates({ stage: "generated", candidates: list }, pureFindings, READY);
    const s = r.summary;
    assert.equal(s.nothing_fits, true);
    assert.match(s.message, /^Nothing fits your stated constraints\./);
    assert.equal(s.top_blocker.key, "budget"); assert.equal(s.top_blocker.ideas_blocked, 3); assert.match(s.message, /the \$2,000 budget \(3 of 3\)/);
    assert.equal(s.closest.title, "Agency tool"); assert.equal(s.closest.fits, false); assert.match(s.message, /Closest, but it does not fit: "Agency tool"/); assert.match(s.message, /would fit with a budget of \$6,000/);
    assert.match(s.message, /Rerun discovery with the \$2,000 budget relaxed/);
  });
  test("fitSummary never reports an idea as fitting when it breaks a constraint", () => {
    const s = fitSummary([{ status: "filtered", title: "x", filtered: [{ constraint: "hours", text: "needs 40 hours a week", change: "40 hours a week" }] }], READY, "screened");
    assert.equal(s.fits, 0); assert.equal(s.nothing_fits, true);
  });
});

describe("8. one scale, no ids (pure)", () => {
  test("screen scores are out of 100, no raw totals are returned, and summaries carry no ids", () => {
    const r = checkCandidates({ stage: "screened", candidates: [idea("c1", "Open field", ["bbbbbbbb-0001", "bbbbbbbb-0002"], { screen: screen(5), incumbent: inc(1) }), idea("c2", "Costly", ["aaaaaaaa-0001"], { startup_cost_usd: 9000 })] }, pureFindings, READY);
    const c1 = r.candidates.find((c) => c.id === "c1");
    assert.equal(c1.score, 100); assert.equal(c1.total, undefined);
    for (const c of r.candidates) if (c.reason) assert.ok(!IDS.test(c.reason), c.reason);
    assert.ok(!IDS.test(r.summary.message ?? ""), r.summary.message);
  });
  test("weights follow the profile, and other pure rules still hold", () => {
    const side = screenWeights({ commitment: "side", ambition: "income_soon", risk: "low" }), big = screenWeights({ commitment: "full_time", ambition: "big", risk: "high" });
    assert.ok(side.speed > big.speed && big.size > side.size);
    assert.ok(weightedScore({ ...screen(1), speed: { score: 5 }, pays: { score: 5 } }, side) > weightedScore({ ...screen(1), size: { score: 5 }, moat: { score: 5 } }, side));
    assert.match(genericFlag({ title: "AI-powered newsletter", offer: "news" }), /AI newsletter/);
    assert.equal(genericFlag({ title: "Insurance claim audit for dental practices", offer: "we re-check denied claims" }), null);
    assert.match(resolveSignal("aaaaaaaa", pureFindings).error, /matches 2/);
    assert.equal(overlap({ title: "a b", offer: "dental claims audit" }, { title: "a b", offer: "dental claims audit" }), 1);
  });
});

describe("the discovery tools", () => {
  let t, company, srv;
  const begin = (name) => srv.call("begin_sprint", { agent: "atlas", name, idea: "a founder profile", purpose: "discovery", operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 });
  const profile = (extra = {}) => srv.call("record_profile", { agent: "atlas", ...PROFILE, ...extra, idempotency_key: key("rp") });
  before(() => { t = tmpDb("genesis-discover-"); company = path.join(t.dir, "company"); fs.mkdirSync(company); srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-discover", GENESIS_PNG: "off" } }); });
  after(async () => { await srv.stop(); t.cleanup(); });

  test("1. every answer is required; 'nothing' is an answer; research waits for the profile", async () => {
    await begin("Discovery required");
    const early = await srv.call("record_research", finding("too early"));
    assert.equal(early.ok, false); assert.match(early.text, /PROFILE_NOT_READY: record the founder profile/);
    for (const k of ["country", "skills", "income_goal", "wont_do"]) {
      const p = { ...PROFILE }; delete p[k];
      const r = await srv.call("record_profile", { agent: "atlas", ...p, idempotency_key: key("rp") });
      assert.equal(r.ok, false, `${k} must be required`);
    }
    const both = await profile({ wont_do: ["nothing", "selling"] });
    assert.equal(both.ok, false); assert.match(both.text, /either \['nothing'\]/);
    const ok = await profile({ ambition: "side_income" });
    assert.equal(ok.ok, true, ok.text); assert.equal(ok.data.ready, true);
  });

  test("2. the recorded profile gets a conflict warning before research starts; research waits until the founder relaxes it or continues", async () => {
    await begin("Discovery conflict");
    const r = await profile();
    assert.equal(r.ok, true, r.text);
    assert.equal(r.data.ready, false);
    assert.deepEqual(r.data.conflicts.map((c) => c.id), ["quick_income_no_audience_part_time"]);
    assert.equal(r.data.relax_first.constraint, "the 30-day income timeline");
    assert.match(r.data.next, /Before any research, tell the founder plainly/);
    const blocked = await srv.call("record_research", finding("blocked by the conflict"));
    assert.equal(blocked.ok, false); assert.match(blocked.text, /PROFILE_NOT_READY: .*quick_income_no_audience_part_time/);
    const cont = await profile({ conflicts_acknowledged: ["quick_income_no_audience_part_time"] });
    assert.equal(cont.data.ready, true);
    const now = await srv.call("record_research", finding("allowed after continuing"));
    assert.equal(now.ok, true, now.text);
  });

  test("3-4-5. filters list their reasons, the incumbent check gates the screen, and the server picks balanced finalists", async () => {
    await begin("Discovery screen");
    await profile({ ambition: "side_income", wont_do: ["selling"], reach: ["Past clients or my industry"] });
    const sig = async (q, c) => (await srv.call("record_research", finding(c, { question: q }))).data.event_id;
    const s1 = await sig("Signal (spending): repeat freelance work", "owners hire this weekly"), s2 = await sig("Signal (spending): price rises", "a tool raised its price"), v1 = await sig("Signal (voice): public asks", "owners ask for this in public"), v2 = await sig("Signal (voice): complaints", "the same complaint recurs");
    const gen = await srv.call("record_candidates", { agent: "atlas", stage: "generated", candidates: [
      idea("c1", "Spending best", [s1, s2]), idea("c2", "Spending second", [s2, s1]), idea("c3", "Voice idea", [v1, v2]),
      idea("c4", "A service", [s1], { kind: "service" }), idea("c5", "Needs selling", [v1], { involves: ["selling"] }), idea("c6", "Needs sales skills", [v2], { skills_required: ["sales"] })], idempotency_key: key("rc") });
    assert.equal(gen.ok, true, gen.text);
    assert.deepEqual(gen.data.filtered.map((f) => f.id), ["c4", "c5", "c6"]);
    assert.match(gen.data.filtered.find((f) => f.id === "c5").reason, /involves selling or sales outreach, which is ruled out/);
    assert.match(gen.data.filtered.find((f) => f.id === "c6").reason, /needs sales skills/);
    const incF = async (c) => (await srv.call("record_research", finding(`no free version of ${c}`, { question: `Incumbent (${c}): is it offered free or built in?` }))).data.event_id;
    const i1 = await incF("c1"), i2 = await incF("c2"), i3 = await incF("c3");
    const scr = (c, s, ref, offered = "none") => ({ screen: screen(s), incumbent: { ref, offered } });
    const base = [idea("c1", "Spending best", [s1, s2], scr("c1", 5, i1)), idea("c2", "Spending second", [s2, s1], scr("c2", 4, i2)), idea("c3", "Voice idea", [v1, v2], scr("c3", 2, i3)),
      idea("c4", "A service", [s1], { kind: "service" }), idea("c5", "Needs selling", [v1], { involves: ["selling"] }), idea("c6", "Needs sales skills", [v2], { skills_required: ["sales"] })];
    const noInc = await srv.call("record_candidates", { agent: "atlas", stage: "screened", candidates: base.map((c) => c.id === "c3" ? { ...c, incumbent: undefined } : c), idempotency_key: key("rc") });
    assert.equal(noInc.ok, false); assert.match(noInc.text, /c3 .*no incumbent check/);
    const sc = await srv.call("record_candidates", { agent: "atlas", stage: "screened", candidates: base, idempotency_key: key("rc") });
    assert.equal(sc.ok, true, sc.text);
    assert.deepEqual(sc.data.finalists.sort(), ["c1", "c3"], "one spending finalist, one voice finalist");
    assert.equal(sc.data.source_balance.applied, true);
    for (const r of sc.data.ranking) { assert.ok(r.score === null || (r.score >= 0 && r.score <= 100)); assert.equal(r.total, undefined); }
    const l = await srv.call("list_candidates", {});
    assert.deepEqual(l.data.finalists.sort(), ["c1", "c3"]);
    assert.equal(l.data.summary.nothing_fits, false);
    assert.ok(!IDS.test(l.data.summary.message ?? ""), "the summary is plain sentences");
  });

  test("7. nothing fits: the summary says so first, and stays honest after validation", async () => {
    await begin("Discovery nothing");
    await profile({ ambition: "side_income" });
    const s1 = (await srv.call("record_research", finding("expensive work", { question: "Signal (spending): big budgets" }))).data.event_id;
    const r = await srv.call("record_candidates", { agent: "atlas", stage: "generated", candidates: [idea("c1", "Pricey platform", [s1], { startup_cost_usd: 8000 }), idea("c2", "Pricier platform", [s1], { startup_cost_usd: 12000 })], idempotency_key: key("rc") });
    assert.equal(r.ok, true, r.text);
    assert.equal(r.data.summary.nothing_fits, true);
    assert.match(r.data.summary.message, /^Nothing fits your stated constraints\. The constraint that blocked the most ideas is the \$2,000 budget/);
    assert.equal(r.data.summary.closest.title, "Pricey platform");
    const s = await srv.call("venture_status", {});
    assert.equal(s.data.discovery.nothing_fits, true);
  });

  test("6. one pipeline: validation_pipeline serves the same steps to every flow, and the critique waits for the comparables and the substitution test", async () => {
    const disc = (await srv.call("venture_status", {})).data.venture;
    const v = await srv.call("begin_sprint", { agent: "atlas", name: "Finalist", idea: `a finalist (from ${disc} c1)`, operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 });
    const p = await srv.call("validation_pipeline", {});
    assert.equal(p.ok, true, p.text);
    assert.deepEqual(p.data.steps.map((s) => s.id), ["brief", "research", "comparables", "substitution", "critique", "score", "decide", "fit", "report", "card"]);
    assert.equal(p.data.next, "brief"); assert.match(p.data.method, /^# Validation pipeline/);
    await srv.call("record_research", finding("finalist evidence"));
    const crit = await srv.call("record_critique", { agent: "critic", idea: "a finalist", challenges: [{ dimension: "assumption", challenge: "Unproven demand from this one finding.", severity: "minor", missing_evidence_for: "payment" }], overall_recommendation: "VALIDATE CHEAPLY", overall_rationale: "Thin evidence so far.", idempotency_key: key("crit") });
    assert.equal(crit.ok, false); assert.match(crit.text, /PIPELINE_ORDER: record the comparables/);
    await srv.call("record_research", finding("no failed comparables found", { status: "unknown", question: "Comparables (failures): which similar products shut down?" }));
    const crit2 = await srv.call("record_critique", { agent: "critic", idea: "a finalist", challenges: [{ dimension: "assumption", challenge: "Unproven demand from this one finding.", severity: "minor", missing_evidence_for: "payment" }], overall_recommendation: "VALIDATE CHEAPLY", overall_rationale: "Thin evidence so far.", idempotency_key: key("crit") });
    assert.equal(crit2.ok, false); assert.match(crit2.text, /PIPELINE_ORDER: record the substitution test/);
    assert.equal(v.ok, true);
    const skills = ["genesis", "genesis-validate", "genesis-discover"].map((k) => fs.readFileSync(`.claude/skills/${k}/SKILL.md`, "utf8"));
    for (const sk of skills) assert.match(sk, /validation_pipeline/, "every flow runs the shared pipeline");
    for (const sk of skills) assert.ok(!/Two launches of the `substitution` agent|## 2b\. Substitution|## 4\. Score\n/.test(sk), "no flow keeps its own copy of the pipeline's steps");
  });

  test("8. the skills and the pipeline keep ids out of the chat and use one scale", () => {
    const pipe = fs.readFileSync("docs/methods/validation-pipeline.md", "utf8");
    assert.match(pipe, /Every total is out of 100/); assert.match(pipe, /never in chat\s+messages/);
    for (const k of ["genesis-validate", "genesis-discover"]) {
      const sk = fs.readFileSync(`.claude/skills/${k}/SKILL.md`, "utf8");
      assert.match(sk, /never in chat\s+messages/); assert.match(sk, /out of 100/); assert.ok(!/out of 25|total out of|score out of 5\b/.test(sk), k);
    }
  });

  test("the benchmark reads discovery runs from the log", () => {
    const r = spawnSync(process.execPath, ["--no-warnings", "scripts/discover-benchmark.js", "--db", path.join(t.dir, "genesis.db"), "--json"], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const rep = JSON.parse(r.stdout);
    assert.ok(rep.discovery_runs.length >= 2);
    assert.ok(rep.discovery_runs.every((d) => d.every_idea_cites_a_signal));
    assert.ok(rep.discovery_runs.every((d) => d.fit_violations.length === 0), "no finalist breaks its profile");
  });

  test("only Atlas may record candidates or the profile", async () => {
    const r = await srv.call("record_candidates", { agent: "strategy", stage: "generated", candidates: [idea("c1", "X idea", ["aaaaaaaa"])], idempotency_key: key("rc") }, { as: "strategy" });
    assert.equal(r.ok, false);
    const p = await srv.call("record_profile", { agent: "strategy", ...PROFILE, idempotency_key: key("rp") }, { as: "strategy" });
    assert.equal(p.ok, false);
  });
});
