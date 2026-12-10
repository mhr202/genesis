// Phase 4.2 — specialist recruitment and instance lifecycle (ADR-006).
//
// One source of truth for *definitions* (mcp/registry.js) and one for *instances*: lifecycle rows in the
// existing event store, folded by correlation id `inst:<instance_id>`. Nothing here spawns an agent — only the
// model's Agent tool can do that — so this module authorizes (request → review → activate), admits a launch
// (PreToolUse hook), binds runtime identity (PostToolUse / SubagentStart), records completion from runtime
// evidence (SubagentStop), reconciles the terminal cases the runtime never reports, and retires.
//
// Server-side callers (mcp/actions.js) and hooks (.claude/hooks/agent.js, log.js) are the only writers; every
// write goes through transition()/annotate() so an invalid state change is refused in code, not by convention.
import fs from "node:fs";
import path from "node:path";
import { sha256, nowIso } from "./common.js";
import { loadRegistry, DEFAULT_DIRS, selectRoles, ID_RE, injectMaxTurns } from "./registry.js";
import { plainAgent } from "./paths.js";

export const ACTION = "specialist_instance";        // lifecycle rows that make up an instance
export const LAUNCH_ACTION = "specialist_launch";   // hook denials / violations that belong to no valid transition
export const CORR = (id) => `inst:${id}`;
export const INSTANCE_RE = /^inst-[a-f0-9]{16}$/;
export const MARKER_RE = /\[genesis-instance:\s*(inst-[a-f0-9]{16})\]/;
export const marker = (id) => `[genesis-instance: ${id}]`;
export const TASK_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;

export const STATES = ["REQUESTED", "APPROVED", "DENIED", "DEFERRED", "NO_SUITABLE_SPECIALIST", "STARTING", "ACTIVE", "COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED", "RETIRED"];
export const TRANSITIONS = Object.freeze({
  REQUESTED: ["APPROVED", "DENIED", "DEFERRED", "NO_SUITABLE_SPECIALIST", "CANCELLED"],
  DEFERRED: ["APPROVED", "DENIED", "NO_SUITABLE_SPECIALIST", "CANCELLED"],
  APPROVED: ["STARTING", "FAILED", "CANCELLED"],
  // APPROVED: a launch the runtime refused before any runtime started returns the admission instead of
  // spending it (Phase 4.9 finding B-H4, scoped in failLaunch). Never from a bound runtime id.
  STARTING: ["ACTIVE", "FAILED", "CANCELLED", "APPROVED"],
  ACTIVE: ["COMPLETED", "FAILED", "TIMED_OUT", "CANCELLED"],
  COMPLETED: ["RETIRED", "FAILED", "ACTIVE"], // ACTIVE: resumed by an admitted transport claim (ADR-008); never by a fresh launch
  DENIED: ["RETIRED"], NO_SUITABLE_SPECIALIST: ["RETIRED"], FAILED: ["RETIRED"], TIMED_OUT: ["RETIRED"], CANCELLED: ["RETIRED"],
  RETIRED: [],
});
export const OPEN_STATES = ["REQUESTED", "DEFERRED", "APPROVED", "STARTING", "ACTIVE"]; // not yet settled
export const SLOT_STATES = ["STARTING", "ACTIVE"];                                       // hold a concurrency slot
// A FAILED/TIMED_OUT instance whose terminal state was *inferred* (reconciliation, not a runtime event) but whose runtime
// agent id is bound and whose stop no runtime event has confirmed may still be executing: it keeps its slot ("phantom")
// until TaskStop/SubagentStop/SessionEnd confirms the stop or Atlas retires the record (review finding M1/I1).
export const PHANTOM_STATES = ["FAILED", "TIMED_OUT"];
export const isPhantom = (i) => PHANTOM_STATES.includes(i.state) && i.inferred === true && !!i.runtime_agent_id && i.stop_confirmed !== true;
// The activated definition must stay on disk for every state from which the runtime may still launch or resume the
// instance. COMPLETED belongs here: ADR-008 lets an admitted transport claim resume a COMPLETED instance into ACTIVE
// (TRANSITIONS.COMPLETED includes "ACTIVE"), and the runtime resolves the subagent_type from the definition file at
// resume time, not at first launch. Phase 4.5 Demo B run 1 proved the consequence of omitting it: the file was deleted
// at the specialist's first SubagentStop, the resumed runtime was attributed general-purpose instead of
// security-reviewer, and the gate hook correctly refused its mailbox calls. The file is released by cancel, retire
// or reconcile, and by SessionEnd — which releases a COMPLETED instance's activation because resumeInstance
// requires session equality, so once the session that ran it has ended that instance can never be resumed and its
// definition is dead on disk. Keeping a COMPLETED instance's file past its own session's end would leak one
// activation file per specialist per session (review finding M12).
export const NEEDS_ACTIVATION = ["APPROVED", "STARTING", "ACTIVE", "COMPLETED"];
// Phase 4.9 finding S-SPEC-1. The runtime resolves its subagent roster once per turn, so a definition written
// mid-turn is not launchable until the next turn boundary — measured, not assumed: Scenario B activated without
// launching, and the next turn's own `system/init` roster contained `regulatory-research-specialist` and the
// launch succeeded. Scenario A instead launched inside the activating turn, twice, and got
// `Agent type '…' not found` both times.
//
// That failure then destroyed its own remedy. A FAILED instance is not in NEEDS_ACTIVATION, so the terminal
// transition released the activation file immediately, and by the time the next turn arrived the bytes the next
// turn needed were gone. Both attempts re-requested, re-approved and re-activated to the identical hash and
// failed identically — a loop the tool's own note sent the coordinator into.
//
// So one cause of FAILED is treated differently from the rest: the runtime could not see the definition yet.
// That is the single cause for which waiting is the correct response rather than a retry of the same mistake,
// and it is already distinguished in the recorded reason, which is why this is a predicate and not a redesign.
// It is scoped to the session that failed, exactly like the COMPLETED carve-out below: across sessions the
// definition is re-activatable from the registry anyway, so a retained file has nothing left to offer.
// The runtime's own message names the type it could not resolve ("Agent type 'x' not found. Available agents: …");
// the name is optional here because the failure class, not the spelling, is what decides retention.
const RUNTIME_LOADING_FAILURE = /agent type\s+('[^']*'\s+)?not found/i;
export function retainedForRelaunch(inst, { endedSession = null } = {}) {
  if (!inst || inst.state !== "FAILED") return false;
  if (!RUNTIME_LOADING_FAILURE.test(String(inst.failure_reason ?? ""))) return false;
  // Phase 4.9 finding B-H4: once the relaunch budget is spent there is no later turn this file can serve, so the
  // retention window closes with it. Without this the exhausted instance would keep an unlaunchable definition
  // on disk until the session ended.
  if (inst.relaunch_exhausted === true) return false;
  if (endedSession && inst.session_id === endedSession) return false;
  return true;
}
// After B-H4 this predicate is the FALLBACK, not the main path: a runtime-loading refusal that bound no runtime id
// no longer reaches FAILED at all (failLaunch returns the admission to APPROVED, and APPROVED is already in
// NEEDS_ACTIVATION, so the file is kept by the ordinary rule). What is left for it is the narrow residue - a
// loading-class failure that somehow also bound a runtime id, an instance whose budget ran out before B-H4 added
// one, and any instance already FAILED in an existing store and folded through this code. It is kept rather than
// deleted because that last case is real: an existing store replayed here must not have its kept files swept by
// a rule change it predates.
export const REVIEW_OUTCOMES = ["APPROVED", "DENIED", "DEFERRED", "NO_SUITABLE_SPECIALIST"];
export const canTransition = (from, to) => (TRANSITIONS[from] ?? []).includes(to);

// Policy lives in gates.json → recruitment so limits are reviewed with the rest of the policy. Hard vs advisory:
// max_concurrent / max_per_sprint / max_turns_cap are enforced in code (hook + runtime maxTurns); timeouts and
// budgets are advisory — the runtime has no wall-clock or cost limit (phase42-runtime-probes.md Q6).
export const DEFAULT_POLICY = Object.freeze({ launchers: ["atlas"], max_concurrent: 2, max_per_sprint: 5, default_timeout_minutes: 20,
  starting_grace_seconds: 120, max_turns_cap: 40, max_budget_usd: 5, min_output_chars: 200, max_output_store_chars: 20_000, max_requests_per_sprint: 20,
  // B-H4: how many times a launch may be refused before the runtime starts and still have its admission
  // returned. A returned admission is relaunchable, so an unbounded count is a loop with no new information
  // in it; 3 covers the one legitimate next-turn retry with margin.
  max_launch_refusals: 3 });
