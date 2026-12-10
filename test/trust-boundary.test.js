/**
 * Phase 3D trust-boundary tests — authoritative writes pass through server-side authorization.
 *
 * The server (mcp/actions.js) executes a role-restricted action (gates.json → allowed_agents) only
 * when a hook-attributed gate record for that exact call exists, written by the Claude Code runtime
 * (.claude/hooks/gate.js). In these stdio tests the runtime is absent, so `srv.call(name, args, { as })`
 * records the gate the hook would have written (test/helpers/mcp-client.js → simulateHookGate) —
 * explicitly, per call, and labelled `simulated_hook: true` in the store. `{ as: null }` reaches the
 * server with no gate at all, which is what a direct client, a script, or disabled hooks look like.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openStore, REPLAY_NOTE } from "../mcp/store.js";
import { correlationId } from "../mcp/common.js";
import { today, CRITERIA, FATAL_RISKS } from "../mcp/grounding.js";
import { tmpDb } from "./helpers/tmp.js";
import { startServer, simulateHookGate } from "./helpers/mcp-client.js";

const T = today();
const MCP = (t) => `mcp__genesis-actions__${t}`;
const HOOK = (f) => path.resolve(".claude/hooks", f);
function runHook(file, tool, tool_input, env = {}, extra = {}) {
  const payload = { hook_event_name: "PreToolUse", session_id: "S-3D", cwd: process.cwd(), tool_name: tool, tool_input, ...extra };
  const r = spawnSync("node", ["--no-warnings", HOOK(file)], { input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, ...env } });
  let out = null; try { out = JSON.parse(r.stdout); } catch { /* no opinion */ }
  return { status: r.status, decision: out?.hookSpecificOutput?.permissionDecision ?? null, reason: out?.hookSpecificOutput?.permissionDecisionReason ?? "" };
}
let n = 0; const key = (p = "tb") => `${p}-${++n}-${process.pid}`;
const finding = (k, q = "Is there demand?") => ({ agent: "research", question: q, claim: "No sourced evidence was found for this claim yet.", status: "unsupported", confidence: "low", temporal: "current", as_of: T, sources: [], searches: ["search one", "search two"], idempotency_key: k });
const scores = (o = {}) => Object.fromEntries(CRITERIA.map((c) => [c, { score: o[c] ?? 1, evidence_refs: [], unverified_assumption: true }]));
const noFatals = () => Object.fromEntries(FATAL_RISKS.map((r) => [r, false]));
const critique = (k, idea) => ({ agent: "critic", idea, challenges: [{ dimension: "assumption", challenge: "The core demand assumption has no retrieved evidence behind it.", severity: "fatal", missing_evidence_for: "Any primary-source demand signal" }], overall_recommendation: "REJECT", overall_rationale: "Nothing here is grounded in retrieved evidence.", idempotency_key: k });
const evaluation = (k, idea) => ({ agent: "evaluator", idea, summary: "Weak on every criterion; nothing is evidenced.", criteria: scores(), fatal_risks: noFatals(), recommendation: "REJECT", recommendation_rationale: "Aggregate score is far below any proceed threshold.", idempotency_key: k });
const decision = (k, idea, evaluation_ref, critique_ref, outcome = "REJECT") => ({ agent: "decision", idea, outcome, rationale: "Evaluation and critique agree the opportunity is unsupported.", evaluation_ref, critique_ref, idempotency_key: k });
const actionsOf = (db, name) => db.events({ kind: "action" }).filter((e) => e.action === name);

// ── 1. Static configuration: each agent sees only its authorized tools ─────────────────────────

