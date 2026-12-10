// Phase 4.5 — collaboration records: task ownership, artifact revision provenance and escalation (ADR-009).
//
// Like Phases 4.2–4.4 this is a fold over rows the event store already permits: `kind: lifecycle`, three actions
//   collab_task        correlation tsk:<task_id>        task_opened | task_owner_changed | contribution_requested | outcome_claimed | task_closed
//   collab_artifact    correlation art:<artifact_id>    artifact_registered | artifact_revised | revision_reviewed
//   collab_escalation  correlation esc:<escalation_id>  escalation_opened | escalation_resolved
// No new table, no broker, no second workflow engine, no scheduler. The `task_id` label that every Phase 4.2–4.4 row
// already carries becomes a record with an owner, contributors, requested deliverables and a *verified* outcome.
// Collaboration is attributable to sprint, task, objective, initiating agent, participants, message thread, evidence
// references, artifact, outcome and outstanding blockers — all of it derived from authenticated rows.
//
// Honesty rules enforced here, not merely documented:
//  * A collaboration is never "successful" because messages were exchanged. A request is `satisfied` only when a reply
//    whose parent is the request, from the requested address, of type RESPONSE/COMPLETION, has actually been retrieved
//    by the requester (message state DELIVERED or ACKNOWLEDGED). Everything else is `pending`, `blocked` or `unknown`.
//  * An artifact revision is recorded only when the bytes on disk really changed: the server reads and hashes the file
//    itself. The first call registers the ORIGINAL (revision 0) and records no revision; a revision needs a hash that
//    differs from the previous one. The original is never overwritten — each version is its own append-only row.
//  * A revision's *claimed* improvement is its author's summary. Its *verified* status is an acceptance by a different
//    agent. The two are never merged: `claimed_improvement` and `verified_by_review` are separate fields.
//  * Requesting help never transfers ownership. Ownership moves only through an explicit, reasoned task_owner_changed row.
//  * A task cannot be completed because its owner says so. report_task_outcome records a *claim* (verified: null);
//    close_task independently verifies it against store facts and downgrades `completed` to `completed_unverified`
//    with the named gaps when it cannot.
//  * An escalation is a persistent, visible record carrying the disputed question, each agent's position and evidence,
//    the missing information, the attempts already made, a recommended next action and whether the founder must decide.
//    Nothing in this module ever picks a winner; resolution is an explicit, attributed act.
//  * Atlas coordinates. It may open, close and resolve, but it may not author a deliverable or review a revision,
//    because authoring and reviewing produce conclusions that must belong to the agent that reached them.
import fs from "node:fs";
import path from "node:path";
import { sha256, nowIso } from "./common.js";
import * as R from "./recruitment.js";
import * as M from "./messaging.js";

export const TASK_ACTION = "collab_task";
export const ARTIFACT_ACTION = "collab_artifact";
export const ESCALATION_ACTION = "collab_escalation";
export const TSK_CORR = (id) => `tsk:${id}`;
export const ART_CORR = (id) => `art:${id}`;
export const ESC_CORR = (id) => `esc:${id}`;
export const ARTIFACT_RE = /^art-[a-f0-9]{16}$/;
export const ESCALATION_RE = /^esc-[a-f0-9]{16}$/;

// What one agent may ask another for. `kind` records the intent; the deliverable text records the specifics.
export const REQUEST_KINDS = ["evidence", "review", "revision", "information", "decision"];
export const VERDICTS = ["accepted", "changes_requested", "rejected"];
// Message types that can carry a contribution request, and the reply types that can satisfy one.
export const REQUEST_TYPES = ["QUESTION", "REVISION_REQUEST", "DISAGREEMENT", "TASK_HANDOFF"];
export const RESPONSE_TYPES = ["RESPONSE", "COMPLETION"];
export const CLAIM_OUTCOMES = ["completed", "blocked", "abandoned", "escalated"];
export const CLOSE_OUTCOMES = ["completed", "blocked", "abandoned", "escalated"];
// `completed_unverified` is never requested — only derived, when a `completed` close cannot be verified.
export const TASK_OUTCOMES = ["completed", "completed_unverified", "blocked", "abandoned", "escalated"];
export const VERIFICATIONS = ["verified", "unverified"];
export const RESOLUTIONS = ["resolved", "founder_decision_required", "withdrawn", "deferred"];
// One state per resolution, because only two of the four settle the dispute (review finding C1). "resolved"
// decided it and "withdrawn" retracted it — both terminal. "founder_decision_required" names the decider without
// deciding and "deferred" postpones; a task closing `completed` over either would report a decision nobody made,
// so both stay unsettled everywhere a dispute blocks progress.
export const RESOLUTION_STATE = Object.freeze({ resolved: "RESOLVED", withdrawn: "WITHDRAWN", founder_decision_required: "AWAITING_FOUNDER", deferred: "DEFERRED" });
export const UNSETTLED_ESCALATION_STATES = Object.freeze(["OPEN", "AWAITING_FOUNDER", "DEFERRED"]);
export const TERMINAL_ESCALATION_STATES = Object.freeze(["RESOLVED", "WITHDRAWN"]);
export const isUnsettled = (x) => UNSETTLED_ESCALATION_STATES.includes(x?.state);
export const TASK_STATES = ["OPEN", "CLOSED"];
export const ESCALATION_STATES = ["OPEN", "AWAITING_FOUNDER", "DEFERRED", "WITHDRAWN", "RESOLVED"];

export const DEFAULT_POLICY = Object.freeze({
  max_tasks_per_sprint: 50, max_requests_per_task: 40, max_artifacts_per_task: 20, max_revisions_per_artifact: 20,
  max_positions_per_escalation: 8, max_escalations_per_sprint: 40, max_objective_chars: 1000, max_summary_chars: 2000,
  max_findings_chars: 4000, max_excerpt_chars: 4000, max_file_bytes: 2_000_000, max_evidence_refs: 20, max_page: 50,
  artifact_root: "company",
});
const INT_KEYS = Object.keys(DEFAULT_POLICY).filter((k) => k !== "artifact_root");
export function loadPolicy(gatesFile) {
  const g = JSON.parse(fs.readFileSync(gatesFile, "utf8")); // throws: callers fail closed
  const p = { ...DEFAULT_POLICY, ...(g.collaboration ?? {}) };
  delete p._comment;
  for (const k of INT_KEYS) if (!Number.isInteger(p[k]) || p[k] < 1) throw new Error(`collaboration policy: ${k} must be a positive integer`);
  if (typeof p.artifact_root !== "string" || !p.artifact_root.trim() || p.artifact_root.includes("..") || path.isAbsolute(p.artifact_root)) throw new Error("collaboration policy: artifact_root must be a relative directory name inside the project");
  return Object.freeze(p);
}

const err = (code, msg) => { const e = new Error(`${code}: ${msg}`); e.code = code; return e; };
const sys = { attribution: "system" };
export const artifactIdFor = (sprintId, rel) => "art-" + sha256(`${sprintId}|${rel}`).slice(0, 16);
export const escalationIdFor = (sprintId, correlation) => "esc-" + sha256(`${sprintId}|${correlation}`).slice(0, 16);
const REF_TYPE = /^[a-z][a-z0-9_-]{0,31}$/i;
// The company directory is supplied by the server, never by an agent: an agent-chosen root would defeat the path guard.
const companyDirOf = (d) => { if (!d) throw err("INVALID", "server misconfiguration: no company directory configured"); return d; };