export function loadPolicy(gatesFile) {
  const gates = JSON.parse(fs.readFileSync(gatesFile, "utf8")); // throws: callers fail closed
  const p = { ...DEFAULT_POLICY, ...(gates.recruitment ?? {}) };
  for (const k of ["max_concurrent", "max_per_sprint", "default_timeout_minutes", "starting_grace_seconds", "max_turns_cap", "max_budget_usd", "min_output_chars", "max_output_store_chars", "max_requests_per_sprint", "max_launch_refusals"]) {
    if (typeof p[k] !== "number" || !Number.isFinite(p[k]) || p[k] < 0) throw new Error(`recruitment policy: ${k} must be a non-negative number`);
  }
  if (!Array.isArray(p.launchers) || !p.launchers.length) throw new Error("recruitment policy: launchers must be a non-empty list");
  return p;
}

export function instanceIdFor(sprintId, correlation) { return "inst-" + sha256(`${sprintId}|${correlation}`).slice(0, 16); }
const sys = { attribution: "system" };
const hashFile = (file) => "def:" + sha256(fs.readFileSync(file));
const hashContent = (s) => "act:" + sha256(s);
const activatedPath = (dirs, roleId) => path.join(dirs.activated, `${roleId}.md`);
const stagedPath = (dirs, roleId) => path.join(dirs.staged, `${roleId}.md`);
const dirsOf = (dirs) => { const d = { ...DEFAULT_DIRS, ...(dirs ?? {}) }; if (!dirs?.activated) d.activated = path.join(d.active, "genesis-active"); return d; };
const err = (code, msg) => { const e = new Error(`${code}: ${msg}`); e.code = code; return e; };

// ---------- fold ----------
const CONTROL = new Set(["event", "instance_id", "state", "from", "reason"]);
export function foldInstance(events) {
  if (!events.length) return null;
  const inst = { instance_id: null, request_id: null, sprint_id: null, task_id: null, requesting_agent: null, state: null, history: [], annotations: [],
    role_id: null, definition_hash: null, registry_hash: null, constraints: null, budget_usd: null, activated_hash: null, activation_file: null,
    runtime_agent_id: null, tool_use_id: null, session_id: null, resolved_model: null, transcript_path: null, result_ref: null, failure_reason: null,
    requested_at: null, approved_at: null, started_at: null, active_at: null, completed_at: null, retired_at: null, updated_at: null, last_seq: 0 };
  for (const e of events) {
    const p = e.payload ?? {};
    if (e.action !== ACTION || !p.instance_id) continue;
    inst.instance_id ??= p.instance_id; inst.sprint_id ??= e.sprint_id; inst.task_id ??= e.task_id;
    inst.last_seq = e.seq; inst.updated_at = e.ts;
    if (p.event === "instance") {
      inst.state = p.state;
      inst.history.push({ state: p.state, from: p.from ?? null, ts: e.ts, event_id: e.id, reason: p.reason ?? null, attribution: e.attribution, agent_type: e.agent_type ?? null });
      for (const [k, v] of Object.entries(p)) if (!CONTROL.has(k)) inst[k] = v;
      if (p.state === "REQUESTED") inst.requested_at = e.ts;
      // B-H4: ??= because STARTING -> APPROVED returns the admission after a refused launch. The founder
      // approved this instance once; the refusal has its own row with its own timestamp.
      if (p.state === "APPROVED") inst.approved_at ??= e.ts;
      if (p.state === "STARTING") inst.started_at = e.ts;
      if (p.state === "ACTIVE") inst.active_at = e.ts;
      if (p.state === "COMPLETED") { inst.completed_at = e.ts; inst.result_ref = e.id; }
      if (p.state === "RETIRED") inst.retired_at = e.ts;
      if (["FAILED", "TIMED_OUT", "CANCELLED", "DENIED", "NO_SUITABLE_SPECIALIST"].includes(p.state)) inst.failure_reason = p.reason ?? p.state;
    } else if (p.event === "instance_bind" || p.event === "instance_activation" || p.event === "instance_late_start" || p.event === "instance_stop_confirmed") {
      for (const [k, v] of Object.entries(p)) if (!CONTROL.has(k)) inst[k] = v;
      inst.annotations.push({ event: p.event, ts: e.ts, event_id: e.id });
    } else {
      inst.annotations.push({ event: p.event, ts: e.ts, event_id: e.id, reason: p.reason ?? null });
    }
  }
  if (!inst.state) return null;
  inst.request_id = inst.request_id ?? inst.instance_id.replace(/^inst-/, "req-");
  return inst;
}
export function loadInstance(store, id) {
  if (!INSTANCE_RE.test(String(id))) return null;
  return foldInstance(store.events({ kind: "lifecycle", correlationId: CORR(id), limit: 100_000 }));
}
export function listInstances(store, { sprintId = null } = {}) {
  const groups = new Map();
  // B-H5: paged, so the instance list cannot silently stop seeing new history.
  for (const e of store.eachEvent({ kind: "lifecycle" })) {
    if (e.action !== ACTION || !e.correlation_id?.startsWith("inst:")) continue;
    if (!groups.has(e.correlation_id)) groups.set(e.correlation_id, []);
    groups.get(e.correlation_id).push(e);
  }
  const out = [];
  for (const evs of groups.values()) { const i = foldInstance(evs); if (i && (!sprintId || i.sprint_id === sprintId)) out.push(i); }
  return out.sort((a, b) => a.last_seq - b.last_seq);
}
export const slotsInUse = (instances) => instances.filter((i) => SLOT_STATES.includes(i.state) || isPhantom(i)).length;
export const phantoms = (instances) => instances.filter(isPhantom).map((i) => ({ instance_id: i.instance_id, state: i.state, runtime_agent_id: i.runtime_agent_id }));
export const approvedInSprint = (instances, sprintId) => instances.filter((i) => i.sprint_id === sprintId && i.history.some((h) => h.state === "APPROVED")).length;

// ---------- transitions (in-transaction primitives; `store.tx` is not nestable) ----------
function row(inst, attr, payload, extra = {}) {
  return { kind: "lifecycle", action: ACTION, sprint_id: inst.sprint_id, task_id: inst.task_id, correlation_id: CORR(inst.instance_id), ...sys, ...(attr ?? {}), payload, ...extra };
}
export function _transition(store, id, to, { reason = null, fields = {}, attr = null, evidence = [] } = {}) {
  if (!STATES.includes(to)) throw err("INVALID", `unknown state ${to}`);
  const inst = loadInstance(store, id);
  if (!inst) throw err("INVALID", `unknown instance ${id}`);
  if (inst.state === to) {
    const dup = store.appendInTx(row(inst, attr, { event: "instance_duplicate", instance_id: id, state: to, reason: reason ?? `duplicate ${to} ignored` }));
    return { noop: true, instance: inst, event: dup };
  }
  if (!canTransition(inst.state, to)) throw err("INVALID_TRANSITION", `${inst.state} → ${to} is not permitted for ${id}`);
  const ev = store.appendInTx(row(inst, attr, { event: "instance", instance_id: id, state: to, from: inst.state, reason, ...fields }, { evidence }));
  return { noop: false, instance: loadInstance(store, id), event: ev };
}
export const transition = (store, id, to, opts) => store.tx(() => _transition(store, id, to, opts));
export function _annotate(store, id, event, fields, attr = null) {
  const inst = loadInstance(store, id);
  if (!inst) throw err("INVALID", `unknown instance ${id}`);
  return store.appendInTx(row(inst, attr, { event, instance_id: id, ...fields }));
}
function _violation(store, { sprintId, instanceId = null, reason, attr = null, fields = {} }) {
  return store.appendInTx({ kind: "lifecycle", action: LAUNCH_ACTION, sprint_id: sprintId, correlation_id: instanceId ? CORR(instanceId) : null, ...sys, ...(attr ?? {}),
    payload: { event: "launch_denied", instance_id: instanceId, reason, ...fields } });
}

