// Exports docs/audits/evidence/phase44-demo-a.json from the demo-A scratch store, raw hook payloads and the stream.
// Read-only against the store. Usage: node docs/audits/evidence/tools/phase44-export-a.mjs <demo dir>
// (the demo dir holds stream.jsonl, hooks.jsonl, turns.json and state/genesis.db from the headless run).
import fs from "node:fs"; import path from "node:path"; import { execSync } from "node:child_process"; import { fileURLToPath } from "node:url";
import { deriveProvenance } from "./phase44-derive.mjs";
const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", ".."); const DIR = process.argv[2];
const { openStore } = await import(PROJECT + "/mcp/store.js");
const M = await import(PROJECT + "/mcp/messaging.js"); const T = await import(PROJECT + "/mcp/transport.js");
const lines = (f) => fs.existsSync(f) ? fs.readFileSync(f, "utf8").split("\n").filter((l) => l.trim()).map((l) => { try { return JSON.parse(l); } catch { return { _unparsed: l.slice(0, 200) }; } }) : [];
const stream = lines(path.join(DIR, "stream.jsonl")), hooks = lines(path.join(DIR, "hooks.jsonl"));
const init = stream.find((s) => s.type === "system" && s.subtype === "init"); const session_id = init?.session_id;
const store = openStore(path.join(DIR, "state", "genesis.db"), { readonly: true });
const sprint_id = store.getMeta("current_sprint");
const msgs = M.listMessages(store, { sprintId: sprint_id }).sort((a, b) => a.first_seq - b.first_seq);
const dels = T.listDeliveries(store, { sprintId: sprint_id });
const trim = (s, n = 1500) => typeof s === "string" && s.length > n ? s.slice(0, n) + "…" : s;
const messages = msgs.map((m) => {
  const d = dels.find((x) => x.message_id === m.message_id) ?? null;
  const del = m.state_history.find((h) => h.state === "DELIVERED"), ack = m.state_history.find((h) => h.state === "ACKNOWLEDGED");
  return { message_id: m.message_id, type: m.type, sender: m.sender?.address ?? null, recipient: m.recipient?.address ?? null, parent_message_id: m.parent_message_id ?? null, thread_id: m.thread_id ?? null, task_id: m.task_id ?? null,
    created_at: m.created_at, final_state: m.state, state_history: m.state_history.map((h) => ({ state: h.state, ts: h.ts, event_id: h.event_id, method: h.method, by: h.by, runtime_agent_id: h.runtime_agent_id ?? null, agent_type: h.agent_type, agent_id: h.agent_id, attribution: h.attribution })),
    receipts: m.receipts, sender_runtime_agent_id: m.state_history[0]?.agent_id ?? null,
    delivered_by_runtime_agent_id: del?.runtime_agent_id ?? null, delivered_method: del?.method ?? null, acknowledged_by_runtime_agent_id: ack?.runtime_agent_id ?? null, acknowledged_method: ack?.method ?? null,
    body_excerpt: trim(m.body, 400),
    delivery: d ? { message_id: d.message_id, state: d.state, attempts: d.claims.length, settled: d.settled, claims: d.claims.map((c) => ({ claim_id: c.claim_id, attempt: c.attempt, mechanism: c.mechanism, state: c.state, target: c.target, runtime_agent_id: c.runtime_agent_id ?? null, tool_use_id: c.tool_use_id ?? null, instruction_tool: c.instruction?.tool ?? null, prompt_sha256: c.prompt_sha256 ?? c.prompt_hash ?? null, covers: c.covers ?? null, history: c.history })) } : null };
});
const wakeCalls = hooks.filter((h) => h.hook_event_name === "PreToolUse" && ["Agent", "SendMessage"].includes(h.tool_name));
const hook_trace = hooks.filter((h) => h.hook_event_name && h.hook_event_name !== "PreToolUse" && h.hook_event_name !== "PostToolUse" || /SendMessage|Agent|send_message|read_message|acknowledge_message|list_inbox|transport_/.test(String(h.tool_name ?? "")))
  .map((h) => ({ hook_event_name: h.hook_event_name, ts: h._ts ?? h.ts ?? null, tool_name: h.tool_name ?? null, tool_use_id: h.tool_use_id ?? null, agent_type: h.agent_type ?? null, agent_id: h.agent_id ?? null, session_id: h.session_id ?? null,
    tool_input: h.tool_input ? { ...h.tool_input, prompt: trim(h.tool_input.prompt, 600), message: trim(h.tool_input.message, 600), body: h.tool_input.body ? `(${String(h.tool_input.body).length} chars, not copied)` : undefined } : undefined,
    tool_response: h.tool_response ? trim(typeof h.tool_response === "string" ? h.tool_response : JSON.stringify(h.tool_response), 500) : undefined, last_assistant_message: trim(h.last_assistant_message, 800), agent_transcript_path: h.agent_transcript_path ?? undefined }));