// ---------- folds ----------
export function foldTask(events) {
  let t = null; const anomalies = [];
  for (const e of events) {
    const p = e.payload ?? {};
    if (e.action !== TASK_ACTION || !p.task_id) continue;
    if (p.event === "task_opened") {
      if (t) { anomalies.push({ event: "duplicate_task_opened_ignored", event_id: e.id, ts: e.ts }); continue; } // immutability: the first row wins
      t = { task_id: p.task_id, sprint_id: e.sprint_id, objective: p.objective ?? null, owner: p.owner ?? null, opened_by: p.opened_by ?? null,
        owner_history: [{ owner: p.owner ?? null, from: null, reason: "task opened", by: p.opened_by ?? null, ts: e.ts, event_id: e.id }],
        created_at: e.ts, state: "OPEN", requests: [], outcome_claims: [], refusals: [], closed: null, task_event: e.id, first_seq: e.seq, last_seq: e.seq, anomalies };
      continue;
    }
    if (!t) { anomalies.push({ event: `${p.event}_before_task_opened`, event_id: e.id }); continue; }
    t.last_seq = e.seq;
    if (p.event === "task_owner_changed") { t.owner_history.push({ owner: p.owner, from: p.from ?? null, reason: p.reason ?? null, by: p.by ?? null, ts: e.ts, event_id: e.id }); t.owner = p.owner; }
    else if (p.event === "contribution_requested") t.requests.push({ message_id: p.message_id, by: p.by, to: p.to, kind: p.kind, deliverable: p.deliverable ?? null,
      artifact_path: p.artifact_path ?? null, thread_id: p.thread_id ?? null, message_type: p.message_type ?? null, note: p.note ?? null,
      ownership_transferred: p.ownership_transferred === true, requested_at: e.ts, event_id: e.id });
    else if (p.event === "outcome_claimed") t.outcome_claims.push({ outcome: p.outcome, summary: p.summary ?? null, by: p.by, evidence_refs: p.evidence_refs ?? [], verified: null, ts: e.ts, event_id: e.id });
    else if (p.event === "task_closed") { t.state = "CLOSED"; t.closed = { outcome: p.outcome, requested_outcome: p.requested_outcome ?? p.outcome, verification: p.verification, gaps: p.gaps ?? [], verified: p.verified ?? [], rationale: p.rationale ?? null, by: p.by, ts: e.ts, event_id: e.id }; }
    // A refused duplicate is a safeguard that fired, not a malfunction: it is recorded on its own list so a
    // reviewer reading `anomalies` is not told a working guard is a defect (review finding F13).
    else if (p.event === "duplicate_request_refused") t.refusals.push({ event: p.event, tool: p.tool ?? null, by: p.by ?? null, to: p.to ?? null,
      message_id: p.message_id ?? null, duplicate_of: p.duplicate_of ?? null, duplicate_kind: p.duplicate_kind ?? null, reason: p.reason ?? null, ts: e.ts, event_id: e.id });
    else anomalies.push({ event: p.event, event_id: e.id });
  }
  return t;
}
export function foldArtifact(events) {
  let a = null; const anomalies = [];
  for (const e of events) {
    const p = e.payload ?? {};
    if (e.action !== ARTIFACT_ACTION || !p.artifact_id) continue;
    if (p.event === "artifact_registered") {
      if (a) { anomalies.push({ event: "duplicate_artifact_registered_ignored", event_id: e.id, ts: e.ts }); continue; }
      a = { artifact_id: p.artifact_id, sprint_id: e.sprint_id, task_id: e.task_id, path: p.path, registered_by: p.by, created_at: e.ts,
        revisions: [{ revision: 0, author: p.by, hash_before: null, hash_after: p.content_sha256, bytes_before: null, bytes_after: p.bytes,
          excerpt: p.excerpt ?? null, claimed_improvement: null, note: p.note ?? null, responds_to: [], evidence_refs: p.evidence_refs ?? [], ts: e.ts, event_id: e.id, original: true }],
        reviews: [], artifact_event: e.id, first_seq: e.seq, last_seq: e.seq, anomalies };
      continue;
    }
    if (!a) { anomalies.push({ event: `${p.event}_before_artifact_registered`, event_id: e.id }); continue; }
    a.last_seq = e.seq;
    if (p.event === "artifact_revised") a.revisions.push({ revision: p.revision, author: p.by, hash_before: p.hash_before ?? null, hash_after: p.content_sha256,
      bytes_before: p.bytes_before ?? null, bytes_after: p.bytes, excerpt: p.excerpt ?? null, claimed_improvement: p.summary ?? null, note: null,
      responds_to: p.responds_to ?? [], evidence_refs: p.evidence_refs ?? [], ts: e.ts, event_id: e.id, original: false });
    else if (p.event === "revision_reviewed") a.reviews.push({ revision: p.revision, reviewer: p.by, verdict: p.verdict, findings: p.findings ?? null,
      decision_message_id: p.decision_message_id ?? null, ts: e.ts, event_id: e.id });
    else anomalies.push({ event: p.event, event_id: e.id });
  }
  return a;
}
export function foldEscalation(events) {
  let x = null; const anomalies = [];
  for (const e of events) {
    const p = e.payload ?? {};
    if (e.action !== ESCALATION_ACTION || !p.escalation_id) continue;
    if (p.event === "escalation_opened") {
      if (x) { anomalies.push({ event: "duplicate_escalation_opened_ignored", event_id: e.id, ts: e.ts }); continue; }
      x = { escalation_id: p.escalation_id, sprint_id: e.sprint_id, task_id: e.task_id, opened_by: p.by, created_at: e.ts, state: "OPEN",
        question: p.question, positions: p.positions ?? [], missing_information: p.missing_information ?? [], attempts: p.attempts ?? [],
        recommended_action: p.recommended_action ?? null, founder_approval_required: p.founder_approval_required === true,
        thread_id: p.thread_id ?? null, artifact_id: p.artifact_id ?? null, trigger: p.trigger ?? null, evidence_refs: p.evidence_refs ?? [],
        resolution: null, escalation_event: e.id, first_seq: e.seq, last_seq: e.seq, anomalies };
      continue;
    }
    if (!x) { anomalies.push({ event: `${p.event}_before_escalation_opened`, event_id: e.id }); continue; }
    x.last_seq = e.seq;
    // Neither founder_decision_required nor deferred closes the dispute: the first names the founder as the decider
    // and the second postpones, so both stay visible to the collaboration guards until an actual decision is
    // recorded (§6 visible and persistent). An unknown resolution string folds to OPEN rather than to settled.
    if (p.event === "escalation_resolved") { x.state = RESOLUTION_STATE[p.resolution] ?? "OPEN"; x.resolution = { resolution: p.resolution, chosen_position: p.chosen_position ?? null, rationale: p.rationale ?? null, decided_by: p.by, decision_message_id: p.decision_message_id ?? null, ts: e.ts, event_id: e.id }; }
    else anomalies.push({ event: p.event, event_id: e.id });
  }
  return x;
}

// ---------- loaders (the store indexes kind/sprint/correlation, so a listing is a filtered scan, as in ADR-007) ----------
const byCorr = (store, corr) => store.events({ kind: "lifecycle", correlationId: corr, limit: 100_000 });
export function loadTask(store, taskId) { return R.TASK_RE.test(String(taskId ?? "")) ? foldTask(byCorr(store, TSK_CORR(taskId))) : null; }
export function loadArtifact(store, id) { return ARTIFACT_RE.test(String(id ?? "")) ? foldArtifact(byCorr(store, ART_CORR(id))) : null; }
export function loadEscalation(store, id) { return ESCALATION_RE.test(String(id ?? "")) ? foldEscalation(byCorr(store, ESC_CORR(id))) : null; }
function listOf(store, { sprintId, action, prefix, fold }) {
  const groups = new Map();
  // B-H5: paged, so a long history is folded completely rather than up to a cap.
  for (const e of store.eachEvent({ kind: "lifecycle", ...(sprintId ? { sprintId } : {}) })) {
    if (e.action !== action || !e.correlation_id?.startsWith(prefix)) continue;
    if (!groups.has(e.correlation_id)) groups.set(e.correlation_id, []);
    groups.get(e.correlation_id).push(e);
  }
  const out = [];
  for (const evs of groups.values()) { const v = fold(evs); if (v) out.push(v); }
  return out.sort((a, b) => a.first_seq - b.first_seq);
}
export const listTasks = (store, { sprintId = null } = {}) => listOf(store, { sprintId, action: TASK_ACTION, prefix: "tsk:", fold: foldTask });
export const listArtifacts = (store, { sprintId = null } = {}) => listOf(store, { sprintId, action: ARTIFACT_ACTION, prefix: "art:", fold: foldArtifact });
export const listEscalations = (store, { sprintId = null } = {}) => listOf(store, { sprintId, action: ESCALATION_ACTION, prefix: "esc:", fold: foldEscalation });
export const artifactForPath = (store, { sprintId, rel }) => loadArtifact(store, artifactIdFor(sprintId, rel));

export const latestRevision = (a) => a?.revisions.at(-1) ?? null;
export const reviewsFor = (a, revision) => (a?.reviews ?? []).filter((r) => r.revision === revision);
// A revision is verified only by an acceptance from an agent that is not its author. An author's own verdict proves nothing.
export function verifiedBy(a, revision) {
  const rev = (a?.revisions ?? []).find((r) => r.revision === revision);
  if (!rev) return null;
  const ok = reviewsFor(a, revision).find((r) => r.verdict === "accepted" && r.reviewer !== rev.author);
  return ok ? { reviewer: ok.reviewer, verdict: ok.verdict, at: ok.ts, event_id: ok.event_id, findings: ok.findings } : null;
}

// The store records revisions, not file state: a deliverable can be edited on disk with no record_revision,
// and then the accepted revision no longer describes the file an inspector would open. The live Phase 4.5
// demonstration produced exactly that. Where the file is readable the server checks it rather than trusting
// the record, so a recorded improvement counts as verified only while the bytes still match.
export function diskStateOf(companyDir, a, policy) {
  const latest = latestRevision(a);
  if (!companyDir || !policy) return { checked: false, reason: "this view was built without a company directory; the file on disk was not read" };
  if (!latest) return { checked: false, reason: `${a?.path} has no recorded revision to compare against` };
  const recorded = { recorded_revision: latest.revision, recorded_sha256: latest.hash_after, recorded_bytes: latest.bytes_after };
  let file;
  try { file = resolveArtifactPath(companyDir, a.path, policy); }
  catch (e) {
    return { checked: true, exists: false, matches_record: false, ...recorded,
      reason: `${a.path} cannot be read now (${e.message}); revision ${latest.revision} (sha256 ${String(latest.hash_after).slice(0, 12)}…) cannot be confirmed against any file` };
  }
  let disk;
  try { disk = sha256(fs.readFileSync(file.abs).toString("utf8")); }
  catch (e) { return { checked: true, exists: false, matches_record: false, ...recorded, reason: `${a.path} cannot be read now (${e.message})` }; }
  const matches = disk === latest.hash_after;
  return { checked: true, exists: true, matches_record: matches, disk_sha256: disk, disk_bytes: file.bytes, ...recorded,
    ...(matches ? {} : { reason: `${a.path} on disk (sha256 ${disk.slice(0, 12)}…, ${file.bytes} bytes) is not revision ${latest.revision} (sha256 ${String(latest.hash_after).slice(0, 12)}…, ${latest.bytes_after} bytes); the file was changed without record_revision, so the recorded revision no longer describes the deliverable` }) };
}

// ---------- derived dependency state (never claimed) ----------
export function requestState(store, req, { messages }) {
  const msg = messages.find((m) => m.message_id === req.message_id) ?? null;
  if (!msg) return { state: "unknown", reason: `request message ${req.message_id} is not in this sprint's mailbox` };
  // The reply must come back to the agent that asked. A reply the responder addressed to a third party can be read
  // by that party and would otherwise satisfy the request although the requester received nothing — "request vs
  // completed work" collapsing, which is exactly what this phase must not do (review finding F2).
  const answers = messages.filter((m) => m.parent_message_id === req.message_id && m.sender?.address === req.to && RESPONSE_TYPES.includes(m.type));
  const replies = answers.filter((m) => m.recipient?.address === req.by);
  const misaddressed = answers.filter((m) => m.recipient?.address !== req.by);
  const retrieved = replies.find((m) => m.state === "DELIVERED" || m.state === "ACKNOWLEDGED");
  if (retrieved) return { state: "satisfied", satisfied_by: retrieved.message_id, satisfied_at: retrieved.delivered_at ?? retrieved.acknowledged_at ?? retrieved.created_at, reply_state: retrieved.state, request_state: msg.state };
  if (msg.state === "FAILED" || msg.state === "EXPIRED") return { state: "blocked", reason: `the request message is ${msg.state} and ${req.to} never retrieved it`, request_state: msg.state };
  if (msg.recipient?.kind === "instance") {
    const inst = R.loadInstance(store, msg.recipient.address);
    if (inst && !M.REACHABLE_STATES.includes(inst.state)) return { state: "blocked", request_state: msg.state, recipient_state: inst.state,
      reason: `specialist instance ${inst.instance_id} is ${inst.state} and will not run again; its history is preserved and nothing is rerouted. Escalate, or re-recruit through request_specialist → review_recruitment → activate_specialist — which produces a NEW instance that is not this runtime` };
  }
  if (replies.length) return { state: "pending", reply: replies.at(-1).message_id, reply_state: replies.at(-1).state, request_state: msg.state,
    reason: `${req.to} replied to ${req.by} (${replies.at(-1).message_id}, ${replies.at(-1).state}) but ${req.by} has not retrieved the reply yet, so the dependency is not satisfied` };
  if (misaddressed.length) return { state: "pending", request_state: msg.state, misaddressed_replies: misaddressed.map((m) => ({ message_id: m.message_id, to: m.recipient?.address ?? null, state: m.state })),
    reason: `${req.to} answered ${req.message_id} but addressed the reply to ${misaddressed.map((m) => m.recipient?.address ?? "nobody").join(", ")} rather than to ${req.by}, who asked; the requester has received nothing, so the dependency is not satisfied` };
  return { state: "pending", reason: `${req.to} has not replied to ${req.message_id} yet`, request_state: msg.state };
}

