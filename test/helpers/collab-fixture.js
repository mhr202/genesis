// Shared real-server fixture, extracted verbatim from test/collaboration.test.js so a second suite can drive the
// same path without duplicating it or editing that file. It starts the project's OWN MCP server (mcp/actions.js)
// over stdio against a private store, registry, company directory and gates.json, and synthesises the
// authorization record a Claude Code hook would have written (test/helpers/mcp-client.js). No Claude Code session
// runs here: every row it produces is written by the real tools, but a passing fixture is never a claim about the
// runtime.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openStore } from "../../mcp/store.js";
import { sha256 } from "../../mcp/common.js";
import { startServer } from "./mcp-client.js";
import * as M from "../../mcp/messaging.js";
import * as T from "../../mcp/transport.js";
import * as C from "../../mcp/collaboration.js";

const PROJECT = process.cwd();
const HOOK = (f) => path.join(PROJECT, ".claude", "hooks", f);
let n = 0; export const key = (p = "cl") => `${p}-${++n}-${process.pid}`;
export const S = "S-test";
export const reasonOf = (r) => r.text ?? r.error?.message ?? "";
export const LONG = (s) => (s + " ").padEnd(600, "detail ");

export const PRICING_V0 = `# Pricing\n\n- Weekly newsletter for solo accountants: **$19/month**.\n- Rationale: competitors cluster at $15–25.\n`;
export const PRICING_V1 = `# Pricing\n\n- Weekly newsletter for solo accountants: **$29/month**.\n- Support load: 0.4 h/subscriber/month at $45/h = $1.50.\n- Payment fees: 2.9% + $0.30 = $1.14 at $29.\n- Contribution margin at $29: $26.36 (was $17.56 at $19).\n- Comparable pricing evidence: three incumbents at $25, $29 and $34 (research ev refs).\n`;