describe("1. Agent definitions expose only authorized tools", () => {
  const fm = (name) => { const s = fs.readFileSync(path.resolve(".claude/agents", `${name}.md`), "utf8"); const m = s.match(/^---\n([\s\S]*?)\n---/); const get = (k) => (m[1].match(new RegExp(`^${k}:\\s*(.*)$`, "m"))?.[1] ?? "").split(",").map((x) => x.trim()).filter(Boolean); return { tools: get("tools"), disallowed: get("disallowedTools") }; };
  const WRITERS = ["record_research", "record_evaluation", "record_critique", "record_decision"].map(MCP);
  it("business agents have an explicit allow-list with no authoritative-record, verification, or prohibited tools", () => {
    for (const a of ["strategy", "product", "growth", "finance", "ops"]) {
      const { tools, disallowed } = fm(a);
      assert.ok(tools.length > 0, `${a} must declare tools:`);
      for (const w of [...WRITERS, MCP("verify_content"), MCP("register_domain"), MCP("run_ad"), "Bash", "Agent"]) assert.ok(!tools.includes(w), `${a} must not have ${w}`);
      assert.ok(disallowed.includes("Bash") && disallowed.includes("Agent"), `${a} must disallow Bash and Agent`);
    }
  });
  it("judgment agents can write only their own record kind and never see another stage's writer", () => {
    const own = { research: "record_research", critic: "record_critique", evaluator: "record_evaluation", decision: "record_decision" };
    for (const [a, w] of Object.entries(own)) {
      const { tools } = fm(a);
      assert.ok(tools.includes(MCP(w)), `${a} must have ${w}`);
      for (const other of WRITERS.filter((x) => x !== MCP(w))) assert.ok(!tools.includes(other), `${a} must not have ${other}`);
      assert.ok(!tools.includes("Bash") && !tools.includes("Write") && !tools.includes("Edit"), `${a} must not write files or run code`);
    }
    assert.ok(!fm("critic").tools.includes(MCP("list_evaluations")), "critic must not see evaluations (agreement bias)");
  });
  it("the project MCP server is declared and approved by name, not with a blanket approval", () => {
    const mcp = JSON.parse(fs.readFileSync(".mcp.json", "utf8")); assert.ok(mcp.mcpServers["genesis-actions"]);
    const s = JSON.parse(fs.readFileSync(".claude/settings.json", "utf8"));
    assert.deepEqual(s.enabledMcpjsonServers, ["genesis-actions"]); assert.notEqual(s.enableAllProjectMcpServers, true);
    const policy = JSON.parse(fs.readFileSync("gates.json", "utf8"));
    for (const w of ["record_research", "record_evaluation", "record_critique", "record_decision"]) assert.equal(policy.allowed_agents[w].length, 1, `${w} is restricted to exactly one agent type`);
  });
});

// ── 2. Server-side authorization of authoritative writes ───────────────────────────────────────