export function contributorsOf(t, artifacts, escalations) {
  const m = new Map();
  const add = (address, how) => { if (!address) return; const c = m.get(address) ?? { address, how: [] }; if (!c.how.includes(how)) c.how.push(how); m.set(address, c); };
  add(t.owner, "owner");
  for (const h of t.owner_history) add(h.owner, "former_owner");
  for (const r of t.requests) { add(r.by, "requester"); add(r.to, "requested"); }
  for (const a of artifacts) { for (const r of a.revisions) add(r.author, r.original ? "artifact_author" : "reviser"); for (const r of a.reviews) add(r.reviewer, "reviewer"); }
  for (const x of escalations) { add(x.opened_by, "escalated"); for (const p of x.positions) add(p.agent, "position_held"); }
  const out = [...m.values()];
  for (const c of out) if (c.address === t.owner) c.how = ["owner", ...c.how.filter((h) => h !== "owner" && h !== "former_owner")];
  return out;
}

// Involvement in a task, derived from work the agent itself did: owning it, asking or being asked for a
// contribution, authoring or reviewing a deliverable, or sending a message on it. Deliberately NOT derived from
// having opened an escalation on it, which would let an agent grant itself standing by escalating (review
// finding H2 / M5): that is the very move the escalate guard refuses.
export function involvementOf(t, artifacts, messages, address) {
  const how = [];
  if (!address) return how;
  if (t.owner === address) how.push("owner");
  if (t.owner_history.some((h) => h.owner === address) && t.owner !== address) how.push("former_owner");
  if (t.requests.some((r) => r.by === address)) how.push("requester");
  if (t.requests.some((r) => r.to === address)) how.push("requested");
  for (const a of artifacts) {
    if (a.revisions.some((r) => r.author === address) && !how.includes("artifact_author")) how.push("artifact_author");
    if (a.reviews.some((r) => r.reviewer === address) && !how.includes("artifact_reviewer")) how.push("artifact_reviewer");
  }
  if (messages.some((m) => m.sender?.address === address)) how.push("messaged");
  else if (messages.some((m) => m.recipient?.address === address)) how.push("addressed");
  return how;
}

// ---------- Phase 4.5 collaboration predicates (ADR-009; moved here from messaging.js, review finding M5) ----------
// Pure reads consumed by the two layers that already act on thread state: transport.threadGuards (which refuses a
// wake-up and writes transport_escalated) and requestContribution below (which refuses registering a second open
// request for the same deliverable). Deliberately NOT enforced in sendMessage: Phase 4.4 detects a repeated
// identical message at wake-up time and escalates it visibly, and refusing the second send would stop that loop
// from ever forming. They live here rather than in messaging.js because both read collaboration records, which
// would otherwise invert the module order.

// A circular disagreement: DISAGREEMENT messages in one thread with no resolution RECORD after the last of them.
// The marker was previously any message whose sender typed it ESCALATION or COMPLETION, so two deadlocked agents
// could reset the limiter with one bare message and resume, leaving no escalation record for anyone to see
// (review finding F5/M10). It is now a lifecycle row that a tool wrote: an escalation on the task, or the owner's
// outcome claim, or the close. "Unresolved vs resolved" is no longer decided by a string a disputant supplies.
export function resolutionMarkers(store, { sprintId, taskId }) {
  const out = [];
  for (const e of [...byCorr(store, TSK_CORR(taskId)), ...store.allEvents({ kind: "lifecycle", ...(sprintId ? { sprintId } : {}) })
    .filter((e) => e.action === ESCALATION_ACTION && e.task_id === taskId)]) {
    const p = e.payload ?? {};
    if (["escalation_opened", "escalation_resolved", "outcome_claimed", "task_closed"].includes(p.event)) out.push({ event: p.event, seq: e.seq, event_id: e.id, ts: e.ts });
  }
  return out.sort((a, b) => a.seq - b.seq);
}
export function disagreementPressure(store, msgs, { policy = M.DEFAULT_POLICY, sprintId = null, taskId = null } = {}) {
  const ordered = [...msgs].sort((a, b) => (a.first_seq ?? 0) - (b.first_seq ?? 0));
  const markers = taskId ? resolutionMarkers(store, { sprintId, taskId }) : [];
  const marker = markers.at(-1) ?? null;
  const lastMarkerSeq = marker?.seq ?? -1;
  const unresolved = ordered.filter((m) => m.type === "DISAGREEMENT" && (m.first_seq ?? 0) > lastMarkerSeq);
  const byAgent = new Map();
  for (const m of unresolved) byAgent.set(m.sender?.address, (byAgent.get(m.sender?.address) ?? 0) + 1);
  const withoutEvidence = unresolved.filter((m) => !(m.evidence_refs ?? []).length).map((m) => m.message_id);
  return { unresolved: unresolved.length, limit: policy.max_unresolved_disagreements, at_limit: unresolved.length >= policy.max_unresolved_disagreements,
    message_ids: unresolved.map((m) => m.message_id), by_agent: [...byAgent].map(([agent, n]) => ({ agent, disagreements: n })),
    resolved_after_seq: lastMarkerSeq >= 0 ? lastMarkerSeq : null, resolution_marker: marker, unsupported: withoutEvidence };
}
// A duplicate request: the same sender asking the same recipient the same thing, in the same task, while the earlier
// message is still open. Once it is ACKNOWLEDGED (or failed/expired) a second round is legitimate and is not blocked.
// `state` is the folded message state, so a message the recipient already read (DELIVERED) still counts as open.
export function duplicateOpenRequest(msgs, { sender, recipient, type, taskId, bodyHash }) {
  return msgs.find((m) => m.sender?.address === sender && m.recipient?.address === recipient && m.type === type
    && m.task_id === taskId && m.body_sha256 === bodyHash && M.OPEN_STATES.includes(m.state)) ?? null;
}

// What the store can prove about a task, and what it cannot. `gaps` is the reason a `completed` close is downgraded.
export function verifyTask(store, t, { artifacts, escalations, messages, companyDir = null, policy = null }) {
  const gaps = [], verified = [], unchecked = [];
  for (const r of t.requests) {
    const st = requestState(store, r, { messages });
    if (st.state === "satisfied") verified.push({ kind: "request", message_id: r.message_id, to: r.to, deliverable: r.deliverable, evidence: st.satisfied_by });
    else gaps.push({ kind: "request", message_id: r.message_id, to: r.to, deliverable: r.deliverable, state: st.state, reason: st.reason });
  }
  for (const a of artifacts) {
    const latest = latestRevision(a), v = verifiedBy(a, latest.revision);
    if (v) verified.push({ kind: "artifact", artifact_id: a.artifact_id, path: a.path, revision: latest.revision, reviewer: v.reviewer, evidence: v.event_id });
    else gaps.push({ kind: "artifact", artifact_id: a.artifact_id, path: a.path, revision: latest.revision, state: "unreviewed",
      reason: reviewsFor(a, latest.revision).length
        ? `revision ${latest.revision} of ${a.path} has reviews but none is an acceptance by an agent other than its author ${latest.author}`
        : `revision ${latest.revision} of ${a.path} by ${latest.author} has not been reviewed by another agent` });
    const disk = diskStateOf(companyDir, a, policy);
    if (disk.checked && disk.matches_record) verified.push({ kind: "artifact_bytes", artifact_id: a.artifact_id, path: a.path, revision: latest.revision, evidence: null, note: `the file on disk is byte-identical to revision ${latest.revision} (sha256 ${disk.disk_sha256.slice(0, 12)}…)` });
    else if (disk.checked) gaps.push({ kind: "artifact_drift", artifact_id: a.artifact_id, path: a.path, revision: latest.revision, state: disk.exists ? "drifted" : "missing", reason: disk.reason });
    // Not having looked is neither a pass nor a failure, and it must not be silent: without this the output of a
    // view built with no company directory is byte-identical to one that read the file and found it intact
    // (review finding F4). `unchecked` is carried into the close record so absence is never read as evidence.
    else unchecked.push({ kind: "artifact_drift", artifact_id: a.artifact_id, path: a.path, revision: latest.revision, state: "not_checked", reason: disk.reason });
  }
  for (const x of escalations) if (isUnsettled(x)) gaps.push({ kind: "escalation", escalation_id: x.escalation_id, state: x.state.toLowerCase(), reason: `escalation ${x.escalation_id} is unresolved: ${x.question}` });
  if (!t.outcome_claims.length) gaps.push({ kind: "outcome_claim", state: "missing", reason: `the owner ${t.owner} has not reported an outcome (report_task_outcome)` });
  // §4: a collaboration is not successful merely because messages were exchanged. A task that registered no
  // deliverable has nothing an inspector can open, so its result stays unverified however well the conversation went.
  if (!artifacts.length) gaps.push({ kind: "result", state: "no_deliverable", reason: `no deliverable was recorded against ${t.task_id} (record_revision); messages alone are not a result, so this outcome cannot be verified` });
  return { verified, gaps, unchecked };
}

// ---------- rows (inside a transaction) ----------
const attrOf = M.attrOf, evidenceOf = M.evidenceOf;
function trow(store, { action, corr, sprintId, taskId, payload, attr, evidence, causation }) {
  return store.appendInTx({ kind: "lifecycle", action, sprint_id: sprintId, task_id: taskId ?? null, correlation_id: corr,
    ...(causation ? { causation_id: causation } : {}), ...sys, ...(attr ?? {}), evidence: evidence ?? [], payload });
}

