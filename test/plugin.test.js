// The Claude Code plugin in plugin/ is what users install. These tests check that it is current with the sources,
// that its bundled server and hooks run from the plugin folder against a user's project (not the repository), that
// they stay dormant in a project that never used Genesis, and that the plugin's own names (tool prefix, agent
// namespace) get the same gate decisions as the plain ones.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const ROOT = path.resolve(".");
const PLUGIN = path.join(ROOT, "plugin");
const list = (dir) => fs.readdirSync(dir, { recursive: true }).filter((f) => fs.statSync(path.join(dir, f)).isFile()).sort();

describe("plugin/ is generated from the sources", () => {
  test("a fresh build is byte-identical to the committed plugin/ (run `npm run build` after changing a source)", () => {
    const out = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-build-"));
    try {
      const r = spawnSync(process.execPath, ["--no-warnings", "scripts/build-plugin.js", "--out", out, "--quiet"], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(list(out), list(PLUGIN), "the set of files differs");
      for (const f of list(out)) assert.ok(fs.readFileSync(path.join(out, f)).equals(fs.readFileSync(path.join(PLUGIN, f))), `plugin/${f} is stale`);
    } finally { fs.rmSync(out, { recursive: true, force: true }); }
  });

  test("the manifest, skills, agents and wiring are what Claude Code expects", () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN, ".claude-plugin", "plugin.json"), "utf8"));
    assert.equal(manifest.name, "genesis");
    assert.equal(manifest.version, JSON.parse(fs.readFileSync("package.json", "utf8")).version);
    assert.match(fs.readFileSync(path.join(PLUGIN, "skills", "start", "SKILL.md"), "utf8"), /^name: start$/m);
    assert.match(fs.readFileSync(path.join(PLUGIN, "skills", "status", "SKILL.md"), "utf8"), /^name: status$/m);
    const validate = fs.readFileSync(path.join(PLUGIN, "skills", "validate", "SKILL.md"), "utf8");
    assert.match(validate, /^name: validate$/m);
    assert.match(validate, /operating_mode: "validate"/, "/genesis:validate starts the venture in validate mode");
    for (const t of ["deploy_site", "publish_site", "send_email_batch", "charge_customer", "record_spend"])
      assert.ok(validate.includes(`\`${t}\``) && /\*\*Build nothing\.\*\*/.test(validate), `the validate skill must forbid ${t}`);
    const discover = fs.readFileSync(path.join(PLUGIN, "skills", "discover", "SKILL.md"), "utf8");
    assert.match(discover, /^name: discover$/m);
    assert.match(discover, /record_candidates/, "/genesis:discover records its ideas through the server's checks");
    assert.equal(fs.readFileSync(path.join(PLUGIN, "methods", "research.md"), "utf8"), fs.readFileSync(path.join(ROOT, "docs", "methods", "research.md"), "utf8"));
    for (const f of fs.readdirSync(path.join(PLUGIN, "agents"))) {
      const src = fs.readFileSync(path.join(PLUGIN, "agents", f), "utf8");
      assert.ok(!/mcp__genesis-actions__/.test(src), `${f} still names tools without the plugin prefix`);
    }
    const hooks = JSON.parse(fs.readFileSync(path.join(PLUGIN, "hooks", "hooks.json"), "utf8")).hooks;
    assert.equal(hooks.PreToolUse[0].matcher, "mcp__plugin_genesis_genesis-actions__.*", "the gate must match the plugin's tool names");
    const market = JSON.parse(fs.readFileSync(path.join(ROOT, ".claude-plugin", "marketplace.json"), "utf8"));
    assert.deepEqual(market.plugins.map((p) => [p.name, p.source]), [["genesis", "./plugin"]]);
  });
});