describe("2. Server refuses authoritative writes that lack runtime attribution", () => {
  let t, srv, db;
  before(async () => { t = tmpDb("genesis-tb2-"); srv = startServer({ stateDir: t.dir }); db = () => openStore(t.db, { readonly: true }); await srv.call("begin_sprint", { agent: "atlas", name: "tb-2", idea: "trust boundary" }); });
  after(async () => { await srv.stop(); t.cleanup(); });

  it("no gate record (direct client / script / hooks disabled) → UNAUTHORIZED, recorded as a failed attempt, nothing succeeds", async () => {
    const r = await srv.call("record_research", finding(key()), { as: null });
    assert.equal(r.isError, true); assert.match(r.text, /^UNAUTHORIZED: no runtime-attributed gate authorization for record_research/);
    const acts = actionsOf(db(), "record_research");
    assert.deepEqual(acts.map((e) => e.lifecycle), ["attempted", "failed"]); assert.match(acts[1].payload.error, /UNAUTHORIZED/);
    assert.equal(db().verifyChain().ok, true);
  });
  it("gate attributed to a business agent → UNAUTHORIZED even though the arguments claim to be research", async () => {
    const r = await srv.call("record_research", finding(key()), { as: "strategy" });
    assert.equal(r.isError, true); assert.match(r.text, /UNAUTHORIZED: record_research may be recorded only by research \(runtime caller: strategy\)/);
  });
  it("an agent argument that contradicts runtime attribution → IDENTITY_MISMATCH", async () => {
    const r = await srv.call("record_research", { ...finding(key()), agent: "decision" }, { as: "research" });
    assert.equal(r.isError, true); assert.match(r.text, /^IDENTITY_MISMATCH: agent argument "decision" contradicts runtime attribution "research"/);
  });
  it("a gate record without hook attribution (claimed/system) does not authorize", async () => {
    const args = finding(key());
    const s = openStore(t.db); s.append({ kind: "gate", action: "record_research", agent_type: "research", attribution: "system", correlation_id: correlationId("record_research", args), payload: { level: "auto", decision: "allow" } }); s.close();
    const r = await srv.call("record_research", args, { as: null });
    assert.equal(r.isError, true); assert.match(r.text, /UNAUTHORIZED/);
  });
  it("a hook gate that denied the call does not authorize it", async () => {
    const args = finding(key()); simulateHookGate(t.dir, "record_research", args, "research", { decision: "deny" });
    const r = await srv.call("record_research", args, { as: null });
    assert.equal(r.isError, true); assert.match(r.text, /UNAUTHORIZED/);
  });
  it("a stale gate record (outside the authorization window) does not authorize", async () => {
    const args = finding(key()); simulateHookGate(t.dir, "record_research", args, "research", { ts: new Date(Date.now() - 20 * 60_000).toISOString() });
    const r = await srv.call("record_research", args, { as: null });
    assert.equal(r.isError, true); assert.match(r.text, /UNAUTHORIZED: .*within the authorization window/);
  });
  it("a gate for a different action with the same idempotency key does not transfer", async () => {
    const k = key(); simulateHookGate(t.dir, "record_critique", { agent: "critic", idempotency_key: k }, "critic");
    const r = await srv.call("record_research", finding(k), { as: null });
    assert.equal(r.isError, true); assert.match(r.text, /UNAUTHORIZED/);
  });
  it("the authorized path succeeds, names the authorizing gate, replays idempotently, and rejects reuse with different arguments", async () => {
    const args = finding(key());
    const ok = await srv.call("record_research", args); // as: "research" (the args.agent claim), matching the runtime attribution
    assert.equal(ok.ok, true, ok.text); assert.equal(ok.data.authorized_by.agent_type, "research"); assert.ok(ok.data.authorized_by.gate_event);
    assert.equal(db().get(ok.data.authorized_by.gate_event).attribution, "hook");
    const before = db().verifyChain().count;
    const again = await srv.call("record_research", args, { as: null }); // no new gate needed: nothing authoritative is written
    assert.equal(again.ok, true); assert.equal(again.data.replayed, true); assert.equal(again.data.event_id, ok.data.event_id);
    const added = db().events({ limit: 100_000 }).slice(before); // a replay leaves only an audit marker, never a new action
    // B-L2: the note carries both the sentence and the structural `replay` marker readers actually test.
    assert.deepEqual(added.map((e) => [e.kind, e.payload.message, e.payload.replay_of, e.payload.replay]), [["system", REPLAY_NOTE, ok.data.event_id, true]]);
    const diff = await srv.call("record_research", { ...args, question: "something else?" });
    assert.equal(diff.isError, true); assert.match(diff.text, /^CONFLICT/);
    assert.equal(actionsOf(db(), "record_research").filter((e) => e.lifecycle === "succeeded").length, 1);
  });
  it("an 'ask' gate (pending founder question) does not authorize a write", async () => {
    const args = finding(key()); simulateHookGate(t.dir, "record_research", args, "research", { decision: "ask" });
    const r = await srv.call("record_research", args, { as: null });
    assert.equal(r.isError, true); assert.match(r.text, /^UNAUTHORIZED: no runtime-attributed gate authorization/);
  });
  it("a fresh gate for the same idempotency key but different arguments does not transfer", async () => {
    const k = key(); simulateHookGate(t.dir, "record_research", finding(k, "Is there demand?"), "research");
    const r = await srv.call("record_research", finding(k, "Is the market large?"), { as: null });
    assert.equal(r.isError, true); assert.match(r.text, /^UNAUTHORIZED: gate .* was issued for different arguments/);
    assert.equal(actionsOf(db(), "record_research").filter((e) => e.lifecycle === "succeeded" && e.idempotency_key === k).length, 0);
  });
  it("omitting the agent argument changes nothing: attribution still comes from the runtime gate", async () => {
    const { agent, ...args } = finding(key());
    const r = await srv.call("record_research", args, { as: "research" });
    assert.equal(r.ok, true, r.text); assert.equal(r.data.authorized_by.agent_type, "research"); assert.equal(db().get(r.data.event_id).claimed_agent, null);
  });
  it("end to end: the real gate hook, attributed to research by the runtime payload, authorizes the server for the raw tool_input", async () => {
    const { sources, ...raw } = finding(key(), "Does the real hook authorize?"); // raw tool_input omits a field the server schema defaults
    const g = runHook("gate.js", MCP("record_research"), raw, { GENESIS_STATE_DIR: t.dir }, { agent_type: "research", agent_id: "R-real" });
    assert.equal(g.decision, "allow", g.reason);
    const r = await srv.call("record_research", raw, { as: null }); // nothing simulated: the hook's own record is the authorization
    assert.equal(r.ok, true, r.text);
    const gate = db().get(r.data.authorized_by.gate_event);
    assert.equal(gate.attribution, "hook"); assert.equal(gate.agent_type, "research"); assert.equal(gate.agent_id, "R-real"); assert.equal(gate.payload.simulated_hook, undefined); assert.ok(gate.payload.args_hash);
    const listed = (await srv.call("list_research", {})).data.findings.find((f) => f.event_id === r.data.event_id);
    assert.equal(listed.recorded_by, "research"); assert.equal(listed.authorized_by.gate_event, gate.id);
  });
  it("KNOWN LIMITATION (documented, PHASE-3D-REPORT §5): a process that can write genesis.db can forge the hook's record", async () => {
    // simulateHookGate is exactly such a forgery. The boundary therefore depends on business agents having no
    // Bash/Write access to the state dir (test §1, guard.js); it does not bind the orchestrator or the founder.
    const r = await srv.call("record_research", finding(key()), { as: "research" });
    assert.equal(r.ok, true); assert.equal(db().get(r.data.authorized_by.gate_event).payload.simulated_hook, true);
  });
  it("non-restricted actions are unaffected and carry no authorization stamp", async () => {
    const r = await srv.call("post_feed", { agent: "strategy", text: "hello" }); assert.equal(r.ok, true, r.text);
    const d = await srv.call("draft_email", { agent: "growth", to: "a@example.com", subject: "s", body: "b", idempotency_key: key() });
    assert.equal(d.ok, true, d.text); assert.equal(d.data.authorized_by, undefined);
  });
});