// ---------- shared validation ----------
const sprintOf = (store) => { const s = store.getMeta("current_sprint"); if (!s) throw err("INVALID", "no current sprint; call begin_sprint first"); return s; };
function str(v, name, max) {
  if (typeof v !== "string" || !v.trim()) throw err("INVALID", `${name} must be a non-empty string`);
  if (v.length > max) throw err("LIMIT", `${name} is ${v.length} chars; the limit is ${max}`);
  return v.trim();
}
function refs(v, policy) {
  const a = v ?? [];
  if (!Array.isArray(a)) throw err("INVALID", "evidence_refs must be an array");
  if (a.length > policy.max_evidence_refs) throw err("LIMIT", `at most ${policy.max_evidence_refs} evidence_refs`);
  for (const r of a) if (!r || typeof r.type !== "string" || !REF_TYPE.test(r.type) || typeof r.ref !== "string" || !r.ref || r.ref.length > 500) throw err("INVALID", "each evidence_ref needs a short type and a ref of at most 500 chars");
  return a.map((r) => ({ type: r.type, ref: r.ref, ...(r.note ? { note: String(r.note).slice(0, 300) } : {}) }));
}
function openTaskOrThrow(store, taskId) {
  if (!R.TASK_RE.test(String(taskId ?? ""))) throw err("INVALID", "task_id is required (letters, digits, . _ -; 2–64 chars)");
  const t = loadTask(store, taskId);
  if (!t) throw err("INVALID", `no collaboration task ${taskId}; Atlas opens one with open_task before work is recorded against it`);
  if (t.state !== "OPEN") throw err("INVALID", `task ${taskId} is CLOSED (${t.closed?.outcome}); a closed task takes no further records`);
  return t;
}
function actorOf(store, authz, dirs, { allowAtlas = true, what = "this action" } = {}) {
  const a = M.resolveActor(store, authz, { dirs });
  if (!allowAtlas && a.address === M.ATLAS) throw err("UNAUTHORIZED", `Atlas coordinates; it does not perform ${what}. The agent that did the work records it under its own runtime identity.`);
  return a;
}
const atlasOnly = (actor, what) => { if (actor.address !== M.ATLAS) throw err("UNAUTHORIZED", `${what} is reserved to the orchestrator; ${actor.address} may not perform it`); };

// Resolve an artifact path under the company directory, following symlinks so a link inside it cannot point outside (as in the guard hook).
function realResolve(p) {
  let cur = path.resolve(p); const rest = [];
  while (!fs.existsSync(cur)) { const parent = path.dirname(cur); if (parent === cur) break; rest.unshift(path.basename(cur)); cur = parent; }
  try { cur = fs.realpathSync(cur); } catch { /* keep the lexical path */ }
  return path.join(cur, ...rest);
}
export function resolveArtifactPath(companyDir, p, policy) {
  if (typeof p !== "string" || !p.trim()) throw err("INVALID", "path is required");
  if (p.length > 400) throw err("INVALID", "path is too long");
  const root = realResolve(companyDir);
  const prefix = `${policy.artifact_root}/`;
  const abs = realResolve(path.resolve(root, p.startsWith(prefix) ? p.slice(prefix.length) : p));
  if (abs === root || !abs.startsWith(root + path.sep)) throw err("INVALID", `artifact paths must name a file under ${policy.artifact_root}/ (got ${p})`);
  let st = null;
  try { st = fs.statSync(abs); } catch { throw err("INVALID", `nothing exists at ${p}; write the deliverable first, then record it`); }
  if (!st.isFile()) throw err("INVALID", `${p} is not a regular file; an artifact is one file`);
  if (st.size > policy.max_file_bytes) throw err("LIMIT", `${p} is ${st.size} bytes; max_file_bytes is ${policy.max_file_bytes}`);
  const rel = path.relative(root, abs).split(path.sep).join("/");
  return { abs, rel, display: `${policy.artifact_root}/${rel}`, bytes: st.size };
}

// ---------- actions ----------
// open_task — Atlas only. Re-opening the same task id with a different owner is an explicit, reasoned hand-over.
export function openTask(store, { args, authz, policy, msgPolicy = M.DEFAULT_POLICY, dirs, now = nowIso() }) {
  const sprintId = sprintOf(store);
  const actor = actorOf(store, authz, dirs);
  atlasOnly(actor, "open_task");
  if (!R.TASK_RE.test(String(args.task_id ?? ""))) throw err("INVALID", "task_id is required (letters, digits, . _ -; 2–64 chars)");
  const objective = str(args.objective, "objective", policy.max_objective_chars);
  const owner = String(args.owner ?? "");
  if (!M.ADDRESS_RE.test(owner) || owner === M.ATLAS) throw err("INVALID", "owner must be a core role id or an inst-<16 hex> specialist address; Atlas does not own deliverable work");
  // The owner must be a real, reachable address: a messaging role, or a specialist instance bound to THIS task.
  const ownerRef = M.resolveRecipient(store, owner, { sprintId, taskId: args.task_id, dirs, roles: msgPolicy.recipient_roles ?? null });
  const attr = attrOf(authz), evidence = evidenceOf(authz);
  return store.tx(() => {
    const existing = loadTask(store, args.task_id);
    if (existing) {
      if (existing.sprint_id !== sprintId) throw err("INVALID", `task ${args.task_id} belongs to sprint ${existing.sprint_id}`);
      if (existing.state !== "OPEN") throw err("INVALID", `task ${args.task_id} is CLOSED (${existing.closed?.outcome}) and cannot be reopened; open a new task id`);
      if (existing.owner === owner) return { task: existing, created: false, changed: false };
      const reason = str(args.reason, "reason", policy.max_summary_chars); // ownership never moves implicitly
      const ev = trow(store, { action: TASK_ACTION, corr: TSK_CORR(args.task_id), sprintId, taskId: args.task_id, attr, evidence,
        causation: existing.task_event, payload: { event: "task_owner_changed", task_id: args.task_id, owner, owner_kind: ownerRef.kind, from: existing.owner, reason, by: actor.address } });
      return { task: loadTask(store, args.task_id), created: false, changed: true, event_id: ev.id };
    }
    const open = listTasks(store, { sprintId });
    if (open.length >= policy.max_tasks_per_sprint) throw err("LIMIT", `sprint ${sprintId} already holds ${open.length} collaboration tasks; max_tasks_per_sprint is ${policy.max_tasks_per_sprint}`);
    const ev = trow(store, { action: TASK_ACTION, corr: TSK_CORR(args.task_id), sprintId, taskId: args.task_id, attr, evidence,
      payload: { event: "task_opened", task_id: args.task_id, objective, owner, owner_kind: ownerRef.kind, opened_by: actor.address, created_at: now } });
    return { task: loadTask(store, args.task_id), created: true, changed: true, event_id: ev.id };
  });
}

// request_contribution — records that one agent asked another for something, citing the authenticated message that asked.
// Authorization is the message itself: you may only register a request you actually sent. Ownership is never transferred.
export function requestContribution(store, { args, authz, policy, companyDir, dirs, now = nowIso() }) {
  const sprintId = sprintOf(store);
  const actor = actorOf(store, authz, dirs);
  const t = openTaskOrThrow(store, args.task_id);
  if (!REQUEST_KINDS.includes(args.kind)) throw err("INVALID", `kind must be one of ${REQUEST_KINDS.join("|")}`);
  const deliverable = str(args.deliverable, "deliverable", policy.max_summary_chars);
  if (!M.MESSAGE_RE.test(String(args.message_id ?? ""))) throw err("INVALID", "message_id must be the msg-<16 hex> id of the message in which you asked");
  const msg = M.loadMessage(store, args.message_id);
  if (!msg) throw err("INVALID", `no message ${args.message_id}`);
  if (msg.sprint_id !== sprintId) throw err("INVALID", `message ${msg.message_id} belongs to sprint ${msg.sprint_id}`);
  if (msg.sender?.address !== actor.address) throw err("IDENTITY_MISMATCH", `message ${msg.message_id} was sent by ${msg.sender?.address}, not ${actor.address}; a request is registered by the agent that asked`);
  if (msg.task_id !== t.task_id) throw err("INVALID", `message ${msg.message_id} belongs to task ${msg.task_id}, not ${t.task_id}`);
  if (!REQUEST_TYPES.includes(msg.type)) throw err("INVALID", `message ${msg.message_id} is a ${msg.type}; a contribution request is carried by one of ${REQUEST_TYPES.join("|")}`);
  const to = msg.recipient?.address ?? null;
  if (!to) throw err("INVALID", `message ${msg.message_id} has no resolved recipient`);
  if (args.to && args.to !== to) throw err("INVALID", `message ${msg.message_id} was addressed to ${to}, not ${args.to}`);
  const artifactPath = args.artifact_path ? resolveArtifactPath(companyDirOf(companyDir), args.artifact_path, policy).display : null;
  const note = args.note ? str(args.note, "note", policy.max_summary_chars) : null;
  const attr = attrOf(authz), evidence = [...evidenceOf(authz), { type: "message", ref: msg.message_id }];
  // Duplicate-request detection (ADR-009). Asking twice for the same deliverable while the first ask is still
  // outstanding wastes a wake-up and double-counts the dependency, so it is refused HERE rather than on the send
  // path: refusing the second send would stop Phase 4.4's repeated-identical-message loop detector from ever
  // seeing the loop it escalates. The refusal is recorded before the throw, so it is visible and persistent.
  if (!t.requests.some((r) => r.message_id === msg.message_id)) {
    const priorMsgs = M.listMessages(store, { sprintId });
    const dupMsg = duplicateOpenRequest(priorMsgs.filter((x) => x.message_id !== msg.message_id),
      { sender: actor.address, recipient: to, type: msg.type, taskId: t.task_id, bodyHash: msg.body_sha256 });
    const outstanding = t.requests.filter((r) => r.by === actor.address && r.to === to && r.kind === args.kind && (r.deliverable ?? null) === deliverable)
      .map((r) => ({ r, s: requestState(store, r, { messages: priorMsgs }) })).find((x) => x.s.state === "pending");
    if (outstanding || dupMsg) {
      const why = outstanding
        ? `${actor.address} already asked ${to} for "${deliverable}" (${outstanding.r.kind}) in ${outstanding.r.message_id}, and that request is still ${outstanding.s.state}: ${outstanding.s.reason}`
        : `${actor.address} already sent ${to} an identical ${msg.type} in task ${t.task_id} as ${dupMsg.message_id}, and it is still ${dupMsg.state}`;
      store.append({ kind: "lifecycle", action: TASK_ACTION, sprint_id: sprintId, task_id: t.task_id, correlation_id: TSK_CORR(t.task_id), ...sys, ...attr, evidence,
        payload: { event: "duplicate_request_refused", task_id: t.task_id, message_id: msg.message_id, by: actor.address, to, kind: args.kind, deliverable,
          duplicate_of: outstanding?.r.message_id ?? dupMsg.message_id, duplicate_kind: outstanding ? "outstanding_request" : "identical_open_message",
          outstanding_state: outstanding?.s.state ?? dupMsg.state, refused: true, tool: "request_contribution", reason: why } });
      throw err("DUPLICATE_REQUEST", `${why}. Asking again does not make the answer arrive sooner and the request was not registered. Wait for the reply, change what you are asking for, or — if ${to} cannot answer — escalate with what is missing.`);
    }
  }
  return store.tx(() => {
    const fresh = loadTask(store, t.task_id);
    const prior = fresh.requests.find((r) => r.message_id === msg.message_id);
    if (prior) return { request: prior, created: false, task: fresh }; // idempotent: one message is one request
    if (fresh.requests.length >= policy.max_requests_per_task) throw err("LIMIT", `task ${t.task_id} already holds ${fresh.requests.length} contribution requests; max_requests_per_task is ${policy.max_requests_per_task}`);
    const ev = trow(store, { action: TASK_ACTION, corr: TSK_CORR(t.task_id), sprintId, taskId: t.task_id, attr, evidence, causation: msg.envelope_event,
      payload: { event: "contribution_requested", task_id: t.task_id, message_id: msg.message_id, message_type: msg.type, by: actor.address, to,
        kind: args.kind, deliverable, artifact_path: artifactPath, thread_id: msg.thread_id ?? null, note,
        ownership_transferred: false, owner_at_request: fresh.owner, requested_at: now } });
    const after = loadTask(store, t.task_id);
    return { request: after.requests.find((r) => r.message_id === msg.message_id), created: true, task: after, event_id: ev.id };
  });
}