// ---------- recruitment request (Step 2) ----------
export function requestSpecialist(store, { args, correlation, authz, policy, dirs, now = nowIso() }) {
  const d = dirsOf(dirs);
  const sprintId = store.getMeta("current_sprint");
  if (!sprintId) throw err("INVALID", "no current sprint; begin_sprint first");
  if (args.sprint_id && args.sprint_id !== sprintId) throw err("INVALID", `sprint_id ${args.sprint_id} is not the current sprint (${sprintId}); recruitment is sprint-scoped`);
  if (!TASK_RE.test(String(args.task_id ?? ""))) throw err("INVALID", "task_id must match " + TASK_RE);
  const caps = [...new Set(args.required_capabilities ?? [])];
  if (!caps.length) throw err("INVALID", "required_capabilities must name at least one capability id");
  if (String(args.reason ?? "").trim().length < 10) throw err("INVALID", "reason must explain the need (≥10 chars)");
  if (String(args.expected_deliverable ?? "").trim().length < 10) throw err("INVALID", "expected_deliverable must describe the output (≥10 chars)");
  const refs = args.evidence_refs ?? [];
  if (refs.length > 20 || refs.some((r) => typeof r?.type !== "string" || typeof r?.ref !== "string" || !r.type.trim() || !r.ref.trim())) throw err("INVALID", "evidence_refs must be ≤20 items of {type, ref}");
  const budget = args.requested_budget_usd ?? null;
  if (budget !== null && (typeof budget !== "number" || budget < 0 || budget > policy.max_budget_usd)) throw err("INVALID", `requested_budget_usd must be 0..${policy.max_budget_usd} (advisory cap)`);
  const rc = args.requested_constraints ?? {};
  if (rc.max_turns !== undefined && (!Number.isInteger(rc.max_turns) || rc.max_turns < 1 || rc.max_turns > policy.max_turns_cap)) throw err("INVALID", `requested_constraints.max_turns must be 1..${policy.max_turns_cap}`);
  if (rc.timeout_minutes !== undefined && (!Number.isInteger(rc.timeout_minutes) || rc.timeout_minutes < 1 || rc.timeout_minutes > policy.default_timeout_minutes)) throw err("INVALID", `requested_constraints.timeout_minutes must be 1..${policy.default_timeout_minutes}`);
  const requestingAgent = authz?.agent_type ?? "atlas";
  const reg = loadRegistry(d);
  const sel = selectRoles(reg, { task: `${args.reason} ${args.expected_deliverable}`, required_capabilities: caps, task_type: args.task_type ?? null, max: 5 });
  if (sel.error) throw err("INVALID", `${sel.error}; known capabilities: ${sel.known.join(", ")}`);
  const id = instanceIdFor(sprintId, correlation);
  return store.tx(() => {
    const existing = loadInstance(store, id);
    if (existing) {
      // Phase 4.9 finding B-L4. The instance id is derived from the correlation (the caller's idempotency key), so
      // a second caller presenting the same key reached the same record. Returning it unconditionally meant one
      // agent could be handed another agent's specialist request — and with it that request's task, capabilities
      // and budget — by guessing or reusing a key. messaging.js's sendMessage and collaboration.js's escalate
      // already refuse this; this is the third door and it was the one left open. Same code, same reasoning:
      // an idempotency key is not transferable between senders.
      if (existing.requesting_agent !== requestingAgent) throw err("UNAUTHORIZED", `specialist request ${id} already exists and was made by ${existing.requesting_agent}; an idempotency key is not transferable between senders`);
      return { instance: existing, created: false }; // same sender, same idempotency key → same request
    }
    const open = listInstances(store, { sprintId }).find((i) => OPEN_STATES.includes(i.state) && i.task_id === args.task_id && i.requesting_agent === requestingAgent
      && JSON.stringify([...(i.required_capabilities ?? [])].sort()) === JSON.stringify([...caps].sort()));
    if (open) throw err("DUPLICATE_REQUEST", `${open.instance_id} is already ${open.state} for task ${args.task_id} by ${requestingAgent} with the same capabilities`);
    const requested = listInstances(store, { sprintId }).length; // every instance begins REQUESTED, so this is the sprint's request count
    if (requested >= policy.max_requests_per_sprint) throw err("LIMIT", `max_requests_per_sprint (${policy.max_requests_per_sprint}) reached for ${sprintId}; no further specialist requests are recorded this sprint`);
    const ev = store.appendInTx({ kind: "lifecycle", action: ACTION, sprint_id: sprintId, task_id: args.task_id, correlation_id: CORR(id), ...sys, evidence: refs,
      payload: { event: "instance", instance_id: id, state: "REQUESTED", from: null, reason: args.reason, request_id: id.replace(/^inst-/, "req-"),
        requesting_agent: requestingAgent, requesting_agent_id: authz?.agent_id ?? null, authorization_event: authz?.gate_event ?? null,
        required_capabilities: caps, task_type: args.task_type ?? null, expected_deliverable: args.expected_deliverable, evidence_refs: refs,
        requested_budget_usd: budget, requested_constraints: { max_turns: rc.max_turns ?? null, timeout_minutes: rc.timeout_minutes ?? null },
        shortlist: sel.shortlist.map((c) => ({ role_id: c.role_id, tier: c.tier, activation: c.activation, specialist: c.specialist, matched: c.matched, missing: c.missing })),
        none_suitable: sel.none_suitable, recommendation: sel.recommendation, selection_registry_hash: reg.registry_hash, requested_at: now } });
    return { instance: loadInstance(store, id), created: true, event: ev };
  });
}

// ---------- review (Step 2: "Recruitment must not automatically imply approval") ----------
export function reviewRecruitment(store, { args, authz, policy, dirs, now = nowIso() }) {
  const d = dirsOf(dirs);
  const id = resolveId(args);
  if (!REVIEW_OUTCOMES.includes(args.outcome)) throw err("INVALID", `outcome must be one of ${REVIEW_OUTCOMES.join("|")}`);
  if (String(args.reason ?? "").trim().length < 10) throw err("INVALID", "reason must justify the outcome (≥10 chars)");
  const reviewer = authz?.agent_type ?? "atlas";
  return store.tx(() => {
    const inst = loadInstance(store, id);
    if (!inst) throw err("INVALID", `unknown instance ${id}`);
    const sprintId = store.getMeta("current_sprint");
    if (inst.sprint_id !== sprintId) throw err("INVALID", `instance belongs to sprint ${inst.sprint_id}, current is ${sprintId}; instances never cross sprints`);
    if (!["REQUESTED", "DEFERRED"].includes(inst.state)) throw err("INVALID_TRANSITION", `cannot review an instance that is ${inst.state}`);
    const base = { reviewer, reviewer_agent_id: authz?.agent_id ?? null, review_authorization_event: authz?.gate_event ?? null, reviewed_at: now };
    if (args.outcome !== "APPROVED") return _transition(store, id, args.outcome, { reason: args.reason, fields: base });

    const roleId = args.role_id;
    if (!roleId || !ID_RE.test(roleId)) throw err("INVALID", "APPROVED requires role_id");
    const cand = (inst.shortlist ?? []).find((c) => c.role_id === roleId);
    if (!cand) throw err("INVALID", `${roleId} is not on this request's shortlist (${(inst.shortlist ?? []).map((c) => c.role_id).join(", ") || "empty"}); approval must select from the recorded selection`);
    if (!["strong", "partial"].includes(cand.tier)) throw err("INVALID", `${roleId} matched only as "${cand.tier}"; approve a strong or partial match or record NO_SUITABLE_SPECIALIST`);
    const reg = loadRegistry(d);
    const role = reg.roles.find((r) => r.id === roleId);
    if (!role) throw err("INVALID", `${roleId} is not in the registry (excluded: ${reg.problems.filter((p) => p.id === roleId).map((p) => p.problems.join("; ")).join(" | ") || "not found"})`);
    if (!role.specialist || role.activation !== "staged") throw err("INVALID", `${roleId} is a core role, not a staged specialist; recruitment only launches specialists`);
    if (role.status !== "approved") throw err("INVALID", `${roleId} has status ${role.status}; only approved definitions may be recruited`);
    const all = listInstances(store, { sprintId });
    if (approvedInSprint(all, sprintId) >= policy.max_per_sprint) throw err("LIMIT", `max_per_sprint (${policy.max_per_sprint}) reached for ${sprintId}`);
    const ov = args.overrides ?? {};
    const rc = inst.requested_constraints ?? {};
    const nums = (...xs) => xs.filter((x) => typeof x === "number" && Number.isFinite(x) && x > 0);
    const maxTurns = Math.min(...nums(role.constraints?.max_turns, rc.max_turns, ov.max_turns, policy.max_turns_cap));
    const timeout = Math.min(...nums(rc.timeout_minutes, ov.timeout_minutes, policy.default_timeout_minutes));
    const budget = Math.min(...nums(inst.requested_budget_usd, ov.budget_usd, policy.max_budget_usd));
    return _transition(store, id, "APPROVED", { reason: args.reason, fields: { ...base, role_id: roleId, definition_hash: hashFile(stagedPath(d, roleId)), registry_hash: reg.registry_hash,
      definition_file: role.file, model: role.model ?? null, allowed_tools: role.tools, disallowed_tools: role.disallowed_tools,
      constraints: { max_turns: maxTurns, timeout_minutes: timeout, enforcement: { max_turns: "hard (runtime maxTurns)", timeout_minutes: "advisory (server reconciliation; launcher must TaskStop)", budget_usd: "advisory (runtime has no cost limit)" } },
      budget_usd: budget, approved_at: now } });
  });
}
function resolveId(args) {
  const raw = args.instance_id ?? (args.request_id ? String(args.request_id).replace(/^req-/, "inst-") : null);
  if (!raw || !INSTANCE_RE.test(raw)) throw err("INVALID", "instance_id (inst-…) or request_id (req-…) required");
  return raw;
}