// ---------- fixture: private agent tree, registry, company dir, policy and store; real server, real hooks ----------
export function fixture({ messaging = {}, transport = {}, collaboration = {}, recruitment = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-collab-"));
  const stateDir = path.join(root, ".genesis"); fs.mkdirSync(stateDir);
  const companyDir = path.join(root, "company"); fs.mkdirSync(companyDir, { recursive: true });
  fs.writeFileSync(path.join(companyDir, "pricing.md"), PRICING_V0);
  fs.writeFileSync(path.join(companyDir, "prd.md"), `# PRD\n\n- Signup form posts to /subscribe over HTTPS.\n`);
  const dirs = { active: path.join(root, ".claude", "agents"), activated: path.join(root, ".claude", "agents", "genesis-active"), staged: path.join(root, "registry", "specialists"), skills: path.join(root, "registry", "skills"), capabilities: path.join(root, "registry", "capabilities.json") };
  fs.mkdirSync(dirs.active, { recursive: true }); fs.mkdirSync(dirs.staged, { recursive: true }); fs.mkdirSync(dirs.skills, { recursive: true });
  for (const f of fs.readdirSync(path.join(PROJECT, ".claude", "agents"))) if (f.endsWith(".md")) fs.copyFileSync(path.join(PROJECT, ".claude", "agents", f), path.join(dirs.active, f));
  for (const f of fs.readdirSync(path.join(PROJECT, "registry", "specialists"))) fs.copyFileSync(path.join(PROJECT, "registry", "specialists", f), path.join(dirs.staged, f));
  for (const f of fs.readdirSync(path.join(PROJECT, "registry", "skills"))) fs.copyFileSync(path.join(PROJECT, "registry", "skills", f), path.join(dirs.skills, f));
  fs.copyFileSync(path.join(PROJECT, "registry", "capabilities.json"), dirs.capabilities);
  const g = JSON.parse(fs.readFileSync(path.join(PROJECT, "gates.json"), "utf8"));
  g.messaging = { ...g.messaging, ...messaging }; g.transport = { ...g.transport, ...transport };
  g.collaboration = { ...g.collaboration, ...collaboration }; g.recruitment = { ...g.recruitment, ...recruitment };
  const gatesFile = path.join(root, "gates.json"); fs.writeFileSync(gatesFile, JSON.stringify(g, null, 2));
  const env = { GENESIS_STATE_DIR: stateDir, GENESIS_REGISTRY_ROOT: root, GENESIS_GATES_FILE: gatesFile, GENESIS_COMPANY_DIR: companyDir };
  const F = {
    root, stateDir, companyDir, db: path.join(stateDir, "genesis.db"), dirs, gatesFile, env, sprint: null,
    srv: startServer({ stateDir, companyDir, env }),
    policy: C.loadPolicy(gatesFile), mpolicy: M.loadPolicy(gatesFile), tpolicy: T.loadPolicy(gatesFile),
    call: (name, args, opts) => F.srv.call(name, args, opts),
    async restart() { await F.srv.stop(); F.srv = startServer({ stateDir, companyDir, env }); },
    withStore(fn) { const s = openStore(F.db); try { return fn(s); } finally { s.close(); } },
    task(id) { return F.withStore((s) => C.loadTask(s, id)); },
    art(id) { return F.withStore((s) => C.loadArtifact(s, id)); },
    esc(id) { return F.withStore((s) => C.loadEscalation(s, id)); },
    rows(action, filter = () => true) { return F.withStore((s) => s.events({ kind: "lifecycle", limit: 100_000 }).filter((e) => e.action === action && filter(e))); },
    write(rel, text) { fs.writeFileSync(path.join(companyDir, rel), text); return text; },
    hook(file, payload, extraEnv = {}) {
      const r = spawnSync("node", ["--no-warnings", HOOK(file)], { input: JSON.stringify({ cwd: root, ...payload }), encoding: "utf8", env: { ...process.env, ...env, ...extraEnv } });
      let out = null; try { out = JSON.parse(r.stdout); } catch { /* no decision */ }
      return { status: r.status, stdout: r.stdout, stderr: r.stderr, out, decision: out?.hookSpecificOutput?.permissionDecision ?? null, reason: out?.hookSpecificOutput?.permissionDecisionReason ?? "", context: out?.hookSpecificOutput?.additionalContext ?? "" };
    },
    async begin(name = "pricing sprint") { const r = await F.call("begin_sprint", { agent: "atlas", name }); assert.ok(r.ok, r.text); F.sprint = r.data.sprint_id; return F.sprint; },
    // ---- messaging ----
    send(from, to, { type = "QUESTION", task = "pricing", body, as, agentId, ...rest } = {}) {
      return F.call("send_message", { agent: from, to, type, task_id: task, body: body ?? `${from} → ${to} (${type}) about ${task}: ${LONG("the question")}`, idempotency_key: key("snd"), ...rest }, { as: as === undefined ? from : as, agentId });
    },
    read(who, id, { agentId } = {}) { return F.call("read_message", { agent: who, message_id: id }, { as: who, agentId }); },
    ack(who, id, { agentId } = {}) { return F.call("acknowledge_message", { agent: who, message_id: id, idempotency_key: key("ack") }, { as: who, agentId }); },
    // ---- collaboration ----
    open(taskId, owner, { objective = `Lock the price for the weekly newsletter and record the rationale (${taskId}).`, ...rest } = {}) {
      return F.call("open_task", { agent: "atlas", task_id: taskId, owner, objective, idempotency_key: key("tsk"), ...rest });
    },
    request(agent, { task = "pricing", message_id, kind = "evidence", deliverable = "Comparable pricing for three incumbents, with sources.", ...rest } = {}) {
      return F.call("request_contribution", { agent, task_id: task, message_id, kind, deliverable, idempotency_key: key("req"), ...rest }, { as: rest.as ?? agent });
    },
    rev(agent, { task = "pricing", p = "company/pricing.md", summary = "Raised the price and added the support-cost and payment-fee arithmetic.", ...rest } = {}) {
      return F.call("record_revision", { agent, task_id: task, path: p, summary, idempotency_key: key("rev"), ...rest }, { as: rest.as ?? agent });
    },
    review(agent, { artifact_id, verdict = "accepted", findings = "The arithmetic checks out against the cited comparables; the margin line is reproducible.", ...rest } = {}) {
      return F.call("review_revision", { agent, artifact_id, verdict, findings, idempotency_key: key("rvw"), ...rest }, { as: rest.as ?? agent });
    },
    outcome(agent, { task = "pricing", outcome = "completed", summary = "Price locked at $29 with documented assumptions.", ...rest } = {}) {
      return F.call("report_task_outcome", { agent, task_id: task, outcome, summary, idempotency_key: key("out"), ...rest }, { as: rest.as ?? agent });
    },
    close({ task = "pricing", outcome = "completed", rationale = "Closing after the revision was accepted.", ...rest } = {}) {
      return F.call("close_task", { agent: "atlas", task_id: task, outcome, rationale, idempotency_key: key("cls"), ...rest });
    },
    // `missing_information` is REQUIRED by the tool (review finding F7): an absent field used to project the same
    // way as "nothing is missing". The helper's default says something is missing, because the default fixture is
    // a price dispute neither side can settle; pass [] to assert the explicit "nothing further is needed" case.
    escalate(agent, { task = "pricing", question = "Should the price be $19 or $29 for launch?", positions, missing_information = ["A willingness-to-pay signal from real solo accountants at each price point."], attempts = ["Finance challenged the $19 margin in msg 1", "Strategy restated $19 twice without new evidence"], recommended_action = "Run a five-customer willingness-to-pay check before locking either price.", founder_approval_required = false, ...rest } = {}) {
      return F.call("escalate", { agent, task_id: task, question, positions: positions ?? [
        { agent: "strategy", position: "Hold $19: it is the lowest friction entry point for solo accountants.", evidence_refs: [{ type: "artifact", ref: "company/pricing.md" }] },
        { agent: "finance", position: "Move to $29: at $19 support and payment costs leave too little contribution margin." },
      ], missing_information, attempts, recommended_action, founder_approval_required, idempotency_key: key("esc"), ...rest }, { as: rest.as ?? agent });
    },
    // A position attributed to another agent must be corroborated by a message that agent itself sent on the task
    // (review finding F3), so a test that escalates a two-sided dispute first has both sides speak for real.
    async bothSidesSpoke({ task = "pricing" } = {}) {
      const a = await F.send("strategy", "finance", { type: "RECOMMENDATION", task, body: LONG("Hold $19: it is the lowest friction entry point for solo accountants.") });
      assert.ok(a.ok, a.text);
      const b = await F.send("finance", "strategy", { type: "DISAGREEMENT", task, body: LONG("Move to $29: at $19 support and payment costs leave too little contribution margin."), parent_message_id: a.data.message_id });
      assert.ok(b.ok, b.text);
      return { recommendation: a.data, disagreement: b.data, thread_id: b.data.thread_id ?? a.data.thread_id };
    },
    resolve({ escalation_id, resolution = "resolved", rationale = "Finance's margin arithmetic is supported and Strategy's position cites no new evidence.", ...rest } = {}) {
      return F.call("resolve_escalation", { agent: "atlas", escalation_id, resolution, rationale, idempotency_key: key("res"), ...rest });
    },
    cinspect(agent = "atlas", extra = {}) { return F.call("collaboration_inspect", { agent, ...extra }, { as: agent }); },
    // ---- composed: an authenticated question that the recipient actually answers and the asker retrieves ----
    async answeredRequest({ from = "finance", to = "research", task = "pricing", type = "QUESTION", kind = "evidence", deliverable = "Comparable pricing for three incumbents, with sources.", retrieve = true } = {}) {
      const q = await F.send(from, to, { type, task }); assert.ok(q.ok, q.text);
      const req = await F.request(from, { task, message_id: q.data.message_id, kind, deliverable }); assert.ok(req.ok, req.text);
      assert.ok((await F.read(to, q.data.message_id)).ok);
      const a = await F.send(to, from, { type: "RESPONSE", task, parent_message_id: q.data.message_id, body: LONG("Three incumbents price at $25, $29 and $34; sources attached.") });
      assert.ok(a.ok, a.text);
      if (retrieve) assert.ok((await F.read(from, a.data.message_id)).ok);
      return { question: q.data.message_id, answer: a.data.message_id, thread: q.data.thread_id };
    },
    // ---- composed: the full pricing collaboration up to an accepted revision ----
    async pricingCollaboration({ task = "pricing" } = {}) {
      await F.open(task, "strategy");
      const orig = await F.rev("strategy", { task, summary: "Registering the pricing page as it stands before Finance's challenge." });
      assert.ok(orig.ok, orig.text); assert.equal(orig.data.revision, 0);
      const chall = await F.send("finance", "strategy", { type: "DISAGREEMENT", task, body: LONG("At $19 the contribution margin after support time and payment fees is too thin to fund the newsletter.") });
      assert.ok(chall.ok, chall.text);
      const req = await F.request("finance", { task, message_id: chall.data.message_id, kind: "revision", deliverable: "A price with the support-cost and payment-fee arithmetic shown." });
      assert.ok(req.ok, req.text);
      assert.ok((await F.read("strategy", chall.data.message_id)).ok);
      const ev = await F.answeredRequest({ from: "strategy", to: "research", task, kind: "evidence" });
      F.write("pricing.md", PRICING_V1);
      const r1 = await F.rev("strategy", { task, responds_to: [chall.data.message_id], evidence_refs: [{ type: "message", ref: ev.answer }] });
      assert.ok(r1.ok, r1.text); assert.equal(r1.data.revision, 1);
      // Strategy tells Finance the work is done, and Finance retrieves it: that reply is what satisfies the request.
      const done = await F.send("strategy", "finance", { type: "COMPLETION", task, parent_message_id: chall.data.message_id, body: LONG("Revised company/pricing.md to $29 with the support-cost and payment-fee arithmetic shown.") });
      assert.ok(done.ok, done.text);
      assert.ok((await F.read("finance", done.data.message_id)).ok);
      return { artifact_id: r1.data.artifact_id, challenge: chall.data.message_id, evidence: ev, revision: r1.data, completion: done.data.message_id, task };
    },
    // ---- Phase 4.2 recruitment, through the real tools and hooks ----
    async approvedSpecialist({ role = "security-reviewer", task = "landing-page", agent = "product" } = {}) {
      const r = await F.call("request_specialist", { agent, task_id: task, required_capabilities: ["security-threat-modeling"], reason: "The landing page takes signups and payment links; it needs an independent security review before deploy.", expected_deliverable: "A prioritised findings table with severities and recommended controls.", idempotency_key: key("sreq") });
      assert.ok(r.ok, r.text);
      const v = await F.call("review_recruitment", { agent: "atlas", instance_id: r.data.instance_id, outcome: "APPROVED", role_id: role, reason: "fixture approval", idempotency_key: key("srev") });
      assert.ok(v.ok, v.text);
      const a = await F.call("activate_specialist", { agent: "atlas", instance_id: r.data.instance_id, idempotency_key: key("sact") });
      assert.ok(a.ok, a.text);
      return { id: r.data.instance_id, launch: a.data.launch, role, task };
    },
    async activeSpecialist(opts = {}) {
      const { id, launch, role, task } = await F.approvedSpecialist(opts);
      const session = opts.session ?? S; const toolUse = `tu-${++n}`; const agentId = `a${sha256(id + session).slice(0, 16)}`;
      const p = F.hook("agent.js", { hook_event_name: "PreToolUse", session_id: session, tool_name: "Agent", tool_use_id: toolUse, tool_input: { description: "fixture launch", prompt: `Review the landing page. ${launch.prompt_marker}`, subagent_type: launch.subagent_type } });
      assert.equal(p.decision, null, `admission should be silent, got: ${p.reason}`);
      F.hook("agent.js", { hook_event_name: "PostToolUse", session_id: session, tool_name: "Agent", tool_use_id: toolUse, tool_input: { description: "fixture launch", prompt: "", subagent_type: launch.subagent_type }, tool_response: { isAsync: true, status: "async_launched", agentId, resolvedModel: "claude-opus-5" } });
      F.hook("log.js", { hook_event_name: "SubagentStart", session_id: session, agent_id: agentId, agent_type: launch.subagent_type });
      return { id, agentId, role, task, session };
    },
    async cleanup() { await F.srv.stop(); if (process.env.KEEP_FIXTURE) { console.error("KEEP " + F.db); return; } fs.rmSync(root, { recursive: true, force: true }); },
  };
  return F;
}
export const withF = (opts, fn) => async () => { const F = fixture(opts); try { await fn(F); } finally { await F.cleanup(); } };
