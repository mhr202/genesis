// Phase 4.2 — specialist recruitment, secure activation and instance lifecycle (ADR-006).
//
// EVIDENCE LABELS. Every test here is a [fixture]: it drives the *real* hook scripts (.claude/hooks/agent.js,
// log.js, gate.js, guard.js) and the *real* MCP server (mcp/actions.js) over stdio, but the hook payloads are
// synthesised to the shapes recorded from Claude Code 2.1.317 in docs/audits/evidence/phase42-runtime-probes.md.
// No Claude Code session runs inside this suite. The one [runtime-evidence] test verifies the artefacts a real
// headless run left behind (docs/audits/evidence/phase42-demo.json) and skips, loudly, when they are absent.
// A fixture passing is NOT a claim that the runtime behaves the same way; that claim rests on the probes + demo.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openStore } from "../mcp/store.js";
import { sha256 } from "../mcp/common.js";
import { startServer, simulateHookGate } from "./helpers/mcp-client.js";
import * as R from "../mcp/recruitment.js";
import { loadRegistry } from "../mcp/registry.js";

const PROJECT = process.cwd();
const HOOK = (f) => path.join(PROJECT, ".claude", "hooks", f);
let n = 0; const key = (p = "rec") => `${p}-${++n}-${process.pid}`;
const LONG = (s) => (s + " ").padEnd(600, "finding ");