describe("3. Policy unavailable → restricted writes fail closed, other tools keep working", () => {
  let t, srv;
  before(async () => { t = tmpDb("genesis-tb3-"); srv = startServer({ stateDir: t.dir, env: { GENESIS_GATES_FILE: path.join(t.dir, "missing-gates.json") } }); await srv.call("begin_sprint", { agent: "atlas", name: "tb-3" }); });
  after(async () => { await srv.stop(); t.cleanup(); });
  it("record_research with a valid gate is refused while the policy cannot be read", async () => {
    const r = await srv.call("record_research", finding(key()));
    assert.equal(r.isError, true); assert.match(r.text, /^UNAUTHORIZED: policy unavailable/);
    assert.equal((await srv.call("ping")).data.ok, true);
  });
});

describe("3b. Policy edits cannot widen the boundary: a missing entry or a main-session grant fails closed", () => {
  let t, srv, policy;
  before(async () => {
    t = tmpDb("genesis-tb3b-"); policy = path.join(t.dir, "gates.json");
    const base = JSON.parse(fs.readFileSync(path.resolve("gates.json"), "utf8"));
    delete base.allowed_agents.record_decision; base.allowed_agents.record_critique = ["critic", "atlas"];
    fs.writeFileSync(policy, JSON.stringify(base));
    srv = startServer({ stateDir: t.dir, env: { GENESIS_GATES_FILE: policy } }); await srv.call("begin_sprint", { agent: "atlas", name: "tb-3b" });
  });
  after(async () => { await srv.stop(); t.cleanup(); });
  it("removing record_decision from allowed_agents refuses it instead of making it unrestricted", async () => {
    const r = await srv.call("record_decision", decision(key(), "a weak idea", "e", "c"), { as: "decision" });
    assert.equal(r.isError, true); assert.match(r.text, /^UNAUTHORIZED: policy has no allowed_agents entry for record_decision/);
  });
  it("granting a record_* action to the main-session sentinel is refused for everyone", async () => {
    const r = await srv.call("record_critique", critique(key(), "a weak idea"), { as: "critic" });
    assert.equal(r.isError, true); assert.match(r.text, /^UNAUTHORIZED: policy grants record_critique to the main session/);
    assert.match(srv.stderr(), /WARNING policy grants record_critique to the main session/);
  });
});