// ---------- activation (Step 4) ----------
function activeTreeCollision(d, roleId) {
  // Any `<roleId>.md` the runtime would also load outside our directory means two definitions compete for one name.
  const walk = (dir, out) => {
    if (!fs.existsSync(dir)) return out;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, ent.name);
      if (path.resolve(f) === path.resolve(d.activated)) continue;
      if (ent.isDirectory()) walk(f, out); else if (ent.name === `${roleId}.md`) out.push(f);
    }
    return out;
  };
  return walk(d.active, []);
}
export function activateSpecialist(store, { args, authz, policy, dirs, now = nowIso() }) {
  const d = dirsOf(dirs);
  const id = resolveId(args);
  return store.tx(() => {
    const inst = loadInstance(store, id);
    if (!inst) throw err("INVALID", `unknown instance ${id}`);
    const sprintId = store.getMeta("current_sprint");
    if (inst.sprint_id !== sprintId) throw err("INVALID", `instance belongs to sprint ${inst.sprint_id}, current is ${sprintId}`);
    if (inst.state !== "APPROVED") throw err("INVALID_TRANSITION", `only an APPROVED instance can be activated (state: ${inst.state})`);
    const roleId = inst.role_id;
    const target = activatedPath(d, roleId);
    const launch = (hash, shared) => ({ instance: loadInstance(store, id), activation: { activated_hash: hash, activation_file: path.relative(d.active, target), shared },
      launch: { subagent_type: roleId, prompt_marker: marker(id), max_turns: inst.constraints.max_turns, timeout_minutes: inst.constraints.timeout_minutes, budget_usd: inst.budget_usd,
        allowed_tools: inst.allowed_tools, disallowed_tools: inst.disallowed_tools, model: inst.model,
        // Phase 4.9 finding S-SPEC-1: this used to read "may need one turn boundary", which a coordinator
        // reasonably read as "try now, retry if it fails". It does not work that way, and the measurement is
        // unambiguous: the runtime resolves its subagent roster at the start of a turn, so a launch in the
        // activating turn fails every time, and a launch in any later turn of the same session succeeds.
        note: "Launch with the Agent tool: subagent_type above, and the prompt MUST contain prompt_marker. The launch must come from a LATER TURN than this activation \u2014 the runtime resolves its subagent roster at the start of a turn, so this definition is not launchable until the next turn boundary. End your turn now; launch next turn. A launch attempted in this turn will be refused with \"Agent type not found\"; that refusal is recorded, is not fatal, and the admission returns to APPROVED with the activation kept (B-H4), so the next turn launches THIS SAME instance_id \u2014 do not request a new specialist." } });
    // Idempotent re-activation: same instance, same file bytes.
    if (inst.activated_hash && fs.existsSync(target) && hashContent(fs.readFileSync(target, "utf8")) === inst.activated_hash) return launch(inst.activated_hash, inst.activation_shared ?? false);
    const fail = (reason) => { _transition(store, id, "FAILED", { reason }); return { instance: loadInstance(store, id), failed: reason }; };
    const reg = loadRegistry(d);
    const role = reg.roles.find((r) => r.id === roleId);
    if (!role || !role.specialist || role.activation !== "staged" || role.status !== "approved") return fail(`definition ${roleId} is no longer a valid approved staged specialist`);
    const staged = stagedPath(d, roleId);
    if (!fs.existsSync(staged)) return fail(`staged definition ${roleId} missing`);
    const stagedSrc = fs.readFileSync(staged, "utf8");
    if (("def:" + sha256(stagedSrc)) !== inst.definition_hash) return fail(`definition changed after approval (approved ${inst.definition_hash}, on disk def:${sha256(stagedSrc).slice(0, 12)}…); request again`);
    const collisions = activeTreeCollision(d, roleId);
    if (collisions.length) throw err("ACTIVATION_COLLISION", `${roleId}.md already exists in the agent tree (${collisions.map((f) => path.relative(d.active, f)).join(", ")}); refusing to shadow or be shadowed`);
    const content = injectMaxTurns(stagedSrc, inst.constraints.max_turns);
    const hash = hashContent(content);
    let shared = false;
    if (fs.existsSync(target)) {
      const cur = fs.readFileSync(target, "utf8");
      if (cur !== content) {
        // Phase 4.9 finding B-L5. This message used to assert, unconditionally, that "these bytes match no
        // activation any instance recorded" and that reconcile is therefore the remedy. That is the negation of
        // the case _cleanupActivation handles at its `needed.length` branch: when an open instance of this role
        // did record these bytes, reconcile will not remove the file either (it returns `{ kept: true, needed }`),
        // and the real remedy is to cancel or retire the instance that owns it. So the advice is now derived from
        // the same query _cleanupActivation asks, instead of stating one of its two branches as a fact.
        const curHash = hashContent(cur);
        const owners = listInstances(store).filter((i) => i.role_id === roleId && NEEDS_ACTIVATION.includes(i.state) && i.activated_hash === curHash);
        const remedy = owners.length
          ? `these bytes are the recorded activation of ${owners.map((i) => `${i.instance_id} (${i.state})`).join(", ")}, so reconcile will keep the file while that instance is open — cancel or retire the owning instance first.`
          : "these bytes match no activation any instance recorded, so cancel and retire will leave the file in place (only reconcile removes an unrecognised activation).";
        throw err("ACTIVATION_COLLISION", `${path.relative(d.active, target)} exists with different content (${curHash.slice(0, 16)}…); another instance or a tamper owns it. ${remedy}`);
      }
      shared = true; // identical bytes: another approved instance of the same role with the same limits
    } else {
      fs.mkdirSync(d.activated, { recursive: true });
      const tmp = path.join(d.activated, `.${roleId}.${process.pid}.${Date.now()}.tmp`);
      fs.writeFileSync(tmp, content, { mode: 0o644 });
      try { fs.renameSync(tmp, target); } catch (e) { try { fs.unlinkSync(tmp); } catch { /* ignore */ } throw e; }
    }
    _annotate(store, id, "instance_activation", { activated_hash: hash, activation_file: path.relative(d.active, target), activation_shared: shared, max_turns: inst.constraints.max_turns,
      activated_by: authz?.agent_type ?? "atlas", activation_authorization_event: authz?.gate_event ?? null, activated_at: now });
    return launch(hash, shared);
  });
}

// Remove an activated file nobody needs any more; records what it did. Never touches a file that differs from
// the hash an instance recorded unless `orphans` asks for the unrecognised ones too (reconcile). `endedSession`
// names a session that has just ended: a COMPLETED instance of that session is no longer resumable (resumeInstance
// refuses a cross-session resume), so it stops counting as a reason to keep the file (review finding M12).
function _cleanupActivation(store, d, roleId, { orphans = false, attr = null, endedSession = null } = {}) {
  const file = activatedPath(d, roleId);
  if (!fs.existsSync(file)) return null;
  const hash = hashContent(fs.readFileSync(file, "utf8"));
  const all = listInstances(store);
  const mine = all.filter((i) => i.role_id === roleId && i.activated_hash === hash);
  const needed = mine.filter((i) => NEEDS_ACTIVATION.includes(i.state)
    && !(endedSession && i.state === "COMPLETED" && i.session_id === endedSession));
  // S-SPEC-1: instances kept alive only by the relaunch rule are reported separately, because "the file is
  // still here because something is using it" and "the file is still here so a later turn can try again" are
  // different facts and the caller acts differently on them.
  const retained = mine.filter((i) => retainedForRelaunch(i, { endedSession }));
  // `file` is reported on the kept path too, because the retention annotation below names the path that was
  // kept and `removed` is by definition absent here.
  if (needed.length || retained.length) return { kept: true, file: path.relative(d.active, file), needed: needed.map((i) => i.instance_id), retained: retained.map((i) => i.instance_id) };
  const owner = all.filter((i) => i.role_id === roleId && i.activated_hash === hash).sort((a, b) => b.last_seq - a.last_seq)[0] ?? null;
  if (!owner && !orphans) return { kept: true, unrecognised: true };
  fs.unlinkSync(file);
  const payload = { event: "instance_cleanup", instance_id: owner?.instance_id ?? null, role_id: roleId, activation_file: path.relative(d.active, file), removed_hash: hash, reason: owner ? "no open instance needs this activation" : "unrecognised activation file" };
  store.appendInTx({ kind: "lifecycle", action: ACTION, sprint_id: owner?.sprint_id ?? store.getMeta("current_sprint"), task_id: owner?.task_id ?? null, correlation_id: owner ? CORR(owner.instance_id) : null, ...sys, ...(attr ?? {}), payload });
  return { kept: false, removed: path.relative(d.active, file), owner: owner?.instance_id ?? null };
}