// record_revision — the server reads and hashes the file. The first call registers the ORIGINAL; later calls need changed bytes.
export function recordRevision(store, { args, authz, policy, companyDir, dirs, now = nowIso() }) {
  const sprintId = sprintOf(store);
  const actor = actorOf(store, authz, dirs, { allowAtlas: false, what: "artifact authorship" });
  const t = openTaskOrThrow(store, args.task_id);
  const file = resolveArtifactPath(companyDirOf(companyDir), args.path, policy);
  const summary = str(args.summary, "summary", policy.max_summary_chars);
  const evRefs = refs(args.evidence_refs, policy);
  const responds = args.responds_to ?? [];
  if (!Array.isArray(responds) || responds.length > policy.max_evidence_refs) throw err("LIMIT", `at most ${policy.max_evidence_refs} responds_to message ids`);
  for (const id of responds) {
    if (!M.MESSAGE_RE.test(String(id))) throw err("INVALID", `responds_to must be msg-<16 hex> ids (got ${id})`);
    const m = M.loadMessage(store, id);
    if (!m) throw err("INVALID", `no message ${id}`);
    if (m.task_id !== t.task_id) throw err("INVALID", `message ${id} belongs to task ${m.task_id}, not ${t.task_id}`);
    if (m.sender?.address !== actor.address && m.recipient?.address !== actor.address) throw err("UNAUTHORIZED", `${actor.address} is not a party to message ${id}`);
  }
  const artifactId = artifactIdFor(sprintId, file.rel);
  const attr = attrOf(authz);
  const evidence = [...evidenceOf(authz), { type: "artifact", ref: file.display }, ...responds.map((r) => ({ type: "message", ref: r })), ...evRefs];
  return store.tx(() => {
    // Read and hash inside the transaction. Hashing before it opened left a window in which an external editor
    // could change the file between the hash and the row that claims to describe it (review finding L8).
    const bytes = fs.readFileSync(file.abs);
    if (bytes.length > policy.max_file_bytes) throw err("LIMIT", `${file.display} is ${bytes.length} bytes; max_file_bytes is ${policy.max_file_bytes}`);
    const hash = sha256(bytes.toString("utf8"));
    const excerpt = bytes.toString("utf8").slice(0, policy.max_excerpt_chars);
    const prior = loadArtifact(store, artifactId);
    if (!prior) {
      const inTask = listArtifacts(store, { sprintId }).filter((a) => a.task_id === t.task_id);
      if (inTask.length >= policy.max_artifacts_per_task) throw err("LIMIT", `task ${t.task_id} already holds ${inTask.length} artifacts; max_artifacts_per_task is ${policy.max_artifacts_per_task}`);
      const ev = trow(store, { action: ARTIFACT_ACTION, corr: ART_CORR(artifactId), sprintId, taskId: t.task_id, attr, evidence,
        payload: { event: "artifact_registered", artifact_id: artifactId, path: file.display, by: actor.address, content_sha256: hash, bytes: bytes.length,
          excerpt, excerpt_truncated: bytes.length > policy.max_excerpt_chars, note: summary, evidence_refs: evRefs, registered_at: now } });
      return { artifact: loadArtifact(store, artifactId), revision: 0, registered: true, revised: false, event_id: ev.id,
        notice: `revision 0 is the ORIGINAL of ${file.display} as it stands now (${bytes.length} bytes, sha256 ${hash.slice(0, 12)}…). No revision has been recorded. Change the file, then call record_revision again to record a revision against this original.` };
    }
    if (prior.sprint_id !== sprintId) throw err("INVALID", `artifact ${artifactId} belongs to sprint ${prior.sprint_id}`);
    if (prior.task_id !== t.task_id) throw err("INVALID", `${file.display} is registered under task ${prior.task_id}, not ${t.task_id}; an artifact belongs to one task`);
    const last = latestRevision(prior);
    if (last.hash_after === hash) throw err("INVALID", `${file.display} is byte-identical to revision ${last.revision} (sha256 ${hash.slice(0, 12)}…); nothing changed, so no revision is recorded. Change the file first — a message is not a revision.`);
    if (prior.revisions.length >= policy.max_revisions_per_artifact) throw err("LIMIT", `${file.display} already holds ${prior.revisions.length} versions; max_revisions_per_artifact is ${policy.max_revisions_per_artifact}`);
    const revision = last.revision + 1;
    const ev = trow(store, { action: ARTIFACT_ACTION, corr: ART_CORR(artifactId), sprintId, taskId: t.task_id, attr, evidence, causation: last.event_id,
      payload: { event: "artifact_revised", artifact_id: artifactId, path: file.display, revision, by: actor.address, hash_before: last.hash_after,
        content_sha256: hash, bytes_before: last.bytes_after, bytes: bytes.length, excerpt, excerpt_truncated: bytes.length > policy.max_excerpt_chars,
        summary, responds_to: responds, evidence_refs: evRefs, revised_at: now } });
    return { artifact: loadArtifact(store, artifactId), revision, registered: false, revised: true, event_id: ev.id,
      notice: `revision ${revision} records a real byte change (${last.bytes_after} → ${bytes.length} bytes). The summary is your CLAIM about the change; it is not verified until another agent accepts it with review_revision.` };
  });
}

// review_revision — a verdict by an agent that is not the author. Atlas may not review: a review is a conclusion.
export function reviewRevision(store, { args, authz, policy, dirs, now = nowIso() }) {
  const sprintId = sprintOf(store);
  const actor = actorOf(store, authz, dirs, { allowAtlas: false, what: "revision review" });
  const a = loadArtifact(store, args.artifact_id);
  if (!a) throw err("INVALID", `no artifact ${args.artifact_id}`);
  if (a.sprint_id !== sprintId) throw err("INVALID", `artifact ${a.artifact_id} belongs to sprint ${a.sprint_id}`);
  const t = openTaskOrThrow(store, a.task_id);
  if (!VERDICTS.includes(args.verdict)) throw err("INVALID", `verdict must be one of ${VERDICTS.join("|")}`);
  const revision = Number.isInteger(args.revision) ? args.revision : latestRevision(a).revision;
  const rev = a.revisions.find((r) => r.revision === revision);
  if (!rev) throw err("INVALID", `artifact ${a.artifact_id} has no revision ${revision} (latest is ${latestRevision(a).revision})`);
  if (rev.author === actor.address) throw err("UNAUTHORIZED", `${actor.address} authored revision ${revision}; an author cannot review its own work. Ask another agent to review it.`);
  const findings = str(args.findings, "findings", policy.max_findings_chars);
  let decisionMessageId = null;
  if (args.decision_message_id) {
    if (!M.MESSAGE_RE.test(String(args.decision_message_id))) throw err("INVALID", "decision_message_id must be a msg-<16 hex> id");
    const m = M.loadMessage(store, args.decision_message_id);
    if (!m) throw err("INVALID", `no message ${args.decision_message_id}`);
    if (m.sender?.address !== actor.address) throw err("IDENTITY_MISMATCH", `message ${m.message_id} was sent by ${m.sender?.address}, not ${actor.address}`);
    if (m.task_id !== t.task_id) throw err("INVALID", `message ${m.message_id} belongs to task ${m.task_id}, not ${t.task_id}`);
    decisionMessageId = m.message_id;
  }
  const attr = attrOf(authz), evidence = [...evidenceOf(authz), { type: "artifact", ref: a.path }, ...(decisionMessageId ? [{ type: "message", ref: decisionMessageId }] : [])];
  return store.tx(() => {
    const fresh = loadArtifact(store, a.artifact_id);
    const prior = fresh.reviews.find((r) => r.revision === revision && r.reviewer === actor.address);
    if (prior) return { artifact: fresh, review: prior, created: false }; // one verdict per reviewer per revision
    const ev = trow(store, { action: ARTIFACT_ACTION, corr: ART_CORR(a.artifact_id), sprintId, taskId: t.task_id, attr, evidence, causation: rev.event_id,
      payload: { event: "revision_reviewed", artifact_id: a.artifact_id, path: a.path, revision, by: actor.address, author: rev.author,
        verdict: args.verdict, findings, decision_message_id: decisionMessageId, reviewed_at: now } });
    const after = loadArtifact(store, a.artifact_id);
    return { artifact: after, review: after.reviews.at(-1), created: true, event_id: ev.id,
      verified_by_review: verifiedBy(after, revision), task_id: t.task_id };
  });
}

