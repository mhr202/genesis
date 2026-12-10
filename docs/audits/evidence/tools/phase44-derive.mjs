// Derives the two provenance fields of the Phase 4.4 demo artefacts from the raw hook payloads and the message rows
// (independent review, finding M4: neither field may be a literal). Shared by phase44-export-a.mjs and
// phase44-export-b.mjs; test/transport.test.js suite 8 recomputes both fields independently from the exported
// artefact and compares them with what the exporter stored.
export const FOUNDER_MANUAL_LAUNCHES_DEFINITION = "Number of PreToolUse Agent/Task/SendMessage payloads in the raw hook capture that either (a) carry a session_id other than the demo session's, or (b) carry no [genesis-transport: …] marker, occur after the first marked wake-up, and target a wakeable role (Agent subagent_type listed in transport.wakeable_roles) or any runtime agent (SendMessage). Unmarked launches before the first wake-up are the ordinary stage hand-offs that produced the first message and are listed under atlas_stage_handoffs.";
export const MANUALLY_AUTHORED_RESPONSE_DEFINITION = "false only if every reply (a message with parent_message_id) was authored by its own sender inside the runtime the coordinator woke: the reply's QUEUED row has by equal to the sender address, attribution 'hook' (the MCP server saw the runtime's agent_type through the gate hook), a runtime agent_id, and that agent_id equals the runtime agent that settled the parent message's delivery. true if there is no reply at all or any reply fails a check.";

export function deriveProvenance({ hooks, messages, sessionId, wakeable, markerRe }) {
  const text = (h) => String(h.tool_input?.prompt ?? h.tool_input?.message ?? "");
  const marked = (h) => markerRe.test(text(h));
  const launches = hooks.filter((h) => h.hook_event_name === "PreToolUse" && ["Agent", "Task", "SendMessage"].includes(h.tool_name));
  const firstWake = launches.findIndex(marked);
  const manual_launches = [];
  launches.forEach((h, i) => {
    const why = [];
    if ((h.session_id ?? null) !== sessionId) why.push(`session ${h.session_id ?? "none"} is not the demo session`);
    if (!marked(h) && firstWake >= 0 && i > firstWake && (h.tool_name === "SendMessage" || wakeable.includes(h.tool_input?.subagent_type))) why.push("unmarked launch/resume of a wakeable target after the first coordinator wake-up");
    if (why.length) manual_launches.push({ index: i, tool: h.tool_name, subagent_type: h.tool_input?.subagent_type ?? null, name: h.tool_input?.name ?? null, to: h.tool_input?.to ?? null, session_id: h.session_id ?? null, tool_use_id: h.tool_use_id ?? null, why });
  });
  const replies = messages.filter((m) => m.parent_message_id);
  const reply_provenance = replies.map((m) => {
    const q = messages.find((x) => x.message_id === m.parent_message_id) ?? null;
    const h0 = m.state_history?.[0] ?? null;
    const parent_settled_runtime_agent_id = q?.delivery?.settled?.runtime_agent_id ?? null;
    const checks = { by_is_sender: h0?.by === m.sender, attribution_hook: h0?.attribution === "hook", has_runtime_agent_id: !!h0?.agent_id, authored_in_woken_runtime: !!h0?.agent_id && h0.agent_id === parent_settled_runtime_agent_id };
    return { message_id: m.message_id, type: m.type, sender: m.sender, parent_message_id: m.parent_message_id, by: h0?.by ?? null, attribution: h0?.attribution ?? null, agent_id: h0?.agent_id ?? null, parent_settled_runtime_agent_id, checks, ok: Object.values(checks).every(Boolean) };
  });
  return {
    founder_manual_launches: manual_launches.length, founder_manual_launches_definition: FOUNDER_MANUAL_LAUNCHES_DEFINITION, manual_launches,
    launches_examined: launches.length, first_coordinator_wakeup_index: firstWake,
    manually_authored_response: replies.length === 0 || reply_provenance.some((r) => !r.ok), manually_authored_response_definition: MANUALLY_AUTHORED_RESPONSE_DEFINITION, reply_provenance,
  };
}
