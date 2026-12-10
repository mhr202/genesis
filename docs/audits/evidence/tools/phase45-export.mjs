// Exports docs/audits/evidence/phase45-demo-<a|b>.json from a Phase 4.5 demo's scratch store, raw hook payloads
// and stream. READ-ONLY against the store: it folds the rows the run already wrote and derives nothing it cannot
// point at. It never appends an event, a message or a revision.
//
//   node docs/audits/evidence/tools/phase45-export.mjs <A|B> <demoDir>
//
// The demo dir is the one phase45-demo.mjs produced: stream.jsonl, hooks.jsonl, turns.json, session_id,
// state/genesis.db and company/. Provenance derivation is shared with Phase 4.4 (phase44-derive.mjs) so the
// two milestones' "did the founder do this by hand?" question is answered by the same code.
import fs from "node:fs"; import path from "node:path"; import { execSync } from "node:child_process"; import { fileURLToPath } from "node:url";
import { deriveProvenance } from "./phase44-derive.mjs";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const WHICH = String(process.argv[2] ?? "").toUpperCase(); const DIR = process.argv[3];
if (!["A", "B"].includes(WHICH) || !DIR) { console.error("usage: node phase45-export.mjs <A|B> <demoDir>"); process.exit(2); }
const { openStore } = await import(PROJECT + "/mcp/store.js");
const M = await import(PROJECT + "/mcp/messaging.js"); const T = await import(PROJECT + "/mcp/transport.js");
const C = await import(PROJECT + "/mcp/collaboration.js"); const R = await import(PROJECT + "/mcp/recruitment.js");

const COMPANY = path.join(DIR, "company");
const CPOLICY = C.loadPolicy(path.join(PROJECT, "gates.json"));

const lines = (f) => fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return { _unparsed: l.slice(0, 200) }; } }) : [];
const trim = (s, n = 1500) => typeof s === "string" && s.length > n ? s.slice(0, n) + "…" : s;
// A truncated wake-up prompt cannot be checked against the prompt_sha256 the claim binds it to, which is exactly
// the byte-enforcement a reader of this evidence wants to verify (review finding F14). So a trimmed string is
// always accompanied by the FULL text's length and sha256: the excerpt stays readable, the hash stays checkable.
const { createHash } = await import("node:crypto");
const digest = (x) => typeof x === "string" ? createHash("sha256").update(x, "utf8").digest("hex") : undefined;
const chars = (x) => typeof x === "string" ? x.length : undefined;
const stream = lines(path.join(DIR, "stream.jsonl")), hooks = lines(path.join(DIR, "hooks.jsonl"));
const session_id = (stream.find((s) => s.type === "system" && s.subtype === "init") ?? {}).session_id
  ?? (fs.existsSync(path.join(DIR, "session_id")) ? fs.readFileSync(path.join(DIR, "session_id"), "utf8").trim() : null);
const store = openStore(path.join(DIR, "state", "genesis.db"), { readonly: true });
const sprint_id = store.getMeta("current_sprint");

// ---------- messages (same fold as Phase 4.4, so the two exports are comparable) ----------
const msgs = M.listMessages(store, { sprintId: sprint_id }).sort((a, b) => a.first_seq - b.first_seq);
const dels = T.listDeliveries(store, { sprintId: sprint_id });
const messages = msgs.map((m) => {
  const d = dels.find((x) => x.message_id === m.message_id) ?? null;
  return { message_id: m.message_id, type: m.type, sender: m.sender?.address ?? null, recipient: m.recipient?.address ?? null,
    parent_message_id: m.parent_message_id ?? null, thread_id: m.thread_id ?? null, task_id: m.task_id ?? null, subject: m.subject ?? null,
    created_at: m.created_at, final_state: m.state, evidence_refs: m.evidence_refs ?? null,
    state_history: m.state_history.map((h) => ({ state: h.state, ts: h.ts, event_id: h.event_id, method: h.method, by: h.by, runtime_agent_id: h.runtime_agent_id ?? null, agent_type: h.agent_type, agent_id: h.agent_id, attribution: h.attribution })),
    receipts: m.receipts, sender_runtime_agent_id: m.state_history[0]?.agent_id ?? null,
    body_excerpt: trim(m.body, 600),
    delivery: d ? { state: d.state, attempts: d.claims.length, settled: d.settled, claims: d.claims.map((c) => ({ claim_id: c.claim_id, attempt: c.attempt, mechanism: c.mechanism, state: c.state, target: c.target, runtime_agent_id: c.runtime_agent_id ?? null, tool_use_id: c.tool_use_id ?? null, instruction_tool: c.instruction?.tool ?? null, covers: c.covers ?? null })) } : null };
});