// ── 3c. The other half of the same scope: a non-role-restricted action is not authorized here at all ──

// Phase 4.9. Section 3b proves the fail-closed half: a role-restricted action with no allowed_agents entry is
// refused rather than made unrestricted. This section proves the half the comment in mcp/actions.js used to
// overclaim about. "fail closed, not open" is a property of RESTRICTED_ACTIONS, not of the server: every other
// tool has no allowed_agents entry, so restrictedTo() returns {allowed: null}, authorize() returns null at
// `if (!allowed)`, and the call executes with no authorization record of any kind. That is by design - the
// founder gate and the decision-outcome rules are enforced in .claude/hooks/gate.js - and the tests below pin
// the two facts the corrected comment now states, so a future reader can see where the boundary actually is.
describe("3c. A non-role-restricted action executes with no gate record; its gate lives in the hook", () => {
  let t, srv, policy, db, company;
  before(async () => {
    t = tmpDb("genesis-tb3c-"); policy = path.join(t.dir, "gates.json");
    company = path.join(t.dir, "company"); fs.mkdirSync(company, { recursive: true });
    const base = JSON.parse(fs.readFileSync(path.resolve("gates.json"), "utf8"));
    // draft_email goes through act() - the same wrapper that calls authorize() for every role-restricted write -
    // and it is "auto" in the real policy with no allowed_agents entry. Marking it "gated" here changes what the
    // HOOK does and nothing at all about what the server does, which is the whole point of this section.
    assert.equal(base.allowed_agents.draft_email, undefined, "precondition: draft_email is not role-restricted");
    base.draft_email = "gated";
    fs.writeFileSync(policy, JSON.stringify(base));
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_GATES_FILE: policy } });
    db = () => openStore(t.db, { readonly: true });
    await srv.call("begin_sprint", { agent: "atlas", name: "tb-3c" });
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  it("reaches the server with no gate record at all and still executes, even while the policy calls it gated", async () => {
    // { as: null } is already the default for draft_email in the test client: no simulateHookGate call is made,
    // so this is exactly what a direct stdio client, a script, or disabled hooks look like.
    const r = await srv.call("draft_email", { agent: "growth", to: "someone@example.test", subject: "a draft",
      body: "a non-role-restricted action reaching the server with no authorization record", idempotency_key: key("tb3c") }, { as: null });
    assert.equal(r.ok, true, r.text);
    const d = db();
    try {
      // act() writes an attempt row and then a result row; the result row is the one that means it executed.
      assert.equal(actionsOf(d, "draft_email").filter((e) => e.payload?.result).length, 1, "the action ran to a result");
      assert.equal(d.events({ kind: "gate", limit: 10_000 }).filter((e) => e.action === "draft_email").length, 0,
        "no gate record authorized it, because nothing in the server asked for one");
      // "gate_binding" is mcp/actions.js -> GATE_BINDING_ACTION, written literally here because importing
      // mcp/actions.js from a test would start its stdio server (its last statement is a top-level connect()).
      assert.equal(d.events({ kind: "action", limit: 10_000 }).filter((e) => e.action === "gate_binding").length, 0,
        "and no gate record was spent: the server's authorization path returned null before reaching one");
    } finally { d.close(); }
  });

  it("the founder gate for it is enforced by the hook, which is where the enforcement actually lives", () => {
    // Same tool, same policy file, the other side of the boundary: the hook reads "gated" and asks the founder.
    const g = runHook("gate.js", MCP("draft_email"), { agent: "growth", to: "someone@example.test", subject: "a draft", body: "the same call, seen by the hook instead of the server", idempotency_key: key("tb3c") },
      { GENESIS_STATE_DIR: t.dir, GENESIS_GATES_FILE: policy, GENESIS_COMPANY_DIR: company }, { agent_type: "growth" });
    assert.equal(g.decision, "ask", g.reason);
    assert.match(g.reason, /founder-gated/);
  });
});

// ── 4. The judgment state machine over the authorized runtime path ─────────────────────────────

