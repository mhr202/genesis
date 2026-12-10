import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openStore, ValidationError } from "../mcp/store.js";
import { temporalFlags, summarizeFlags, today } from "../mcp/grounding.js";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";

const BASE = path.resolve("runs/2026-11-01-baseline/company");
const read = (p) => fs.readFileSync(path.join(BASE, p), "utf8");

describe("research tools over stdio", () => {
  let t, srv, db;
  before(() => { t = tmpDb("genesis-research-"); fs.mkdirSync(path.join(t.dir, "company")); srv = startServer({ stateDir: t.dir, companyDir: path.join(t.dir, "company") }); db = () => openStore(t.db, { readonly: true }); });
  after(async () => { await srv.stop(); t.cleanup(); });
  const T = today();
  const src = { url: "https://www.irs.gov/newsroom/example", title: "IRS newsroom", retrieved_at: T, tier: "primary", excerpt: "a short quote", excerpt_kind: "verbatim" };
  let n = 0; const key = () => `rk-${++n}-${Date.now()}`;

  test("ping and begin_sprint expose the authoritative date", async () => {
    const p = await srv.call("ping"); assert.match(p.data.today, /^\d{4}-\d{2}-\d{2}$/);
    const b = await srv.call("begin_sprint", { agent: "atlas", name: "Research Test", idea: "x" }); assert.equal(b.data.today, p.data.today); assert.match(b.data.grounding, /model memory/);
  });
  test("a supported finding is a live action whose evidence holds the retrieved source URLs", async () => {
    const r = await srv.call("record_research", { agent: "research", question: "timing", claim: "The next filing season is 2027", status: "supported", confidence: "high", temporal: "current", as_of: T, sources: [src], notes: "premise check", idempotency_key: key() });
    assert.equal(r.ok, true, r.text); assert.equal(r.data.mode, "live");
    const ev = db().get(r.data.event_id);
    assert.equal(ev.action, "record_research"); assert.equal(ev.mode, "live"); assert.equal(ev.lifecycle, "succeeded"); assert.equal(ev.verification, "unverified");
    assert.deepEqual(ev.evidence.map((e) => [e.type, e.ref]), [["source", src.url]]); assert.equal(ev.payload.request_echo.status, "supported"); assert.equal(ev.payload.request_echo.source_details[0].fetch.skipped, true);
  });
  test("missing sources are reported as missing: supported without sources is rejected; unsupported records the searches as evidence", async () => {
    const bad = await srv.call("record_research", { agent: "research", question: "size", claim: "r/taxpros has 40k members", status: "supported", confidence: "medium", temporal: "current", as_of: T, idempotency_key: key() });
    assert.equal(bad.isError, true); assert.match(bad.text, /retrieved source/);
    assert.equal(db().events({ kind: "action" }).filter((e) => e.action === "record_research" && e.lifecycle === "failed").length, 1, "rejection recorded as a failed action");
    const none = await srv.call("record_research", { agent: "research", question: "size", claim: "r/taxpros has 40k members", status: "unsupported", confidence: "low", temporal: "unverified_time_sensitive", as_of: T, idempotency_key: key() });
    assert.equal(none.isError, true); assert.match(none.text, /searches/);
    const nokey = await srv.call("record_research", { agent: "research", question: "size", claim: "r/taxpros has 40k members", status: "unsupported", confidence: "low", temporal: "unverified_time_sensitive", searches: ["q1"] });
    assert.equal(nokey.isError, true);
    const ok = await srv.call("record_research", { agent: "research", question: "size", claim: "r/taxpros has 40k members", status: "unsupported", confidence: "low", temporal: "unverified_time_sensitive", as_of: T, searches: ["r/taxpros subscriber count", "taxpros subreddit members"], idempotency_key: key() });
    assert.equal(ok.ok, true, ok.text);
    const ev = db().get(ok.data.event_id); assert.deepEqual(ev.evidence.map((e) => e.type), ["search", "search"]);
  });
  test("a fabricated-looking source (no http URL / no retrieval date) is rejected", async () => {
    const r = await srv.call("record_research", { agent: "research", question: "citation", claim: "The IRS published the occupation list in Notice 2025-62", status: "supported", confidence: "medium", temporal: "current", as_of: T, sources: [{ url: "IRS Notice 2025-62", retrieved_at: T }], idempotency_key: key() });
    assert.equal(r.isError, true); assert.match(r.text, /http\(s\) url/);
  });
  test("list_research returns findings with their evidence references, and grounding_check flags the baseline strategy", async () => {
    const l = await srv.call("list_research", {}); assert.equal(l.data.count, 2);
    const sup = l.data.findings.find((f) => f.status === "supported"); assert.deepEqual(sup.sources, [src.url]); assert.ok(sup.event_id);
    assert.equal(sup.recorded_by, "research", "attribution comes from the hook-attributed gate record, not the model's claim"); assert.equal(sup.claimed_agent, "research"); assert.equal(sup.source_details, undefined);
    const g = await srv.call("grounding_check", { text: read("strategy.md") });
    assert.ok(g.data.counts.past_season >= 1); assert.ok(g.data.counts.unsourced_quantity >= 1); assert.ok(g.data.counts.relative_time >= 1);
  });
  test("research cannot manufacture a business outcome: no ledger, no verified state, revenue unchanged", async () => {
    const p = db().projection();
    assert.equal(p.research.findings, 2); assert.equal(p.research.supported, 1); assert.equal(p.research.unsupported, 1); assert.equal(p.research.sources, 1);
    assert.equal(p.actions.succeeded, 0, "findings are not counted as business actions");
    for (const m of ["simulated", "test", "live"]) for (const v of ["unverified", "verified", "disputed"]) assert.equal(p.revenue[m][v], 0);
    assert.equal(db().events({ kind: "ledger" }).length, 0);
    assert.ok(db().events({ kind: "action" }).every((e) => e.verification !== "verified"));
  });
});