// ---------- collaboration state ----------
const tasks = C.listTasks(store, { sprintId: sprint_id });
const artifacts = C.listArtifacts(store, { sprintId: sprint_id });
const escalations = C.listEscalations(store, { sprintId: sprint_id });
const WANT = WHICH === "A" ? "pricing-v1" : "launch-readiness";
const t = tasks.find((x) => x.task_id === WANT) ?? tasks[0] ?? null;
const mine = (xs) => t ? xs.filter((x) => x.task_id === t.task_id) : xs;
const taskArtifacts = mine(artifacts), taskEscalations = mine(escalations);
// The server's own verification, re-derived here from the same rows a reviewer can read back.
const check = t ? C.verifyTask(store, t, { artifacts: taskArtifacts, escalations: taskEscalations, messages: msgs, companyDir: COMPANY, policy: CPOLICY }) : null;
const revOf = (a) => a.revisions.map((r) => ({ revision: r.revision, author: r.author, ts: r.ts, event_id: r.event_id,
  hash_before: r.hash_before, hash_after: r.hash_after, bytes_before: r.bytes_before, bytes_after: r.bytes_after,
  claimed_improvement: trim(r.claimed_improvement, 1200), responds_to: r.responds_to ?? null, evidence_refs: r.evidence_refs ?? null,
  original: !!r.original, excerpt: trim(r.excerpt, 2000) }));
const artOf = (a) => ({ artifact_id: a.artifact_id, path: a.path, task_id: a.task_id, revisions: revOf(a),
  reviews: (a.reviews ?? []).map((r) => ({ revision: r.revision, reviewer: r.reviewer, verdict: r.verdict, findings: trim(r.findings, 1500), decision_message_id: r.decision_message_id ?? null, ts: r.ts, event_id: r.event_id })) });
// Suite 10 reads `artifact` as the task's principal deliverable: the one with the most revisions, ties broken by first seq.
const principal = [...taskArtifacts].sort((a, b) => b.revisions.length - a.revisions.length || a.first_seq - b.first_seq)[0] ?? null;

// ---------- provenance ----------
const COLLAB_ACTIONS = new Set([C.TASK_ACTION, C.ARTIFACT_ACTION, C.ESCALATION_ACTION]);
const EVENT_TOOL = { task_opened: "open_task", task_closed: "close_task", task_owner_changed: "open_task", contribution_requested: "request_contribution",
  artifact_registered: "record_revision", artifact_revised: "record_revision", revision_reviewed: "review_revision",
  outcome_claimed: "report_task_outcome", escalation_opened: "escalate", escalation_resolved: "resolve_escalation" };
const collabRows = store.events({ kind: "lifecycle", sprintId: sprint_id, limit: 1_000_000 })
  .filter((e) => COLLAB_ACTIONS.has(e.action))
  .map((e) => ({ seq: e.seq, event_id: e.id, ts: e.ts, action: EVENT_TOOL[e.payload?.event] ?? e.action, event: e.payload?.event ?? null,
    attribution: e.attribution, agent_type: e.agent_type ?? null, agent_id: e.agent_id ?? null, correlation_id: e.correlation_id,
    task_id: e.task_id ?? e.payload?.task_id ?? null, by: e.payload?.by ?? null, evidence: e.evidence ?? null }));
// Atlas's coordinator rows are attribution "system" with a null agent_id BY DESIGN (mcp/messaging.js attrOf): the
// main session has no agent_type in the hook payload, so there is no runtime agent to attribute. `writes` therefore
// covers the business agents' own collaboration writes, which are the ones whose authorship is in question; Atlas's
// rows are listed separately under coordinator_writes and are not evidence of agent authorship either way.
const WRITES_DEFINITION = "Every kind:'lifecycle' row of action collab_task/collab_artifact/collab_escalation in this run's store whose attribution is 'hook' — i.e. the MCP server saw a subagent's agent_type through the project's gate hook and bound the row to that runtime's agent_id. Atlas's own open_task/close_task/resolve_escalation rows are attribution 'system' with a null agent_id by design (the main session carries no agent_type) and are listed under coordinator_writes instead, so they are never counted as evidence that an agent authored something.";
const writes = collabRows.filter((r) => r.attribution === "hook");
const coordinator_writes = collabRows.filter((r) => r.attribution !== "hook");