describe("4. Skipped stages, cross-sprint references, invalid transitions, and decision enforcement", () => {
  let t, srv, db, env, ids = {};
  const IDEA = "AI bookkeeping for sole proprietors";
  before(async () => { t = tmpDb("genesis-tb4-"); srv = startServer({ stateDir: t.dir }); db = () => openStore(t.db, { readonly: true }); env = { GENESIS_STATE_DIR: t.dir }; await srv.call("begin_sprint", { agent: "atlas", name: "tb-4-weak", idea: IDEA }); });
  after(async () => { await srv.stop(); t.cleanup(); });

  it("evaluation before critique is refused; decision before evaluation is refused; a missing decision blocks deploy_site at the gate", async () => {
    const r = await srv.call("record_research", finding(key())); assert.equal(r.ok, true, r.text); ids.research = r.data.event_id;
    const e = await srv.call("record_evaluation", evaluation(key(), IDEA)); assert.equal(e.isError, true); assert.match(e.text, /record_critique must be called before record_evaluation/);
    const d = await srv.call("record_decision", decision(key(), IDEA, "ev-none", "cr-none")); assert.equal(d.isError, true); assert.match(d.text, /record_evaluation must be called before record_decision/);
    const g = runHook("gate.js", MCP("deploy_site"), { html: "<html>".padEnd(201, "x"), idempotency_key: key() }, env, { agent_type: "product" });
    assert.equal(g.decision, "deny"); assert.match(g.reason, /no recorded decision/);
  });
  it("the authorized chain Research → Critique → Evaluation → Decision records once each, in order", async () => {
    const c = await srv.call("record_critique", critique(key(), IDEA)); assert.equal(c.ok, true, c.text); ids.critique = c.data.event_id;
    const e = await srv.call("record_evaluation", evaluation(key(), IDEA)); assert.equal(e.ok, true, e.text); ids.evaluation = e.data.event_id;
    const d = await srv.call("record_decision", decision(key(), IDEA, ids.evaluation, ids.critique)); assert.equal(d.ok, true, d.text); ids.decision = d.data.event_id;
    const order = db().events({ kind: "action" }).filter((e) => e.lifecycle === "succeeded").map((e) => e.action);
    assert.deepEqual(order, ["record_research", "record_critique", "record_evaluation", "record_decision"]);
    for (const a of order) assert.equal(db().events({ kind: "action" }).find((e) => e.action === a && e.lifecycle === "succeeded").payload.result.authorized_by.agent_type, { record_research: "research", record_critique: "critic", record_evaluation: "evaluator", record_decision: "decision" }[a]);
  });
  it("a REJECT decision blocks deploy_site, send_email and charge_customer through the real gate hook", () => {
    for (const tool of ["deploy_site", "send_email", "charge_customer"]) {
      const g = runHook("gate.js", MCP(tool), { idempotency_key: key() }, env, { agent_type: { deploy_site: "product", send_email: "growth", charge_customer: "finance" }[tool] });
      assert.equal(g.decision, "deny", tool); assert.match(g.reason, /REJECT decision/);
    }
  });
  it("PROCEED after REJECT without a new evaluation cycle is refused", async () => {
    const d = await srv.call("record_decision", decision(key(), IDEA, ids.evaluation, ids.critique, "PROCEED"));
    assert.equal(d.isError, true); assert.match(d.text, /PROCEED-after-REJECT requires a new record_evaluation/);
  });
  it("a decision in a new sprint cannot cite evaluation or critique events from the previous sprint", async () => {
    await srv.call("begin_sprint", { agent: "atlas", name: "tb-4-next", idea: IDEA });
    await srv.call("record_research", finding(key())); await srv.call("record_critique", critique(key(), IDEA)); const e = await srv.call("record_evaluation", evaluation(key(), IDEA)); assert.equal(e.ok, true, e.text);
    const d = await srv.call("record_decision", decision(key(), IDEA, ids.evaluation, ids.critique));
    assert.equal(d.isError, true); assert.match(d.text, /evaluation_ref .* not found in this sprint/);
    const d2 = await srv.call("record_decision", decision(key(), IDEA, e.data.event_id, ids.critique));
    assert.equal(d2.isError, true); assert.match(d2.text, /critique_ref .* not found in this sprint/);
  });
});

// ── 5. Partial failure and direct-write attempts ───────────────────────────────────────────────