// ---------- cancel / retire (Step 6) ----------
export function cancelSpecialist(store, { args, authz, dirs, now = nowIso() }) {
  const d = dirsOf(dirs);
  const id = resolveId(args);
  if (String(args.reason ?? "").trim().length < 5) throw err("INVALID", "reason required");
  return store.tx(() => {
    const inst = loadInstance(store, id);
    if (!inst) throw err("INVALID", `unknown instance ${id}`);
    if (!OPEN_STATES.includes(inst.state)) throw err("INVALID_TRANSITION", `cannot cancel an instance that is ${inst.state}`);
    const stopRequired = SLOT_STATES.includes(inst.state);
    const r = _transition(store, id, "CANCELLED", { reason: args.reason, fields: { cancelled_by: authz?.agent_type ?? "atlas", cancel_authorization_event: authz?.gate_event ?? null, stop_required: stopRequired, cancelled_at: now } });
    const cleanup = inst.role_id ? _cleanupActivation(store, d, inst.role_id) : null;
    return { instance: r.instance, stop_required: stopRequired, runtime_agent_id: inst.runtime_agent_id, cleanup,
      note: stopRequired ? `the runtime agent ${inst.runtime_agent_id ?? "(not yet bound)"} may still be running: call TaskStop with that task_id` : null };
  });
}
export const TURN_LIMIT_RE = /stopped at its \d+-turn limit/i;
export function validateDeliverable(inst, policy) {
  const problems = [];
  if (inst.state !== "COMPLETED") problems.push(`instance is ${inst.state}, not COMPLETED`);
  if (!inst.result_ref) problems.push("no completion event recorded");
  if (!inst.runtime_agent_id) problems.push("no runtime agent id bound");
  if (!inst.transcript_path) problems.push("no runtime transcript path recorded");
  if ((inst.output_chars ?? 0) < policy.min_output_chars) problems.push(`output is ${inst.output_chars ?? 0} chars, below min_output_chars ${policy.min_output_chars}`);
  if (TURN_LIMIT_RE.test(inst.output ?? "")) problems.push("output is a turn-limit stop notice, not a deliverable");
  return problems;
}
export function retireSpecialist(store, { args, authz, policy, dirs, now = nowIso() }) {
  const d = dirsOf(dirs);
  const id = resolveId(args);
  return store.tx(() => {
    const inst = loadInstance(store, id);
    if (!inst) throw err("INVALID", `unknown instance ${id}`);
    const by = { retired_by: authz?.agent_type ?? "atlas", retire_authorization_event: authz?.gate_event ?? null, note: args.note ?? null, retired_at: now };
    let outcome = "RETIRED", problems = [];
    if (inst.state === "COMPLETED") {
      problems = validateDeliverable(inst, policy);
      if (args.accept === false) problems.push(`rejected by ${by.retired_by}: ${args.note ?? "no note"}`);
      if (problems.length) { _transition(store, id, "FAILED", { reason: `deliverable rejected: ${problems.join("; ")}`, fields: by }); outcome = "FAILED"; }
      _transition(store, id, "RETIRED", { reason: problems.length ? "retired after rejected deliverable" : "deliverable accepted", fields: { ...by, accepted: !problems.length } });
    } else if (canTransition(inst.state, "RETIRED")) {
      _transition(store, id, "RETIRED", { reason: `retired from ${inst.state}: ${inst.failure_reason ?? "no deliverable"}`, fields: { ...by, accepted: false } });
      outcome = inst.state;
    } else throw err("INVALID_TRANSITION", `cannot retire an instance that is ${inst.state}; cancel it first`);
    let warning = null;
    if (isPhantom(inst)) { // retiring releases the slot; record that the stop was attested by Atlas, not observed from the runtime
      warning = `runtime agent ${inst.runtime_agent_id} was never confirmed stopped by the runtime (no TaskStop/SubagentStop/SessionEnd); retiring releases its slot on Atlas's attestation`;
      _annotate(store, id, "instance_stop_confirmed", { stop_confirmed: true, stop_confirmed_by: "retire_specialist", attested: true, runtime_agent_id: inst.runtime_agent_id, reason: warning });
    }
    const cleanup = inst.role_id ? _cleanupActivation(store, d, inst.role_id) : null;
    const final = loadInstance(store, id);
    return { instance: final, outcome, accepted: outcome === "RETIRED" && final.accepted === true, problems, result_ref: inst.result_ref, cleanup, warning };
  });
}

// ---------- reconciliation (Step 6/7: the runtime does not report turn-limit stops, TaskStop or crashes) ----------
export function _reconcileStates(store, { policy, dirs, now = Date.now(), attr = null }) {
  const d = dirsOf(dirs);
  const out = { failed: [], timed_out: [], stop_required: [], phantoms: [] };
  for (const i of listInstances(store)) {
    if (i.state === "STARTING" && now - Date.parse(i.started_at) > policy.starting_grace_seconds * 1000) {
      // The agent may still be spinning up (M1): if the Agent tool already returned its id, the id stays bound, the
      // instance keeps a phantom slot until the stop is confirmed, and the caller is told to TaskStop it.
      _transition(store, i.instance_id, "FAILED", { reason: `no SubagentStart within ${policy.starting_grace_seconds}s of admission (inferred by reconciliation, not reported by the runtime)`, fields: { inferred: true, stop_required: !!i.runtime_agent_id }, attr });
      _release(store, d, i, attr);
      out.failed.push(i.instance_id); if (i.runtime_agent_id) out.stop_required.push({ instance_id: i.instance_id, runtime_agent_id: i.runtime_agent_id });
    } else if (i.state === "ACTIVE") {
      const limit = (i.constraints?.timeout_minutes ?? policy.default_timeout_minutes) * 60_000;
      if (now - Date.parse(i.active_at) > limit) {
        _transition(store, i.instance_id, "TIMED_OUT", { reason: `exceeded advisory timeout of ${limit / 60_000} min without SubagentStop (inferred by reconciliation)`, fields: { inferred: true, stop_required: true, advisory: true }, attr });
        _release(store, d, i, attr);
        out.timed_out.push(i.instance_id); if (i.runtime_agent_id) out.stop_required.push({ instance_id: i.instance_id, runtime_agent_id: i.runtime_agent_id });
      }
    }
  }
  out.phantoms = phantoms(listInstances(store));
  return out;
}
export function reconcile(store, { policy, dirs, now = Date.now(), attr = null }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const r = _reconcileStates(store, { policy, dirs: d, now, attr });
    r.cleaned = [];
    if (fs.existsSync(d.activated)) {
      for (const ent of fs.readdirSync(d.activated, { withFileTypes: true })) {
        if (ent.name.startsWith(".") && ent.name.endsWith(".tmp")) { // abandoned atomic-write temp file (crash mid-activation)
          const f = path.join(d.activated, ent.name);
          if (now - fs.statSync(f).mtimeMs > 60_000) { fs.unlinkSync(f); r.cleaned.push(ent.name); }
          continue;
        }
        if (!ent.isFile() || !ent.name.endsWith(".md")) continue;
        const c = _cleanupActivation(store, d, ent.name.replace(/\.md$/, ""), { orphans: true, attr });
        if (c && c.kept === false) r.cleaned.push(c.removed);
      }
    }
    return r;
  });
}