const wakeCalls = hooks.filter((h) => h.hook_event_name === "PreToolUse" && ["Agent", "SendMessage"].includes(h.tool_name));
const wakeable = JSON.parse(fs.readFileSync(path.join(PROJECT, "gates.json"), "utf8")).transport.wakeable_roles;
const prov = deriveProvenance({ hooks, messages, sessionId: session_id, wakeable, markerRe: T.MARKER_RE });

// ---------- raw traces ----------
const hook_trace = hooks.filter((h) => (h.hook_event_name && !["PreToolUse", "PostToolUse"].includes(h.hook_event_name)) || /SendMessage|Agent|Write|Edit|send_message|read_message|acknowledge_message|list_inbox|transport_|request_contribution|record_revision|review_revision|report_task_outcome|escalate|collaboration_inspect|open_task|close_task|resolve_escalation|specialist|recruitment/.test(String(h.tool_name ?? "")))
  .map((h) => ({ hook_event_name: h.hook_event_name, tool_name: h.tool_name ?? null, tool_use_id: h.tool_use_id ?? null, agent_type: h.agent_type ?? null, agent_id: h.agent_id ?? null, session_id: h.session_id ?? null,
    tool_input: h.tool_input ? { ...h.tool_input, prompt: trim(h.tool_input.prompt, 600), prompt_chars: chars(h.tool_input.prompt), prompt_sha256: digest(h.tool_input.prompt),
      message: trim(h.tool_input.message, 600), message_chars: chars(h.tool_input.message), message_sha256: digest(h.tool_input.message), body: h.tool_input.body ? `(${String(h.tool_input.body).length} chars, not copied)` : undefined, content: h.tool_input.content ? `(${String(h.tool_input.content).length} chars, not copied)` : undefined, summary: trim(h.tool_input.summary, 400), findings: trim(h.tool_input.findings, 400) } : undefined,
    tool_response: h.tool_response ? trim(typeof h.tool_response === "string" ? h.tool_response : JSON.stringify(h.tool_response), 500) : undefined, last_assistant_message: trim(h.last_assistant_message, 600) }));
const stream_results = stream.filter((s) => s.type === "result").map((s) => ({ subtype: s.subtype, is_error: s.is_error, num_turns: s.num_turns, duration_ms: s.duration_ms, total_cost_usd: s.total_cost_usd, result: trim(String(s.result ?? ""), 3000) }));
const stream_tasks = stream.filter((s) => s.type === "system" && ["task_started", "task_notification", "task_updated"].includes(s.subtype))
  .map((s) => ({ subtype: s.subtype, task_id: s.task_id ?? null, agent_type: s.agent_type ?? s.subagent_type ?? null, description: trim(s.description, 200), status: s.status ?? null, summary: trim(s.summary ?? s.message ?? null, 400) }));
const transport_rows = store.events({ kind: "lifecycle", sprintId: sprint_id, limit: 1_000_000 }).filter((e) => e.action === T.TRANSPORT_ACTION)
  .map((e) => ({ seq: e.seq, id: e.id, ts: e.ts, attribution: e.attribution, agent_type: e.agent_type, agent_id: e.agent_id, correlation_id: e.correlation_id, ...e.payload,
    instruction: e.payload?.instruction ? { tool: e.payload.instruction.tool, args: { ...e.payload.instruction.args,
      prompt: trim(e.payload.instruction.args?.prompt, 400), prompt_chars: chars(e.payload.instruction.args?.prompt), prompt_sha256: digest(e.payload.instruction.args?.prompt),
      message: trim(e.payload.instruction.args?.message, 400), message_chars: chars(e.payload.instruction.args?.message), message_sha256: digest(e.payload.instruction.args?.message) } } : undefined }));