describe("5. Partial failures fail safely; direct store writes are refused", () => {
  let t, srv, db;
  before(async () => { t = tmpDb("genesis-tb5-"); srv = startServer({ stateDir: t.dir }); db = () => openStore(t.db, { readonly: true }); await srv.call("begin_sprint", { agent: "atlas", name: "tb-5" }); });
  after(async () => { await srv.stop(); t.cleanup(); });

  it("an attempt interrupted mid-flight is reported IN_PROGRESS, never as success; once stale it is recovered under authorization", async () => {
    const args = finding(key()); const { idempotency_key: k, agent, ...request } = args;
    const s = openStore(t.db); s.idempotencyBegin(k, "record_research", request); s.close(); // what a server killed between attempt and result leaves behind
    const r1 = await srv.call("record_research", args);
    assert.equal(r1.isError, true); assert.match(r1.text, /^IN_PROGRESS/); assert.equal(actionsOf(db(), "record_research").filter((e) => e.lifecycle === "succeeded").length, 0);
    const s2 = openStore(t.db); s2.db.prepare("UPDATE idempotency SET updated_at = ? WHERE key = ?").run(new Date(Date.now() - 3 * 60_000).toISOString(), k); s2.close();
    const r2 = await srv.call("record_research", args, { as: null }); // the earlier gate is still fresh; no new gate needed for the same call
    assert.equal(r2.ok, true, r2.text); assert.equal(r2.data.replayed, false);
    const ev = db().get(r2.data.event_id); assert.equal(ev.lifecycle, "succeeded"); assert.equal(db().get(ev.causation_id).payload.recovered, true);
  });
  it("the event log refuses UPDATE and DELETE even for a caller holding the database file", () => {
    const s = openStore(t.db);
    assert.throws(() => s.db.prepare("UPDATE events SET payload = '{}' WHERE seq = 1").run(), /append-only/);
    assert.throws(() => s.db.prepare("DELETE FROM events WHERE seq = 1").run(), /append-only/);
    s.close(); assert.equal(db().verifyChain().ok, true);
  });
  it("a business agent writing to the store file or the policy is denied by the guard hook, and its record_decision is denied by the gate hook", () => {
    const env = { GENESIS_STATE_DIR: t.dir, GENESIS_COMPANY_DIR: path.join(t.dir, "company") };
    for (const target of [path.join(t.dir, "genesis.db"), path.resolve("gates.json"), path.resolve(".claude/agents/finance.md")]) {
      const g = runHook("guard.js", "Write", { file_path: target, content: "x" }, env, { agent_type: "finance", agent_id: "F1" });
      assert.equal(g.decision, "deny", target);
    }
    const gate = runHook("gate.js", MCP("record_decision"), { agent: "decision", idempotency_key: key() }, env, { agent_type: "finance", agent_id: "F1" });
    assert.equal(gate.decision, "deny"); assert.match(gate.reason, /only decision may call record_decision \(caller: finance\)/);
    const last = db().events({ kind: "gate" }).at(-1); assert.equal(last.agent_type, "finance"); assert.equal(last.claimed_agent, "decision");
  });
  it("the main session is Atlas: it may list evaluations but may not record any judgment", () => {
    const env = { GENESIS_STATE_DIR: t.dir };
    assert.equal(runHook("gate.js", MCP("list_evaluations"), {}, env).decision, "allow");
    for (const w of ["record_research", "record_critique", "record_evaluation", "record_decision"]) {
      const g = runHook("gate.js", MCP(w), { idempotency_key: key() }, env); assert.equal(g.decision, "deny", w); assert.match(g.reason, /caller: atlas\/main session/);
    }
  });
});

// ── 6. Phase 4.9 finding A-L1: the replay guard is a property of act(), and says what it did not check ───