const results = stream.filter((s) => s.type === "result").map((s) => ({ subtype: s.subtype, is_error: s.is_error, num_turns: s.num_turns, duration_ms: s.duration_ms, total_cost_usd: s.total_cost_usd, result: trim(String(s.result ?? ""), 2500) }));
const sys = stream.filter((s) => s.type === "system" && ["task_started", "task_notification", "task_updated"].includes(s.subtype)).map((s) => ({ subtype: s.subtype, task_id: s.task_id ?? s.taskId ?? null, agent_type: s.agent_type ?? s.subagent_type ?? null, description: s.description ?? null, status: s.status ?? null, summary: trim(s.summary ?? s.message ?? null, 400) }));
const transportRows = store.events({ kind: "lifecycle", sprintId: sprint_id, limit: 1_000_000 }).filter((e) => e.action === T.TRANSPORT_ACTION).map((e) => ({ seq: e.seq, id: e.id, ts: e.ts, attribution: e.attribution, agent_type: e.agent_type, agent_id: e.agent_id, correlation_id: e.correlation_id, ...e.payload, instruction: e.payload?.instruction ? { tool: e.payload.instruction.tool, args: { ...e.payload.instruction.args, prompt: trim(e.payload.instruction.args?.prompt, 300), message: trim(e.payload.instruction.args?.message, 300) } } : undefined }));
const wakeable = JSON.parse(fs.readFileSync(path.join(PROJECT, "gates.json"), "utf8")).transport.wakeable_roles;
const prov = deriveProvenance({ hooks, messages, sessionId: session_id, wakeable, markerRe: T.MARKER_RE });
const ev = {
  phase: "4.4", kind: "runtime-evidence", demo: "A", produced: new Date().toISOString(), claude_code_version: execSync("claude --version").toString().trim(), model: stream.find((s) => s.type === "assistant")?.message?.model ?? null,
  session_id, sprint_id, state_dir: "scratch store (GENESIS_STATE_DIR), not the real .genesis store",
  method: "One headless `claude -p --input-format stream-json --output-format stream-json --verbose --model opus --settings <capture.json> --allowedTools Agent,Task,TaskStop,SendMessage,ListAgents,Read,Glob,Grep,mcp__genesis-actions` session with cwd = project dir, so the project's own hooks (.claude/settings.json) ran unmodified; capture.json only appends raw hook payloads to hooks.jsonl. The driver sent three user turns (the demo brief, then two 'continue' turns) and never touched the store. Atlas (main session) launched Finance once as the normal stage hand-off; every later execution of Strategy or Finance was a transport_claim instruction executed verbatim (Agent launch or SendMessage resume). Nobody launched Strategy or Finance manually between steps.",
  ...prov, atlas_stage_handoffs: wakeCalls.filter((h) => !T.MARKER_RE.test(String(h.tool_input?.prompt ?? h.tool_input?.message ?? ""))).map((h) => ({ tool: h.tool_name, subagent_type: h.tool_input?.subagent_type, name: h.tool_input?.name, tool_use_id: h.tool_use_id ?? null, session_id: h.session_id ?? null })),
  coordinator_wakeups: wakeCalls.filter((h) => T.MARKER_RE.test(String(h.tool_input?.prompt ?? h.tool_input?.message ?? ""))).map((h) => ({ tool: h.tool_name, claim_id: String(h.tool_input?.prompt ?? h.tool_input?.message).match(T.MARKER_RE)?.[1] ?? null, subagent_type: h.tool_input?.subagent_type ?? null, name: h.tool_input?.name ?? null, to: h.tool_input?.to ?? null })),
  mechanisms: [...new Set(dels.flatMap((d) => d.claims.map((c) => c.mechanism)))],
  messages, deliveries_total: dels.length, deliveries_settled: dels.filter((d) => d.state === "acknowledged").length,
  transport_rows: transportRows, hook_trace, hook_events_all_count: hooks.length, stream_results: results, stream_tasks: sys, driver_turns: JSON.parse(fs.readFileSync(path.join(DIR, "turns.json"), "utf8")).map((t) => ({ name: t.name, text: trim(t.text, 6000) })),
  notes: [
    "Settlement evidence is the recipient's own authenticated read_message (DELIVERED, method mailbox_read) and acknowledge_message rows, written under the recipient's runtime agent id; the SendMessage success result only produced the weaker transport_accepted receipt.",
    "Atlas's single plain Agent launch of Finance (name genesis-finance-stage) is the ordinary stage hand-off that produced the first question; it carried no transport marker and is listed under atlas_stage_handoffs, not as a wake-up.",
    "Messages were authored by Finance and Strategy inside their own runtimes; Atlas only called transport_inspect/transport_claim and executed the returned instructions. Bodies are excerpted here (400 chars) for review and were never copied into prompts.",
    "This run used a scratch state directory; the real .genesis store was not written.",
  ],
};
store.close();
const out = path.join(PROJECT, "docs", "audits", "evidence", "phase44-demo-a.json");
fs.writeFileSync(out, JSON.stringify(ev, null, 1));
console.log(JSON.stringify({ out, session_id, sprint_id, founder_manual_launches: prov.founder_manual_launches, manually_authored_response: prov.manually_authored_response, replies: prov.reply_provenance.map((r) => `${r.message_id} ok=${r.ok}`), messages: messages.map((m) => `${m.message_id} ${m.type} ${m.sender}->${m.recipient} ${m.final_state} via ${m.delivery?.claims.at(-1)?.mechanism} settled=${m.delivery?.state}`), mechanisms: ev.mechanisms, wakeups: ev.coordinator_wakeups, handoffs: ev.atlas_stage_handoffs, hook_trace: hook_trace.length, results: results.length }, null, 1));