// report_task_outcome — the owner's CLAIM. Never a verification: `verified` stays null until close_task checks the facts.
export function reportOutcome(store, { args, authz, policy, dirs, now = nowIso() }) {
  const sprintId = sprintOf(store);
  const actor = actorOf(store, authz, dirs, { allowAtlas: false, what: "outcome reporting" });
  const t = openTaskOrThrow(store, args.task_id);
  if (t.owner !== actor.address) throw err("UNAUTHORIZED", `task ${t.task_id} is owned by ${t.owner}; ${actor.address} may not report its outcome. Contributors report through their own messages and revisions.`);
  if (!CLAIM_OUTCOMES.includes(args.outcome)) throw err("INVALID", `outcome must be one of ${CLAIM_OUTCOMES.join("|")}`);
  const summary = str(args.summary, "summary", policy.max_summary_chars);
  const evRefs = refs(args.evidence_refs, policy);
  const attr = attrOf(authz), evidence = [...evidenceOf(authz), ...evRefs];
  return store.tx(() => {
    const fresh = loadTask(store, t.task_id);
    const ev = trow(store, { action: TASK_ACTION, corr: TSK_CORR(t.task_id), sprintId, taskId: t.task_id, attr, evidence, causation: fresh.task_event,
      payload: { event: "outcome_claimed", task_id: t.task_id, outcome: args.outcome, summary, by: actor.address, evidence_refs: evRefs, claimed_at: now } });
    return { task: loadTask(store, t.task_id), claim: { outcome: args.outcome, summary, by: actor.address, verified: null }, event_id: ev.id,
      notice: "This is recorded as a CLAIM by the task owner. It is not a verified outcome: close_task re-derives the facts and will mark the task completed_unverified if the requested deliverables cannot be shown to have been produced and reviewed." };
  });
}

// close_task — Atlas only, and verified independently of what the owner claimed.
export function closeTask(store, { args, authz, policy, msgPolicy, companyDir = null, dirs, now = nowIso() }) {
  const sprintId = sprintOf(store);
  const actor = actorOf(store, authz, dirs);
  atlasOnly(actor, "close_task");
  const t = openTaskOrThrow(store, args.task_id);
  if (!CLOSE_OUTCOMES.includes(args.outcome)) throw err("INVALID", `outcome must be one of ${CLOSE_OUTCOMES.join("|")}`);
  const rationale = str(args.rationale, "rationale", policy.max_summary_chars);
  const messages = M.listMessages(store, { sprintId }).filter((m) => m.task_id === t.task_id);
  const artifacts = listArtifacts(store, { sprintId }).filter((a) => a.task_id === t.task_id);
  const escalations = listEscalations(store, { sprintId }).filter((x) => x.task_id === t.task_id);
  const open = escalations.filter(isUnsettled);
  if (args.outcome === "completed" && open.length) throw err("INVALID", `task ${t.task_id} has ${open.length} unresolved escalation(s) (${open.map((x) => x.escalation_id).join(", ")}); resolve them with resolve_escalation, or close the task as escalated. A disagreement is not closed by declaring the task done.`);
  const { verified, gaps, unchecked } = verifyTask(store, t, { artifacts, escalations, messages, companyDir, policy });
  const blocking = args.outcome === "completed" ? gaps : [];
  const outcome = args.outcome === "completed" && blocking.length ? "completed_unverified" : args.outcome;
  const verification = outcome === "completed" ? "verified" : "unverified";
  const attr = attrOf(authz), evidence = [...evidenceOf(authz), ...verified.filter((v) => v.evidence).map((v) => ({ type: v.kind === "artifact" ? "review" : "message", ref: String(v.evidence) }))].slice(0, 40);
  return store.tx(() => {
    const fresh = loadTask(store, t.task_id);
    if (fresh.state !== "OPEN") throw err("INVALID", `task ${t.task_id} is already CLOSED (${fresh.closed?.outcome})`);
    const ev = trow(store, { action: TASK_ACTION, corr: TSK_CORR(t.task_id), sprintId, taskId: t.task_id, attr, evidence, causation: fresh.task_event,
      payload: { event: "task_closed", task_id: t.task_id, outcome, requested_outcome: args.outcome, verification, rationale, by: actor.address,
        verified, gaps, unchecked, owner_claims: fresh.outcome_claims.map((c) => ({ outcome: c.outcome, by: c.by, event_id: c.event_id })), closed_at: now } });
    return { task: loadTask(store, t.task_id), outcome, requested_outcome: args.outcome, verification, verified, gaps, unchecked, event_id: ev.id,
      downgraded: outcome !== args.outcome,
      notice: (unchecked.length ? `${unchecked.length} check(s) could not be run and are recorded as not_checked, not as passes: ${unchecked.map((u) => u.reason).join("; ")}. ` : "")
        + (outcome === "completed" ? "Every requested contribution was answered and every artifact revision was accepted by an agent other than its author."
        : outcome === "completed_unverified" ? `Recorded as completed_unverified: ${blocking.length} deliverable(s) could not be verified from store facts. The gaps are listed and persist in the record.`
          : `Recorded as ${outcome}; nothing about this outcome is claimed to be verified.`) };
  });
}

// escalate — the persistent, visible record of a dispute. Nothing here chooses a winner.
export function openEscalation(store, { args, correlation, authz, policy, dirs, now = nowIso() }) {
  const sprintId = sprintOf(store);
  const actor = actorOf(store, authz, dirs);
  // An escalation is a live blocker: on a CLOSED task it could never be resolved by close_task and would sit
  // unsettled forever, blocking every thread on that task id. A dispute found after closure needs a new task.
  const t = openTaskOrThrow(store, args.task_id);
  // An unsettled escalation freezes every wake-up on the task and blocks a `completed` close, so it is a lever on
  // other agents' work. Only the parties to that work may pull it (review finding H2): an uninvolved agent could
  // otherwise deny progress on any task in the sprint, up to max_escalations_per_sprint times.
  const taskArtifacts = listArtifacts(store, { sprintId }).filter((a) => a.task_id === t.task_id);
  const taskMessages = M.listMessages(store, { sprintId }).filter((m) => m.task_id === t.task_id);
  if (actor.address !== M.ATLAS && !involvementOf(t, taskArtifacts, taskMessages, actor.address).length)
    throw err("UNAUTHORIZED", `${actor.address} is not involved in task ${t.task_id} (owner ${t.owner}); only the task's owner, a requester or requested agent, an artifact author or reviewer, or an agent that has messaged on the task may escalate it. An escalation blocks the task for everyone, so it is not a lever for a bystander.`);
  const question = str(args.question, "question", policy.max_summary_chars);
  const recommended = str(args.recommended_action, "recommended_action", policy.max_summary_chars);
  if (typeof args.founder_approval_required !== "boolean") throw err("INVALID", "founder_approval_required must be true or false: say explicitly whether the founder must decide this");
  const positions = args.positions ?? [];
  if (!Array.isArray(positions) || !positions.length) throw err("INVALID", "positions must list at least one {agent, position} — an escalation without the parties' own positions is not reviewable");
  if (positions.length > policy.max_positions_per_escalation) throw err("LIMIT", `at most ${policy.max_positions_per_escalation} positions`);
  const thread = args.thread_id ? M.loadThread(store, args.thread_id) : null;
  if (args.thread_id && !thread) throw err("INVALID", `no thread ${args.thread_id}`);
  if (thread && thread.task_id !== t.task_id) throw err("INVALID", `thread ${thread.thread_id} belongs to task ${thread.task_id}, not ${t.task_id}`);
  const seen = new Set();
  const pos = positions.map((p) => {
    const agent = String(p?.agent ?? "");
    if (!M.ADDRESS_RE.test(agent)) throw err("INVALID", `each position needs an agent address (got ${agent || "nothing"})`);
    if (seen.has(agent)) throw err("INVALID", `two positions are attributed to ${agent}; one agent holds one position`);
    seen.add(agent);
    if (thread && !thread.participants.includes(agent)) throw err("INVALID", `${agent} is not a participant in thread ${thread.thread_id} (${thread.participants.join(", ")}); a position cannot be attributed to an agent that never spoke in it`);
    // Who attests to this position. Your own is self-attested; anyone else's must be corroborated by a message
    // that agent itself sent on this task, and the record names that message. Without this an escalation could
    // put words in two colleagues' mouths and `chosen_position` would then pick between them (review finding F3).
    let attested_by = agent === actor.address ? "self" : null, attested_ref = null;
    if (!attested_by) {
      const own = taskMessages.filter((m) => m.sender?.address === agent && (!thread || m.thread_id === thread.thread_id));
      if (!own.length) throw err("INVALID", `${agent} has sent no message on task ${t.task_id}${thread ? ` in thread ${thread.thread_id}` : ""}, so a position cannot be attributed to ${agent}: nobody may author another agent's side of a dispute. Ask ${agent} to state its position in a message, then escalate citing it.`);
      attested_by = "message"; attested_ref = own.at(-1).message_id;
    }
    return { agent, position: str(p.position, `position for ${agent}`, policy.max_summary_chars), evidence_refs: refs(p.evidence_refs, policy),
      evidence_present: (p.evidence_refs ?? []).length > 0, attested_by, attested_ref };
  });
  if (actor.address !== M.ATLAS && !seen.has(actor.address)) throw err("INVALID", `${actor.address} opened this escalation but holds no position in it; state your own position alongside the other party's`);
  // Required, because the escalation payload must carry what information is missing (§6). An empty array is an
  // explicit "nothing further is needed"; an absent field is silence, which used to project as the same thing
  // (review finding F7).
  if (!Array.isArray(args.missing_information)) throw err("INVALID", "missing_information must be an array: name what information is missing, or pass [] to state explicitly that nothing is missing");
  const missing = listOfStrings(args.missing_information, "missing_information", policy);
  const attempts = listOfStrings(args.attempts, "attempts", policy);
  if (!attempts.length) throw err("INVALID", "attempts must name what has already been tried; an escalation with no attempts is a first request, not a deadlock");
  let artifactId = null;
  if (args.artifact_id) {
    const a = loadArtifact(store, args.artifact_id);
    if (!a) throw err("INVALID", `no artifact ${args.artifact_id}`);
    if (a.task_id !== t.task_id) throw err("INVALID", `artifact ${a.artifact_id} belongs to task ${a.task_id}`);
    artifactId = a.artifact_id;
  }
  const evRefs = refs(args.evidence_refs, policy);
  const id = escalationIdFor(sprintId, correlation);
  const attr = attrOf(authz);
  const evidence = [...evidenceOf(authz), ...(thread ? [{ type: "thread", ref: thread.thread_id }] : []), ...(artifactId ? [{ type: "artifact", ref: artifactId }] : []), ...evRefs].slice(0, 40);
  const noEvidence = pos.filter((p) => !p.evidence_present).map((p) => p.agent);
  return store.tx(() => {
    const existing = loadEscalation(store, id);
    if (existing) {
      if (existing.opened_by !== actor.address) throw err("UNAUTHORIZED", `escalation ${id} already exists and was opened by ${existing.opened_by}`);
      return { escalation: existing, created: false };
    }
    const all = listEscalations(store, { sprintId });
    if (all.length >= policy.max_escalations_per_sprint) throw err("LIMIT", `sprint ${sprintId} already holds ${all.length} escalations; max_escalations_per_sprint is ${policy.max_escalations_per_sprint}`);
    const ev = trow(store, { action: ESCALATION_ACTION, corr: ESC_CORR(id), sprintId, taskId: t.task_id, attr, evidence,
      payload: { event: "escalation_opened", escalation_id: id, task_id: t.task_id, by: actor.address, question, positions: pos,
        missing_information: missing, attempts, recommended_action: recommended, founder_approval_required: args.founder_approval_required === true,
        thread_id: thread?.thread_id ?? null, artifact_id: artifactId, trigger: args.trigger ? String(args.trigger).slice(0, 300) : null,
        unsupported_positions: noEvidence, evidence_refs: evRefs, opened_at: now } });
    return { escalation: loadEscalation(store, id), created: true, event_id: ev.id, unsupported_positions: noEvidence,
      notice: `Escalation ${id} is open and persists until resolve_escalation records an explicit resolution. Nothing has chosen a winner.${noEvidence.length ? ` Positions without evidence references: ${noEvidence.join(", ")} — that gap is recorded, not hidden.` : ""}` };
  });
}
function listOfStrings(v, name, policy) {
  const a = v ?? [];
  if (!Array.isArray(a)) throw err("INVALID", `${name} must be an array of strings`);
  if (a.length > 20) throw err("LIMIT", `${name} may hold at most 20 entries`);
  return a.map((s, i) => str(s, `${name}[${i}]`, policy.max_summary_chars));
}