describe("6. Replay protection is uniform in mechanism, and honest about its reach", () => {
  let t, srv, db;
  before(async () => { t = tmpDb("genesis-tb6-"); srv = startServer({ stateDir: t.dir }); db = () => openStore(t.db, { readonly: true }); await srv.call("begin_sprint", { agent: "atlas", name: "tb-6", idea: "replay reach" }); });
  after(async () => { await srv.stop(); t.cleanup(); });

  it("no tool handler calls the replay guard itself: act() is the only call site", () => {
    // This is the half of A-L1 that is actually fixed. The guard used to be wired into ten handlers by hand and
    // absent from the other twenty-two, so a reader could not tell which tools were covered without grepping
    // for the call. Parsing the source is the only way to assert that, because the property is about where the
    // call is written rather than about what any one call returns.
    const src = fs.readFileSync(path.resolve("mcp", "actions.js"), "utf8");
    const calls = [...src.matchAll(/guardReplay\(/g)].length;
    const declaration = [...src.matchAll(/function guardReplay\(/g)].length;
    assert.equal(declaration, 1, "the guard is declared once");
    assert.equal(calls - declaration, 1, `the guard should have exactly one call site (act()); found ${calls - declaration}`);
    // And that one call site is inside act(), not beside a registerTool. Bound the search to act()'s body.
    const actAt = src.indexOf("async function act({ name, args, execute })");
    const firstTool = src.indexOf('server.registerTool("');
    assert.ok(actAt > 0 && firstTool > actAt, "precondition: act() is defined before the first tool");
    const inAct = src.slice(actAt, firstTool);
    assert.match(inAct, /guardReplay\(name, args, replay\)/, "the single call site is not in act()");
    // The declaration itself lives further down the file, among the messaging tools it was written for, so the
    // slice after the first registerTool contains it. Everything in there but the declaration is a call site.
    const after = src.slice(firstTool);
    assert.equal([...after.matchAll(/guardReplay\(/g)].length, [...after.matchAll(/function guardReplay\(/g)].length,
      "a tool handler is calling the guard again, which would spend a second gate record for one call");
  });

  it("a replay of an authoritative write reports that nobody checked who was replaying it", async () => {
    // The half of A-L1 that is NOT fixed, asserted rather than left implicit. Identifying a replaying caller
    // means demanding a live gate record, and the approved requirement at line 121 above is that a replay needs
    // none, because it writes nothing authoritative. So the reach of the check is unchanged — and the reply now
    // says so, which is the difference. `false` here is the honest answer, not a failure.
    const args = finding(key("tb6"));
    const ok = await srv.call("record_research", args);
    assert.equal(ok.ok, true, ok.text);
    assert.equal(ok.data.replayed, false);
    assert.equal(ok.data.replay_identity_checked, undefined, "a first call is not a replay and has nothing to report about one");
    const again = await srv.call("record_research", args, { as: null });
    assert.equal(again.ok, true, again.text);
    assert.equal(again.data.replayed, true);
    assert.equal(again.data.replay_identity_checked, false, "this reply must not read as though the caller had been verified");
  });

  it("a replay of a message hand-back is checked, and a replay by someone else is refused", async () => {
    // The contrast that makes the field above meaningful: where the stored result records an actor address, a
    // replay returns a private body, the check does run, and an unattributed replay is refused outright.
    const taskId = key("tb6task");
    const task = await srv.call("open_task", { agent: "atlas", task_id: taskId, objective: "demonstrate the two tiers", owner: "research", idempotency_key: key("tb6open") });
    assert.equal(task.ok, true, task.text);
    assert.equal(task.data.task_id, taskId);
    const mk = key("tb6msg");
    const sent = await srv.call("send_message", { agent: "research", to: "atlas", type: "QUESTION", task_id: taskId, body: "a body only the sender and recipient should get back", idempotency_key: mk }, { as: "research" });
    assert.equal(sent.ok, true, sent.text);
    const same = await srv.call("send_message", { agent: "research", to: "atlas", type: "QUESTION", task_id: taskId, body: "a body only the sender and recipient should get back", idempotency_key: mk }, { as: "research" });
    assert.equal(same.ok, true, same.text);
    assert.equal(same.data.replayed, true);
    assert.equal(same.data.replay_identity_checked, true, "a replay the guard did check must say so");
    const other = await srv.call("send_message", { agent: "strategy", to: "atlas", type: "QUESTION", task_id: taskId, body: "a body only the sender and recipient should get back", idempotency_key: mk }, { as: "strategy" });
    assert.equal(other.isError, true, `a second role replayed another agent's key: ${other.text}`);
    assert.match(other.text, /UNAUTHORIZED/);
  });
});