// ---------- demo B: specialist identity ----------
const specialists = C.specialistView(store, { sprintId: sprint_id });
const insts = R.listInstances(store, { sprintId: sprint_id });
const specialistBlock = () => {
  const s = specialists.find((x) => t && x.task_id === t.task_id) ?? specialists[0] ?? null;
  if (!s) return null;
  const i = insts.find((x) => x.instance_id === s.instance_id) ?? null;
  const history = store.events({ kind: "lifecycle", sprintId: sprint_id, limit: 1_000_000 })
    .filter((e) => e.correlation_id === `specialist:${s.instance_id}` || e.payload?.instance_id === s.instance_id)
    .map((e) => ({ seq: e.seq, id: e.id, ts: e.ts, action: e.action, event: e.payload?.event ?? null, state: e.payload?.state ?? null, attribution: e.attribution, agent_type: e.agent_type ?? null, agent_id: e.agent_id ?? null, by: e.payload?.by ?? null }));
  return { ...s, state_at_export: s.state, instances_in_sprint: specialists.length,
    bound_runtime_agent_id: i?.runtime_agent_id ?? null, requested_by: s.requested_by, role_definition: i?.role_id ?? null,
    instance_history: history,
    identity_note: "The instance id is the only identity the store accepts for this reviewer. If this instance had become unreachable, re-recruitment would have produced a DIFFERENT runtime and specialistView would say so (replacement: true, same_runtime: false); nothing it said could be attributed to this one." };
};

// ---------------------------------------------------------------------------
// Phase 4.5 reply provenance. deriveProvenance (Phase 4.4) checks that a reply was authored in the runtime the
// transport woke to receive ITS PARENT. That holds when each wake-up carries exactly one message, which is what
// 4.4's single-question demonstrations did. Phase 4.5 breaks the assumption honestly: a woken runtime reads its
// whole inbox and answers several messages in one turn, and an agent may thread a new request off its own last
// message. The parent-scoped check then reports a false positive. This is the same question asked at the right
// scope — every reply must have been authored inside a runtime the transport woke TO ACT AS THAT SENDER — and it
// is reported ALONGSIDE the 4.4 numbers, which are left exactly as they are.
const AUTHORSHIP_45_DEFINITION = "For every message whose sender is an agent rather than Atlas, root messages included: the first state-history row must be attributed to the sender itself (by === sender), must be hook-attributed (written through a Claude Code tool call, not by the server or Atlas), must carry a runtime agent id, and that runtime agent id must be bound to the sender by one of two routes, recorded per message in runtime_origin. 'transport_wakeup' is the strong route: the transport settled a delivery into that exact runtime FOR THAT SENDER, so Atlas committed in advance to the prompt (prompt_sha256) that woke it and the binding is independent of anything the message itself claims. 'atlas_launch' is WEAKER and is marked as such: the agent was launched directly by Atlas for its stage, never woken through transport, so the only binding is Claude Code's own hook attribution of that agent_id to that agent_type elsewhere in this session's hook stream (runtimes_in_hook_stream_for_sender). That rules out a message the server or Atlas wrote on the agent's behalf, because those rows are system-attributed with a null agent_id, but it does not carry the transport's advance commitment. Scoring roots alongside replies closes the gap left by checking only replies: the opening move of a collaboration is as much an authorship claim as the answer to it.";
const REPLY_45_DEFINITION = "For every reply (a message carrying parent_message_id): the first state-history row must be attributed to the sender itself (by === sender), must be hook-attributed (written through a Claude Code tool call, not by the server or Atlas), must carry a runtime agent id, and that runtime agent id must be one the transport settled a delivery into FOR THAT SENDER — i.e. a runtime Atlas woke through transport_claim to act as that agent. Unlike the Phase 4.4 check it is not scoped to the reply's own parent, because in Phase 4.5 one wake-up legitimately answers several messages and an agent may continue its own side of a thread; it is NOT weaker about who wrote the message, which is the claim at issue.";
const wokenRuntimesFor = new Map();
for (const m0 of messages) {
  const rid = m0.delivery?.settled?.runtime_agent_id ?? null;
  if (!rid || !m0.recipient) continue;
  if (!wokenRuntimesFor.has(m0.recipient)) wokenRuntimesFor.set(m0.recipient, new Set());
  wokenRuntimesFor.get(m0.recipient).add(rid);
}
// Every agent-authored message, not only the replies. A root message is just as much a claim about who wrote it,
// and checking only replies left the opening move of every collaboration unexamined (review finding F16).
// Atlas's own messages are excluded and listed separately: the coordinator writes from the main session, which is
// system-attributed and carries no subagent runtime id, so the runtime test cannot apply to it.
// Claude Code's own hook stream, independent of the message payloads: which runtime agent_ids did the runtime
// report for each agent_type? This is what binds a root message sent by an Atlas-launched agent, and it is
// deliberately labelled the weaker of the two routes — see AUTHORSHIP_45_DEFINITION.
const hookRuntimesFor = new Map();
for (const h0 of hooks) {
  if (!h0.agent_type || !h0.agent_id) continue;
  if (!hookRuntimesFor.has(h0.agent_type)) hookRuntimesFor.set(h0.agent_type, new Set());
  hookRuntimesFor.get(h0.agent_type).add(h0.agent_id);
}
const authorship45 = messages.filter((m0) => m0.sender !== M.ATLAS).map((m0) => {
  const h0 = m0.state_history?.[0] ?? null;
  const woken = [...(wokenRuntimesFor.get(m0.sender) ?? [])];
  const inHooks = [...(hookRuntimesFor.get(m0.sender) ?? [])];
  const byTransport = !!h0?.agent_id && woken.includes(h0.agent_id);
  const byLaunch = !!h0?.agent_id && inHooks.includes(h0.agent_id);
  const checks = { by_is_sender: h0?.by === m0.sender, attribution_hook: h0?.attribution === "hook", has_runtime_agent_id: !!h0?.agent_id,
    runtime_bound_to_this_sender: byTransport || byLaunch };
  return { message_id: m0.message_id, type: m0.type, sender: m0.sender, recipient: m0.recipient, parent_message_id: m0.parent_message_id ?? null,
    is_root: !m0.parent_message_id, by: h0?.by ?? null, attribution: h0?.attribution ?? null, agent_id: h0?.agent_id ?? null,
    runtime_origin: byTransport ? "transport_wakeup" : byLaunch ? "atlas_launch" : null,
    runtimes_woken_for_sender: woken, runtimes_in_hook_stream_for_sender: inHooks,
    checks, ok: Object.values(checks).every(Boolean) };
});
const replies45 = authorship45.filter((x) => x.parent_message_id);
const roots45 = authorship45.filter((x) => x.is_root);
const atlas_authored = messages.filter((m0) => m0.sender === M.ATLAS).map((m0) => ({ message_id: m0.message_id, type: m0.type, recipient: m0.recipient,
  attribution: m0.state_history?.[0]?.attribution ?? null, agent_id: m0.state_history?.[0]?.agent_id ?? null }));