// ---------- hook-side helpers (Step 5/8) ----------
// What kind of thing is this Agent target? Decided from the filesystem, never from the model's text.
export function classifyAgentName(name, dirs) {
  const d = dirsOf(dirs);
  name = plainAgent(name);
  if (!ID_RE.test(String(name ?? ""))) return "other";
  if (fs.existsSync(stagedPath(d, name)) || fs.existsSync(activatedPath(d, name))) return "specialist";
  if (fs.existsSync(path.join(d.active, `${name}.md`))) return "role";
  return "other";
}
export function admitLaunch(store, { target, prompt, caller, sessionId, toolUseId, policy, dirs, attr = null, now = nowIso() }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    _reconcileStates(store, { policy, dirs: d, now: Date.parse(now), attr }); // free slots held by stale instances before counting
    const sprintId = store.getMeta("current_sprint");
    const m = MARKER_RE.exec(String(prompt ?? ""));
    const id = m?.[1] ?? null;
    const deny = (reason, fields = {}) => { _violation(store, { sprintId, instanceId: id, reason, attr, fields: { target, caller, session_id: sessionId, tool_use_id: toolUseId, ...fields } }); return { allow: false, reason, instance_id: id }; };
    if (!policy.launchers.includes(caller)) return deny(`only ${policy.launchers.join("|")} may launch a specialist (caller: ${caller})`);
    if (!id) return deny(`prompt lacks the ${marker("<instance_id>")} marker; launch through request_specialist → review_recruitment → activate_specialist`);
    const inst = loadInstance(store, id);
    if (!inst) return deny(`unknown instance ${id}`);
    if (inst.sprint_id !== sprintId) return deny(`instance ${id} belongs to sprint ${inst.sprint_id}, current is ${sprintId}`);
    if (inst.state !== "APPROVED") return deny(`instance ${id} is ${inst.state}, not APPROVED`);
    if (inst.role_id !== target) return deny(`instance ${id} was approved for ${inst.role_id ?? "(no role)"}, not ${target}`);
    if (!inst.activated_hash) return deny(`instance ${id} is approved but not activated`);
    const file = activatedPath(d, target);
    if (!fs.existsSync(file)) return deny(`activation file for ${target} is missing`);
    if (hashContent(fs.readFileSync(file, "utf8")) !== inst.activated_hash) return deny(`activation file for ${target} does not match the hash recorded at activation`);
    const staged = stagedPath(d, target);
    if (!fs.existsSync(staged) || hashFile(staged) !== inst.definition_hash) return deny(`staged definition ${target} changed since approval`);
    const all = listInstances(store);
    if (slotsInUse(all) >= policy.max_concurrent) return deny(`max_concurrent (${policy.max_concurrent}) specialists already STARTING/ACTIVE or not confirmed stopped`, { slots: slotsInUse(all), phantoms: phantoms(all) });
    if (all.some((i) => i.state === "STARTING" && i.role_id === target && i.session_id === sessionId)) return deny(`another ${target} instance is still STARTING in this session; runtime attribution would be ambiguous — wait for it to become ACTIVE`);
    const r = _transition(store, id, "STARTING", { reason: "launch admitted by PreToolUse hook", attr, fields: { tool_use_id: toolUseId ?? null, session_id: sessionId ?? null, launcher: caller, prompt_sha256: sha256(String(prompt)), started_at: now } });
    return { allow: true, instance_id: id, event_id: r.event.id, max_turns: inst.constraints?.max_turns ?? null };
  });
}
export function recordNestedLaunch(store, { caller, callerAgentId, target, sessionId, toolUseId, prompt, attr = null }) {
  return store.tx(() => _violation(store, { sprintId: store.getMeta("current_sprint"), instanceId: MARKER_RE.exec(String(prompt ?? ""))?.[1] ?? null, attr,
    reason: `nested recruitment denied: ${caller} (${callerAgentId ?? "no id"}) attempted to launch ${target}`, fields: { target, caller, session_id: sessionId, tool_use_id: toolUseId } }));
}
const findByToolUse = (store, toolUseId) => toolUseId ? listInstances(store).find((i) => SLOT_STATES.includes(i.state) && i.tool_use_id === toolUseId) ?? null : null;
export function bindLaunch(store, { toolUseId, agentId, resolvedModel = null, dirs, attr = null }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const inst = findByToolUse(store, toolUseId);
    if (!inst) return null;
    if (inst.runtime_agent_id && agentId && inst.runtime_agent_id !== agentId) {
      // Two runtime ids claim one admission: neither can be trusted, so the instance fails with stop_required for both.
      _transition(store, inst.instance_id, "FAILED", { reason: `runtime identity mismatch: SubagentStart bound ${inst.runtime_agent_id}, Agent tool returned ${agentId}`, attr, fields: { stop_required: true, conflicting_agent_id: agentId } });
      _release(store, d, inst, attr);
      return { instance_id: inst.instance_id, mismatch: true, stop_required: [inst.runtime_agent_id, agentId] };
    }
    _annotate(store, inst.instance_id, "instance_bind", { runtime_agent_id: agentId ?? inst.runtime_agent_id ?? null, resolved_model: resolvedModel, tool_use_id: toolUseId, bound_by: "PostToolUse" }, attr);
    return { instance_id: inst.instance_id, mismatch: false };
  });
}
// A hook-driven terminal transition releases the activated definition at once (unless another open instance of the same
// role still needs the identical bytes), so a FAILED/CANCELLED/COMPLETED instance never leaves its role spawn-listed
// until the next reconcile. The launch hook would refuse such a launch anyway; this closes the window in which the
// runtime still advertises the agent (observed in demo attempt 2's first init list after attempt 1's FAILED launch).
function _release(store, d, inst, attr) { return inst?.role_id ? _cleanupActivation(store, d, inst.role_id, { attr }) : null; }
// Phase 4.9 finding B-H4. A dispatch failure used to be terminal, and TRANSITIONS.FAILED is ["RETIRED"], so the
// admission was spent: the coordinator's only route back was request -> review_recruitment -> activate again,
// costing one of max_per_sprint approvals and one of max_requests_per_sprint requests every attempt. Scenario A
// burnt two of five approvals that way on a cause that fixes itself at the next turn boundary, and the loop was
// the tool's own advice (the note at activate_specialist, corrected by S-SPEC-1).
//
// So the one cause S-SPEC-1 measured as fixable by waiting - the runtime had not loaded the definition yet -
// returns the admission instead of consuming it: STARTING -> APPROVED. That is a state the system already knows
// how to hold (approved, activated, not yet launched), so the activation file is kept by the ordinary
// NEEDS_ACTIVATION rule instead of a carve-out, no concurrency slot is held, and approvedInSprint does not
// double-count because it counts instances whose history ever reached APPROVED, not APPROVED rows.
//
// Narrower than reviewer B asked for, deliberately. B wanted every dispatch failure that never bound a runtime to
// return its admission. Waiting is the correct response to exactly one of those causes; for the rest an immediate
// relaunch of the same admission repeats the same mistake, and test A21 encodes "every other cause releases the
// activation at once" as an approved requirement. The quota burn therefore still applies to non-loading dispatch
// failures, and that remains an open limitation rather than a thing this fix quietly covers.
export function failLaunch(store, { toolUseId, error, dirs, policy = DEFAULT_POLICY, attr = null }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const inst = findByToolUse(store, toolUseId);
    if (!inst || inst.state !== "STARTING") return null;
    const text = String(error ?? "unknown").slice(0, 300);
    const cap = policy?.max_launch_refusals ?? DEFAULT_POLICY.max_launch_refusals;
    const refusals = (inst.launch_refusals ?? 0) + 1;
    // runtime_agent_id is the test for "a runtime started": if one is bound, something ran under this admission
    // and re-admitting it would race a live agent. The refusal count is carried on the instance, so the budget
    // survives the APPROVED hop rather than resetting with each return.
    const returnable = !inst.runtime_agent_id && RUNTIME_LOADING_FAILURE.test(text);
    if (returnable && refusals <= cap) {
      _transition(store, inst.instance_id, "APPROVED", { attr,
        reason: `launch refused before any runtime started (refusal ${refusals} of ${cap}); the admission is returned, not spent: Agent tool failed: ${text}`,
        fields: { launch_refusals: refusals, refused_tool_use_id: toolUseId ?? null } });
      // Published where the decision was made, for the same reason S-SPEC-1 publishes its retention: otherwise a
      // reader has to infer "this instance is APPROVED again" from an absence, and the instruction that makes the
      // return useful - launch from a later turn, do not request a new specialist - is nowhere on the record.
      _annotate(store, inst.instance_id, "launch_refused", { role_id: inst.role_id, activated_hash: inst.activated_hash,
        launch_refusals: refusals, max_launch_refusals: cap, runtime_error: text, refused_tool_use_id: toolUseId ?? null,
        reason: "the runtime had not loaded this definition yet, which is the one launch failure a later turn fixes. The admission is still APPROVED and the activation is kept: launch THIS instance from a LATER turn. Do not request a new specialist." }, attr);
      return { instance_id: inst.instance_id, relaunchable: true, state: "APPROVED", launch_refusals: refusals, max_launch_refusals: cap };
    }
    const exhausted = returnable && refusals > cap;
    _transition(store, inst.instance_id, "FAILED", { attr,
      reason: exhausted
        ? `Agent tool failed: ${text} (refused ${refusals} times without ever reaching a runtime; max_launch_refusals ${cap} is exhausted, so the admission is not returned again)`
        : `Agent tool failed: ${text}`,
      fields: { launch_refusals: refusals, ...(exhausted ? { relaunch_exhausted: true } : {}) } });
    const cleanup = _release(store, d, inst, attr);
    // S-SPEC-1: _cleanupActivation decides; this records the decision once, at the point it was made, rather
    // than on every later reconcile that re-reaches the same conclusion. Without this row the retention is
    // invisible: the instance is FAILED, the file is on disk, and nothing says the second fact is deliberate
    // or what a reader is supposed to do about it.
    if (cleanup?.retained?.includes(inst.instance_id)) {
      _annotate(store, inst.instance_id, "activation_retained", { role_id: inst.role_id, activated_hash: inst.activated_hash,
        activation_file: cleanup.file ?? null,
        reason: "the launch failed because the runtime had not loaded the definition yet, which is the one failure a later turn fixes; the activation file is kept so that turn has something to launch. Launch from a LATER turn than the activation, not from this one." }, attr);
    }
    return inst.instance_id;
  });
}
// The instance (any state) whose bound runtime agent id is `taskId`, or null. Decided from the store, never from the model.
export function instanceForTask(store, taskId) { return taskId ? listInstances(store).find((i) => i.runtime_agent_id === taskId) ?? null : null; }
function _confirmStop(store, inst, by, attr, extra = {}) {
  return _annotate(store, inst.instance_id, "instance_stop_confirmed", { stop_confirmed: true, stop_confirmed_by: by, runtime_agent_id: inst.runtime_agent_id, reason: `${by} observed for ${inst.runtime_agent_id} after inferred ${inst.state}`, ...extra }, attr);
}
export function stoppedByLauncher(store, { taskId, caller = "atlas", policy = DEFAULT_POLICY, dirs, attr = null }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const inst = instanceForTask(store, taskId);
    if (!inst) return null;
    if (!(policy.launchers ?? DEFAULT_POLICY.launchers).includes(caller)) { // a subagent stopping a specialist is recorded, and moves nothing (review L2)
      _violation(store, { sprintId: inst.sprint_id, instanceId: inst.instance_id, attr, reason: `TaskStop on specialist task ${taskId} issued by ${caller}, not a policy launcher; ignored`, fields: { event_override: "foreign_taskstop", task_id: taskId, caller } });
      return { instance_id: inst.instance_id, foreign: true, caller };
    }
    if (SLOT_STATES.includes(inst.state)) {
      _transition(store, inst.instance_id, "CANCELLED", { reason: "TaskStop issued by the launcher", attr, fields: { stop_required: false, stop_confirmed: true, stop_confirmed_by: "TaskStop" } });
      _release(store, d, inst, attr);
      return { instance_id: inst.instance_id, cancelled: true };
    }
    if (isPhantom(inst)) { _confirmStop(store, inst, "TaskStop", attr); return { instance_id: inst.instance_id, stop_confirmed: true }; }
    return { instance_id: inst.instance_id, ignored: true, state: inst.state };
  });
}