// resolve_escalation — Atlas only, and explicit: a resolution names what was decided, why, and whose position was chosen.
export function resolveEscalation(store, { args, authz, policy, dirs, now = nowIso() }) {
  const sprintId = sprintOf(store);
  const actor = actorOf(store, authz, dirs);
  atlasOnly(actor, "resolve_escalation");
  const x = loadEscalation(store, args.escalation_id);
  if (!x) throw err("INVALID", `no escalation ${args.escalation_id}`);
  if (x.sprint_id !== sprintId) throw err("INVALID", `escalation ${x.escalation_id} belongs to sprint ${x.sprint_id}`);
  if (!RESOLUTIONS.includes(args.resolution)) throw err("INVALID", `resolution must be one of ${RESOLUTIONS.join("|")}`);
  const rationale = str(args.rationale, "rationale", policy.max_summary_chars);
  let chosen = null;
  if (args.chosen_position) {
    chosen = String(args.chosen_position);
    if (!x.positions.some((p) => p.agent === chosen)) throw err("INVALID", `${chosen} holds no position in escalation ${x.escalation_id} (${x.positions.map((p) => p.agent).join(", ")})`);
  }
  // `rationale` is mandatory above, so the old "chosen position OR a rationale" guard could never fire and
  // "resolved" degenerated to any string (review finding F6). A dispute between two stated positions is resolved
  // by saying which one prevailed; the other resolutions do not decide, so they need no choice.
  if (args.resolution === "resolved" && !chosen && x.positions.length > 1) throw err("INVALID", `escalation ${x.escalation_id} records ${x.positions.length} positions (${x.positions.map((p) => p.agent).join(", ")}); a resolved escalation must name which one prevailed in chosen_position. If none did, record the resolution as deferred or withdrawn, or name the founder as the decider — a rationale alone does not decide between them.`);
  let decisionMessageId = null;
  if (args.decision_message_id) {
    if (!M.MESSAGE_RE.test(String(args.decision_message_id))) throw err("INVALID", "decision_message_id must be a msg-<16 hex> id");
    const m = M.loadMessage(store, args.decision_message_id);
    if (!m) throw err("INVALID", `no message ${args.decision_message_id}`);
    if (m.sprint_id !== sprintId) throw err("INVALID", `message ${m.message_id} belongs to sprint ${m.sprint_id}`);
    if (m.task_id !== x.task_id) throw err("INVALID", `message ${m.message_id} belongs to task ${m.task_id}, not ${x.task_id}`);
    const parties = [actor.address, x.opened_by, ...x.positions.map((pp) => pp.agent)];
    if (!parties.includes(m.sender?.address)) throw err("INVALID", `message ${m.message_id} was sent by ${m.sender?.address}, who is neither the decider nor a party to escalation ${x.escalation_id} (${parties.join(", ")})`);
    decisionMessageId = m.message_id;
  }
  // Withdrawing is retracting a dispute, which is the escalating agent's call. Atlas withdrawing someone else's
  // escalation would be choosing a winner silently (§6), so it must cite the message in which they withdrew it.
  if (args.resolution === "withdrawn" && x.opened_by !== actor.address) {
    const w = decisionMessageId ? M.loadMessage(store, decisionMessageId) : null;
    if (w?.sender?.address !== x.opened_by) throw err("INVALID", `escalation ${x.escalation_id} was opened by ${x.opened_by}; ${actor.address} may record it as withdrawn only by citing in decision_message_id the message in which ${x.opened_by} withdrew it. Otherwise resolve it with a decision, defer it, or send it to the founder.`);
  }
  const attr = attrOf(authz), evidence = [...evidenceOf(authz), ...(decisionMessageId ? [{ type: "message", ref: decisionMessageId }] : [])];
  return store.tx(() => {
    const fresh = loadEscalation(store, x.escalation_id);
    // AWAITING_FOUNDER may be resolved once more — that is the founder's decision arriving — but not by naming the
    // founder a second time, which would leave the dispute open forever.
    if (TERMINAL_ESCALATION_STATES.includes(fresh.state)) throw err("INVALID", `escalation ${x.escalation_id} is already ${fresh.state} (${fresh.resolution?.resolution}) by ${fresh.resolution?.decided_by}`);
    if (fresh.state === "AWAITING_FOUNDER" && args.resolution === "founder_decision_required") throw err("INVALID", `escalation ${x.escalation_id} is already awaiting the founder's decision (recorded ${fresh.resolution?.ts}); record what they decided, or resolve it another way`);
    const ev = trow(store, { action: ESCALATION_ACTION, corr: ESC_CORR(x.escalation_id), sprintId, taskId: x.task_id, attr, evidence, causation: fresh.escalation_event,
      payload: { event: "escalation_resolved", escalation_id: x.escalation_id, task_id: x.task_id, resolution: args.resolution, chosen_position: chosen,
        rationale, by: actor.address, decision_message_id: decisionMessageId, resolved_at: now } });
    return { escalation: loadEscalation(store, x.escalation_id), event_id: ev.id,
      notice: args.resolution === "founder_decision_required" ? "Recorded as requiring the founder's decision; the escalation stays AWAITING_FOUNDER, still blocks a completed close, and nothing was decided on their behalf."
        : args.resolution === "deferred" ? "Recorded as deferred. Deferring is not deciding: the escalation stays unsettled, still blocks a completed close and still stops wake-ups on this task until it is resolved, withdrawn or sent to the founder."
          : `Recorded as ${args.resolution} with its rationale and author; the dispute is settled and no longer blocks the task.` };
  });
}