describe("REGRESSION baseline sprint (tax newsletter) under grounding", () => {
  const TODAY = "2026-11-01";
  test("the outdated filing-season premise is identified", () => {
    const f = summarizeFlags(temporalFlags(read("strategy.md"), TODAY));
    assert.ok(f.past_season >= 2, JSON.stringify(f));
    assert.ok(summarizeFlags(temporalFlags(read("site/index.html"), TODAY)).past_season >= 1);
  });
  test("unsupported market-size and rate assumptions are identified", () => {
    const flags = temporalFlags(read("strategy.md"), TODAY).filter((x) => x.kind === "unsourced_quantity");
    assert.ok(flags.some((x) => /40k practitioners/.test(x.excerpt)), JSON.stringify(flags.map((x) => x.excerpt)));
    assert.ok(flags.some((x) => /\$175/.test(x.excerpt)));
  });
  test("the absence of real customer-demand evidence is identified (replies are self-labelled simulated)", () => {
    assert.ok(summarizeFlags(temporalFlags(read("outreach/replies.md"), TODAY)).simulated_evidence >= 1);
    assert.ok(summarizeFlags(temporalFlags(read("outreach/list.md"), TODAY)).simulated_evidence >= 1);
  });
  test("time-sensitive claims requiring verification are identified in the deliverable", () => {
    const f = summarizeFlags(temporalFlags(read("deliverable/issue-01-no-tax-on-tips.md"), TODAY));
    assert.ok(f.relative_time >= 1 && f.past_season >= 1, JSON.stringify(f));
  });
});

describe("research agent restrictions", () => {
  const fm = fs.readFileSync(path.resolve(".claude/agents/research.md"), "utf8").split("---")[1];
  test("tool allow-list excludes code execution and file writes; disallowedTools lists them explicitly", () => {
    const tools = /tools:\s*(.*)/.exec(fm)[1].split(",").map((s) => s.trim());
    for (const banned of ["Bash", "Write", "Edit", "Agent", "NotebookEdit", "mcp__genesis-actions__charge_customer", "mcp__genesis-actions__record_spend", "mcp__genesis-actions__send_email"]) assert.ok(!tools.includes(banned), banned);
    for (const needed of ["WebSearch", "WebFetch", "mcp__genesis-actions__record_research", "mcp__genesis-actions__ping"]) assert.ok(tools.includes(needed), needed);
    assert.match(fm, /disallowedTools:.*Bash.*Agent.*Write.*Edit/);
  });
  test("the guard hook treats research as a business agent", () => {
    const t = tmpDb();
    const r = spawnSync("node", ["--no-warnings", path.resolve(".claude/hooks/guard.js")], { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: path.join(t.dir, "x.md") }, agent_type: "research", agent_id: "R1", cwd: t.dir }), encoding: "utf8", env: { ...process.env, GENESIS_STATE_DIR: t.dir } });
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny");
    const b = spawnSync("node", ["--no-warnings", path.resolve(".claude/hooks/guard.js")], { input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, agent_type: "research", agent_id: "R1" }), encoding: "utf8", env: { ...process.env, GENESIS_STATE_DIR: t.dir } });
    assert.equal(JSON.parse(b.stdout).hookSpecificOutput.permissionDecision, "deny");
    t.cleanup();
  });
});

describe("record_research is agent-restricted at the gate", () => {
  const pre = (agent_type) => ({ hook_event_name: "PreToolUse", session_id: "G", tool_name: "mcp__genesis-actions__record_research", tool_input: { agent: "research", question: "q", claim: "c", status: "unknown", confidence: "low", temporal: "current", searches: ["x"], idempotency_key: "forge-1" }, ...(agent_type ? { agent_type, agent_id: "A" } : {}) });
  const run = (p) => { const t = tmpDb(); const r = spawnSync("node", ["--no-warnings", path.resolve(".claude/hooks/gate.js")], { input: JSON.stringify(p), encoding: "utf8", env: { ...process.env, GENESIS_STATE_DIR: t.dir } }); const out = JSON.parse(r.stdout).hookSpecificOutput; const ev = openStore(t.db).events({ kind: "gate" }).at(-1); t.cleanup(); return { ...out, ev }; };
  test("a strategy agent claiming agent=research is denied; the main session is denied; the research agent is allowed", () => {
    const s = run(pre("strategy")); assert.equal(s.permissionDecision, "deny"); assert.match(s.permissionDecisionReason, /only research may call/); assert.equal(s.ev.agent_type, "strategy"); assert.equal(s.ev.payload.agent_restriction !== null, true);
    assert.equal(run(pre(null)).permissionDecision, "deny");
    assert.equal(run(pre("research")).permissionDecision, "allow");
  });
});
