import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openStore } from "../mcp/store.js";
import { correlationId } from "../mcp/common.js";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";

const HOOK = (f) => path.resolve(".claude/hooks", f);
function run(file, payload, env = {}) {
  const r = spawnSync("node", ["--no-warnings", HOOK(file)], { input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, ...env } });
  let out = null; try { out = JSON.parse(r.stdout); } catch { /* no decision */ }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, decision: out?.hookSpecificOutput?.permissionDecision ?? null, reason: out?.hookSpecificOutput?.permissionDecisionReason ?? "" };
}
const pre = (tool, tool_input, extra = {}) => ({ hook_event_name: "PreToolUse", session_id: "S1", cwd: process.cwd(), tool_name: tool, tool_input, ...extra });
const MCP = (t) => `mcp__genesis-actions__${t}`;

describe("gate.js", () => {
  let t, env;
  before(() => { t = tmpDb("genesis-hooks-"); env = { GENESIS_STATE_DIR: t.dir }; });
  after(() => t.cleanup());

  test("auto tool → allow, recorded with hook attribution", () => {
    const r = run("gate.js", pre(MCP("post_feed"), { agent: "atlas", text: "hi" }, { agent_type: "growth", agent_id: "A1" }), env);
    assert.equal(r.status, 0); assert.equal(r.decision, "allow");
    const ev = openStore(t.db).events({ kind: "gate" }).at(-1);
    assert.equal(ev.action, "post_feed"); assert.equal(ev.agent_type, "growth"); assert.equal(ev.agent_id, "A1"); assert.equal(ev.attribution, "hook");
    assert.equal(ev.claimed_agent, "atlas"); // the model's claim is kept separately and does not override
    assert.equal(ev.payload.level, "auto"); assert.equal(ev.payload.session_id, "S1");
  });

  test("gated tool → ask, correlation id from the idempotency key", () => {
    const args = { agent: "growth", to: "x@example.com", subject: "s", body: "b", idempotency_key: "send-x-1" };
    const r = run("gate.js", pre(MCP("send_email"), args, { agent_type: "growth", agent_id: "A1" }), env);
    assert.equal(r.decision, "ask"); assert.match(r.reason, /founder-gated/);
    const ev = openStore(t.db).events({ kind: "gate" }).at(-1);
    assert.equal(ev.correlation_id, "idem:send-x-1"); assert.equal(ev.correlation_id, correlationId("send_email", args)); assert.equal(ev.idempotency_key, "send-x-1");
  });

  test("prohibited tool → deny; unknown tool → ask (default gated)", () => {
    assert.equal(run("gate.js", pre(MCP("run_ad"), { platform: "x", budget_usd: 1 }), env).decision, "deny");
    const u = run("gate.js", pre(MCP("mystery_tool"), { a: 1 }), env);
    assert.equal(u.decision, "ask");
    assert.equal(openStore(t.db).events({ kind: "gate" }).at(-1).payload.level, "gated");
  });

  test("main-session caller has no agent_type → attribution system", () => {
    run("gate.js", pre(MCP("post_feed"), { text: "x" }), env);
    const ev = openStore(t.db).events({ kind: "gate" }).at(-1);
    assert.equal(ev.agent_type, null); assert.equal(ev.attribution, "system");
  });

  test("FAIL-SAFE policy file missing → auto becomes ask, prohibited stays deny, decision still recorded", () => {
    const e2 = { ...env, GENESIS_GATES_FILE: path.join(t.dir, "missing-gates.json") };
    const a = run("gate.js", pre(MCP("post_feed"), { text: "x" }), e2);
    assert.equal(a.decision, "ask"); assert.match(a.reason, /policy file unavailable/);
    const ev = openStore(t.db).events({ kind: "gate" }).at(-1); assert.ok(ev.payload.policy_error);
    // without a policy the hook cannot know a tool is prohibited; it must still never allow
    assert.equal(run("gate.js", pre(MCP("run_ad"), { budget_usd: 1 }), e2).decision, "ask");
  });

  test("FAIL-SAFE store unavailable → auto becomes ask, gated stays ask, fallback line written, exit 0", () => {
    const e3 = { GENESIS_STATE_DIR: "/dev/null/not-a-dir" };
    const a = run("gate.js", pre(MCP("post_feed"), { text: "x" }), e3);
    assert.equal(a.status, 0); assert.equal(a.decision, "ask"); assert.match(a.reason, /could not be written|unrecorded/);
    const g = run("gate.js", pre(MCP("send_email"), { to: "a", subject: "b", body: "c", idempotency_key: "k-fallback" }), e3);
    assert.equal(g.decision, "ask"); assert.match(g.reason, /decision unrecorded/);
    assert.equal(run("gate.js", pre(MCP("run_ad"), { budget_usd: 1 }), e3).decision, "deny");
    const fb = fs.readFileSync(path.join(os.tmpdir(), "genisis-hook-fallback.jsonl"), "utf8").trim().split("\n").at(-1);
    assert.equal(JSON.parse(fb).hook, "gate");
  });
});

