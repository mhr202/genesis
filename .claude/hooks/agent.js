// Specialist launch admission and runtime binding (ADR-006) plus transport wake-up admission (ADR-008). Matched on
// Agent|Task|SendMessage (PreToolUse, PostToolUse, PostToolUseFailure) and TaskStop (PreToolUse, PostToolUse).
//   PreToolUse   — a target that is a registry specialist is launchable only when the prompt names an APPROVED,
//                  activated instance whose files still match the recorded hashes; admission moves it to STARTING.
//                  Any registry agent (core role or specialist) trying to launch anything, or any subagent trying
//                  to launch a specialist, is denied: nested recruitment is never authorised in this version.
//                  A prompt/message carrying a transport marker is admitted only verbatim against its active claim
//                  (orchestrator caller, same session, same target, same prompt hash, not yet executed).
//                  SendMessage to a runtime agent bound to a specialist instance needs such a claim; otherwise denied.
//                  TaskStop on a task bound to a specialist instance is allowed to the orchestrator only.
//   PostToolUse  — binds the runtime agentId the Agent tool returned to the STARTING/ACTIVE instance (tool_use_id);
//                  a transport claim records launch binding / runtime acceptance; TaskStop by the launcher cancels.
//   PostToolUseFailure — a launch that never happened fails the instance so it frees its slot; a claim fails (retryable).
// Fail closed for specialists and claims: if policy, store or module are unavailable the call is denied. Plain core
// role launches (strategy, product, …) without a marker are never gated by this hook, but they are recorded
// (role_launch_requested / _bound / _failed, review M1) so a transport wake-up of the same role in the same session is
// not mistaken for them: with a plain launch outstanding, a SubagentStart of that role stays unattributed.
// A marker-less SendMessage to a runtime agent that ran a core role or specialist is refused (review M3): resuming a
// Genisis agent is a wake-up, and wake-ups are admitted only through a transport claim.
import { GATES_FILE, readInput, fallback, withStore, attribution, decide, inUse } from "./_shared.js";

const input = readInput();
// Installed as a plugin, this hook sees every helper launch in every project. Until Genesis has been used here no
// specialist can be activated (activation needs the store), so there is nothing to admit or record.
if (!inUse()) process.exit(0);
const event = input.hook_event_name || "unknown";
const tool = String(input.tool_name || "");
const args = input.tool_input ?? {};
// Absence of agent_type = the main session (orchestrator). A subagent payload that *names* "atlas" is a forgery:
// the runtime only emits agent_type for subagents, the registry refuses the id, so treat it as an unknown caller.
const forged = input.agent_type === "atlas";
const caller = forged ? "forged:atlas" : (input.agent_type ?? "atlas");
const attr = attribution(input);
const target = typeof args.subagent_type === "string" ? args.subagent_type : null;
const isLaunch = tool === "Agent" || tool === "Task";
const isSend = tool === "SendMessage";
const sessionId = input.session_id ?? null, toolUseId = input.tool_use_id ?? null;

let R = null, T = null, policy = null, tPolicy = null, setupError = null;
try { R = await import("../../mcp/recruitment.js"); policy = R.loadPolicy(GATES_FILE); T = await import("../../mcp/transport.js"); tPolicy = T.loadPolicy(GATES_FILE); } catch (e) { setupError = e.message; }
const classify = (name) => { try { return R.classifyAgentName(name); } catch { return "unknown"; } };
const hasMarker = () => { try { return T.MARKER_RE.test(String(isSend ? args.message : args.prompt) ?? ""); } catch { return false; } };