// A JSON-RPC client for the bundled server, started the way Claude Code starts a plugin's server: from the plugin
// folder, in the user's project, with CLAUDE_PROJECT_DIR and nothing Genesis-specific in the environment.
function startPluginServer(project) {
  const env = { ...process.env, CLAUDE_PROJECT_DIR: project, CLAUDE_CODE_SESSION_ID: "plugin-chat-1", GENESIS_SOURCE_FETCH: "off", STRIPE_SECRET_KEY: "" };
  for (const k of Object.keys(env)) if (/^GENESIS_(STATE|COMPANY|GATES|PROJECT|CODE|REGISTRY)/.test(k)) delete env[k];
  const child = spawn(process.execPath, ["--no-warnings", path.join(PLUGIN, "server", "actions.mjs")], { cwd: project, env, stdio: ["pipe", "pipe", "pipe"] });
  let buf = "", id = 0, err = ""; const waiting = new Map();
  child.stderr.on("data", (d) => { err += d; });
  child.stdout.on("data", (d) => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { const m = JSON.parse(line); waiting.get(m.id)?.(m); } catch { /* not JSON-RPC */ } }
  });
  const send = (method, params) => new Promise((resolve, reject) => {
    const n = ++id; waiting.set(n, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: n, method, params }) + "\n");
    setTimeout(() => reject(new Error(`timeout on ${method}: ${err.slice(-300)}`)), 15000).unref();
  });
  const ready = send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "plugin-test", version: "0" } })
    .then(() => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"));
  return {
    async tools() { await ready; return (await send("tools/list", {})).result.tools.map((t) => t.name); },
    async call(name, args = {}) { await ready; const r = await send("tools/call", { name, arguments: args }); const text = r.result?.content?.[0]?.text ?? ""; let data = null; try { data = JSON.parse(text); } catch { /* text */ } return { ok: !r.result?.isError, text, data }; },
    stop: () => new Promise((r) => { child.once("exit", r); child.kill(); }),
  };
}