describe("guard.js (ADR-002 layer 2)", () => {
  let t, env, company;
  before(() => { t = tmpDb("genesis-guard-"); company = path.join(t.dir, "company"); fs.mkdirSync(company); env = { GENESIS_STATE_DIR: t.dir, GENESIS_COMPANY_DIR: company }; });
  after(() => t.cleanup());
  const biz = { agent_type: "growth", agent_id: "G1" };

  test("business agent Bash → deny and recorded", () => {
    const r = run("guard.js", pre("Bash", { command: "echo hi" }, biz), env);
    assert.equal(r.decision, "deny"); assert.match(r.reason, /cannot execute shell/);
    const ev = openStore(t.db).events({ kind: "gate" }).at(-1); assert.equal(ev.payload.guard, true); assert.equal(ev.agent_type, "growth");
  });
  test("business agent Write outside company/ → deny; inside → no opinion", () => {
    assert.equal(run("guard.js", pre("Write", { file_path: path.join(t.dir, "gates.json"), content: "{}" }, biz), env).decision, "deny");
    assert.equal(run("guard.js", pre("Edit", { file_path: ".genesis/genesis.db" }, biz), env).decision, "deny");
    assert.equal(run("guard.js", pre("Write", { file_path: path.join(company, "..", "secret.txt") }, biz), env).decision, "deny");
    assert.equal(run("guard.js", pre("NotebookEdit", { notebook_path: path.join(t.dir, "x.ipynb") }, biz), env).decision, "deny");
    const ok = run("guard.js", pre("Write", { file_path: path.join(company, "plan.md"), content: "x" }, biz), env);
    assert.equal(ok.status, 0); assert.equal(ok.decision, null); assert.equal(ok.stdout, "");
  });
  test("non-business subagents and the main session are not restricted by the guard", () => {
    assert.equal(run("guard.js", pre("Bash", { command: "ls" }, { agent_type: "general-purpose", agent_id: "X" }), env).stdout, "");
    assert.equal(run("guard.js", pre("Bash", { command: "ls" }), env).stdout, "");
    assert.equal(run("guard.js", pre("Write", { file_path: path.join(t.dir, "gates.json") }), env).stdout, "");
  });
});

describe("log.js and gate resolution", () => {
  let t, env;
  before(() => { t = tmpDb("genesis-log-"); env = { GENESIS_STATE_DIR: t.dir }; });
  after(() => t.cleanup());

  test("before Genesis is used in a project, the lifecycle hooks record nothing and create nothing", () => {
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-dormant-"));
    const e = { ...env, GENESIS_STATE_DIR: path.join(fresh, ".genesis"), GENESIS_COMPANY_DIR: path.join(fresh, "company") };
    run("log.js", { hook_event_name: "SubagentStart", session_id: "S0", agent_type: "general-purpose", agent_id: "X" }, e);
    run("log.js", { hook_event_name: "SessionEnd", session_id: "S0" }, e);
    run("agent.js", { hook_event_name: "PreToolUse", session_id: "S0", tool_name: "Agent", tool_input: { subagent_type: "general-purpose", prompt: "p", description: "d" } }, e);
    assert.deepEqual(fs.readdirSync(fresh), [], "a project that never used Genesis gets no .genesis/ or company/ folder");
  });

  test("SubagentStart/Stop and PostToolUse are recorded as lifecycle events with attribution", () => {
    openStore(t.db).close(); // Genesis is in use here: the store exists
    run("log.js", { hook_event_name: "SubagentStart", session_id: "S2", agent_type: "finance", agent_id: "F1" }, env);
    run("log.js", { hook_event_name: "PostToolUse", session_id: "S2", agent_type: "finance", agent_id: "F1", tool_name: MCP("post_feed"), tool_input: { agent: "finance", text: "t" }, tool_response: {} }, env);
    const life = openStore(t.db).events({ kind: "lifecycle" });
    assert.deepEqual(life.map((e) => e.payload.event), ["SubagentStart", "PostToolUse"]);
    assert.equal(life[1].correlation_id, correlationId("post_feed", { agent: "finance", text: "t" })); assert.equal(life[1].agent_type, "finance");
  });

  test("Stop resolves this session's unanswered gates as denied, leaves other sessions and executed gates alone", async () => {
    const asked = { to: "a@example.com", subject: "s", body: "b", idempotency_key: "k-approved" };
    run("gate.js", pre(MCP("send_email"), asked, { session_id: "S3" }), env);                // will be executed → approved
    run("gate.js", pre(MCP("send_email"), { ...asked, idempotency_key: "k-denied" }, { session_id: "S3" }), env); // never executed → denied at Stop
    run("gate.js", pre(MCP("send_email"), { ...asked, idempotency_key: "k-other" }, { session_id: "S4" }), env);  // other session → untouched
    const company = path.join(t.dir, "company"); fs.mkdirSync(company, { recursive: true });
    const srv = startServer({ stateDir: t.dir, companyDir: company });
    const r = await srv.call("send_email", { agent: "growth", ...asked });
    assert.equal(r.ok, true, r.text);
    await srv.stop();
    run("log.js", { hook_event_name: "Stop", session_id: "S3" }, env);
    const p = openStore(t.db).projection();
    assert.equal(p.gates.approved, 1); assert.equal(p.gates.denied, 1); assert.equal(p.gates.pending, 1);
    assert.equal(p.pending_gates[0].correlation_id, "idem:k-other");
    const res = openStore(t.db).events({ kind: "gate" }).find((e) => e.payload.resolves);
    assert.equal(res.payload.resolution, "denied"); assert.equal(res.correlation_id, "idem:k-denied");
    // running Stop again must not double-resolve
    run("log.js", { hook_event_name: "Stop", session_id: "S3" }, env);
    assert.equal(openStore(t.db).projection().gates.denied, 1);
    assert.equal(openStore(t.db).verifyChain().ok, true);
  });
});