export function onSubagentStart(store, { agentType, agentId, sessionId, dirs, attr = null, now = nowIso() }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    // A resumed instance (resumeInstance, ADR-008) is already ACTIVE with this runtime id: bind, do not re-admit.
    const resumed = listInstances(store).find((i) => i.state === "ACTIVE" && i.runtime_agent_id === agentId && i.resumed_at);
    if (resumed) {
      if (resumed.role_id !== agentType) { _violation(store, { sprintId: resumed.sprint_id, instanceId: resumed.instance_id, attr, reason: `SubagentStart for resumed ${agentId} names agent_type ${agentType ?? "(none)"}, instance ${resumed.instance_id} is ${resumed.role_id}`, fields: { event_override: "malformed_start", agent_id: agentId, session_id: sessionId } }); return { bound: false, specialist: true, stop_required: true }; }
      _annotate(store, resumed.instance_id, "instance_resumed_start", { runtime_agent_id: agentId, session_id: sessionId, started_at: now, reason: "SubagentStart observed for a resumed instance" }, attr);
      return { bound: true, resumed: true, specialist: true, instance_id: resumed.instance_id, max_turns: resumed.constraints?.max_turns ?? null, timeout_minutes: resumed.constraints?.timeout_minutes ?? null };
    }
    const starting = listInstances(store).filter((i) => i.state === "STARTING" && i.role_id === agentType && i.session_id === sessionId);
    let inst = starting.find((i) => i.runtime_agent_id === agentId) ?? null;
    if (!inst) { const unbound = starting.filter((i) => !i.runtime_agent_id); if (unbound.length === 1) inst = unbound[0]; }
    if (!inst) {
      if (classifyAgentName(agentType, d) !== "specialist") return { bound: false, specialist: false };
      // Late start (review M1): the admission was already FAILED by reconciliation (no SubagentStart inside the grace
      // window) and the agent is only now starting. It is NOT admitted: the instance stays FAILED, the runtime id is
      // bound so it holds a phantom slot and can be TaskStop'ed, and the caller tells the agent to stop.
      const all = listInstances(store);
      const failed = all.filter((i) => i.state === "FAILED" && i.inferred === true && i.role_id === agentType && i.session_id === sessionId && i.stop_confirmed !== true);
      let late = failed.find((i) => i.runtime_agent_id === agentId) ?? null;
      const unboundLate = failed.filter((i) => !i.runtime_agent_id);
      if (!late && unboundLate.length === 1) late = unboundLate[0];
      if (late || unboundLate.length > 1) {
        const target = late?.instance_id ?? null;
        if (late && !late.runtime_agent_id) _annotate(store, late.instance_id, "instance_late_start", { runtime_agent_id: agentId, late_started_at: now, stop_required: true, reason: `SubagentStart for ${agentId} arrived after the admission had FAILED; bound for TaskStop, not admitted` }, attr);
        _violation(store, { sprintId: store.getMeta("current_sprint"), instanceId: target, attr, reason: `specialist ${agentType} (${agentId}) started after its admission ${target ?? `(ambiguous: ${unboundLate.map((i) => i.instance_id).join(",")})`} had FAILED by reconciliation; not admitted, must be stopped`, fields: { event_override: "late_start", agent_id: agentId, session_id: sessionId, candidates: unboundLate.map((i) => i.instance_id) } });
        return { bound: false, specialist: true, late: true, instance_id: target, agent_id: agentId, stop_required: true };
      }
      _violation(store, { sprintId: store.getMeta("current_sprint"), attr, reason: `specialist ${agentType} (${agentId}) started without an admitted STARTING instance in session ${sessionId}`, fields: { event_override: "unbound_start", agent_id: agentId, session_id: sessionId } });
      return { bound: false, specialist: true, stop_required: true };
    }
    const r = _transition(store, inst.instance_id, "ACTIVE", { reason: "SubagentStart observed", attr, fields: { runtime_agent_id: agentId, active_at: now }, evidence: [{ type: "runtime_agent", ref: agentId }] });
    return { bound: true, specialist: true, instance_id: inst.instance_id, event_id: r.event.id, max_turns: inst.constraints?.max_turns ?? null, timeout_minutes: inst.constraints?.timeout_minutes ?? null };
  });
}
// Phase 4.4 (ADR-008): a COMPLETED instance whose own runtime agent is being resumed by an admitted transport claim
// becomes ACTIVE again. Same instance, same runtime id, same task: nothing is replaced. Only the transport module
// calls this, and only after the hook admitted the resume; the claim id is the authorization reference.
export function resumeInstance(store, { instanceId, agentId, claimId, sessionId, attr = null, now = nowIso() }) {
  return store.tx(() => {
    const inst = loadInstance(store, instanceId);
    if (!inst) throw err("INVALID", `unknown instance ${instanceId}`);
    if (inst.state === "ACTIVE" && inst.runtime_agent_id === agentId) return { instance: inst, already_active: true };
    if (inst.state !== "COMPLETED") throw err("INVALID_TRANSITION", `instance ${instanceId} is ${inst.state}; only a COMPLETED instance can be resumed`);
    if (!inst.runtime_agent_id || inst.runtime_agent_id !== agentId) throw err("IDENTITY_MISMATCH", `instance ${instanceId} is bound to ${inst.runtime_agent_id ?? "no runtime agent"}, not ${agentId}; a different agent cannot take over an instance`);
    if (inst.session_id && sessionId && inst.session_id !== sessionId) throw err("INVALID_TRANSITION", `instance ${instanceId} ran in session ${inst.session_id}, not ${sessionId}`);
    const r = _transition(store, instanceId, "ACTIVE", { reason: `resumed by transport claim ${claimId}`, attr, fields: { resumed_at: now, resume_claim_id: claimId, resumes: (inst.resumes ?? 0) + 1 }, evidence: [{ type: "runtime_agent", ref: agentId }] });
    return { instance: r.instance, event_id: r.event.id, resumed: true };
  });
}
export function onSubagentStop(store, { agentType, agentId, sessionId, transcriptPath, lastMessage, policy, dirs, attr = null, now = nowIso() }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const all = listInstances(store);
    let inst = all.find((i) => SLOT_STATES.includes(i.state) && i.runtime_agent_id === agentId) ?? null;
    if (!inst) { const u = all.filter((i) => i.state === "STARTING" && i.role_id === agentType && i.session_id === sessionId && !i.runtime_agent_id); if (u.length === 1) inst = u[0]; }
    if (!inst) {
      const prior = all.find((i) => i.runtime_agent_id === agentId);
      // Phase 4.9 finding B-M5. This branch recorded a hash and a path and threw the deliverable away. The
      // instance was moved to TIMED_OUT by _reconcileStates on an ADVISORY timeout, which is an inference, not an
      // observation - and then the specialist finished and said what it found. Keeping only output_sha256 means the
      // one thing the recruitment existed to produce survives as 64 hex characters plus a pointer to a file outside
      // the event log, discarded for a bookkeeping reason: the state happened to be inferred rather than observed.
      //
      // The state is deliberately NOT changed to COMPLETED (TIMED_OUT -> ["RETIRED"] stays as it is). "Finished
      // late" and "finished" are different facts and the store should keep saying so. What changes is that the
      // difference is now STATED rather than enforced by losing the work: output_after_timeout says the deliverable
      // arrived after the advisory timeout, and the reason says the state was not revised.
      if (prior && isPhantom(prior)) {
        // The narrowing matters, and it is ADR-006's own scope. "Its later output is never collected" is written
        // about a LATE START: an instance whose admission had already failed, which was bound only so it could be
        // TaskStop'ed and was told it is not admitted. That instance was never authorized to produce anything, and
        // nothing it says afterwards is a deliverable. It has no active_at, and it carries late_started_at.
        //
        // An instance that was admitted, reached ACTIVE and ran until an advisory timeout is the opposite case: its
        // output is exactly the thing the recruitment was approved to obtain. Collecting it here does not widen the
        // late-start rule; it stops that rule from being applied past the case it was written for.
        const admitted = !!prior.active_at && !prior.late_started_at;
        const late = String(lastMessage ?? ""), lmax = policy.max_output_store_chars;
        const kept = admitted
          ? { output: late.slice(0, lmax), output_chars: late.length, output_truncated: late.length > lmax, output_after_timeout: true,
              late_output_note: `the deliverable arrived after the instance had already been moved to ${prior.state} by reconciliation (inferred, not observed); it is recorded here and the state is deliberately NOT revised to COMPLETED, because "finished late" and "finished" are different facts` }
          : { output_collected: false, output_not_collected_reason: `the instance was never admitted (${prior.late_started_at ? "late start" : "no ACTIVE state was ever observed"}), so nothing it emitted afterwards is an approved deliverable (ADR-006, phantom slots)` };
        _confirmStop(store, prior, "SubagentStop", attr, { transcript_path: transcriptPath ?? null, output_sha256: sha256(late), ...kept });
        return { recorded: false, stop_confirmed: true, instance_id: prior.instance_id, state: prior.state, ...(admitted ? { output_chars: late.length, output_after_timeout: true } : { output_collected: false }) };
      }
      if (prior) { _annotate(store, prior.instance_id, "instance_duplicate", { ignored_event: "SubagentStop", current_state: prior.state, reason: `duplicate SubagentStop for ${agentId} ignored (instance is ${prior.state})` }, attr); return { recorded: false, duplicate: true, instance_id: prior.instance_id }; }
      if (classifyAgentName(agentType, d) !== "specialist") return { recorded: false, specialist: false };
      _violation(store, { sprintId: store.getMeta("current_sprint"), attr, reason: `specialist ${agentType} (${agentId}) stopped without a bound instance`, fields: { event_override: "unbound_stop", agent_id: agentId, session_id: sessionId } });
      return { recorded: false, specialist: true };
    }
    // Completion needs both halves of the runtime identity: the bound agent id AND the role it was launched as.
    if (agentType !== inst.role_id) {
      _violation(store, { sprintId: inst.sprint_id, instanceId: inst.instance_id, attr, reason: `SubagentStop for ${agentId} names agent_type ${agentType ?? "(none)"}, instance ${inst.instance_id} is ${inst.role_id}; completion evidence rejected`, fields: { event_override: "malformed_stop", agent_id: agentId, session_id: sessionId } });
      return { recorded: false, malformed: true, instance_id: inst.instance_id };
    }
    if (inst.state === "STARTING") _transition(store, inst.instance_id, "ACTIVE", { reason: "inferred from SubagentStop (SubagentStart not observed)", attr, fields: { runtime_agent_id: agentId, active_at: now, inferred: true } });
    const output = String(lastMessage ?? "");
    const max = policy.max_output_store_chars;
    const evidence = [{ type: "runtime_agent", ref: agentId }];
    if (transcriptPath) evidence.push({ type: "runtime_transcript", ref: transcriptPath });
    const r = _transition(store, inst.instance_id, "COMPLETED", { reason: "SubagentStop observed", attr, evidence,
      fields: { runtime_agent_id: agentId, transcript_path: transcriptPath ?? null, output: output.slice(0, max), output_chars: output.length, output_sha256: sha256(output), output_truncated: output.length > max, completed_at: now } });
    const cleanup = _release(store, d, inst, attr); // keeps the definition while the instance stays resumable (NEEDS_ACTIVATION); records what it did
    return { recorded: true, instance_id: inst.instance_id, event_id: r.event.id, output_chars: output.length, cleanup };
  });
}
export function onSessionEnd(store, { sessionId, dirs, attr = null }) {
  const d = dirsOf(dirs);
  return store.tx(() => {
    const hit = [], roles = new Set();
    for (const i of listInstances(store)) {
      if (i.session_id !== sessionId) continue;
      if (isPhantom(i)) { _confirmStop(store, i, "SessionEnd", attr); continue; } // the session is gone, so is its agent
      // A COMPLETED instance keeps its own state — it finished legitimately — but its activation file is now
      // dead, because the only resume path requires this session. Its role is swept below (review finding M12).
      if (i.state === "COMPLETED") { if (i.role_id) roles.add(i.role_id); continue; }
      // S-SPEC-1: a FAILED instance whose activation is being kept for a later turn is swept here for the same
      // reason. "A later turn" means a later turn of THIS session, and there is no longer one. Its role would
      // otherwise never be added — a FAILED instance holds no slot — so the file would outlive the only window
      // in which it was good for anything. The sweep below is what actually releases it: it is called with
      // endedSession, which is the condition retainedForRelaunch checks.
      if (retainedForRelaunch(i)) { if (i.role_id) roles.add(i.role_id); continue; }
      if (!SLOT_STATES.includes(i.state)) continue;
      _transition(store, i.instance_id, "FAILED", { reason: "session ended without completion evidence (SessionEnd)", attr, fields: { inferred: true, stop_confirmed: true, stop_confirmed_by: "SessionEnd" } });
      hit.push(i.instance_id); if (i.role_id) roles.add(i.role_id);
    }
    const released = [];
    for (const role of roles) { const c = _cleanupActivation(store, d, role, { attr, endedSession: sessionId }); if (c && c.kept === false) released.push(c.removed); }
    return { failed: hit, released };
  });
}