// ---------- views ----------
export function taskView(store, t, { sprintId, messages, artifacts, escalations, viewer = M.ATLAS, msgPolicy = M.DEFAULT_POLICY, companyDir = null, policy = null }) {
  const mine = messages.filter((m) => m.task_id === t.task_id);
  const arts = artifacts.filter((a) => a.task_id === t.task_id);
  const escs = escalations.filter((x) => x.task_id === t.task_id);
  const requests = t.requests.map((r) => ({ ...r, ...requestState(store, r, { messages: mine }) }));
  const { verified, gaps, unchecked } = verifyTask(store, t, { artifacts: arts, escalations: escs, messages: mine, companyDir, policy });
  const artifactViews = arts.map((a) => {
    const latest = latestRevision(a), v = verifiedBy(a, latest.revision);
    return { artifact_id: a.artifact_id, path: a.path, registered_by: a.registered_by, versions: a.revisions.length,
      original: { revision: 0, author: a.revisions[0].author, sha256: a.revisions[0].hash_after, bytes: a.revisions[0].bytes_after, at: a.revisions[0].ts },
      latest: { revision: latest.revision, author: latest.author, sha256: latest.hash_after, bytes: latest.bytes_after, at: latest.ts,
        claimed_improvement: latest.claimed_improvement, responds_to: latest.responds_to, evidence_refs: latest.evidence_refs,
        bytes_changed: latest.bytes_before === null ? null : latest.bytes_after - latest.bytes_before, hash_before: latest.hash_before, hash_after: latest.hash_after },
      verified_by_review: v, improvement: { claimed: latest.claimed_improvement, verified_by_review: v ? v.reviewer : null,
        server_verified_change: latest.original ? "none recorded (this is the original)" : `bytes ${latest.bytes_before} → ${latest.bytes_after}, sha256 ${String(latest.hash_before).slice(0, 12)}… → ${latest.hash_after.slice(0, 12)}…` },
      revisions: a.revisions.map((r) => ({ revision: r.revision, author: r.author, at: r.ts, claimed_improvement: r.claimed_improvement, sha256: r.hash_after, bytes: r.bytes_after, responds_to: r.responds_to, event_id: r.event_id })),
      on_disk: diskStateOf(companyDir, a, policy),
      reviews: a.reviews.map((r) => ({ revision: r.revision, reviewer: r.reviewer, verdict: r.verdict, findings: r.findings, at: r.ts, event_id: r.event_id, decision_message_id: r.decision_message_id })) };
  });
  // Suggestion vs accepted decision: a recommendation, a revision summary or a non-accepting verdict is a suggestion.
  // Only an acceptance by a non-author, a resolved escalation and the task close are decisions.
  const suggestions = [
    ...mine.filter((m) => ["RECOMMENDATION", "REVISION_REQUEST", "DISAGREEMENT"].includes(m.type)).map((m) => ({ kind: "message", type: m.type, message_id: m.message_id, by: m.sender?.address, to: m.recipient?.address, state: m.state, at: m.created_at })),
    ...artifactViews.flatMap((a) => a.revisions.filter((r) => r.revision > 0).map((r) => ({ kind: "revision_claim", artifact_id: a.artifact_id, revision: r.revision, by: r.author, claim: r.claimed_improvement, at: r.at }))),
    ...artifactViews.flatMap((a) => a.reviews.filter((r) => r.verdict !== "accepted").map((r) => ({ kind: "review", artifact_id: a.artifact_id, revision: r.revision, by: r.reviewer, verdict: r.verdict, at: r.at }))),
  ];
  const decisions = [
    ...artifactViews.filter((a) => a.verified_by_review).map((a) => ({ kind: "revision_accepted", artifact_id: a.artifact_id, path: a.path, revision: a.latest.revision, author: a.latest.author, accepted_by: a.verified_by_review.reviewer, at: a.verified_by_review.at, event_id: a.verified_by_review.event_id })),
    ...escs.filter((x) => x.state === "RESOLVED").map((x) => ({ kind: "escalation_resolved", escalation_id: x.escalation_id, resolution: x.resolution.resolution, chosen_position: x.resolution.chosen_position, decided_by: x.resolution.decided_by, at: x.resolution.ts, event_id: x.resolution.event_id })),
    ...(t.closed ? [{ kind: "task_closed", outcome: t.closed.outcome, verification: t.closed.verification, decided_by: t.closed.by, at: t.closed.ts, event_id: t.closed.event_id }] : []),
  ];
  const blockers = [
    ...requests.filter((r) => r.state === "blocked").map((r) => ({ kind: "dependency", message_id: r.message_id, to: r.to, reason: r.reason })),
    ...escs.filter(isUnsettled).map((x) => ({ kind: "escalation", escalation_id: x.escalation_id, question: x.question, founder_approval_required: x.founder_approval_required })),
  ];
  return { task_id: t.task_id, sprint_id: t.sprint_id, objective: t.objective, state: t.state, owner: t.owner, opened_by: t.opened_by,
    created_at: t.created_at, owner_history: t.owner_history, contributors: contributorsOf(t, arts, escs),
    requests, artifacts: artifactViews, escalations: escs.map((x) => escalationView(x)), suggestions, decisions, blockers,
    outcome_claims: t.outcome_claims.map((c) => ({ ...c, verified: null, note: "owner claim; not a verified outcome" })),
    verification: { verified, gaps, unchecked, can_complete: gaps.length === 0 }, closed: t.closed,
    messages: mine.map((m) => ({ message_id: m.message_id, type: m.type, by: m.sender?.address, to: m.recipient?.address, state: m.state, thread_id: m.thread_id, parent_message_id: m.parent_message_id, at: m.created_at })),
    ...(t.anomalies?.length ? { anomalies: t.anomalies } : {}) };
}
export function escalationView(x) {
  return { escalation_id: x.escalation_id, task_id: x.task_id, state: x.state, opened_by: x.opened_by, created_at: x.created_at,
    disputed_question: x.question, positions: x.positions, missing_information: x.missing_information, attempts_already_made: x.attempts,
    recommended_next_action: x.recommended_action, founder_approval_required: x.founder_approval_required,
    thread_id: x.thread_id, artifact_id: x.artifact_id, trigger: x.trigger, evidence_refs: x.evidence_refs, resolution: x.resolution };
}

// What a specialist instance is, honestly — including that a re-recruited instance is NOT the original runtime.
export function specialistView(store, { sprintId }) {
  const insts = R.listInstances(store, { sprintId });
  const byKey = new Map();
  for (const i of insts) {
    const key = `${i.task_id}|${i.role_id}`;
    const prior = byKey.get(key) ?? [];
    byKey.set(key, [...prior, i]);
  }
  const out = [];
  for (const [, group] of byKey) {
    group.sort((a, b) => String(a.requested_at ?? "").localeCompare(String(b.requested_at ?? "")) || (a.last_seq ?? 0) - (b.last_seq ?? 0));
    group.forEach((i, idx) => {
      const replaces = idx > 0 ? group[idx - 1].instance_id : null;
      out.push({ instance_id: i.instance_id, role_id: i.role_id, task_id: i.task_id, state: i.state, capabilities: i.required_capabilities ?? null, requested_by: i.requesting_agent ?? null,
        reachable: M.REACHABLE_STATES.includes(i.state), replacement: idx > 0, replaces, same_runtime: idx > 0 ? false : null,
        note: idx > 0
          ? `This is a re-recruited instance for the same task and role. It is a NEW runtime: it does not carry ${replaces}'s session, context or history, and nothing it says may be attributed to ${replaces}.`
          : M.REACHABLE_STATES.includes(i.state) ? null : `${i.state}: this instance will not run again. Its history is preserved; nothing is rerouted to another instance. Re-recruitment through request_specialist → review_recruitment → activate_specialist creates a different runtime.` });
    });
  }
  return out;
}

// inspect — what Atlas (or an agent, for its own tasks) needs to decide the next ordinary step. Derived, never claimed.
export function inspect(store, { authz, policy, msgPolicy = M.DEFAULT_POLICY, companyDir = null, dirs, args = {}, now = nowIso() } = {}) {
  const sprintId = sprintOf(store);
  const actor = M.resolveActor(store, authz, { dirs });
  const all = listTasks(store, { sprintId });
  const messages = M.listMessages(store, { sprintId });
  const artifacts = listArtifacts(store, { sprintId });
  const escalations = listEscalations(store, { sprintId });
  const isAtlas = actor.address === M.ATLAS;
  let tasks = all;
  if (args.task_id) tasks = tasks.filter((t) => t.task_id === args.task_id);
  else if (!args.include_closed) tasks = tasks.filter((t) => t.state === "OPEN");
  const views = tasks.map((t) => taskView(store, t, { sprintId, messages, artifacts, escalations, viewer: actor.address, msgPolicy, companyDir, policy }))
    .filter((v) => isAtlas || v.owner === actor.address || v.contributors.some((c) => c.address === actor.address));
  const next = [];
  for (const v of views) {
    for (const r of v.requests) {
      if (r.state === "pending") next.push({ need: "recipient_response", task_id: v.task_id, message_id: r.message_id, recipient: r.to, deliverable: r.deliverable,
        hint: isAtlas ? "transport_inspect then transport_claim wakes the recipient; never answer on its behalf" : "wait for the recipient's own reply" });
      if (r.state === "blocked") next.push({ need: "escalation", task_id: v.task_id, message_id: r.message_id, recipient: r.to, reason: r.reason, hint: "escalate with the dispute, the positions and what has already been tried" });
    }
    for (const a of v.artifacts) if (a.on_disk?.checked && !a.on_disk.matches_record) next.push({ need: "artifact_drift", task_id: v.task_id, artifact_id: a.artifact_id, path: a.path, revision: a.latest.revision, reason: a.on_disk.reason,
      hint: `either the author records the change with record_revision and an agent other than the author accepts it, or the change is reverted. Until then do not report revision ${a.latest.revision} as the deliverable that is on disk.` });
    for (const a of v.artifacts) if (!a.verified_by_review) next.push({ need: "revision_review", task_id: v.task_id, artifact_id: a.artifact_id, path: a.path, revision: a.latest.revision, author: a.latest.author,
      hint: `ask an agent other than ${a.latest.author} for a review (send_message type REVISION_REQUEST, then request_contribution kind=review); the reviewer records review_revision` });
    for (const x of v.escalations) if (UNSETTLED_ESCALATION_STATES.includes(x.state)) next.push({ need: x.state === "AWAITING_FOUNDER" || x.founder_approval_required ? "founder_decision" : "atlas_resolution", task_id: v.task_id, escalation_id: x.escalation_id, question: x.disputed_question, state: x.state, hint: x.state === "AWAITING_FOUNDER" ? "the founder was named as the decider; once they decide, resolve_escalation records the decision and closes it" : "resolve_escalation records an explicit, attributed resolution" });
    if (v.state === "OPEN" && v.verification.can_complete) next.push({ need: "close_task", task_id: v.task_id, hint: "every request is satisfied and every latest revision is accepted by a non-author; close_task will record it as completed/verified" });
    if (v.state === "OPEN" && !v.verification.can_complete && v.outcome_claims.length) next.push({ need: "verification_gap", task_id: v.task_id, gaps: v.verification.gaps.length, hint: "the owner has claimed an outcome the store cannot verify; closing now records completed_unverified with the gaps" });
  }
  return { sprint_id: sprintId, viewer: actor.address, viewer_kind: actor.kind, as_of: now, visibility: isAtlas ? "all tasks in this sprint" : "tasks you own or contribute to",
    tasks: views, tasks_total: all.length, tasks_visible: views.length,
    escalations_open: escalations.filter((x) => isUnsettled(x) && (isAtlas || views.some((v) => v.task_id === x.task_id))).map(escalationView),
    specialists: isAtlas ? specialistView(store, { sprintId }) : [],
    next,
    coordination_notice: "Genisis has no background daemon and no independent scheduler. Nothing here runs on its own: every wake-up is an Agent or SendMessage call made by the active Atlas session through transport_claim. When that session ends, coordination stops until a new session resumes it.",
    limits: { max_requests_per_task: policy.max_requests_per_task, max_revisions_per_artifact: policy.max_revisions_per_artifact, max_escalations_per_sprint: policy.max_escalations_per_sprint, max_tasks_per_sprint: policy.max_tasks_per_sprint } };
}