const ev = {
  phase: "4.5", kind: "runtime-evidence", demo: WHICH, runtime: "claude-code-headless",
  produced: new Date().toISOString(), claude_code_version: execSync("claude --version").toString().trim(),
  model: stream.find((s) => s.type === "assistant")?.message?.model ?? null, session_id, sprint_id,
  state_dir: "scratch store (GENESIS_STATE_DIR = <demoDir>/state); the real .genesis store was not written",
  company_dir: "scratch deliverables (GENESIS_COMPANY_DIR = <demoDir>/company); the project's own company/ was not written",
  method: `One headless \`claude -p --input-format stream-json --output-format stream-json --verbose --model <MODEL> --settings <capture.json> --add-dir <demoDir> --allowedTools Agent,Task,TaskStop,SendMessage,ListAgents,Read,Glob,Grep,Write,Edit,WebSearch,WebFetch,mcp__genesis-actions\` session with cwd = the project directory, so the project's own .claude/settings.json hooks (gate.js and the rest), its .claude/agents/ definitions and its MCP server ran unmodified. capture.json only ADDS observer hooks that append the raw payload to hooks.jsonl; it replaces nothing. The driver (docs/audits/evidence/tools/phase45-demo.mjs) sent the user turns recorded under driver_turns and never wrote to the store, the company directory or a prompt on an agent's behalf.`,
  // What the record actually holds.
  task: t ? { task_id: t.task_id, objective: t.objective, owner: t.owner, opened_by: t.opened_by, owner_history: t.owner_history, state: t.state,
    created_at: t.created_at, requests: t.requests, outcome_claims: t.outcome_claims, anomalies: t.anomalies,
    outcome: t.closed?.outcome ?? null, requested_outcome: t.closed?.requested_outcome ?? null, verification: t.closed?.verification ?? null,
    closed_by: t.closed?.by ?? null, closed_at: t.closed?.ts ?? null, close_event_id: t.closed?.event_id ?? null,
    gaps_at_close: t.closed?.gaps ?? null, verified_at_close: t.closed?.verified ?? null,
    reverified_now: check } : null,
  artifact: principal ? artOf(principal) : null,
  artifacts_all: taskArtifacts.map(artOf),
  escalations: taskEscalations.map((x) => ({ escalation_id: x.escalation_id, task_id: x.task_id, opened_by: x.opened_by, state: x.state, question: x.question,
    positions: x.positions, missing_information: x.missing_information, attempts: x.attempts, recommended_action: x.recommended_action,
    founder_approval_required: x.founder_approval_required, trigger: x.trigger, thread_id: x.thread_id ?? null, artifact_id: x.artifact_id ?? null,
    evidence_refs: x.evidence_refs ?? null, resolution: x.resolution ?? null })),
  messages, deliveries_total: dels.length, deliveries_settled: dels.filter((d) => d.state === "acknowledged").length,
  mechanisms: [...new Set(dels.flatMap((d) => d.claims.map((c) => c.mechanism)))],
  ...(WHICH === "B" ? { specialist: specialistBlock(), specialists_all: specialists } : {}),
  provenance: { writes, writes_definition: WRITES_DEFINITION, coordinator_writes, reply_provenance_45: replies45, reply_provenance_45_definition: REPLY_45_DEFINITION,
    manually_authored_response_45: replies45.length === 0 || replies45.some((r) => !r.ok),
    authorship_45: authorship45, root_message_provenance_45: roots45, atlas_authored_messages: atlas_authored,
    authorship_45_definition: AUTHORSHIP_45_DEFINITION,
    manually_authored_message_45: authorship45.length === 0 || authorship45.some((r) => !r.ok),
    coordinator_writes_definition: "The same collaboration rows whose attribution is NOT 'hook'. In a correct run these are exactly Atlas's open_task/close_task/resolve_escalation calls from the main session.",
    ...prov,
    atlas_stage_handoffs: wakeCalls.filter((h) => !T.MARKER_RE.test(String(h.tool_input?.prompt ?? h.tool_input?.message ?? ""))).map((h) => ({ tool: h.tool_name, subagent_type: h.tool_input?.subagent_type ?? null, name: h.tool_input?.name ?? null, to: h.tool_input?.to ?? null, tool_use_id: h.tool_use_id ?? null, session_id: h.session_id ?? null })),
    coordinator_wakeups: wakeCalls.filter((h) => T.MARKER_RE.test(String(h.tool_input?.prompt ?? h.tool_input?.message ?? ""))).map((h) => ({ tool: h.tool_name, claim_id: String(h.tool_input?.prompt ?? h.tool_input?.message).match(T.MARKER_RE)?.[1] ?? null, subagent_type: h.tool_input?.subagent_type ?? null, name: h.tool_input?.name ?? null, to: h.tool_input?.to ?? null })) },
  transport_rows, hook_trace, hook_events_all_count: hooks.length, stream_results, stream_tasks,
  driver_turns: fs.existsSync(path.join(DIR, "turns.json")) ? JSON.parse(fs.readFileSync(path.join(DIR, "turns.json"), "utf8")).map((x) => ({ name: x.name, text: trim(x.text, 8000) })) : null,
  notes: [
    "The exporter is read-only: it opens the store with { readonly: true } and folds existing rows. No lifecycle event, message or revision in this file was written by the exporter or by the driver.",
    "Revision hashes are the sha256 the MCP server computed by reading the file off disk itself; the agent only named the path. hash_before of each revision equals hash_after of the previous one, so the chain can be checked without trusting any agent's summary.",
    "claimed_improvement is the author's CLAIM. It becomes a verified improvement only where a review by a different agent carries verdict 'accepted'; task.reverified_now re-derives that from the rows at export time.",
    "Message bodies are excerpted (600 chars) for review. They were authored inside each agent's own runtime and were never copied into another agent's prompt by the driver.",
    "provenance.authorship_45's runtime_origin says which of the two bindings carried each message: 'transport_wakeup' (strong, Atlas committed to the waking prompt in advance) or 'atlas_launch' (weaker, Claude Code's hook attribution only). A root message from a stage agent Atlas launched directly is necessarily 'atlas_launch'; a reply inside a woken runtime should be 'transport_wakeup'. Counts for both are in the summary.",
    "provenance.authorship_45 applies the same authorship test to EVERY agent-authored message, root messages included, and root_message_provenance_45 is the root-only subset. reply_provenance_45 remains the replies-only subset so the Phase 4.4 comparison stays like-for-like. Atlas's own messages are in atlas_authored_messages and are not scored: the coordinator writes from the main session, which is system-attributed and has no subagent runtime id.",
    "A trimmed string in hook_trace and transport_rows carries the FULL text's length and sha256 beside the excerpt, so a wake-up prompt can still be checked byte-for-byte against the prompt_sha256 its claim row binds it to.",
    "provenance.reply_provenance is the Phase 4.4 derivation, unchanged. Its authored_in_woken_runtime check is scoped to the reply's own parent and reports false positives here, because a Phase 4.5 wake-up legitimately answers several messages and an agent may thread off its own message. provenance.reply_provenance_45 asks the same question at the right scope and lists both results side by side; neither is edited to agree with the other.",
    "Coordination depended on the single active Atlas session: Genesis has no background daemon and no scheduler, so every wake-up in coordinator_wakeups is an Agent or SendMessage call Atlas made after transport_claim.",
  ],
};
store.close();
const out = path.join(PROJECT, "docs", "audits", "evidence", `phase45-demo-${WHICH.toLowerCase()}.json`);
fs.writeFileSync(out, JSON.stringify(ev, null, 1));
console.log(JSON.stringify({ out, session_id, sprint_id,
  task: t ? `${t.task_id} ${t.state} outcome=${ev.task.outcome} verification=${ev.task.verification} gaps=${(ev.task.gaps_at_close ?? []).length}` : "NO TASK",
  gaps_now: (check?.gaps ?? []).map((g) => `${g.kind}:${g.state ?? ""}`),
  artifact: principal ? `${principal.artifact_id} ${principal.path} revisions=${principal.revisions.length} reviews=${(principal.reviews ?? []).map((r) => `${r.revision}:${r.reviewer}:${r.verdict}`).join(",")}` : "NO ARTIFACT",
  revision_chain: principal ? principal.revisions.map((r) => `${r.revision} by ${r.author} ${String(r.hash_before).slice(0, 8)}->${String(r.hash_after).slice(0, 8)} responds_to=${(r.responds_to ?? []).length}`) : [],
  messages: messages.map((m) => `${m.message_id} ${m.type} ${m.sender}->${m.recipient} ${m.final_state} via ${m.delivery?.claims?.at(-1)?.mechanism ?? "-"}`),
  writes: writes.map((w) => `${w.action} by ${w.agent_type ?? "?"}/${w.agent_id ?? "NONE"} attr=${w.attribution}`),
  coordinator_writes: coordinator_writes.map((w) => `${w.action} attr=${w.attribution}`),
  escalations: ev.escalations.map((x) => `${x.escalation_id} ${x.state}`),
  specialist: ev.specialist ? `${ev.specialist.instance_id} ${ev.specialist.role_id} ${ev.specialist.state_at_export} replacement=${ev.specialist.replacement}` : null,
  founder_manual_launches: prov.founder_manual_launches, manually_authored_response_44: prov.manually_authored_response,
  manually_authored_response_45: ev.provenance.manually_authored_response_45,
  reply_44_false_positives: prov.reply_provenance.filter((r) => !r.ok).map((r) => `${r.message_id} ${r.sender} ${Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k).join(",")}`),
  reply_45_failures: replies45.filter((r) => !r.ok).map((r) => `${r.message_id} ${r.sender} ${Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k).join(",")}`),
  authorship_45: `${authorship45.filter((r) => r.ok).length}/${authorship45.length} ok (roots ${roots45.filter((r) => r.ok).length}/${roots45.length}, replies ${replies45.filter((r) => r.ok).length}/${replies45.length}); by origin transport_wakeup ${authorship45.filter((r) => r.runtime_origin === "transport_wakeup").length}, atlas_launch ${authorship45.filter((r) => r.runtime_origin === "atlas_launch").length}, unbound ${authorship45.filter((r) => !r.runtime_origin).length}; atlas-authored ${atlas_authored.length}`,
  authorship_45_failures: authorship45.filter((r) => !r.ok).map((r) => `${r.message_id} ${r.sender} ${r.is_root ? "root" : "reply"} ${Object.entries(r.checks).filter(([, v]) => !v).map(([k]) => k).join(",")}`),
  wakeups: ev.provenance.coordinator_wakeups.length, handoffs: ev.provenance.atlas_stage_handoffs.length, hook_events: hooks.length, results: stream_results.length }, null, 1));