if (event === "PreToolUse" && isLaunch) {
  if (setupError) { fallback({ hook: "agent", event, error: setupError, target, caller }); decide("deny", `specialist launch control unavailable (${setupError}); Agent is refused until it is restored`); }
  else {
    const targetKind = classify(target), callerKind = classify(caller);
    if (caller !== "atlas" && (forged || callerKind !== "other" || targetKind === "specialist" || hasMarker())) {
      const res = await withStore((store) => R.recordNestedLaunch(store, { caller, callerAgentId: input.agent_id ?? null, target, sessionId, toolUseId, prompt: args.prompt, attr }));
      if (!res.ok) fallback({ hook: "agent", event, error: res.error, target, caller });
      decide("deny", `nested recruitment denied: ${caller} may not launch ${target ?? "an agent"}; only the orchestrator launches specialists, through request_specialist → review_recruitment → activate_specialist`);
    } else if (hasMarker()) {
      // Transport wake-up: admitted only verbatim against its claim. A marked launch of a specialist is never a
      // transport mechanism (specialists are resumed, not relaunched); admitWake refuses it before any row is written (L4).
      const res = await withStore((store) => T.admitWake(store, { tool, args, caller, sessionId, toolUseId, policy: tPolicy, targetKind, attr }));
      if (!res.ok) { fallback({ hook: "agent", event, error: res.error, target, caller }); decide("deny", `transport wake-up refused: ${res.error}`); }
      else if (!res.value.allow) decide("deny", `transport wake-up refused: ${res.value.reason}`);
      // admitted: no output, so the normal permission flow still applies (the hook never widens permissions)
    } else if (targetKind === "specialist") {
      const res = await withStore((store) => R.admitLaunch(store, { target, prompt: args.prompt, caller, sessionId, toolUseId, policy, attr }));
      if (!res.ok) { fallback({ hook: "agent", event, error: res.error, target, caller }); decide("deny", `specialist launch refused: ${res.error}`); }
      else if (!res.value.allow) decide("deny", `specialist launch refused: ${res.value.reason}`);
    } else if (targetKind === "other") {
      // Helper launch (general-purpose, Explore, …): never gated, recorded for visibility only. Mission Control's
      // SubagentStart row carries agent_type and agent_id but not what the helper was asked to do; this row keeps the
      // Agent tool's short `description` (never the prompt) so the log shows background work as it runs.
      const res = await withStore((store) => store.append({ kind: "lifecycle", sprint_id: store.getMeta("current_sprint"), ...attr,
        payload: { event: "helper_launch_requested", session_id: sessionId, tool_use_id: toolUseId, subagent_type: target,
          description: typeof args.description === "string" ? args.description.slice(0, 200) : null, background: args.run_in_background !== false, caller } }));
      if (!res.ok) fallback({ hook: "agent", event, error: res.error, target, caller, warning: "helper launch not recorded" });
    } else if (targetKind === "role") {
      // Plain stage hand-off: recorded, never gated. If the row cannot be written the launch still proceeds (it was never
      // gated) but the gap is reported, and a same-role wake-up started meanwhile would bind by role (pre-M1 behaviour).
      const res = await withStore((store) => T.recordRoleLaunch(store, { event: "role_launch_requested", target, name: typeof args.name === "string" ? args.name : null, caller, callerAgentId: input.agent_id ?? null, sessionId, toolUseId, attr }));
      if (!res.ok) fallback({ hook: "agent", event, error: res.error, target, caller, warning: "plain role launch not recorded; a concurrent transport wake-up of this role would be attributed by role only" });
    }
  }
} else if (event === "PreToolUse" && isSend) {
  if (setupError) { fallback({ hook: "agent", event, error: setupError, caller }); decide("deny", `transport control unavailable (${setupError}); SendMessage is refused until it is restored`); }
  else if (hasMarker()) {
    const res = await withStore((store) => T.admitWake(store, { tool, args, caller, sessionId, toolUseId, policy: tPolicy, attr }));
    if (!res.ok) { fallback({ hook: "agent", event, error: res.error, caller }); decide("deny", `transport wake-up refused: ${res.error}`); }
    else if (!res.value.allow) decide("deny", `transport wake-up refused: ${res.value.reason}`);
  } else {
    // No claim: a message to a runtime agent bound to a specialist instance would resume it outside the lifecycle, and a
    // message to a runtime agent that ran a core role or specialist (M3) would be a wake-up without a claim.
    const to = String(args.to ?? "");
    const res = await withStore((store) => {
      const inst = R.instanceForTask(store, to);
      if (inst) { T.recordUnclaimedResume(store, { to, caller, sessionId, toolUseId, instance: inst, attr }); return { instance: inst }; }
      const known = T.knownAgentTarget(store, { to });
      if (known) { T.recordUnclaimedResume(store, { to, caller, sessionId, toolUseId, known, attr }); return { known }; }
      return null;
    });
    if (!res.ok) { fallback({ hook: "agent", event, error: res.error, caller, to }); decide("deny", `SendMessage refused: lifecycle store unavailable (${res.error})`); }
    else if (res.value?.instance) decide("deny", `SendMessage refused: ${to} is specialist instance ${res.value.instance.instance_id} (${res.value.instance.state}); a specialist is resumed only through a transport_claim instruction`);
    else if (res.value?.known) decide("deny", `SendMessage refused: ${to} is the runtime agent of ${res.value.known.kind} ${res.value.known.agent_type}; a Genisis agent is resumed only through a transport_claim instruction`);
    else if (caller !== "atlas") decide("deny", `SendMessage refused: ${caller} may not message other agents directly; use the send_message mailbox tool`);
  }
} else if (event === "PostToolUse" && (isLaunch || isSend)) {
  if (!setupError && hasMarker()) {
    const res = await withStore((store) => T.bindWake(store, { tool, args, toolUseId, response: input.tool_response ?? {}, attr }));
    if (!res.ok) fallback({ hook: "agent", event, error: res.error, target, tool });
  }
  if (!setupError && isLaunch && classify(target) === "specialist") {
    const resp = input.tool_response ?? {};
    const agentId = resp.agentId ?? resp.agent_id ?? null;
    const res = await withStore((store) => R.bindLaunch(store, { toolUseId, agentId, resolvedModel: resp.resolvedModel ?? null, attr }));
    if (res.ok && res.value?.mismatch) fallback({ hook: "agent", event, warning: "runtime identity mismatch; instance FAILED, both tasks must be stopped", target, stop_required: res.value.stop_required });
    if (!res.ok) fallback({ hook: "agent", event, error: res.error, target, agentId });
  }
  if (!setupError && isLaunch && !hasMarker() && classify(target) === "other") {
    const resp = input.tool_response ?? {};
    const res = await withStore((store) => store.append({ kind: "lifecycle", sprint_id: store.getMeta("current_sprint"), ...attr,
      payload: { event: "helper_launch_bound", session_id: sessionId, tool_use_id: toolUseId, subagent_type: target, agent_id: resp.agentId ?? resp.agent_id ?? null,
        description: typeof args.description === "string" ? args.description.slice(0, 200) : null, caller } }));
    if (!res.ok) fallback({ hook: "agent", event, error: res.error, target, caller });
  }
  if (!setupError && isLaunch && !hasMarker() && classify(target) === "role") {
    // The plain launch completed (foreground: after the subagent stopped, with no agentId; background: with its agentId).
    const resp = input.tool_response ?? {};
    const res = await withStore((store) => T.recordRoleLaunch(store, { event: "role_launch_bound", target, name: typeof args.name === "string" ? args.name : null, caller, callerAgentId: input.agent_id ?? null, sessionId, toolUseId, agentId: resp.agentId ?? resp.agent_id ?? null, attr }));
    if (!res.ok) fallback({ hook: "agent", event, error: res.error, target, caller });
  }
} else if (event === "PreToolUse" && tool === "TaskStop") {
  // Only the orchestrator may stop a task bound to a specialist instance (review L2). Unknown tasks: no opinion.
  if (setupError) decide("deny", `specialist launch control unavailable (${setupError}); TaskStop is refused until it is restored`);
  else if (caller !== "atlas") {
    const taskId = args.task_id ?? null;
    const res = await withStore((store) => R.instanceForTask(store, taskId));
    if (!res.ok) { fallback({ hook: "agent", event, error: res.error, task_id: taskId, caller }); decide("deny", `TaskStop refused: lifecycle store unavailable (${res.error})`); }
    else if (res.value) {
      await withStore((store) => R.stoppedByLauncher(store, { taskId, caller, policy, attr })); // records the foreign_taskstop violation, moves nothing
      decide("deny", `TaskStop refused: task ${taskId} belongs to recruited instance ${res.value.instance_id}; only the orchestrator may stop a specialist`);
    }
  }
} else if (event === "PostToolUse" && tool === "TaskStop") {
  if (!setupError) {
    const res = await withStore((store) => R.stoppedByLauncher(store, { taskId: args.task_id ?? input.tool_response?.task_id ?? null, caller, policy, attr }));
    if (!res.ok) fallback({ hook: "agent", event, error: res.error, task_id: args.task_id });
  }
} else if (event === "PostToolUseFailure" && (isLaunch || isSend)) {
  const error = input.error ?? input.tool_response?.error ?? "unknown";
  if (!setupError && hasMarker()) {
    const res = await withStore((store) => T.failWake(store, { tool, args, toolUseId, error, attr }));
    if (!res.ok) fallback({ hook: "agent", event, error: res.error, target, tool });
  }
  if (!setupError && isLaunch && classify(target) === "specialist") {
    const res = await withStore((store) => R.failLaunch(store, { toolUseId, error, policy, attr }));
    if (!res.ok) fallback({ hook: "agent", event, error: res.error, target });
  }
  if (!setupError && isLaunch && !hasMarker() && classify(target) === "role") {
    const res = await withStore((store) => T.recordRoleLaunch(store, { event: "role_launch_failed", target, name: typeof args.name === "string" ? args.name : null, caller, callerAgentId: input.agent_id ?? null, sessionId, toolUseId, error, attr }));
    if (!res.ok) fallback({ hook: "agent", event, error: res.error, target, caller });
  }
}
