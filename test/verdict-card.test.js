// The verdict card: drawn in code from recorded data, self-contained SVG, written into the venture folder.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";
import { renderVerdictCard, collectCardData, goalMath, fitLine, textWidth, W, H, REPO } from "../mcp/verdict-card.js";
import { today } from "../mcp/grounding.js";

const base = { idea: "A paid weekly newsletter for solo accountants", verdict: "VALIDATE CHEAPLY", score: 45, findings: 14, sourced: 12, unsupported: 2, date: "2026-12-11", lines: [] };
const ideaText = (svg) => /font-weight="800"[^>]*>([^<]*)<\/text>/.exec(svg)[1];

function selfContained(svg) {
  assert.match(svg, new RegExp(`^<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"`));
  assert.equal((svg.match(/https?:\/\//g) ?? []).length, 1, "the only URL is the SVG namespace");
  for (const bad of ["<image", "href=", "@import", "@font-face", "url(http", "<script", "<foreignObject"]) assert.ok(!svg.includes(bad), `contains ${bad}`);
  assert.ok(svg.includes(REPO), "names the repository in small text");
}

describe("renderVerdictCard", () => {
  test("a long idea is shortened to one line with an ellipsis, and text is escaped", () => {
    const long = "A fixed-price Postgres 14 upgrade readiness audit for AWS RDS and Aurora customers & their <agencies>, before Extended Support fees start in March 2027 and keep rising every year after that";
    const svg = renderVerdictCard({ ...base, idea: long });
    selfContained(svg);
    const shown = ideaText(svg);
    assert.ok(shown.endsWith("…"), shown);
    assert.ok(shown.length < long.length);
    assert.ok(textWidth(shown.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">"), 38) <= W - 144, "fits the width");
    assert.ok(!/<agencies>/.test(svg), "raw angle brackets never reach the SVG");
    const amp = renderVerdictCard({ ...base, idea: "Bookkeeping & tax <checks> for Etsy" });
    assert.match(ideaText(amp), /Bookkeeping &amp; tax &lt;checks&gt; for Etsy/);
  });

  test("missing optional sections: no verdict, no score and no extra lines still give a complete card", () => {
    const svg = renderVerdictCard({ ...base, verdict: null, score: null, lines: [] });
    selfContained(svg);
    assert.match(svg, /NO VERDICT YET/); assert.match(svg, /NOT SCORED/);
    assert.ok(!svg.includes('stroke="url(#arc)"'), "no score arc without a score");
    assert.ok(!svg.includes("Could AI replace it?") && !svg.includes("Founder fit") && !svg.includes("Goal math"));
  });

  test("zero unsupported claims shows 0 in green with the all-sourced check", () => {
    const svg = renderVerdictCard({ ...base, findings: 22, sourced: 22, unsupported: 0 });
    selfContained(svg);
    assert.match(svg, /fill="#5EE39A">0<\/text>/);
    assert.match(svg, /aria-label="every claim sourced"/);
    assert.ok(!renderVerdictCard(base).includes('aria-label="every claim sourced"'), "no check when some claims are unsupported");
  });

  test("each verdict has its own colour and label, and optional lines appear when present", () => {
    const labels = { PROCEED: "PROCEED", "VALIDATE CHEAPLY": "VALIDATE CHEAPLY", PIVOT: "PIVOT", REJECT: "REJECT" };
    const colours = new Set();
    for (const [v, l] of Object.entries(labels)) { const svg = renderVerdictCard({ ...base, verdict: v }); assert.match(svg, new RegExp(`>${l}</text>`)); colours.add(/<rect x="0" y="0" width="1200" height="6" fill="([^"]+)"/.exec(svg)[1]); }
    assert.equal(colours.size, 4);
    const svg = renderVerdictCard({ ...base, lines: [{ tone: "warn", text: "Could AI replace it? Squeezed · protected by accountability" }, { tone: "good", text: "Founder fit 5/5" }, { tone: "neutral", text: "Goal math: 4 customers at $600/mo reach your $2,000/mo goal" }] });
    for (const t of ["Could AI replace it? Squeezed", "Founder fit 5/5", "Goal math: 4 customers"]) assert.ok(svg.includes(t), t);
  });
});

describe("the card's numbers come from the record", () => {
  test("goal math", () => {
    assert.equal(goalMath("$2,000 a month within 12 months", "$600 a month"), "4 customers at $600/mo reach your $2,000/mo goal");
    assert.equal(goalMath("$2,000/mo", "$490 a year per organisation"), "49 customers at $490/yr reach your $2,000/mo goal");
    assert.equal(goalMath("$2,000 a month", "$1,500 per database cluster"), "2 sales a month at $1,500 reach your $2,000/mo goal");
    assert.equal(goalMath("replace my salary", "$600 a month"), null);
    assert.equal(goalMath("$2,000 a month", "free"), null);
  });

  test("collectCardData counts sourced and unsupported findings and reads the substitution result", () => {
    const ev = (action, payload, evidence = []) => ({ kind: "action", action, lifecycle: "succeeded", payload, evidence });
    const events = [
      { kind: "system", payload: { message: "sprint started", idea: "Lease reviews for landlords (from sprint-2026-12-11-discovery c3)" } },
      ev("record_research", { request_echo: { status: "supported" } }, [{ type: "source", ref: "https://a" }]),
      ev("record_research", { request_echo: { status: "supported" } }, [{ type: "source", ref: "https://b" }]),
      ev("record_research", { request_echo: { status: "unknown" } }, [{ type: "search", ref: "q" }]),
      ev("record_evaluation", { result: { aggregate_score: 61 } }),
      { ...ev("record_decision", { result: { outcome: "PIVOT" } }), ts: new Date(2026, 11, 9, 15, 0).toISOString() },
      ev("record_substitution", { result: { result: "squeezed" }, request_echo: { protections: ["private_data"] } }),
    ];
    const d = collectCardData({ events, today: "2026-12-11", candidate: { price: "$600 a month", score: 67, screen: { fit: { score: 5 } } }, profile: { income_goal: "$2,000 a month" } });
    assert.equal(d.idea, "Lease reviews for landlords");
    assert.equal(d.date, "2026-12-09", "the card is dated by the decision, not by the day it is drawn");
    assert.deepEqual([d.verdict, d.score, d.findings, d.sourced, d.unsupported], ["PIVOT", 61, 3, 2, 1]);
    assert.deepEqual(d.lines.map((l) => l.kind), ["substitution", "fit", "goal"]);
    assert.match(d.lines[0].text, /Squeezed · protected by private data/);
    const bare = collectCardData({ events: events.slice(0, 1), today: "2026-12-11" });
    assert.deepEqual([bare.verdict, bare.score, bare.findings, bare.lines.length], [null, null, 0, 0]);
  });

  test("fitLine leaves short text alone", () => { assert.equal(fitLine("Short idea", 1000, 46), "Short idea"); });
});

describe("render_verdict_card", () => {
  let t, company, srv, sid;
  let n = 0; const key = (p) => `${p}-${process.pid}-${++n}-key`;
  before(async () => {
    t = tmpDb("genesis-card-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-card", GENESIS_PNG: "off" } });
    sid = (await srv.call("begin_sprint", { agent: "atlas", name: "Card test", idea: "Lease risk reviews for small landlords", operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 })).data.sprint_id;
    await srv.call("record_research", { agent: "research", question: "Is there demand?", claim: "Landlords pay for lease reviews", status: "supported", confidence: "medium", temporal: "current",
      sources: [{ url: "https://example.com/a", title: "A", retrieved_at: today(), tier: "primary", excerpt: "landlords pay for reviews", excerpt_kind: "verbatim" }], idempotency_key: key("rr") });
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  test("writes a self-contained SVG into the venture folder, reports that nothing was uploaded, and explains the PNG options", async () => {
    const r = await srv.call("render_verdict_card", { agent: "atlas", idempotency_key: key("card") }, { as: "atlas" });
    assert.equal(r.ok, true, r.text);
    assert.equal(r.data.svg, `company/ventures/${sid}/verdict-card.svg`);
    assert.equal(r.data.uploaded, false);
    assert.equal(r.data.png, null); assert.match(r.data.png_note, /GENESIS_PNG=off/); assert.ok(r.data.png_options.length >= 2);
    const svg = fs.readFileSync(path.join(company, "ventures", sid, "verdict-card.svg"), "utf8");
    selfContained(svg);
    assert.match(svg, /Lease risk reviews for small landlords/); assert.match(svg, /NO VERDICT YET/);
    assert.deepEqual([r.data.card.findings, r.data.card.sourced, r.data.card.unsupported], [1, 1, 0]);
  });

  test("only Atlas may render it", async () => {
    const r = await srv.call("render_verdict_card", { agent: "product", idempotency_key: key("card") }, { as: "product" });
    assert.equal(r.ok, false);
  });
});

describe("the card shows what the score rests on (ADR-020)", () => {
  const base = { idea: "A testimonial wall for small businesses", verdict: "VALIDATE CHEAPLY", findings: 12, sourced: 10, unsupported: 2, date: "2026-12-12", lines: [] };
  test("a score carries its coverage and the note that it rates the evidence", () => {
    const svg = renderVerdictCard({ ...base, score: 64, coverage: "based on 11 of 14 criteria" });
    assert.match(svg, />64</); assert.match(svg, /BASED ON 11 OF 14 CRITERIA/); assert.match(svg, /Rates the evidence, not the outcome/);
  });
  test("without enough evidence there is no number", () => {
    const svg = renderVerdictCard({ ...base, score: null, coverage: "not enough evidence (5 of 14)" });
    assert.match(svg, /NO SCORE/); assert.match(svg, /NOT ENOUGH EVIDENCE \(5 OF 14\)/); assert.doesNotMatch(svg, /\/ 100/);
  });
  test("an old-scale score says so", () => {
    assert.match(renderVerdictCard({ ...base, score: 49, coverage: "old scale" }), /OLD SCALE/);
  });
});