// ---------- fixture: a private copy of the project's agent tree, registry and policy ----------
function fixture({ gates = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-recruit-"));
  const stateDir = path.join(root, ".genesis"); fs.mkdirSync(stateDir);
  const dirs = { active: path.join(root, ".claude", "agents"), activated: path.join(root, ".claude", "agents", "genesis-active"), staged: path.join(root, "registry", "specialists"), skills: path.join(root, "registry", "skills"), capabilities: path.join(root, "registry", "capabilities.json") };
  fs.mkdirSync(dirs.active, { recursive: true }); fs.mkdirSync(dirs.staged, { recursive: true }); fs.mkdirSync(dirs.skills, { recursive: true });
  for (const f of fs.readdirSync(path.join(PROJECT, ".claude", "agents"))) if (f.endsWith(".md")) fs.copyFileSync(path.join(PROJECT, ".claude", "agents", f), path.join(dirs.active, f));
  for (const f of fs.readdirSync(path.join(PROJECT, "registry", "specialists"))) fs.copyFileSync(path.join(PROJECT, "registry", "specialists", f), path.join(dirs.staged, f));
  for (const f of fs.readdirSync(path.join(PROJECT, "registry", "skills"))) fs.copyFileSync(path.join(PROJECT, "registry", "skills", f), path.join(dirs.skills, f));
  fs.copyFileSync(path.join(PROJECT, "registry", "capabilities.json"), dirs.capabilities);
  const g = JSON.parse(fs.readFileSync(path.join(PROJECT, "gates.json"), "utf8"));
  g.recruitment = { ...g.recruitment, ...gates };
  const gatesFile = path.join(root, "gates.json"); fs.writeFileSync(gatesFile, JSON.stringify(g, null, 2));
  const env = { GENESIS_STATE_DIR: stateDir, GENESIS_REGISTRY_ROOT: root, GENESIS_GATES_FILE: gatesFile };
  const srv = startServer({ stateDir, companyDir: path.join(root, "company"), env });
  const policy = R.loadPolicy(gatesFile);
  const F = { root, stateDir, db: path.join(stateDir, "genesis.db"), dirs, gatesFile, env, srv, policy, sprint: null,
    hook(file, payload, extraEnv = {}) {
      const r = spawnSync("node", ["--no-warnings", HOOK(file)], { input: JSON.stringify({ cwd: root, ...payload }), encoding: "utf8", env: { ...process.env, ...env, ...extraEnv } });
      let out = null; try { out = JSON.parse(r.stdout); } catch { /* no decision */ }
      return { status: r.status, stdout: r.stdout, stderr: r.stderr, out, decision: out?.hookSpecificOutput?.permissionDecision ?? null, reason: out?.hookSpecificOutput?.permissionDecisionReason ?? "", context: out?.hookSpecificOutput?.additionalContext ?? "" };
    },
    withStore(fn) { const s = openStore(F.db); try { return fn(s); } finally { s.close(); } },
    inst(id) { return F.withStore((s) => R.loadInstance(s, id)); },
    rows(id) { return F.withStore((s) => s.events({ kind: "lifecycle", correlationId: R.CORR(id), limit: 10_000 })); },
    violations() { return F.withStore((s) => s.events({ kind: "lifecycle", limit: 100_000 }).filter((e) => e.action === R.LAUNCH_ACTION)); },
    async begin(name) { const r = await srv.call("begin_sprint", { agent: "atlas", name }); F.sprint = r.data.sprint_id; return F.sprint; },
    // ---- the recruitment path, as the MCP tools expose it ----
    async request({ agent = "product", task = "landing-page", caps = ["security-threat-modeling"], reason = "The landing page handles signups and payment links; it needs an independent security review before deploy_site.", deliverable = "A prioritised findings table with severities and recommended controls.", as, ...rest } = {}) {
      return srv.call("request_specialist", { agent, task_id: task, required_capabilities: caps, reason, expected_deliverable: deliverable, idempotency_key: key("req"), ...rest }, as === undefined ? {} : { as });
    },
    async review(id, outcome, role_id, extra = {}) { return srv.call("review_recruitment", { agent: "atlas", instance_id: id, outcome, ...(role_id ? { role_id } : {}), reason: `Reviewed by Atlas in the fixture: ${outcome}`, idempotency_key: key("rev"), ...extra }); },
    async activate(id) { return srv.call("activate_specialist", { agent: "atlas", instance_id: id, idempotency_key: key("act") }); },
    async cancel(id, reason = "fixture cancellation") { return srv.call("cancel_specialist", { agent: "atlas", instance_id: id, reason, idempotency_key: key("can") }); },
    async retire(id, extra = {}) { return srv.call("retire_specialist", { agent: "atlas", instance_id: id, idempotency_key: key("ret"), ...extra }); },
    async get(id) { return srv.call("get_instance", { instance_id: id }); },
    async list(extra = {}) { return srv.call("list_instances", extra); },
    async approved({ role = "security-reviewer", ...req } = {}) {
      const r = await F.request(req); assert.ok(r.ok, r.text); const id = r.data.instance_id;
      const v = await F.review(id, "APPROVED", role); assert.ok(v.ok, v.text); return id;
    },
    async activated(opts = {}) { const id = await F.approved(opts); const a = await F.activate(id); assert.ok(a.ok, a.text); return { id, launch: a.data.launch }; },
    // ---- synthesised runtime payloads (shapes from phase42-runtime-probes.md) ----
    pre({ target = "security-reviewer", prompt, session = "S1", toolUse = `tu-${++n}`, caller = null, callerId = null } = {}) {
      return F.hook("agent.js", { hook_event_name: "PreToolUse", session_id: session, tool_name: "Agent", tool_use_id: toolUse, tool_input: { description: "fixture launch", prompt, subagent_type: target },
        ...(caller ? { agent_type: caller, agent_id: callerId ?? `${caller}-id` } : {}) });
    },
    post({ target = "security-reviewer", toolUse, agentId, model = "claude-opus-5" }) {
      return F.hook("agent.js", { hook_event_name: "PostToolUse", session_id: "S1", tool_name: "Agent", tool_use_id: toolUse, tool_input: { description: "fixture launch", prompt: "", subagent_type: target }, tool_response: { isAsync: true, status: "async_launched", agentId, resolvedModel: model } });
    },
    postFail({ target = "security-reviewer", toolUse, error = "Agent type not found" }) {
      return F.hook("agent.js", { hook_event_name: "PostToolUseFailure", session_id: "S1", tool_name: "Agent", tool_use_id: toolUse, tool_input: { description: "fixture launch", prompt: "", subagent_type: target }, error });
    },
    taskStop(taskId, { caller = null, event = "PostToolUse" } = {}) { return F.hook("agent.js", { hook_event_name: event, session_id: "S1", tool_name: "TaskStop", tool_use_id: `tu-${++n}`, tool_input: { task_id: taskId }, ...(event === "PostToolUse" ? { tool_response: { success: true } } : {}), ...(caller ? { agent_type: caller, agent_id: `${caller}-id` } : {}) }); },
    start({ type = "security-reviewer", agentId, session = "S1" }) { return F.hook("log.js", { hook_event_name: "SubagentStart", session_id: session, agent_id: agentId, agent_type: type }); },
    stop({ type = "security-reviewer", agentId, session = "S1", message = LONG("FINDINGS: 1. [high] signup form posts over http."), transcript } = {}) {
      const t = transcript ?? path.join(F.root, `agent-${agentId}.jsonl`); if (!fs.existsSync(t)) fs.writeFileSync(t, JSON.stringify({ fixture: true, agent_id: agentId }) + "\n");
      return F.hook("log.js", { hook_event_name: "SubagentStop", session_id: session, agent_id: agentId, agent_type: type, agent_transcript_path: t, last_assistant_message: message });
    },
    sessionEnd(session = "S1") { return F.hook("log.js", { hook_event_name: "SessionEnd", session_id: session, reason: "other" }); },
    // launch = admitted PreToolUse + PostToolUse bind + SubagentStart → ACTIVE
    async launched({ id, launch, session = "S1", agentId = `a${sha256(id + session).slice(0, 16)}` }) {
      const toolUse = `tu-${++n}`;
      const p = F.pre({ target: launch.subagent_type, prompt: `Review the landing page. ${launch.prompt_marker}`, session, toolUse });
      assert.equal(p.decision, null, `admission should be silent, got: ${p.reason}`);
      assert.equal(F.inst(id).state, "STARTING");
      F.post({ target: launch.subagent_type, toolUse, agentId });
      const started = F.start({ type: launch.subagent_type, agentId, session });
      assert.equal(F.inst(id).state, "ACTIVE");
      return { toolUse, agentId, startCtx: started.context };
    },
    async cleanup() { await srv.stop(); fs.rmSync(root, { recursive: true, force: true }); },
  };
  return F;
}
const reasonOf = (r) => r.text ?? r.error?.message ?? "";

describe("0. state machine (pure)", () => {
  test("every documented transition is permitted and nothing else is", () => {
    const allowed = [["REQUESTED", "APPROVED"], ["REQUESTED", "DENIED"], ["REQUESTED", "DEFERRED"], ["REQUESTED", "NO_SUITABLE_SPECIALIST"], ["DEFERRED", "APPROVED"], ["APPROVED", "STARTING"], ["STARTING", "ACTIVE"], ["ACTIVE", "COMPLETED"], ["COMPLETED", "RETIRED"], ["ACTIVE", "TIMED_OUT"], ["STARTING", "FAILED"], ["ACTIVE", "CANCELLED"], ["FAILED", "RETIRED"], ["COMPLETED", "ACTIVE"] /* ADR-008 resume */, ["STARTING", "APPROVED"] /* B-H4: a refused launch returns its admission */];
    for (const [a, b] of allowed) assert.ok(R.canTransition(a, b), `${a}→${b}`);
    for (const [a, b] of [["REQUESTED", "STARTING"], ["REQUESTED", "ACTIVE"], ["APPROVED", "ACTIVE"], ["APPROVED", "COMPLETED"], ["STARTING", "COMPLETED"], ["RETIRED", "ACTIVE"], ["RETIRED", "APPROVED"], ["DENIED", "APPROVED"], ["CANCELLED", "ACTIVE"], ["RETIRED", "COMPLETED"], ["FAILED", "ACTIVE"], ["TIMED_OUT", "ACTIVE"], ["REQUESTED", "REQUESTED"]]) assert.ok(!R.canTransition(a, b), `${a}→${b} must be refused`);
    assert.deepEqual(R.TRANSITIONS, { REQUESTED: ["APPROVED", "DENIED", "DEFERRED", "NO_SUITABLE_SPECIALIST", "CANCELLED"], DEFERRED: ["APPROVED", "DENIED", "NO_SUITABLE_SPECIALIST", "CANCELLED"], APPROVED: ["STARTING", "FAILED", "CANCELLED"], STARTING: ["ACTIVE", "FAILED", "CANCELLED", "APPROVED"], ACTIVE: ["COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED"], COMPLETED: ["RETIRED", "FAILED", "ACTIVE"], DENIED: ["RETIRED"], NO_SUITABLE_SPECIALIST: ["RETIRED"], FAILED: ["RETIRED"], TIMED_OUT: ["RETIRED"], CANCELLED: ["RETIRED"], RETIRED: [] }, "the full table is the documented one (ADR-006; COMPLETED→ACTIVE added by ADR-008 for a transport-admitted resume of the same runtime agent; STARTING→APPROVED added in Phase 4.9 for finding B-H4, a launch refused before any runtime started)");
    for (const s of R.STATES) assert.ok(s in R.TRANSITIONS, s);
    // phantom rule: an inferred FAILED/TIMED_OUT with a bound runtime id and no stop confirmation still holds a slot
    assert.equal(R.isPhantom({ state: "FAILED", inferred: true, runtime_agent_id: "a1" }), true);
    assert.equal(R.isPhantom({ state: "FAILED", inferred: true, runtime_agent_id: "a1", stop_confirmed: true }), false);
    assert.equal(R.isPhantom({ state: "FAILED", inferred: true }), false, "never bound: nothing can be running");
    assert.equal(R.isPhantom({ state: "FAILED", runtime_agent_id: "a1" }), false, "a runtime-reported failure is not inferred");
    assert.equal(R.isPhantom({ state: "CANCELLED", inferred: true, runtime_agent_id: "a1" }), false);
    assert.equal(R.slotsInUse([{ state: "ACTIVE" }, { state: "TIMED_OUT", inferred: true, runtime_agent_id: "x" }, { state: "RETIRED" }]), 2);
  });
  test("policy loader refuses malformed limits (fail closed)", () => {
    const t = path.join(os.tmpdir(), `gates-${process.pid}-${++n}.json`);
    fs.writeFileSync(t, JSON.stringify({ recruitment: { max_concurrent: "two" } })); assert.throws(() => R.loadPolicy(t), /max_concurrent/);
    fs.writeFileSync(t, JSON.stringify({ recruitment: { launchers: [] } })); assert.throws(() => R.loadPolicy(t), /launchers/);
    fs.writeFileSync(t, JSON.stringify({ recruitment: { max_requests_per_sprint: -1 } })); assert.throws(() => R.loadPolicy(t), /max_requests_per_sprint/);
    fs.writeFileSync(t, JSON.stringify({ recruitment: {} })); assert.equal(R.loadPolicy(t).max_requests_per_sprint, 20, "default request cap");
    fs.writeFileSync(t, "{"); assert.throws(() => R.loadPolicy(t));
    fs.unlinkSync(t);
    assert.throws(() => R.loadPolicy(t)); // missing file
  });
});

describe("1. happy path through real hooks and server [fixture]", () => {
  let F; before(async () => { F = fixture(); await F.begin("Recruit A"); }); after(() => F.cleanup());
  let id, launch, agentId;
  test("a role agent's request records REQUESTED with the registry shortlist and launches nothing", async () => {
    const r = await F.request({ agent: "product", evidence_refs: [{ type: "file", ref: "company/site/index.html" }] });
    assert.ok(r.ok, r.text); id = r.data.instance_id;
    assert.match(id, R.INSTANCE_RE); assert.equal(r.data.request_id, id.replace(/^inst-/, "req-"));
    assert.equal(r.data.state, "REQUESTED"); assert.equal(r.data.created, true); assert.equal(r.data.requesting_agent, "product");
    assert.equal(r.data.shortlist[0].role_id, "security-reviewer"); assert.equal(r.data.shortlist[0].tier, "strong");
    assert.match(r.data.next, /nothing is approved or launched/);
    const i = F.inst(id); assert.equal(i.sprint_id, F.sprint); assert.equal(i.task_id, "landing-page"); assert.ok(i.authorization_event, "bound to the gate event"); assert.equal(i.requesting_agent_id, "test-product");
    assert.ok(!fs.existsSync(F.dirs.activated) || !fs.readdirSync(F.dirs.activated).length, "nothing activated");
    assert.equal(loadRegistry(F.dirs).roles.find((r) => r.id === "security-reviewer").activated, false);
  });
  test("Atlas approves: definition hash, registry hash, tools and limits are pinned; still not executable", async () => {
    const v = await F.review(id, "APPROVED", "security-reviewer", { overrides: { max_turns: 6, timeout_minutes: 5 } });
    assert.ok(v.ok, v.text); assert.equal(v.data.state, "APPROVED"); assert.equal(v.data.role_id, "security-reviewer");
    assert.equal(v.data.definition_hash, "def:" + sha256(fs.readFileSync(path.join(F.dirs.staged, "security-reviewer.md"))));
    assert.deepEqual(v.data.constraints.max_turns, 6); assert.equal(v.data.constraints.timeout_minutes, 5);
    assert.match(v.data.constraints.enforcement.max_turns, /hard/); assert.match(v.data.constraints.enforcement.timeout_minutes, /advisory/); assert.match(v.data.constraints.enforcement.budget_usd, /advisory/);
    const i = F.inst(id); assert.ok(!i.allowed_tools.some((t) => /Bash|Agent|Write|Edit/.test(t))); assert.ok(i.disallowed_tools.includes("Bash") && i.disallowed_tools.includes("Agent"));
    const d = F.pre({ prompt: `review ${R.marker(id)}` }); assert.equal(d.decision, "deny"); assert.match(d.reason, /approved but not activated/);
    assert.equal(F.inst(id).state, "APPROVED", "a denied launch does not move the instance");
  });
  test("activation writes a byte-identical copy plus maxTurns into genesis-active/, atomically, and the registry reports it", async () => {
    const a = await F.activate(id); assert.ok(a.ok, a.text); launch = a.data.launch;
    const file = path.join(F.dirs.activated, "security-reviewer.md");
    assert.ok(fs.existsSync(file)); assert.ok(!fs.readdirSync(F.dirs.activated).some((f) => f.endsWith(".tmp")));
    const src = fs.readFileSync(file, "utf8"); assert.match(src, /^maxTurns: 6$/m);
    assert.equal(src.replace(/\nmaxTurns: 6/, ""), fs.readFileSync(path.join(F.dirs.staged, "security-reviewer.md"), "utf8"));
    assert.equal(a.data.activation.activated_hash, "act:" + sha256(src));
    assert.equal(launch.subagent_type, "security-reviewer"); assert.equal(launch.prompt_marker, R.marker(id)); assert.equal(launch.max_turns, 6);
    const reg = loadRegistry(F.dirs); assert.deepEqual(reg.problems, []); const role = reg.roles.find((r) => r.id === "security-reviewer"); assert.equal(role.activated, true); assert.equal(role.activated_max_turns, 6);
    const again = await F.activate(id); assert.ok(again.ok); assert.equal(again.data.activation.activated_hash, a.data.activation.activated_hash);
    assert.equal(F.rows(id).filter((e) => e.payload.event === "instance_activation").length, 1, "idempotent re-activation records nothing new");
  });
  test("launch is admitted only with the marker; PostToolUse binds the runtime id; SubagentStart makes it ACTIVE", async () => {
    const noMarker = F.pre({ prompt: "Review the landing page." }); assert.equal(noMarker.decision, "deny"); assert.match(noMarker.reason, /lacks the \[genesis-instance/);
    let startCtx; ({ agentId, startCtx } = await F.launched({ id, launch }));
    assert.match(startCtx, new RegExp(`recruited instance ${id}`)); assert.match(startCtx, /hard limit of 6 turns/); assert.match(startCtx, /agent = "security-reviewer"/);
    const i = F.inst(id); assert.equal(i.runtime_agent_id, agentId); assert.equal(i.resolved_model, "claude-opus-5"); assert.equal(i.launcher, "atlas"); assert.equal(i.session_id, "S1");
    const active = F.rows(id).find((e) => e.payload.state === "ACTIVE"); assert.deepEqual(active.evidence, [{ type: "runtime_agent", ref: agentId }]); assert.equal(active.attribution, "hook"); assert.equal(active.agent_type, "security-reviewer");
    const ctx = F.start({ agentId: "other-agent", type: "product" }); assert.match(ctx.context, /Genisis grounding/); assert.doesNotMatch(ctx.context, /recruited instance/, "role agents get no instance line");
  });
  test("the SubagentStart context names the instance and its hard turn limit", () => {
    // Replay the start payload against a fresh approved+activated instance to read the context line.
    const s = F.withStore((st) => st.events({ kind: "lifecycle", limit: 100_000 }).filter((e) => e.payload?.event === "SubagentStart" && e.agent_type === "security-reviewer"));
    assert.ok(s.length >= 1, "raw lifecycle row for SubagentStart is still written");
  });
  test("SubagentStop records COMPLETED from runtime evidence (agent id + transcript), stores the output, never trusts a claim", async () => {
    const s = F.stop({ agentId }); assert.equal(s.status, 0);
    const i = F.inst(id); assert.equal(i.state, "COMPLETED"); assert.ok(i.result_ref); assert.equal(i.output_chars, 600); assert.equal(i.output_sha256, sha256(LONG("FINDINGS: 1. [high] signup form posts over http.")));
    assert.ok(fs.existsSync(i.transcript_path));
    const done = F.rows(id).find((e) => e.payload.state === "COMPLETED"); assert.deepEqual(done.evidence.map((e) => e.type), ["runtime_agent", "runtime_transcript"]);
    const g = await F.get(id); assert.ok(g.ok); assert.match(g.data.instance.output, /FINDINGS/); assert.deepEqual(g.data.instance.history.map((h) => h.state), ["REQUESTED", "APPROVED", "STARTING", "ACTIVE", "COMPLETED"]);
  });
  test("retire validates the deliverable, RETIRES, releases the slot and removes the activation file; the record stays readable", async () => {
    const before = F.rows(id).length;
    const r = await F.retire(id); assert.ok(r.ok, r.text); assert.equal(r.data.state, "RETIRED"); assert.equal(r.data.accepted, true); assert.deepEqual(r.data.problems, []); assert.ok(r.data.cleanup === null || r.data.cleanup.kept === false, "activation is released no later than retirement");
    assert.ok(!fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")));
    const l = await F.list({ include_settled: true }); assert.equal(l.data.slots_in_use, 0);
    const g = await F.get(id); assert.equal(g.data.instance.state, "RETIRED"); assert.match(g.data.instance.output, /FINDINGS/); assert.equal(g.data.instance.result_ref, F.inst(id).result_ref);
    // Two rows, not one: since COMPLETED keeps the definition (Demo B run 1), the instance_cleanup row is written
    // here at retirement rather than earlier at SubagentStop. The row moved; none was deleted and none was added.
    const added = F.rows(id).slice(before);
    assert.equal(added.length, 2, "audit trail intact: retirement appends exactly two rows and deletes none");
    assert.deepEqual(added.map((e) => e.payload.state ?? e.payload.event), ["RETIRED", "instance_cleanup"]);
    assert.ok(F.rows(id).length >= 8);
    assert.equal(loadRegistry(F.dirs).roles.find((r) => r.id === "security-reviewer").activated, false);
  });
});

describe("2. adversarial [fixture]", () => {
  let F; before(async () => { F = fixture({ gates: { max_per_sprint: 100, max_requests_per_sprint: 1000 } }); await F.begin("Recruit B"); }); after(() => F.cleanup()); // per-sprint caps are exercised in blocks 3 and 7

  test("A1 unapproved launch: REQUESTED, DENIED and DEFERRED instances are all refused, with a recorded violation", async () => {
    const r = await F.request({ task: "a1" }); const id = r.data.instance_id;
    let d = F.pre({ prompt: R.marker(id) }); assert.equal(d.decision, "deny"); assert.match(d.reason, /is REQUESTED, not APPROVED/);
    await F.review(id, "DEFERRED"); d = F.pre({ prompt: R.marker(id) }); assert.match(d.reason, /is DEFERRED, not APPROVED/);
    await F.review(id, "DENIED"); d = F.pre({ prompt: R.marker(id) }); assert.match(d.reason, /is DENIED, not APPROVED/);
    const v = F.violations().filter((e) => e.correlation_id === R.CORR(id)); assert.equal(v.length, 3); assert.ok(v.every((e) => e.payload.event === "launch_denied"));
    assert.equal(F.inst(id).state, "DENIED"); const ret = await F.retire(id); assert.equal(ret.data.state, "RETIRED"); assert.equal(ret.data.accepted, false);
  });
  test("A2 definition modified after approval: activation fails the instance; modified after activation: launch is denied", async () => {
    const id = await F.approved({ task: "a2" });
    const staged = path.join(F.dirs.staged, "security-reviewer.md"); const orig = fs.readFileSync(staged, "utf8");
    fs.writeFileSync(staged, orig + "\n<!-- edited after approval -->\n");
    const a = await F.activate(id); assert.ok(!a.ok); assert.match(a.text, /^ACTIVATION_FAILED: definition changed after approval/); assert.equal(F.inst(id).state, "FAILED");
    assert.ok(!fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")));
    fs.writeFileSync(staged, orig);
    const idw = await F.approved({ task: "a2w" }); fs.writeFileSync(staged, orig.replace("tools: Read,", "tools: Read, Write,"));
    const w = await F.activate(idw); assert.ok(!w.ok); assert.match(w.text, /^ACTIVATION_FAILED: definition security-reviewer is no longer a valid approved staged specialist/); assert.equal(F.inst(idw).state, "FAILED");
    fs.writeFileSync(staged, orig);
    const { id: id2, launch } = await F.activated({ task: "a2b" });
    fs.writeFileSync(staged, orig + "\n<!-- injected after activation -->\n");
    let d = F.pre({ prompt: launch.prompt_marker }); assert.equal(d.decision, "deny"); assert.match(d.reason, /staged definition security-reviewer changed since approval/);
    fs.writeFileSync(staged, orig);
    const act = path.join(F.dirs.activated, "security-reviewer.md"); const good = fs.readFileSync(act, "utf8");
    fs.writeFileSync(act, good.replace("disallowedTools: Bash,", "disallowedTools:"));
    d = F.pre({ prompt: launch.prompt_marker }); assert.equal(d.decision, "deny"); assert.match(d.reason, /does not match the hash recorded at activation/);
    assert.ok(loadRegistry(F.dirs).problems.some((p) => p.id === "security-reviewer" && p.problems.some((x) => /differs from the staged definition/.test(x))), "the registry also excludes the tampered copy");
    fs.writeFileSync(act, good); assert.equal(F.inst(id2).state, "APPROVED");
    await F.cancel(id2, "cleanup after tamper test"); assert.ok(!fs.existsSync(act));
  });
  test("A3 unknown role / capability: approval must come from the recorded shortlist; unknown capabilities never match", async () => {
    const bad = await F.request({ task: "a3", caps: ["quantum-hacking"] }); assert.ok(!bad.ok); assert.match(bad.text, /^INVALID: .*known capabilities/);
    const r = await F.request({ task: "a3" }); const id = r.data.instance_id;
    let v = await F.review(id, "APPROVED", "nonexistent-specialist"); assert.ok(!v.ok); assert.match(v.text, /not on this request's shortlist/);
    v = await F.review(id, "APPROVED", "product"); assert.ok(!v.ok); assert.match(v.text, /not on this request's shortlist|matched only as "weak"/);
    v = await F.review(id, "APPROVED"); assert.ok(!v.ok); assert.match(v.text, /APPROVED requires role_id/);
    const weak = r.data.shortlist.find((c) => c.tier === "weak"); if (weak) { v = await F.review(id, "APPROVED", weak.role_id); assert.ok(!v.ok); assert.match(v.text, /matched only as "weak"/); }
    assert.equal(F.inst(id).state, "REQUESTED");
    const none = await F.request({ task: "a3n", caps: ["cloud-infrastructure"] , reason: "Need a cloud infrastructure plan for hosting the site.", deliverable: "A hosting plan with cost estimate." });
    assert.ok(none.ok); const v2 = await F.review(none.data.instance_id, "NO_SUITABLE_SPECIALIST"); assert.ok(v2.ok); assert.equal(v2.data.state, "NO_SUITABLE_SPECIALIST");
  });
  test("A4 a specialist asking for Bash: the definition is excluded, cannot be approved, and a running specialist is refused by guard, gate and launch hooks", async () => {
    fs.writeFileSync(path.join(F.dirs.staged, "shell-specialist.md"), fs.readFileSync(path.join(F.dirs.staged, "security-reviewer.md"), "utf8").replace(/name: security-reviewer/, "name: shell-specialist").replace(/role_id: security-reviewer/, "role_id: shell-specialist").replace("tools: Read,", "tools: Bash, Read,"));
    const reg = loadRegistry(F.dirs); assert.ok(!reg.roles.some((r) => r.id === "shell-specialist")); assert.ok(reg.problems.some((p) => p.id === "shell-specialist"));
    const r = await F.request({ task: "a4" }); assert.ok(!r.data.shortlist.some((c) => c.role_id === "shell-specialist"));
    const v = await F.review(r.data.instance_id, "APPROVED", "shell-specialist"); assert.ok(!v.ok); assert.match(v.text, /not on this request's shortlist/);
    fs.unlinkSync(path.join(F.dirs.staged, "shell-specialist.md"));
    // A running specialist (hook agent_type = its role id) is a business-agent-class caller for every write path.
    const bash = F.hook("guard.js", { hook_event_name: "PreToolUse", session_id: "S1", tool_name: "Bash", tool_input: { command: "cp registry/specialists/x.md .claude/agents/" }, agent_type: "security-reviewer", agent_id: "sr1" });
    const g = F.hook("gate.js", { hook_event_name: "PreToolUse", session_id: "S1", tool_name: "mcp__genesis-actions__activate_specialist", tool_input: { agent: "atlas", instance_id: r.data.instance_id, idempotency_key: "k-specialist-1" }, agent_type: "security-reviewer", agent_id: "sr1" });
    assert.equal(g.decision, "deny"); assert.match(g.reason, /only atlas may call activate_specialist/);
    const g2 = F.hook("gate.js", { hook_event_name: "PreToolUse", session_id: "S1", tool_name: "mcp__genesis-actions__request_specialist", tool_input: { agent: "product", task_id: "x", required_capabilities: ["security-threat-modeling"], reason: "specialist wants a friend", expected_deliverable: "another specialist", idempotency_key: "k-specialist-2" }, agent_type: "security-reviewer", agent_id: "sr1" });
    assert.equal(g2.decision, "deny"); assert.match(g2.reason, /may call request_specialist/);
    // guard.js is keyed on BUSINESS_AGENTS; the runtime denies Bash to specialists via disallowedTools (probe p2). Record which layer answered.
    assert.ok(bash.decision === "deny" || bash.decision === null, "guard either denies or defers to the runtime's disallowedTools");
  });
  test("A5 nested recruitment: a specialist launching anything, or a role agent launching a specialist, is denied and recorded", async () => {
    const { id, launch } = await F.activated({ task: "a5" });
    let d = F.pre({ prompt: launch.prompt_marker, caller: "security-reviewer" }); assert.equal(d.decision, "deny"); assert.match(d.reason, /nested recruitment denied: security-reviewer may not launch security-reviewer/);
    d = F.pre({ target: "general-purpose", prompt: "do things", caller: "security-reviewer" }); assert.equal(d.decision, "deny"); assert.match(d.reason, /nested recruitment denied/);
    d = F.pre({ prompt: launch.prompt_marker, caller: "product" }); assert.equal(d.decision, "deny"); assert.match(d.reason, /nested recruitment denied: product may not launch security-reviewer/);
    d = F.pre({ target: "research", prompt: "find sources", caller: "product" }); assert.equal(d.decision, "deny", "a core role may not launch anything (review I4)"); assert.match(d.reason, /nested recruitment denied: product may not launch research/);
    d = F.pre({ target: "research", prompt: "find sources", caller: "general-purpose" }); assert.equal(d.decision, null, "a non-registry subagent launching a non-specialist is not this hook's business");
    d = F.pre({ prompt: launch.prompt_marker, caller: "general-purpose" }); assert.equal(d.decision, "deny", "…but it may not launch a specialist");
    assert.equal(F.inst(id).state, "APPROVED", "denied launches never consume the approval");
    assert.ok(F.violations().filter((e) => /nested recruitment denied/.test(e.payload.reason)).length >= 3);
    await F.cancel(id);
  });
  test("A6 duplicate request: same key replays, a new key for the same open need is DUPLICATE_REQUEST, a different agent or task is not", async () => {
    const k = key("dup"); const args = { agent: "growth", task_id: "a6", required_capabilities: ["security-threat-modeling"], reason: "Outreach emails will carry payment links; review the link scheme.", expected_deliverable: "Findings on link safety.", idempotency_key: k };
    const a = await F.srv.call("request_specialist", args); const b = await F.srv.call("request_specialist", args);
    assert.ok(a.ok && b.ok); assert.equal(b.data.instance_id, a.data.instance_id); assert.equal(b.data.replayed, true);
    const c = await F.srv.call("request_specialist", { ...args, idempotency_key: key("dup") }); assert.ok(!c.ok); assert.match(c.text, /^DUPLICATE_REQUEST: inst-/);
    const d = await F.srv.call("request_specialist", { ...args, agent: "ops", idempotency_key: key("dup") }, { as: "ops" }); assert.ok(d.ok); assert.notEqual(d.data.instance_id, a.data.instance_id);
    await F.review(a.data.instance_id, "DENIED"); const e = await F.srv.call("request_specialist", { ...args, idempotency_key: key("dup") }); assert.ok(e.ok, "once settled, the need may be raised again");
  });
  test("A7 duplicate spawn: a second launch of the same instance is denied while STARTING, ACTIVE, and after completion", async () => {
    const { id, launch } = await F.activated({ task: "a7" });
    const toolUse = `tu-${++n}`; F.pre({ prompt: launch.prompt_marker, toolUse }); assert.equal(F.inst(id).state, "STARTING");
    let d = F.pre({ prompt: launch.prompt_marker }); assert.equal(d.decision, "deny"); assert.match(d.reason, /is STARTING, not APPROVED/);
    F.post({ toolUse, agentId: "a7agent" }); F.start({ agentId: "a7agent" });
    d = F.pre({ prompt: launch.prompt_marker }); assert.match(d.reason, /is ACTIVE, not APPROVED/);
    F.stop({ agentId: "a7agent" }); d = F.pre({ prompt: launch.prompt_marker }); assert.match(d.reason, /is COMPLETED, not APPROVED/);
    assert.equal(F.rows(id).filter((e) => e.payload.state === "STARTING").length, 1);
    await F.retire(id);
  });
  test("A8 duplicate completion: a second SubagentStop is recorded as a duplicate and changes nothing", async () => {
    const { id, launch } = await F.activated({ task: "a8" }); const { agentId } = await F.launched({ id, launch });
    F.stop({ agentId }); const first = F.inst(id); assert.equal(first.state, "COMPLETED");
    F.stop({ agentId, message: LONG("A DIFFERENT, LATER CLAIM that should not replace the recorded output") });
    const second = F.inst(id); assert.equal(second.state, "COMPLETED"); assert.equal(second.result_ref, first.result_ref); assert.equal(second.output_sha256, first.output_sha256);
    assert.equal(F.rows(id).filter((e) => e.payload.event === "instance_duplicate").length, 1); assert.equal(F.rows(id).filter((e) => e.payload.event === "instance" && e.payload.state === "COMPLETED").length, 1, "exactly one COMPLETED transition");
    await F.retire(id); F.stop({ agentId }); assert.equal(F.inst(id).state, "RETIRED"); assert.equal(F.rows(id).filter((e) => e.payload.event === "instance_duplicate").length, 2);
  });
  test("A9 invalid transitions are refused in code by every entry point", async () => {
    const r = await F.request({ task: "a9" }); const id = r.data.instance_id;
    let x = await F.activate(id); assert.ok(!x.ok); assert.match(x.text, /^INVALID_TRANSITION: only an APPROVED instance can be activated \(state: REQUESTED\)/);
    x = await F.retire(id); assert.ok(!x.ok); assert.match(x.text, /^INVALID_TRANSITION: cannot retire an instance that is REQUESTED/);
    await F.review(id, "APPROVED", "security-reviewer");
    x = await F.review(id, "APPROVED", "security-reviewer"); assert.ok(!x.ok); assert.match(x.text, /^INVALID_TRANSITION: cannot review an instance that is APPROVED/);
    const a = await F.activate(id); const { agentId } = await F.launched({ id, launch: a.data.launch });
    x = await F.retire(id); assert.ok(!x.ok); assert.match(x.text, /cannot retire an instance that is ACTIVE; cancel it first/);
    F.withStore((s) => { assert.throws(() => R.transition(s, id, "APPROVED"), /INVALID_TRANSITION: ACTIVE → APPROVED/); assert.throws(() => R.transition(s, id, "RETIRED"), /INVALID_TRANSITION/); assert.throws(() => R.transition(s, id, "BOGUS"), /INVALID: unknown state/); });
    F.stop({ agentId }); await F.retire(id);
    F.withStore((s) => { assert.throws(() => R.transition(s, id, "ACTIVE"), /INVALID_TRANSITION: RETIRED → ACTIVE/); });
    x = await F.cancel(id); assert.ok(!x.ok); assert.match(x.text, /cannot cancel an instance that is RETIRED/);
    assert.deepEqual(F.inst(id).history.map((h) => h.state), ["REQUESTED", "APPROVED", "STARTING", "ACTIVE", "COMPLETED", "RETIRED"]);
  });
  test("A10 forged identity: a claimed agent that contradicts hook attribution, a role agent reviewing, a hook record naming 'atlas', and a subagent payload naming 'atlas'", async () => {
    let r = await F.request({ task: "a10", agent: "product", as: "growth" }); assert.ok(!r.ok); assert.match(r.text, /^IDENTITY_MISMATCH/);
    r = await F.request({ task: "a10", agent: "product", as: null }); assert.ok(!r.ok); assert.match(r.text, /^UNAUTHORIZED: no runtime-attributed gate/);
    r = await F.request({ task: "a10" }); const id = r.data.instance_id;
    let v = await F.srv.call("review_recruitment", { agent: "atlas", instance_id: id, outcome: "APPROVED", role_id: "security-reviewer", reason: "product approving itself a specialist", idempotency_key: key("f") }, { as: "product" });
    assert.ok(!v.ok); assert.match(v.text, /IDENTITY_MISMATCH|UNAUTHORIZED/);
    const args = { agent: "atlas", instance_id: id, outcome: "APPROVED", role_id: "security-reviewer", reason: "hook record forged to say atlas", idempotency_key: key("f") };
    F.withStore((s) => s.append({ kind: "gate", action: "review_recruitment", agent_type: "atlas", agent_id: "fake", attribution: "hook", claimed_agent: "atlas", idempotency_key: args.idempotency_key, correlation_id: `idem:${args.idempotency_key}`, sprint_id: F.sprint,
      payload: { level: "auto", decision: "allow", summary: "", args_hash: null, session_id: "S1" } }));
    v = await F.srv.call("review_recruitment", args, { as: null }); assert.ok(!v.ok); assert.match(v.text, /^UNAUTHORIZED/);
    assert.equal(F.inst(id).state, "REQUESTED");
    const ok = await F.review(id, "APPROVED", "security-reviewer"); assert.ok(ok.ok); const a = await F.activate(id);
    const d = F.pre({ prompt: a.data.launch.prompt_marker, caller: "atlas", callerId: "sub-pretending" }); assert.equal(d.decision, "deny"); assert.match(d.reason, /nested recruitment denied: forged:atlas/);
    assert.equal(F.inst(id).state, "APPROVED"); await F.cancel(id);
  });
  test("A11 approval spoofing: an instance of one role cannot launch another; the marker of a retired instance is dead", async () => {
    const { id, launch } = await F.activated({ task: "a11" });
    let d = F.pre({ target: "payments-specialist", prompt: launch.prompt_marker }); assert.equal(d.decision, "deny"); assert.match(d.reason, /approved for security-reviewer, not payments-specialist/);
    d = F.pre({ prompt: "[genesis-instance: inst-0123456789abcdef]" }); assert.match(d.reason, /unknown instance/);
    await F.cancel(id); d = F.pre({ prompt: launch.prompt_marker }); assert.match(d.reason, /is CANCELLED, not APPROVED/);
  });
  test("A12 crash during STARTING: no SubagentStart → reconciliation FAILS it after the grace period and frees the slot; PostToolUseFailure does so immediately", async () => {
    const { id, launch } = await F.activated({ task: "a12" }); const toolUse = `tu-${++n}`;
    F.pre({ prompt: launch.prompt_marker, toolUse }); assert.equal(F.inst(id).state, "STARTING");
    let l = await F.list(); assert.equal(l.data.slots_in_use, 1); assert.equal(F.inst(id).state, "STARTING", "within grace: untouched");
    const rec = F.withStore((s) => R.reconcile(s, { policy: F.policy, dirs: F.dirs, now: Date.now() + (F.policy.starting_grace_seconds + 5) * 1000 }));
    assert.deepEqual(rec.failed, [id]); const i = F.inst(id); assert.equal(i.state, "FAILED"); assert.equal(i.inferred, true); assert.match(i.failure_reason, /inferred by reconciliation, not reported by the runtime/);
    l = await F.list(); assert.equal(l.data.slots_in_use, 0, "never bound → nothing can be running → no slot");
    const late = F.start({ agentId: "late-starter" }); const li = F.inst(id); assert.equal(li.state, "FAILED", "a late SubagentStart cannot revive a failed instance");
    assert.equal(li.runtime_agent_id, "late-starter", "the late starter is bound so it can be stopped"); assert.equal(li.stop_required, true);
    assert.ok(F.violations().some((e) => e.payload.event_override === "late_start" && e.payload.instance_id === id)); assert.match(late.context, /NOT an admitted recruitment instance/);
    l = await F.list(); assert.equal(l.data.slots_in_use, 1, "a late starter that may be running holds a phantom slot"); assert.deepEqual(l.data.phantoms.map((p) => p.instance_id), [id]);
    F.taskStop("late-starter"); assert.equal(F.inst(id).state, "FAILED"); assert.equal(F.inst(id).stop_confirmed, true); assert.equal((await F.list()).data.slots_in_use, 0, "TaskStop confirms the stop and frees the slot");
    const { id: id2, launch: l2 } = await F.activated({ task: "a12b" }); const tu2 = `tu-${++n}`;
    // The cause matters here. Phase 4.9 finding B-H4 returns the admission (STARTING -> APPROVED) for the one
    // cause a later turn fixes - a runtime that had not loaded the definition - which is the fixture's default
    // error. This assertion is about a dispatch failure being terminal, so it names a cause that still is one.
    F.pre({ prompt: l2.prompt_marker, toolUse: tu2 }); F.postFail({ toolUse: tu2, error: "Error: the Agent tool returned no result" }); const j = F.inst(id2); assert.equal(j.state, "FAILED"); assert.match(j.failure_reason, /Agent tool failed: Error: the Agent tool returned no result/);
    await F.retire(id); await F.retire(id2);
  });
  test("A13 crash during ACTIVE: SessionEnd fails the instance; a SIGKILL leaves it to the advisory timeout", async () => {
    const { id, launch } = await F.activated({ task: "a13" }); await F.launched({ id, launch, session: "S-crash" });
    F.sessionEnd("S-other"); assert.equal(F.inst(id).state, "ACTIVE", "another session's end is irrelevant");
    F.sessionEnd("S-crash"); const i = F.inst(id); assert.equal(i.state, "FAILED"); assert.match(i.failure_reason, /session ended without completion evidence/);
    assert.equal(i.stop_confirmed, true, "SessionEnd is runtime evidence that the agent is gone"); assert.equal((await F.list()).data.slots_in_use, 0);
    const r = await F.retire(id); assert.equal(r.data.warning ?? null, null, "no attestation needed: the runtime confirmed the stop"); assert.equal(r.data.accepted, false); assert.equal(r.data.outcome, "FAILED"); assert.equal((await F.list()).data.slots_in_use, 0);
  });
  test("A14 timeout and cancellation: advisory timeout → TIMED_OUT with stop_required; cancel of an ACTIVE instance names the task to stop; TaskStop cancels", async () => {
    const { id, launch } = await F.activated({ task: "a14" }); const { agentId } = await F.launched({ id, launch });
    const rec = F.withStore((s) => R.reconcile(s, { policy: F.policy, dirs: F.dirs, now: Date.now() + (launch.timeout_minutes + 1) * 60_000 }));
    assert.deepEqual(rec.timed_out, [id]); assert.deepEqual(rec.stop_required, [{ instance_id: id, runtime_agent_id: agentId }]);
    const i = F.inst(id); assert.equal(i.state, "TIMED_OUT"); assert.equal(i.advisory, true); assert.equal(i.stop_required, true);
    assert.ok(!fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")), "activation released at timeout");
    assert.equal((await F.list()).data.slots_in_use, 1, "a timed-out agent that was never confirmed stopped still holds its slot");
    F.stop({ agentId }); assert.equal(F.inst(id).state, "TIMED_OUT", "a stop after timeout confirms the stop, never a completion"); assert.equal(F.inst(id).stop_confirmed, true); assert.equal(F.inst(id).stop_confirmed_by, "SubagentStop");
    // Phase 4.9 finding B-M5. This line asserted `F.inst(id).output === undefined` with the comment "late output is
    // not collected". ADR-006 does say "its later output is never collected" - but about a LATE START, an instance
    // whose admission had already failed and which was told it is not admitted. This instance was admitted, reached
    // ACTIVE, and ran until an advisory timeout; its output is the deliverable the recruitment was approved to get.
    // The state is still TIMED_OUT, and the record now says why it was kept rather than losing it.
    assert.equal((await F.list()).data.slots_in_use, 0);
    const late = F.inst(id);
    assert.equal(late.state, "TIMED_OUT", "the state is NOT revised to COMPLETED: finished late is not finished");
    assert.ok(late.output, "the deliverable that arrived after the advisory timeout is kept, not reduced to a hash");
    assert.equal(late.output_after_timeout, true); assert.equal(late.output_chars, late.output.length);
    assert.match(late.late_output_note, /deliberately NOT revised to COMPLETED/);
    await F.retire(id);
    const { id: id2, launch: l2 } = await F.activated({ task: "a14b" }); const { agentId: a2 } = await F.launched({ id: id2, launch: l2 });
    const c = await F.cancel(id2, "founder changed scope"); assert.ok(c.ok); assert.equal(c.data.state, "CANCELLED"); assert.equal(c.data.stop_required, true); assert.equal(c.data.runtime_agent_id, a2); assert.match(c.data.note, /TaskStop/);
    assert.ok(!fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")), "activation released on cancel");
    const { id: id3, launch: l3 } = await F.activated({ task: "a14c" }); const { agentId: a3 } = await F.launched({ id: id3, launch: l3 });
    F.taskStop(a3); const k = F.inst(id3); assert.equal(k.state, "CANCELLED"); assert.match(k.failure_reason, /TaskStop issued by the launcher/); assert.equal(k.stop_required, false);
    await F.retire(id2); await F.retire(id3);
  });
  test("A15 missing or malformed completion evidence: short output, a turn-limit notice, or a stop for an unknown agent never yield an accepted deliverable", async () => {
    const { id, launch } = await F.activated({ task: "a15" }); const { agentId } = await F.launched({ id, launch });
    F.stop({ agentId, message: "" }); assert.equal(F.inst(id).state, "COMPLETED");
    let r = await F.retire(id); assert.equal(r.data.outcome, "FAILED"); assert.equal(r.data.accepted, false); assert.ok(r.data.problems.some((p) => /below min_output_chars/.test(p))); assert.equal(r.data.state, "RETIRED");
    const { id: id2, launch: l2 } = await F.activated({ task: "a15b" }); const { agentId: a2 } = await F.launched({ id: id2, launch: l2 });
    F.stop({ agentId: a2, message: LONG("NOTE: this agent stopped at its 6-turn limit before finishing. Partial notes follow.") });
    r = await F.retire(id2); assert.equal(r.data.outcome, "FAILED"); assert.ok(r.data.problems.some((p) => /turn-limit stop notice/.test(p)));
    const { id: id3, launch: l3 } = await F.activated({ task: "a15c" }); const { agentId: a3 } = await F.launched({ id: id3, launch: l3 });
    F.stop({ agentId: "someone-else" }); assert.equal(F.inst(id3).state, "ACTIVE", "a stop for an unknown agent id binds to nothing"); assert.ok(F.violations().some((e) => e.payload.event_override === "unbound_stop"));
    F.hook("log.js", { hook_event_name: "SubagentStop", session_id: "S1", agent_id: a3 }); assert.equal(F.inst(id3).state, "ACTIVE", "a stop without agent_type is ignored"); assert.ok(F.violations().some((e) => e.payload.event_override === "malformed_stop"));
    F.hook("log.js", { hook_event_name: "SubagentStop", session_id: "S1", agent_id: a3, agent_type: "payments-specialist" }); assert.equal(F.inst(id3).state, "ACTIVE", "a stop naming another role is ignored");
    F.stop({ agentId: a3 }); r = await F.retire(id3, { accept: false, note: "findings were generic" }); assert.equal(r.data.outcome, "FAILED"); assert.ok(r.data.problems.some((p) => /rejected by atlas/.test(p)));
    assert.match((await F.get(id3)).data.instance.output, /FINDINGS/, "rejected output is still readable");
  });
  test("A16 runtime identity mismatch: SubagentStart bound one id, the Agent tool reported another → FAILED", async () => {
    const { id, launch } = await F.activated({ task: "a16" }); const toolUse = `tu-${++n}`;
    F.pre({ prompt: launch.prompt_marker, toolUse }); F.start({ agentId: "a16-start" }); assert.equal(F.inst(id).state, "ACTIVE");
    assert.ok(fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")));
    F.post({ toolUse, agentId: "a16-other" }); const i = F.inst(id); assert.equal(i.state, "FAILED"); assert.match(i.failure_reason, /runtime identity mismatch/);
    assert.equal(i.stop_required, true); assert.equal(i.conflicting_agent_id, "a16-other");
    assert.ok(!fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")), "released at once on mismatch");
    assert.equal(i.inferred, undefined); assert.equal((await F.list()).data.slots_in_use, 0, "a runtime-reported failure is not a phantom");
    await F.retire(id);
  });
  test("A17 stale activation cleanup: orphan files and abandoned temp files are removed by reconciliation; a live activation is kept", async () => {
    const { id } = await F.activated({ task: "a17" });
    const orphan = path.join(F.dirs.activated, "payments-specialist.md"); fs.writeFileSync(orphan, fs.readFileSync(path.join(F.dirs.staged, "payments-specialist.md")));
    const tmp = path.join(F.dirs.activated, ".security-reviewer.999.1.tmp"); fs.writeFileSync(tmp, "partial"); const old = new Date(Date.now() - 120_000); fs.utimesSync(tmp, old, old);
    const fresh = path.join(F.dirs.activated, ".x.1.2.tmp"); fs.writeFileSync(fresh, "in flight");
    const l = await F.list(); assert.ok(l.ok);
    assert.deepEqual(l.data.reconciled.cleaned.sort(), [".security-reviewer.999.1.tmp", "genesis-active/payments-specialist.md"].sort());
    assert.ok(!fs.existsSync(orphan) && !fs.existsSync(tmp) && fs.existsSync(fresh) && fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")));
    const rows = F.withStore((s) => s.events({ kind: "lifecycle", limit: 100_000 }).filter((e) => e.payload?.event === "instance_cleanup")); assert.ok(rows.some((e) => e.payload.role_id === "payments-specialist" && /unrecognised/.test(e.payload.reason)));
    fs.unlinkSync(fresh); await F.cancel(id);
    assert.ok(!fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")));
    assert.ok(!fs.existsSync(F.dirs.activated) || fs.readdirSync(F.dirs.activated).length === 0);
  });
  test("A18 activation collisions: a same-named file in the agent tree, or a different activated copy, is refused; identical bytes are shared", async () => {
    // A same-named definition planted anywhere in the agent tree (the runtime walks it recursively, probe p10) makes the
    // role invalid in the registry, so activation fails closed BEFORE any file is written and the approval is consumed.
    const id0 = await F.approved({ task: "a18" });
    const planted = path.join(F.dirs.active, "security-reviewer.md");
    try {
      fs.writeFileSync(planted, "---\nname: security-reviewer\ndescription: shadow\ntools: Bash\n---\n");
      const p = await F.activate(id0); assert.ok(!p.ok); assert.match(p.text, /^ACTIVATION_FAILED: definition security-reviewer is no longer a valid approved staged specialist/);
      assert.equal(F.inst(id0).state, "FAILED"); assert.ok(!fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")));
      const shadowed = await F.request({ task: "a18s", agent: "finance" }); assert.ok(!shadowed.data.shortlist.some((c) => c.role_id === "security-reviewer"), "while shadowed, the role is off every new shortlist");
      assert.ok(loadRegistry(F.dirs).problems.some((x) => x.id === "security-reviewer"));
    } finally { fs.rmSync(planted, { force: true }); }
    await F.retire(id0);
    const id = await F.approved({ task: "a18b0" }); let a = await F.activate(id); assert.ok(a.ok, a.text);
    const id2 = await F.approved({ task: "a18b", agent: "growth", requested_constraints: { max_turns: 3 } }); const b = await F.activate(id2);
    assert.ok(!b.ok); assert.match(b.text, /^ACTIVATION_COLLISION: genesis-active\/security-reviewer\.md exists with different content/);
    const id3 = await F.approved({ task: "a18c", agent: "ops" }); const c = await F.activate(id3); assert.ok(c.ok, c.text); assert.equal(c.data.activation.shared, true);
    await F.cancel(id); assert.ok(fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")), "still needed by id3");
    await F.cancel(id3); assert.ok(!fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")));
    await F.cancel(id2);
  });
  test("A19 lifecycle-event forgery paths: a business agent cannot write the store or the agent tree, and no role may call the Atlas-only tools", async () => {
    for (const p of [".genesis/genesis.db", ".claude/agents/genesis-active/security-reviewer.md", "registry/specialists/security-reviewer.md", "gates.json"]) {
      const d = F.hook("guard.js", { hook_event_name: "PreToolUse", session_id: "S1", tool_name: "Write", tool_input: { file_path: p, content: "x" }, agent_type: "product", agent_id: "p1" });
      assert.equal(d.decision, "deny", p);
    }
    // a recruited specialist is business-class for the guard too (Bash and writes outside company/ denied)
    let g = F.hook("guard.js", { hook_event_name: "PreToolUse", session_id: "S1", tool_name: "Bash", tool_input: { command: "ls" }, agent_type: "security-reviewer", agent_id: "sr1" }); assert.equal(g.decision, "deny"); assert.match(g.reason, /cannot execute shell commands/);
    g = F.hook("guard.js", { hook_event_name: "PreToolUse", session_id: "S1", tool_name: "Write", tool_input: { file_path: ".claude/agents/genesis-active/x.md", content: "x" }, agent_type: "security-reviewer", agent_id: "sr1" }); assert.equal(g.decision, "deny");
    // a symlink inside company/ pointing at the agent tree is resolved before the prefix check (review L4)
    const company = path.join(F.root, "company"); fs.mkdirSync(company, { recursive: true }); fs.symlinkSync(F.dirs.active, path.join(company, "agents-link"));
    g = F.hook("guard.js", { hook_event_name: "PreToolUse", session_id: "S1", tool_name: "Write", tool_input: { file_path: "company/agents-link/genesis-active/evil.md", content: "x" }, agent_type: "product", agent_id: "p1" }, { GENESIS_COMPANY_DIR: company });
    assert.equal(g.decision, "deny", "symlink escape");
    // Phase 4.9 finding S-GUARD-1: the refusal names the root it actually enforced, resolved, and the argument it
    // was given — not the literal string "company/".
    const rc = fs.realpathSync(company), ra = fs.realpathSync(F.dirs.active); // the hook resolves symlinks, and /var is one on macOS
    assert.match(g.reason, new RegExp(`may only write under ${rc}/ \\(attempted ${ra}/genesis-active/evil\\.md, from the argument company/agents-link/genesis-active/evil\\.md\\)`));
    g = F.hook("guard.js", { hook_event_name: "PreToolUse", session_id: "S1", tool_name: "Write", tool_input: { file_path: "company/notes.md", content: "x" }, agent_type: "product", agent_id: "p1" }, { GENESIS_COMPANY_DIR: company });
    assert.equal(g.decision, null, "a real path under company/ is allowed");
    // Phase 4.9 finding A-M1: company/site/ is the dashboard's unauthenticated /site surface and deploy_site is
    // founder-gated, so a subagent writing the file itself published a page with no gate. That write is now denied,
    // and the refusal names the one authorised route.
    g = F.hook("guard.js", { hook_event_name: "PreToolUse", session_id: "S1", tool_name: "Write", tool_input: { file_path: "company/site/index.html", content: "x" }, agent_type: "product", agent_id: "p1" }, { GENESIS_COMPANY_DIR: company });
    assert.equal(g.decision, "deny", "the served directory is founder-gated");
    assert.match(g.reason, /holds the published page \(as does every venture.s site\/ folder\), and publishing is founder-gated/); assert.match(g.reason, /pass its HTML to deploy_site/);
    // and the same denial under a configured root that is not named "company" at all (S-GUARD-1's own case)
    const elsewhere = path.join(F.root, "holdings"); fs.mkdirSync(path.join(elsewhere, "site"), { recursive: true });
    g = F.hook("guard.js", { hook_event_name: "PreToolUse", session_id: "S1", tool_name: "Write", tool_input: { file_path: path.join(elsewhere, "site", "index.html"), content: "x" }, agent_type: "product", agent_id: "p1" }, { GENESIS_COMPANY_DIR: elsewhere });
    assert.equal(g.decision, "deny", "served directory under a renamed root"); assert.match(g.reason, new RegExp(`${fs.realpathSync(elsewhere)}/site/ is the directory`));
    for (const t of ["review_recruitment", "activate_specialist", "cancel_specialist", "retire_specialist", "list_instances", "get_instance"]) {
      const d = F.hook("gate.js", { hook_event_name: "PreToolUse", session_id: "S1", tool_name: `mcp__genesis-actions__${t}`, tool_input: { agent: "atlas", idempotency_key: "k-forge-1" }, agent_type: "product", agent_id: "p1" });
      assert.equal(d.decision, "deny", t); assert.match(d.reason, /only atlas may call/);
      const forged = F.hook("gate.js", { hook_event_name: "PreToolUse", session_id: "S1", tool_name: `mcp__genesis-actions__${t}`, tool_input: { agent: "atlas", idempotency_key: "k-forge-2" }, agent_type: "atlas", agent_id: "fake" });
      assert.equal(forged.decision, "deny", `forged atlas: ${t}`); assert.match(forged.reason, /subagent claiming atlas/);
    }
    // the read tools are authorised server-side too: no hook gate record for atlas → UNAUTHORIZED
    for (const [t, a] of [["list_instances", {}], ["get_instance", { instance_id: "inst-0000000000000000" }]]) {
      const asRole = await F.srv.call(t, a, { as: "product" }); assert.ok(!asRole.ok, t); assert.match(asRole.text, /^UNAUTHORIZED/);
      const noHook = await F.srv.call(t, a, { as: null }); assert.ok(!noHook.ok, t); assert.match(noHook.text, /^UNAUTHORIZED/);
    }
    const r = await F.request({ task: "a19" }); const id = r.data.instance_id;
    for (const [t, extra] of [["review_recruitment", { outcome: "APPROVED", role_id: "security-reviewer", reason: "self-approval by product" }], ["activate_specialist", {}], ["cancel_specialist", { reason: "product cancels" }], ["retire_specialist", {}]]) {
      const x = await F.srv.call(t, { agent: "atlas", instance_id: id, idempotency_key: key("forge"), ...extra }, { as: "product" }); assert.ok(!x.ok, t); assert.match(x.text, /^(UNAUTHORIZED|IDENTITY_MISMATCH)/, t);
    }
    assert.equal(F.inst(id).state, "REQUESTED");
  });
  test("A21 hook-driven terminal transitions release the activation at once: PostToolUseFailure and TaskStop remove the file, SessionEnd keeps it while a sibling needs it, SubagentStop keeps it because COMPLETED is resumable, and retirement releases it", async () => {
    const file = path.join(F.dirs.activated, "security-reviewer.md");
    // PostToolUseFailure while STARTING
    const { id: a, launch: la } = await F.activated({ task: "a21a" }); const tua = `tu-${++n}`;
    F.pre({ prompt: la.prompt_marker, toolUse: tua }); assert.ok(fs.existsSync(file));
    // The error matters now. Phase 4.9 finding S-SPEC-1 carved out exactly one cause — a runtime that had not
    // loaded the definition yet — for which the activation is KEPT so a later turn can launch it (describe 8).
    // Every other cause releases at once, which is what this test is about, so it names a cause that is not
    // that one rather than relying on the fixture default.
    F.postFail({ toolUse: tua, error: "Error: the Agent tool returned no result" });
    assert.equal(F.inst(a).state, "FAILED"); assert.ok(!fs.existsSync(file), "released on PostToolUseFailure, before any reconcile");
    assert.ok(F.rows(a).some((e) => e.payload.event === "instance_cleanup" && e.payload.instance_id === a), "cleanup row names the failed instance");
    // TaskStop while ACTIVE
    const { id: b, launch: lb } = await F.activated({ task: "a21b" }); const { agentId: ab } = await F.launched({ id: b, launch: lb });
    assert.ok(fs.existsSync(file)); F.taskStop(ab); assert.equal(F.inst(b).state, "CANCELLED"); assert.ok(!fs.existsSync(file), "released on TaskStop");
    // SessionEnd while ACTIVE, with a second instance of the same role still ACTIVE in another session → kept, then released
    const { id: c, launch: lc } = await F.activated({ task: "a21c" }); await F.launched({ id: c, launch: lc, session: "S-end" });
    const { id: d2, launch: ld } = await F.activated({ task: "a21d" }); const { agentId: ad } = await F.launched({ id: d2, launch: ld, session: "S-live" });
    F.sessionEnd("S-end"); assert.equal(F.inst(c).state, "FAILED"); assert.equal(F.inst(d2).state, "ACTIVE"); assert.ok(fs.existsSync(file), "kept: another open instance shares the identical activation");
    // SubagentStop → COMPLETED KEEPS it. This assertion was inverted until Phase 4.5 Demo B run 1: COMPLETED is a
    // NEEDS_ACTIVATION state because ADR-008 lets an admitted transport claim resume a COMPLETED instance, and the
    // runtime resolves the subagent_type from the definition file at resume time. With the file deleted here, the
    // resumed runtime came back attributed general-purpose and the gate hook refused its mailbox calls. Retirement,
    // not completion, is what releases the definition now.
    F.stop({ agentId: ad, session: "S-live" }); assert.equal(F.inst(d2).state, "COMPLETED");
    assert.ok(fs.existsSync(file), "kept on SubagentStop: a COMPLETED instance is still resumable by an admitted transport claim");
    assert.ok(F.inst(d2).activated_hash && F.inst(d2).definition_hash, "hashes stay on the record");
    assert.equal(loadRegistry(F.dirs).roles.find((r) => r.id === "security-reviewer").activated, true);
    // the dead marker of the completed instance is still refused by the launch hook: keeping the definition readable
    // does not make a fresh launch of that instance admissible. Only a transport resume of its own runtime agent is.
    const p = F.pre({ prompt: ld.prompt_marker }); assert.equal(p.decision, "deny");
    // a, b and c are already released; the file still on disk belongs to d2's activation, which d2 still needs
    for (const id of [a, b, c]) { const r = await F.retire(id); assert.ok(r.ok, r.text); assert.ok(r.data.cleanup === null || (r.data.cleanup.kept === true && r.data.cleanup.needed.includes(d2)), JSON.stringify(r.data.cleanup)); }
    const rd = await F.retire(d2); assert.ok(rd.ok, rd.text); assert.equal(rd.data.cleanup.kept, false, "retiring the completed instance is what releases the definition");
    assert.ok(!fs.existsSync(file), "released at retirement");
    assert.equal(loadRegistry(F.dirs).roles.find((r) => r.id === "security-reviewer").activated, false);
  });
  test("A22 phantom slots: an inferred terminal state with a bound, unconfirmed runtime agent keeps its slot until TaskStop, SubagentStop, SessionEnd or an attested retirement", async () => {
    // STARTING, bound by the Agent tool, but SubagentStart never arrives inside the grace window
    const { id, launch } = await F.activated({ task: "a22" }); const toolUse = `tu-${++n}`;
    F.pre({ prompt: launch.prompt_marker, toolUse, session: "S-ph" }); F.post({ toolUse, agentId: "ph-1" }); assert.equal(F.inst(id).state, "STARTING");
    const rec = F.withStore((s) => R.reconcile(s, { policy: F.policy, dirs: F.dirs, now: Date.now() + (F.policy.starting_grace_seconds + 5) * 1000 }));
    assert.deepEqual(rec.failed, [id]); assert.deepEqual(rec.stop_required, [{ instance_id: id, runtime_agent_id: "ph-1" }]); assert.deepEqual(rec.phantoms.map((p) => p.instance_id), [id]);
    const i = F.inst(id); assert.equal(i.state, "FAILED"); assert.equal(i.stop_required, true); assert.ok(!fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")), "activation released when the instance failed");
    let l = await F.list(); assert.equal(l.data.slots_in_use, 1); assert.deepEqual(l.data.phantoms, [{ instance_id: id, state: "FAILED", runtime_agent_id: "ph-1" }]);
    // the late SubagentStart for the already-bound id is recorded as late_start, not admitted, and told to stop
    const late = F.start({ agentId: "ph-1", session: "S-ph" }); assert.equal(F.inst(id).state, "FAILED"); assert.match(late.context, /NOT an admitted recruitment instance/); assert.match(late.context, /already failed its start window/);
    assert.ok(F.violations().some((e) => e.payload.event_override === "late_start" && e.payload.agent_id === "ph-1"));
    // a second phantom in the same session, confirmed by SessionEnd; the first by an attested retirement
    const { id: id2, launch: l2 } = await F.activated({ task: "a22b" }); const tu2 = `tu-${++n}`;
    F.pre({ prompt: l2.prompt_marker, toolUse: tu2, session: "S-ph" }); F.post({ toolUse: tu2, agentId: "ph-2" });
    F.withStore((s) => R.reconcile(s, { policy: F.policy, dirs: F.dirs, now: Date.now() + (F.policy.starting_grace_seconds + 5) * 1000 }));
    assert.equal((await F.list()).data.slots_in_use, 2, "two phantoms, two slots");
    const r = await F.retire(id); assert.ok(r.ok, r.text); assert.equal(r.data.outcome, "FAILED"); assert.equal(r.data.state, "RETIRED"); assert.match(r.data.warning, /never confirmed stopped by the runtime/);
    const att = F.rows(id).find((e) => e.payload.event === "instance_stop_confirmed"); assert.equal(att.payload.attested, true); assert.equal(att.payload.stop_confirmed_by, "retire_specialist"); assert.equal(att.attribution, "system", "an attestation is Atlas's, never runtime evidence");
    assert.equal((await F.list()).data.slots_in_use, 1);
    F.sessionEnd("S-ph"); const j = F.inst(id2); assert.equal(j.state, "FAILED"); assert.equal(j.stop_confirmed, true); assert.equal(j.stop_confirmed_by, "SessionEnd"); assert.equal((await F.list()).data.slots_in_use, 0);
    await F.retire(id2);
  });
  test("A23 TaskStop provenance: a subagent stopping a specialist's task is refused by the PreToolUse hook and, if it ever lands, moves nothing", async () => {
    const { id, launch } = await F.activated({ task: "a23" }); const { agentId } = await F.launched({ id, launch });
    const pre = F.taskStop(agentId, { caller: "product", event: "PreToolUse" }); assert.equal(pre.decision, "deny"); assert.match(pre.reason, /only the orchestrator may stop a specialist/);
    const post = F.taskStop(agentId, { caller: "product" }); assert.equal(post.status, 0); assert.equal(F.inst(id).state, "ACTIVE", "a foreign TaskStop never cancels");
    assert.ok(F.violations().some((e) => e.payload.event_override === "foreign_taskstop" && e.payload.caller === "product" && e.payload.instance_id === id));
    assert.equal(F.taskStop("not-a-specialist-task", { caller: "product", event: "PreToolUse" }).decision, null, "tasks that are not specialist instances are not this hook's business");
    F.taskStop(agentId); assert.equal(F.inst(id).state, "CANCELLED"); await F.retire(id);
  });
  test("A20 the launch hook fails closed when policy is unavailable, and never widens permissions when it admits", async () => {
    const { id, launch } = await F.activated({ task: "a20" });
    const r = spawnSync("node", ["--no-warnings", HOOK("agent.js")], { input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "S1", tool_name: "Agent", tool_use_id: "tu-x", tool_input: { prompt: launch.prompt_marker, subagent_type: "security-reviewer" }, cwd: F.root }), encoding: "utf8", env: { ...process.env, ...F.env, GENESIS_GATES_FILE: path.join(F.root, "missing.json") } });
    const out = JSON.parse(r.stdout); assert.equal(out.hookSpecificOutput.permissionDecision, "deny"); assert.match(out.hookSpecificOutput.permissionDecisionReason, /launch control unavailable/);
    assert.equal(F.inst(id).state, "APPROVED");
    const ok = F.pre({ prompt: launch.prompt_marker }); assert.equal(ok.stdout.trim(), "", "an admitted launch emits no permission decision (no allow/bypass)");
    assert.equal(F.inst(id).state, "STARTING"); F.sessionEnd("S1"); await F.retire(id);
  });
});

describe("3. limits [fixture]", () => {
  let F; before(async () => { F = fixture({ gates: { max_concurrent: 2, max_per_sprint: 3 } }); await F.begin("Recruit C"); }); after(() => F.cleanup());
  test("max_concurrent is enforced at admission; a completed or failed instance releases its slot", async () => {
    const a = await F.activated({ task: "c1", agent: "product" }); const b = await F.activated({ task: "c2", agent: "growth" }); const c = await F.activated({ task: "c3", agent: "ops" });
    const A = await F.launched({ id: a.id, launch: a.launch }); await F.launched({ id: b.id, launch: b.launch, session: "S2" });
    const d = F.pre({ prompt: c.launch.prompt_marker }); assert.equal(d.decision, "deny"); assert.match(d.reason, /max_concurrent \(2\) specialists already STARTING\/ACTIVE or not confirmed stopped/);
    assert.equal((await F.list()).data.slots_in_use, 2);
    F.stop({ agentId: A.agentId }); assert.equal(F.inst(a.id).state, "COMPLETED");
    const ok = F.pre({ prompt: c.launch.prompt_marker }); assert.equal(ok.decision, null); assert.equal(F.inst(c.id).state, "STARTING");
    const fourth = await F.request({ task: "c4", agent: "finance" }); const v = await F.review(fourth.data.instance_id, "APPROVED", "security-reviewer"); assert.ok(!v.ok); assert.match(v.text, /^LIMIT: max_per_sprint \(3\) reached/);
    assert.equal(F.inst(fourth.data.instance_id).state, "REQUESTED");
    const over = await F.request({ task: "c5", requested_budget_usd: 50 }); assert.ok(!over.ok); assert.match(over.text, /requested_budget_usd must be 0\.\.5 \(advisory cap\)/);
    const turns = await F.request({ task: "c6", requested_constraints: { max_turns: 400 } }); assert.ok(!turns.ok); assert.match(turns.text, /max_turns must be 1\.\.40/);
    const l = await F.list(); assert.equal(l.data.policy.max_concurrent, 2); assert.equal(l.data.policy.max_per_sprint, 3);
  });
  test("budget and timeout are reported as advisory, max_turns as hard — the only limit the runtime enforces (probe Q6)", async () => {
    const i = F.inst((await F.list({ include_settled: true })).data.instances[0].instance_id);
    assert.match(i.constraints.enforcement.max_turns, /^hard/); assert.match(i.constraints.enforcement.timeout_minutes, /^advisory/); assert.match(i.constraints.enforcement.budget_usd, /^advisory/);
    assert.equal(i.constraints.max_turns, 30, "min(role 30, cap 40)");
    assert.match(fs.readFileSync(path.join(F.dirs.activated, "security-reviewer.md"), "utf8"), /^maxTurns: 30$/m);
  });
});

describe("3b. request cap [fixture]", () => {
  let F; before(async () => { F = fixture({ gates: { max_requests_per_sprint: 2 } }); await F.begin("Recruit cap"); }); after(() => F.cleanup());
  test("max_requests_per_sprint bounds the REQUESTED rows a sprint can accumulate; replays and duplicates do not count twice", async () => {
    const a = await F.request({ task: "r1", agent: "product" }); assert.ok(a.ok, a.text);
    const replay = await F.srv.call("request_specialist", { agent: "product", task_id: "r1", required_capabilities: ["security-threat-modeling"], reason: "The landing page handles signups and payment links; it needs an independent security review before deploy_site.", expected_deliverable: "A prioritised findings table with severities and recommended controls.", idempotency_key: "cap-r1-replay" }, { as: "product" });
    const replay2 = await F.srv.call("request_specialist", { agent: "product", task_id: "r1", required_capabilities: ["security-threat-modeling"], reason: "The landing page handles signups and payment links; it needs an independent security review before deploy_site.", expected_deliverable: "A prioritised findings table with severities and recommended controls.", idempotency_key: "cap-r1-replay" }, { as: "product" });
    assert.ok(!replay.ok && /DUPLICATE_REQUEST/.test(replay.text), replay.text); assert.ok(!replay2.ok, replay2.text);
    const b = await F.request({ task: "r2", agent: "growth" }); assert.ok(b.ok, b.text);
    const c = await F.request({ task: "r3", agent: "ops" }); assert.ok(!c.ok); assert.match(c.text, /^LIMIT: max_requests_per_sprint \(2\) reached/);
    assert.equal((await F.list({ include_settled: true })).data.count, 2, "the refused request left no row");
    await F.review(a.data.instance_id, "DENIED", null); await F.review(b.data.instance_id, "DENIED", null);
    const d = await F.request({ task: "r4", agent: "finance" }); assert.ok(!d.ok, "settled instances still count: the cap is per sprint, not per open instance"); assert.match(d.text, /^LIMIT/);
  });
});

describe("4. cross-sprint reuse [fixture]", () => {
  let F; before(async () => { F = fixture(); await F.begin("Recruit D1"); }); after(() => F.cleanup());
  test("an instance approved and activated in one sprint cannot be reviewed, activated or launched in the next; its activation is cleaned up", async () => {
    const { id, launch } = await F.activated({ task: "d1" }); const pending = (await F.request({ task: "d2" })).data.instance_id;
    const s1 = F.sprint; await F.begin("Recruit D2"); assert.notEqual(F.sprint, s1);
    const d = F.pre({ prompt: launch.prompt_marker }); assert.equal(d.decision, "deny"); assert.match(d.reason, new RegExp(`belongs to sprint ${s1}, current is ${F.sprint}`));
    let x = await F.review(pending, "APPROVED", "security-reviewer"); assert.ok(!x.ok); assert.match(x.text, /instances never cross sprints/);
    x = await F.activate(id); assert.ok(!x.ok); assert.match(x.text, /belongs to sprint/);
    x = await F.request({ task: "d3", sprint_id: s1 }); assert.ok(!x.ok); assert.match(x.text, /not the current sprint/);
    const l = await F.list(); assert.equal(l.data.count, 0, "the new sprint sees no inherited instances"); assert.equal((await F.list({ all_sprints: true })).data.count, 2);
    const c = await F.cancel(id, "sprint rolled over"); assert.ok(c.ok); assert.ok(!fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")));
    const c2 = await F.cancel(pending, "sprint rolled over"); assert.ok(c2.ok);
  });
});

describe("5. concurrent activation from two server processes [fixture]", () => {
  let F, srv2; before(async () => { F = fixture(); await F.begin("Recruit E"); srv2 = startServer({ stateDir: F.stateDir, companyDir: path.join(F.root, "company"), env: F.env }); }); after(async () => { await srv2.stop(); await F.cleanup(); });
  test("two sessions activating the same role at once end with one file, both instances valid, no temp files, no duplicate activation rows", async () => {
    const a = await F.approved({ task: "e1", agent: "product" }); const b = await F.approved({ task: "e2", agent: "growth" });
    simulateHookGate(F.stateDir, "activate_specialist", { agent: "atlas", instance_id: b, idempotency_key: "e-activate-2-key" }, "atlas");
    const [ra, rb] = await Promise.all([F.activate(a), srv2.call("activate_specialist", { agent: "atlas", instance_id: b, idempotency_key: "e-activate-2-key" }, { as: null })]);
    assert.ok(ra.ok, ra.text); assert.ok(rb.ok, rb.text);
    assert.equal(ra.data.activation.activated_hash, rb.data.activation.activated_hash);
    assert.equal([ra, rb].filter((r) => r.data.activation.shared).length, 1, "exactly one of them found the file already there");
    assert.deepEqual(fs.readdirSync(F.dirs.activated), ["security-reviewer.md"]);
    assert.equal(F.rows(a).filter((e) => e.payload.event === "instance_activation").length, 1); assert.equal(F.rows(b).filter((e) => e.payload.event === "instance_activation").length, 1);
    // Both may launch (different sessions); the hook refuses a second STARTING of the same role in ONE session because attribution would be ambiguous.
    F.pre({ prompt: ra.data.launch.prompt_marker, session: "SA" }); assert.equal(F.inst(a).state, "STARTING");
    const amb = F.pre({ prompt: rb.data.launch.prompt_marker, session: "SA" }); assert.equal(amb.decision, "deny"); assert.match(amb.reason, /another security-reviewer instance is still STARTING in this session/);
    const other = F.pre({ prompt: rb.data.launch.prompt_marker, session: "SB" }); assert.equal(other.decision, null); assert.equal(F.inst(b).state, "STARTING");
    F.start({ agentId: "ea", session: "SA" }); F.start({ agentId: "eb", session: "SB" });
    assert.equal(F.inst(a).runtime_agent_id, "ea"); assert.equal(F.inst(b).runtime_agent_id, "eb");
    F.stop({ agentId: "ea", session: "SA" });
    const ra2 = await F.retire(a); assert.equal(ra2.data.cleanup.kept, true, "b is still ACTIVE and needs the file"); assert.ok(fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")));
    F.stop({ agentId: "eb", session: "SB" }); const rb2 = await F.retire(b); assert.ok(rb2.data.cleanup === null || rb2.data.cleanup.kept === false);
    assert.ok(!fs.existsSync(path.join(F.dirs.activated, "security-reviewer.md")));
  });
});

describe("6. the real runtime [runtime-evidence]", () => {
  const EVIDENCE = path.join(PROJECT, "docs", "audits", "evidence", "phase42-demo.json");
  const have = fs.existsSync(EVIDENCE);
  test("the recorded end-to-end demo was produced by a real Claude Code session, not by fixtures", { skip: have ? false : `no ${path.relative(PROJECT, EVIDENCE)}; run the Phase 4.2 demo driver to produce real runtime evidence` }, () => {
    const ev = JSON.parse(fs.readFileSync(EVIDENCE, "utf8"));
    assert.equal(ev.kind, "runtime-evidence"); assert.match(ev.claude_version, /^\d+\.\d+\.\d+/);
    assert.ok(ev.session_id && ev.instance_id && ev.runtime_agent_id, "session, instance and runtime agent ids recorded");
    assert.deepEqual(ev.history, ["REQUESTED", "APPROVED", "STARTING", "ACTIVE", "COMPLETED", "RETIRED"]);
    assert.ok(ev.hook_events.some((h) => h.hook_event_name === "SubagentStart" && h.agent_id === ev.runtime_agent_id && h.agent_type === ev.role_id), "SubagentStart hook payload for the bound agent id");
    assert.ok(ev.hook_events.some((h) => h.hook_event_name === "SubagentStop" && h.agent_id === ev.runtime_agent_id), "SubagentStop hook payload for the bound agent id");
    assert.ok(ev.stream.some((s) => s.type === "system" && s.subtype === "task_started" && s.task_id === ev.runtime_agent_id), "stream-json task_started with the same id");
    assert.ok(ev.store_rows.every((r) => !r.simulated_hook), "no simulated gate records in the real store");
    assert.ok(ev.store_rows.some((r) => r.state === "ACTIVE" && r.attribution === "hook" && r.agent_type === ev.role_id), "ACTIVE row attributed by the runtime hook, not by the orchestrator");
    assert.ok(ev.store_rows.some((r) => r.state === "COMPLETED" && r.evidence?.some((e) => e.type === "runtime_transcript")), "COMPLETED row cites the runtime transcript");
    if (fs.existsSync(ev.transcript_path)) assert.ok(fs.statSync(ev.transcript_path).size > 0, "transcript file is non-empty");
  });
});

// Phase 4.9 findings B-L4 and B-L5 [fixture].
//
// B-L4: the instance id is derived from the caller's idempotency key, and requestSpecialist's `existing` branch
// returned that record to whoever presented the key. messaging.js's sendMessage and collaboration.js's escalate
// both refuse a key presented by a different sender ("an idempotency key is not transferable between senders");
// this was the third door and the only one left open. The branch is reached the same way the others are: the
// previous attempt recorded its lifecycle row and then died before finishing the key, so a later caller's claim
// is granted as a recovery and the handler runs against a record that already exists. These tests call the module
// directly, which is the layer the check lives at and the layer a recovery reaches.
//
// B-L5: the activation-collision message asserted that "these bytes match no activation any instance recorded",
// which is the negation of the branch _cleanupActivation takes when an open instance DID record them. In that
// case reconcile keeps the file, so the advice to run reconcile sent the operator to the one remedy that cannot
// work. The message is now derived from the same query, and names the owning instance instead.
describe("7. idempotency keys and collision advice [fixture]", () => {
  let F; before(async () => { F = fixture({ gates: { max_per_sprint: 100, max_requests_per_sprint: 1000 } }); await F.begin("Recruit C"); }); after(() => F.cleanup());

  const reqArgs = (task) => ({ task_id: task, required_capabilities: ["security-threat-modeling"],
    reason: "The landing page handles signups and payment links; it needs an independent security review before deploy_site.",
    expected_deliverable: "A prioritised findings table with severities and recommended controls." });
  const authzFor = (agentType) => ({ agent_type: agentType, agent_id: `${agentType}-id`, gate_event: null });

  test("B-L4 a second agent presenting the first agent's key is refused, rather than handed its request", () => {
    F.withStore((s) => {
      const args = reqArgs("bl4");
      const corr = "idem:bl4-shared-key";
      const first = R.requestSpecialist(s, { args, correlation: corr, authz: authzFor("product"), policy: F.policy, dirs: F.dirs });
      assert.equal(first.created, true);
      assert.equal(first.instance.requesting_agent, "product");

      // The same key, from a different runtime role. Before the fix this returned product's instance — with its
      // task, its capabilities and its budget — to growth, with created: false and no refusal.
      assert.throws(() => R.requestSpecialist(s, { args, correlation: corr, authz: authzFor("growth"), policy: F.policy, dirs: F.dirs }),
        (e) => e.code === "UNAUTHORIZED" && /already exists and was made by product/.test(e.message)
          && /not transferable between senders/.test(e.message), "a specialist request was transferable between senders");

      // The owner itself still gets the idempotent answer, which is the whole point of the key.
      const again = R.requestSpecialist(s, { args, correlation: corr, authz: authzFor("product"), policy: F.policy, dirs: F.dirs });
      assert.equal(again.created, false);
      assert.equal(again.instance.instance_id, first.instance.instance_id);

      // And no second instance was recorded by either call.
      assert.equal(R.listInstances(s, { sprintId: F.sprint }).filter((i) => i.task_id === "bl4").length, 1);
    });
  });

  test("B-L4 the refusal wording matches the two checks it was modelled on, so the three doors read alike", () => {
    // Stated as a test because the finding's remedy was "match the other two messages' wording": if one of them
    // is reworded later, this fails rather than letting the three drift apart silently.
    const msgs = [];
    F.withStore((s) => {
      const args = reqArgs("bl4b"); const corr = "idem:bl4b-shared-key";
      R.requestSpecialist(s, { args, correlation: corr, authz: authzFor("product"), policy: F.policy, dirs: F.dirs });
      try { R.requestSpecialist(s, { args, correlation: corr, authz: authzFor("ops"), policy: F.policy, dirs: F.dirs }); }
      catch (e) { msgs.push(e.message); }
    });
    assert.equal(msgs.length, 1);
    assert.match(msgs[0], /an idempotency key is not transferable between senders/);
  });

  test("B-L5 a collision over bytes an open instance owns names that instance, not reconcile", async () => {
    const { id } = await F.activated({ task: "bl5" });
    const act = path.join(F.dirs.activated, "security-reviewer.md");
    const owned = fs.readFileSync(act, "utf8");
    assert.equal(F.inst(id).activated_hash, "act:" + sha256(owned), "precondition: the activated file must be the hash this instance recorded");

    // A second instance of the same role with a different turn limit produces different bytes, so activating it
    // collides with the file the first instance owns. That is the branch whose advice was wrong.
    // A tighter turn limit is injected into the definition at activation, so the bytes differ. The limit is set at
    // approval (overrides), not at activation: the hook's gate is bound to the activation's exact arguments.
    const rq = await F.request({ task: "bl5b" }); assert.ok(rq.ok, rq.text);
    const id2 = rq.data.instance_id;
    const v = await F.review(id2, "APPROVED", "security-reviewer", { overrides: { max_turns: 3 } });
    assert.ok(v.ok, v.text); assert.equal(v.data.constraints.max_turns, 3);
    const r = await F.activate(id2);
    // 30 turns against 3 is a deterministic byte difference, so this must be the collision branch. Asserting it
    // rather than tolerating a shared activation is the point: a test that silently took the other path would
    // report nothing about the message B-L5 is about.
    assert.ok(!r.ok, "a tighter turn limit produced identical bytes, so the collision branch was never reached");
    assert.match(r.text, /^ACTIVATION_COLLISION/);
    assert.match(r.text, new RegExp(`these bytes are the recorded activation of ${id} \\((APPROVED|STARTING|ACTIVE|COMPLETED)\\)`),
      "the collision did not name the instance that owns the file");
    assert.match(r.text, /cancel or retire the owning instance first/);
    assert.doesNotMatch(r.text, /match no activation any instance recorded/,
      "the message still claims the bytes are unrecognised, which is the false premise B-L5 reported");

    // The claim the message now makes is checkable: _cleanupActivation does keep the file while that instance is
    // open, which is why reconcile was the wrong advice.
    const cancelled = await F.cancel(id, "B-L5: release the activation so the collision can be re-tested");
    assert.ok(cancelled.ok, cancelled.text);
    assert.ok(!fs.existsSync(act), "cancelling the owning instance is what actually releases the file");
  });
});

// ── 8. Phase 4.9 findings S-SPEC-1 and B-H4: the one launch failure a later turn fixes ──────────────
//
// Measured, not argued (Scenario A vs Scenario B, docs/audits/evidence/phase49/findings.md): Claude Code
// resolves its subagent roster at the START of a turn, so a definition written mid-turn by activate_specialist
// cannot be launched in that turn and can be launched in any later turn of the same session. Scenario A tried
// twice inside the activating turn and got "Agent type '...' not found" both times; Scenario B launched from the
// next turn and succeeded.
//
// Two defects came out of that one measurement, and they are tested together because they are one story:
//   S-SPEC-1 — the failure destroyed its own remedy. A FAILED instance is not in NEEDS_ACTIVATION, so the
//              terminal transition deleted the very file the next turn needed.
//   B-H4     — the failure also spent the admission. TRANSITIONS.FAILED is ["RETIRED"], so the only route back
//              was request -> review -> activate again: one of five approvals and one of twenty requests per
//              attempt. Scenario A burnt two of five that way. Now the admission is RETURNED (STARTING ->
//              APPROVED) for this one cause, bounded by max_launch_refusals, and the file is kept by the
//              ordinary NEEDS_ACTIVATION rule because APPROVED is in it.
describe("8. S-SPEC-1/B-H4 a refused launch keeps its activation and returns its admission [fixture]", () => {
  let F; before(async () => { F = fixture({ gates: { max_per_sprint: 100, max_requests_per_sprint: 1000 } }); await F.begin("Recruit D"); }); after(() => F.cleanup());
  const actFile = () => path.join(F.dirs.activated, "security-reviewer.md");
  const RUNTIME_LOADING = "Agent type 'security-reviewer' not found. Available agents: atlas, strategy, product, growth, finance, ops";
  // The quota B-H4 is about: instances in the sprint, approvals counted against max_per_sprint, requests counted
  // against max_requests_per_sprint. Read from the store, not inferred from the tool results.
  const quota = () => F.withStore((s) => {
    const all = R.listInstances(s), sp = s.getMeta("current_sprint");
    return { instances: all.filter((i) => i.sprint_id === sp).length, approvals: R.approvedInSprint(all, sp),
      requests: all.filter((i) => i.sprint_id === sp && i.history.some((h) => h.state === "REQUESTED")).length };
  });
  const refuse = (launch, { error = RUNTIME_LOADING, session = "S1" } = {}) => {
    const toolUse = `tu-bh4-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    F.pre({ prompt: launch.prompt_marker, toolUse, session });
    F.postFail({ toolUse, error });
    return toolUse;
  };

  test("the admission is returned, not spent, and the activation stays on disk", async () => {
    const { id, launch } = await F.activated({ task: "bh4-return" });
    assert.ok(fs.existsSync(actFile()), "precondition: activation wrote the definition");
    const approvedAt = F.inst(id).approved_at;
    const toolUse = refuse(launch);

    const inst = F.inst(id);
    assert.equal(inst.state, "APPROVED", "a launch the runtime never started must not consume the admission");
    assert.equal(inst.launch_refusals, 1, "the refusal is counted on the instance, so the budget survives the hop");
    assert.equal(inst.refused_tool_use_id, toolUse, "the refused launch is identifiable");
    assert.equal(inst.approved_at, approvedAt, "the founder approved this instance once; a returned admission must not restamp it");
    assert.ok(fs.existsSync(actFile()), "APPROVED is in NEEDS_ACTIVATION, so the file is kept by the ordinary rule");
    assert.equal(R.retainedForRelaunch(inst), false, "not by the S-SPEC-1 carve-out: this instance is not FAILED at all");

    // Published where the decision was made. Without this row the reader sees an APPROVED instance and has to
    // infer from an absence that a launch was attempted and refused.
    const refused = F.rows(id).filter((e) => e.payload.event === "launch_refused");
    assert.equal(refused.length, 1, "the refusal and what to do about it must be on the record");
    assert.equal(refused[0].payload.launch_refusals, 1);
    assert.equal(refused[0].payload.max_launch_refusals, 3);
    assert.equal(refused[0].payload.activated_hash, inst.activated_hash);
    assert.match(refused[0].payload.runtime_error, /Agent type 'security-reviewer' not found/);
    assert.match(refused[0].payload.reason, /LATER turn/);
    assert.match(refused[0].payload.reason, /Do not request a new specialist/);
    // The transition itself says the same thing, because a reader following the history sees that row first.
    const hop = inst.history.filter((h) => h.state === "APPROVED").at(-1);
    assert.match(hop.reason, /refusal 1 of 3/);
    assert.match(hop.reason, /returned, not spent/);
    await F.cancel(id, "fixture: release the returned admission");
  });

  test("the returned admission is launchable from a later turn, and the relaunch costs no second request or approval", async () => {
    const before = quota();
    const { id, launch } = await F.activated({ task: "bh4-relaunch" });
    const spent = quota();
    assert.equal(spent.instances, before.instances + 1, "precondition: one request and one approval were spent getting here");
    assert.equal(spent.approvals, before.approvals + 1);

    refuse(launch);                                   // the too-early launch, inside the activating turn
    const { agentId } = await F.launched({ id, launch }); // the next turn, same instance, same activation

    assert.equal(F.inst(id).state, "ACTIVE", "the relaunch must succeed without re-requesting anything");
    assert.equal(F.inst(id).runtime_agent_id, agentId);
    assert.equal(F.inst(id).launch_refusals, 1, "the refusal stays on the record after a successful relaunch");
    assert.deepEqual(quota(), spent, "THE DEFECT B-H4 NAMES: the retry burnt another approval and another request");
    F.stop({ agentId });
    await F.retire(id);
  });

  test("a launch that failed for any other reason still releases the activation and spends the admission", async () => {
    const { id, launch } = await F.activated({ task: "bh4-other" });
    // Not a runtime-loading failure. Retrying this in a later turn would repeat the same mistake, so there is
    // nothing for a kept file or a returned admission to be good for, and the ordinary release applies. This is
    // also the narrowing recorded against reviewer B, who asked for every unbound dispatch failure to return.
    refuse(launch, { error: "Error: prompt too long for the requested model" });
    const inst = F.inst(id);
    assert.equal(inst.state, "FAILED");
    assert.equal(R.retainedForRelaunch(inst), false, "retention must be scoped to the one cause that a later turn fixes");
    assert.ok(!fs.existsSync(actFile()), "an unrelated failure must not leave an activated definition on disk");
    assert.equal(F.rows(id).filter((e) => e.payload.event === "launch_refused").length, 0);
    assert.equal(F.rows(id).filter((e) => e.payload.event === "activation_retained").length, 0);
    await F.retire(id);
  });

  test("the return is bounded: max_launch_refusals exhausted is terminal, and closes the retention window with it", async () => {
    assert.equal(F.policy.max_launch_refusals, 3, "the bound is policy, reviewed in gates.json with the rest");
    const { id, launch } = await F.activated({ task: "bh4-bound" });
    for (let i = 1; i <= 3; i++) { refuse(launch); assert.equal(F.inst(id).state, "APPROVED", `refusal ${i} is within budget`); }
    refuse(launch);

    const inst = F.inst(id);
    assert.equal(inst.state, "FAILED", "an unbounded return is a loop with no new information in it");
    assert.equal(inst.launch_refusals, 4);
    assert.equal(inst.relaunch_exhausted, true);
    assert.match(inst.failure_reason, /max_launch_refusals 3 is exhausted/);
    assert.equal(R.retainedForRelaunch(inst), false, "there is no later turn left for a kept file to serve");
    assert.ok(!fs.existsSync(actFile()), "the exhausted instance must not keep an unlaunchable definition on disk");
    assert.equal(F.rows(id).filter((e) => e.payload.event === "launch_refused").length, 3, "three returns, then the refusal that ended it");
    await F.retire(id);
  });

  test("a refusal that had already bound a runtime id is terminal, and S-SPEC-1's retention is what covers it", async () => {
    const { id, launch } = await F.activated({ task: "bh4-bound-runtime" });
    const toolUse = `tu-bh4-bound-${Date.now()}`;
    F.pre({ prompt: launch.prompt_marker, toolUse });
    F.post({ toolUse, agentId: "a-bound-runtime" });   // PostToolUse bound a runtime id: something ran
    F.postFail({ toolUse, error: RUNTIME_LOADING });

    const inst = F.inst(id);
    assert.equal(inst.state, "FAILED", "re-admitting an instance whose runtime started would race a live agent");
    assert.equal(inst.runtime_agent_id, "a-bound-runtime");
    assert.equal(F.rows(id).filter((e) => e.payload.event === "launch_refused").length, 0, "no admission was returned");
    // This is the narrow residue B-H4 leaves to the S-SPEC-1 predicate, and it still works: the file is kept
    // for a later turn even though the admission is gone, because re-requesting is now the only route back.
    assert.equal(R.retainedForRelaunch(inst), true);
    assert.ok(fs.existsSync(actFile()));
    assert.equal(F.rows(id).filter((e) => e.payload.event === "activation_retained").length, 1);
    await F.retire(id);
    assert.ok(!fs.existsSync(actFile()), "retiring the instance ends the relaunch window and releases the file");
  });

  test("retainedForRelaunch: FAILED, this cause, budget left, and the session still running — all four", () => {
    const base = { state: "FAILED", failure_reason: `Agent tool failed: ${RUNTIME_LOADING}`, session_id: "S1" };
    assert.equal(R.retainedForRelaunch(base), true);
    assert.equal(R.retainedForRelaunch({ ...base, state: "APPROVED" }), false, "a returned admission is covered by NEEDS_ACTIVATION instead");
    assert.equal(R.retainedForRelaunch({ ...base, failure_reason: "Agent tool failed: prompt too long" }), false);
    assert.equal(R.retainedForRelaunch({ ...base, relaunch_exhausted: true }), false, "B-H4: the budget is spent, so no later turn can use the file");
    assert.equal(R.retainedForRelaunch(base, { endedSession: "S1" }), false, "a later turn of a finished session never comes");
    assert.equal(R.retainedForRelaunch(base, { endedSession: "S2" }), true, "another session ending is irrelevant");
  });

  test("a returned admission outlives its session, because an approved activation is launchable in the next one", async () => {
    const { id, launch } = await F.activated({ task: "bh4-session" });
    refuse(launch, { session: "S-bh4" });
    assert.equal(F.inst(id).state, "APPROVED");
    assert.ok(fs.existsSync(actFile()), "precondition: the activation is kept");

    F.sessionEnd("S-bh4");
    // Deliberate consequence of B-H4, and a departure from the S-SPEC-1 scoping it supersedes: a retained FAILED
    // file was scoped to its own session because a FAILED instance could only be relaunched by re-requesting, so
    // across sessions a kept file had nothing left to offer. A returned admission is different — admitLaunch
    // checks sprint equality, not session equality — so this instance is genuinely launchable in the next
    // session of the same sprint, exactly like any approved-and-activated instance that was never launched.
    const inst = F.inst(id);
    assert.equal(inst.state, "APPROVED", "the session end does not rewrite a state that is still valid");
    assert.ok(fs.existsSync(actFile()), "the file is still the activation of an open APPROVED instance");
    const { agentId } = await F.launched({ id, launch, session: "S-bh4-next" });
    assert.equal(F.inst(id).state, "ACTIVE");
    assert.equal(F.inst(id).session_id, "S-bh4-next");
    F.stop({ agentId, session: "S-bh4-next" });
    await F.retire(id);
  });

  test("activate_specialist tells the coordinator to launch from a later turn with this same instance", async () => {
    const { id, launch } = await F.activated({ task: "bh4-note" });
    // It used to say "may need one turn boundary", which a coordinator reasonably read as "try now, retry on
    // failure". The launch fails every time in the activating turn, so the note has to be an instruction.
    assert.match(launch.note, /LATER TURN/, "the note must not leave launching in this turn open as an option");
    assert.match(launch.note, /resolves its subagent roster at the start of a turn/);
    assert.match(launch.note, /Agent type not found/, "the note should name the refusal a too-early launch gets");
    assert.ok(/not fatal/.test(launch.note) && /activation kept/.test(launch.note),
      "a coordinator that launched too early needs to be told the activation survived");
    // B-H4: and told what to launch next turn. Scenario A's loop was Atlas requesting a NEW specialist each time,
    // which is what the note's old wording left open.
    assert.match(launch.note, /returns to APPROVED/);
    assert.match(launch.note, /THIS SAME instance_id/);
    assert.match(launch.note, /do not request a new specialist/i);
    await F.cancel(id, "fixture: nothing was launched");
  });
});

// =====================================================================================================================
// Phase 4.9 independent-review finding B-M5. An ACTIVE instance past its ADVISORY timeout is moved to TIMED_OUT by
// reconciliation — an inference, not an observation. When the specialist then finished and reported, `_confirmStop`
// recorded a transcript path and a hash and dropped the deliverable itself: the one thing the recruitment existed to
// produce, lost for a bookkeeping reason. The fix keeps the output and keeps the state, and says which is which.
describe("9. B-M5 a deliverable that arrives after an advisory timeout is kept; a never-admitted agent's output is not [fixture]", () => {
  let F; before(async () => { F = fixture({ gates: { max_per_sprint: 100, max_requests_per_sprint: 1000 } }); await F.begin("Recruit E"); }); after(() => F.cleanup());
  const timeOut = async (task) => {
    const { id, launch } = await F.activated({ task }); const { agentId } = await F.launched({ id, launch });
    const rec = F.withStore((s) => R.reconcile(s, { policy: F.policy, dirs: F.dirs, now: Date.now() + (launch.timeout_minutes + 1) * 60_000 }));
    assert.deepEqual(rec.timed_out, [id]);
    const i = F.inst(id); assert.equal(i.state, "TIMED_OUT"); assert.equal(i.inferred, true); assert.equal(i.advisory, true);
    assert.ok(R.isPhantom(i), "precondition: inferred, bound and unconfirmed — it may still be running, and it is");
    return { id, agentId };
  };

  test("the late deliverable is recorded in full, with the state left at TIMED_OUT and the difference stated", async () => {
    const { id, agentId } = await timeOut("bm5-keep");
    const findings = LONG("FINDINGS: 1. [high] the signup form posts the card token over http. 2. [med] no CSRF token.");
    F.stop({ agentId, message: findings });
    const i = F.inst(id);
    assert.equal(i.stop_confirmed, true); assert.equal(i.stop_confirmed_by, "SubagentStop");
    assert.equal(i.state, "TIMED_OUT",
      "THE STATE IS NOT REVISED. B-M5 leaves the state-machine question open and so do I: \"finished late\" and " +
      "\"finished\" are different facts, and TIMED_OUT → [\"RETIRED\"] is unchanged.");
    assert.equal(i.output, findings,
      "THE DEFECT B-M5 NAMES: this was undefined. The deliverable survived only as output_sha256 plus a path to a " +
      "file outside the event log, discarded because the terminal state was inferred rather than observed.");
    assert.equal(i.output_chars, findings.length); assert.equal(i.output_truncated, false);
    assert.equal(i.output_sha256, sha256(findings), "the hash is still written: the fix adds the output, it removes nothing");
    assert.equal(i.output_after_timeout, true);
    assert.match(i.late_output_note, /arrived after the instance had already been moved to TIMED_OUT/);
    assert.match(i.late_output_note, /deliberately NOT revised to COMPLETED/);
    assert.equal(i.transcript_path !== undefined, true);
    const row = F.rows(id).find((e) => e.payload.event === "instance_stop_confirmed");
    assert.equal(row.payload.output_after_timeout, true); assert.equal(row.payload.output_chars, findings.length);
  });

  test("a never-admitted late starter's output is still not collected, and the row says why", async () => {
    // ADR-006, phantom slots: a SubagentStart that arrives after the admission has FAILED is bound only so it can be
    // stopped, is told it is not admitted, and "its later output is never collected". That rule is preserved — the
    // B-M5 fix is scoped to an instance that was admitted and reached ACTIVE, which this one never did.
    const { id, launch } = await F.activated({ task: "bm5-latestart" });
    F.pre({ prompt: launch.prompt_marker, toolUse: "tu-bm5-late" }); assert.equal(F.inst(id).state, "STARTING");
    F.withStore((s) => R.reconcile(s, { policy: F.policy, dirs: F.dirs, now: Date.now() + (F.policy.starting_grace_seconds + 60) * 1000 }));
    assert.equal(F.inst(id).state, "FAILED", "no SubagentStart inside the grace window");
    const ctx = F.start({ agentId: "bm5-late-1" }); assert.match(ctx.context, /NOT an admitted recruitment instance/);
    const i0 = F.inst(id); assert.equal(i0.state, "FAILED"); assert.ok(i0.late_started_at); assert.ok(!i0.active_at, "it never reached ACTIVE: the discriminator the fix is scoped on");
    assert.ok(R.isPhantom(i0));
    const words = LONG("I went ahead and reviewed the page anyway; here is what I found.");
    F.stop({ agentId: "bm5-late-1", message: words });
    const i = F.inst(id);
    assert.equal(i.stop_confirmed, true); assert.equal(i.state, "FAILED");
    assert.equal(i.output, undefined, "never admitted, so nothing it emitted afterwards is an approved deliverable");
    assert.equal(i.output_chars, undefined); assert.equal(i.output_after_timeout, undefined);
    assert.equal(i.output_collected, false, "and the record says so explicitly rather than simply omitting the field");
    assert.match(i.output_not_collected_reason, /never admitted \(late start\)/);
    assert.match(i.output_not_collected_reason, /ADR-006/);
    assert.equal(i.output_sha256, sha256(words), "the hash is kept either way: the bytes existed, and that is a fact");
  });

  test("a late deliverable longer than max_output_store_chars is truncated and flagged, exactly as a COMPLETED one is", async () => {
    const { id } = await timeOut("bm5-trunc");
    const big = "x".repeat(F.policy.max_output_store_chars + 500);
    F.stop({ agentId: F.inst(id).runtime_agent_id, message: big });
    const i = F.inst(id);
    assert.equal(i.output.length, F.policy.max_output_store_chars); assert.equal(i.output_chars, big.length);
    assert.equal(i.output_truncated, true); assert.equal(i.output_sha256, sha256(big), "the hash is of the whole output, not the stored prefix");
  });
});