describe("the bundled server, run from the plugin folder", () => {
  let project, srv;
  before(() => { project = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-plugin-project-")); srv = startPluginServer(project); });
  after(async () => { await srv.stop(); fs.rmSync(project, { recursive: true, force: true }); });

  test("starting it in a project creates nothing there", async () => {
    const tools = await srv.tools();
    for (const t of ["begin_sprint", "deploy_site", "publish_site", "record_sends", "venture_status", "send_email_batch"]) assert.ok(tools.includes(t), `${t} is missing`);
    assert.deepEqual(fs.readdirSync(project), [], "the server must not create .genesis/ or company/ until Genesis is used");
  });

  test("the first venture puts the log and the files in the user's project, not in the plugin", async () => {
    const r = await srv.call("begin_sprint", { agent: "atlas", name: "Plugin shop", idea: "a test idea" });
    assert.equal(r.ok, true, r.text);
    assert.ok(fs.existsSync(path.join(project, ".genesis", "genesis.db")));
    assert.ok(fs.existsSync(path.join(project, "company", "ventures", r.data.sprint_id)));
    assert.ok(!fs.existsSync(path.join(PLUGIN, ".genesis")) && !fs.existsSync(path.join(PLUGIN, "company")), "nothing is written into the plugin");
    const s = await srv.call("venture_status", {});
    assert.equal(s.data.venture, r.data.sprint_id); assert.equal(s.data.log_intact, true);
  });

  test("research_method serves the shipped method, and a validate venture reports its findings and report", async () => {
    const vp = await srv.call("validation_pipeline", {});
    assert.equal(vp.ok, true, vp.text); assert.match(vp.data.method, /^# Validation pipeline/);
    const m = await srv.call("research_method", {});
    assert.equal(m.ok, true, m.text);
    assert.match(m.data.method, /^# Research method/);
    const v = await srv.call("begin_sprint", { agent: "atlas", name: "Plugin check idea", idea: "an idea to validate", operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 });
    assert.equal(v.ok, true, v.text);
    let s = await srv.call("venture_status", {});
    assert.equal(s.data.operating_mode, "validate"); assert.equal(s.data.research_findings, 0); assert.equal(s.data.validation_report, null);
    fs.writeFileSync(path.join(project, "company", "ventures", v.data.sprint_id, "validation-report.md"), "# Report\n");
    s = await srv.call("venture_status", {});
    assert.equal(s.data.validation_report, `company/ventures/${v.data.sprint_id}/validation-report.md`);
  });

  test("the plugin's agents and specialists load from the plugin, with no definition excluded", async () => {
    const r = await srv.call("list_specialists", {});
    assert.equal(r.ok, true, r.text);
    assert.deepEqual(r.data.excluded ?? [], [], JSON.stringify(r.data.excluded));
    const ids = r.data.roles?.map((x) => x.role_id) ?? r.data.definitions?.map((x) => x.role_id) ?? [];
    for (const id of ["research", "product", "growth", "security-reviewer"]) assert.ok(JSON.stringify(r.data).includes(`"${id}"`), `${id} is not listed (${ids.join(",")})`);
  });
});

describe("the bundled hooks, run from the plugin folder", () => {
  const hook = (file, payload, project) => {
    const env = { ...process.env, CLAUDE_PROJECT_DIR: project };
    for (const k of Object.keys(env)) if (/^GENESIS_/.test(k)) delete env[k];
    const r = spawnSync(process.execPath, ["--no-warnings", path.join(PLUGIN, "hooks", `${file}.mjs`)], { cwd: project, env, input: JSON.stringify(payload), encoding: "utf8" });
    let out; try { out = JSON.parse(r.stdout).hookSpecificOutput; } catch { /* no decision: undefined */ }
    return { status: r.status, out, stdout: r.stdout, stderr: r.stderr };
  };

  test("in a project that never used Genesis, the session-wide hooks stay silent and create nothing", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-plugin-quiet-"));
    try {
      assert.equal(hook("context", { hook_event_name: "UserPromptSubmit", session_id: "q" }, project).stdout, "");
      hook("log", { hook_event_name: "SessionEnd", session_id: "q" }, project);
      hook("agent", { hook_event_name: "PreToolUse", session_id: "q", tool_name: "Agent", tool_input: { subagent_type: "general-purpose", prompt: "p" } }, project);
      assert.equal(hook("guard", { hook_event_name: "PreToolUse", session_id: "q", tool_name: "Write", tool_input: { file_path: path.join(project, "x.txt") } }, project).out, undefined, "the guard leaves the user's own writes alone");
      assert.deepEqual(fs.readdirSync(project), []);
    } finally { fs.rmSync(project, { recursive: true, force: true }); }
  });

  test("the gate decides on the plugin's tool names: auto tools run, gated ones ask, unknown callers are refused", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-plugin-gate-"));
    try {
      const T = (t) => `mcp__plugin_genesis_genesis-actions__${t}`;
      const base = { hook_event_name: "PreToolUse", session_id: "g", cwd: project };
      assert.equal(hook("gate", { ...base, tool_name: T("ping"), tool_input: {} }, project).out.permissionDecision, "allow");
      assert.equal(hook("gate", { ...base, tool_name: T("research_method"), tool_input: {} }, project).out.permissionDecision, "allow");
      assert.equal(hook("gate", { ...base, tool_name: T("list_candidates"), tool_input: {} }, project).out.permissionDecision, "allow");
      assert.equal(hook("gate", { ...base, agent_type: "genesis:strategy", tool_name: T("record_candidates"), tool_input: { idempotency_key: "rc-plugin-1" } }, project).out.permissionDecision, "deny", "record_candidates is Atlas's alone");
      assert.equal(hook("gate", { ...base, tool_name: T("configure_venture"), tool_input: { spend_cap_usd: 10, idempotency_key: "cfg-plugin-1" } }, project).out.permissionDecision, "ask");
      assert.equal(hook("gate", { ...base, tool_name: T("register_domain"), tool_input: {} }, project).out.permissionDecision, "deny");
      const asGrowth = hook("gate", { ...base, agent_type: "genesis:growth", tool_name: T("record_research"), tool_input: { idempotency_key: "rr-plugin-1" } }, project).out;
      assert.equal(asGrowth.permissionDecision, "deny", "record_research is the research agent's alone");
      assert.equal(hook("gate", { ...base, agent_type: "genesis:atlas", tool_name: T("begin_sprint"), tool_input: {} }, project).out.permissionDecision, "deny", "a subagent calling itself atlas is still a forgery");
      assert.ok(fs.existsSync(path.join(project, ".genesis", "genesis.db")), "gate decisions are recorded in the user's project");
    } finally { fs.rmSync(project, { recursive: true, force: true }); }
  });

  test("the guard keeps the plugin's business agents (genesis:growth) inside company/", () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-plugin-guard-"));
    try {
      const base = { hook_event_name: "PreToolUse", session_id: "w", cwd: project, agent_type: "genesis:growth" };
      const out = hook("guard", { ...base, tool_name: "Write", tool_input: { file_path: path.join(project, "notes.txt") } }, project).out;
      assert.equal(out?.permissionDecision, "deny"); assert.match(out.permissionDecisionReason, /may only write under/);
      assert.equal(hook("guard", { ...base, tool_name: "Bash", tool_input: { command: "ls" } }, project).out?.permissionDecision, "deny");
      assert.equal(hook("guard", { ...base, tool_name: "Write", tool_input: { file_path: path.join(project, "company", "plan.md") } }, project).out, undefined);
    } finally { fs.rmSync(project, { recursive: true, force: true }); }
  });
});
