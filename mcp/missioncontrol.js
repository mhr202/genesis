// Phase 4.8 — Mission Control read models (ADR-010).
//
// This module answers the six questions the founder's interface asks, and nothing else. It is a VIEWER:
// every function here is pure over a read-only store handle plus the registry files, and nothing in this
// file appends, updates or deletes a row. There is no `authorize()` call and no actor resolution, because
// the dashboard holds no hook-written gate record and must never mint one — the browser boundary is the
// bearer token in dashboard/server.js, not this module.
//
// Three rules shaped every function below.
//
//  1. ONE SCAN. The store indexes kind/sprint/correlation but not `action` and not payload fields, so each
//     of messaging/transport/collaboration/recruitment's own `list*` helpers is a separate filtered scan of
//     the sprint (the documented ADR-007 limit). Six views calling four listings each would scan twenty
//     times per page load. `scan()` walks the lifecycle rows once, groups them by correlation id, and hands
//     each group to the fold that owns it. The folds themselves are reused verbatim — this module adds no
//     second interpretation of any event.
//  2. NOTHING IS INFERRED. An entry exists here only where a store row exists. Where a fact was never
//     recorded the field is null and the caller renders "Not measured" or "No evidence recorded"; where a
//     check was not performed the state is `not_checked`, which must never render like a pass.
//  3. RECORDED AND DERIVED STAY SEPARATE. `deliveryLabel` and `acceptanceState` return the underlying
//     recorded fields alongside the derived label, so a reviewer can always see what the label was computed
//     from. A transport receipt is not a delivery and this module never lets one become the other.
import * as M from "./messaging.js";
import * as T from "./transport.js";
import * as C from "./collaboration.js";
import * as R from "./recruitment.js";
import * as REG from "./registry.js";
import { nowIso } from "./common.js";
import fs from "node:fs";

// Phase 4.9 finding B-H5: no longer the default. The scan pages through the log (store.eachEvent) and folds
// all of it; this stays exported as the value of an EXPLICIT cap a caller may still ask for, because a bounded
// scan is a legitimate thing to want and because removing it would be an unreviewed API change.
export const SCAN_LIMIT = 1_000_000;

// ---------- one scan ----------
// Groups every lifecycle row by correlation id and keeps the handful of rows that belong to no entity
// (runtime start/stop hook rows, role launches, access audits) in their own buckets.
export function scan(store, { limit = null } = {}) {
  const groups = new Map();
  const all = [];       // every row the pass saw, in seq order: the timeline and the evidence lookup read this
  const runtime = [];   // SubagentStart / SubagentStop rows: evidence of an actual Claude Code invocation
  const launches = [];  // plain role launches (`role_launch`), never gated
  const access = [];    // message_access audit rows
  let lastSeq = 0;
  // B-H5: paged by default. A capped scan is still available, and it is now the caller that asked for it:
  // the founder-facing read model must not stop seeing history at a number nobody chose.
  for (const e of (limit === null ? store.eachEvent({ kind: "lifecycle" }) : store.events({ kind: "lifecycle", limit }))) {
    lastSeq = Math.max(lastSeq, e.seq);
    all.push(e);
    const ev = e.payload?.event;
    if (ev === "SubagentStart" || ev === "SubagentStop") runtime.push(e);
    if (e.action === T.LAUNCH_ACTION) { launches.push(e); continue; }
    if (e.action === M.ACCESS_ACTION) { access.push(e); continue; }
    const corr = e.correlation_id;
    if (!corr) continue;
    if (!groups.has(corr)) groups.set(corr, []);
    groups.get(corr).push(e);
  }
  return { groups, all, runtime, launches, access, last_seq: lastSeq };
}

const foldPrefix = (groups, prefix, fold, sprintId) => {
  const out = [];
  for (const [corr, evs] of groups) {
    if (!corr.startsWith(prefix)) continue;
    const v = fold(evs);
    if (v && (!sprintId || v.sprint_id === sprintId)) out.push(v);
  }
  return out.sort((a, b) => (a.first_seq ?? a.last_seq ?? 0) - (b.first_seq ?? b.last_seq ?? 0));
};

// Phase 4.9 finding S-VIS-1. `scan` above reads kind:"lifecycle" rows only, so the outcome of the tool call an
// approval was spent on was not in this module's data at all. This is the one place that reads kind:"action"
// rows, and it reads five columns of them through store.actionOutcomes().
//
// Three things it refuses to do. It does not fold or interpret the rows — the outcome is the store's own
// `lifecycle` value and the reason is the store's own `payload.error`, carried verbatim. It does not key by
// correlation alone: a read-only tool called repeatedly with identical arguments shares one `arg:` correlation
// (the Scenario A/B store has four such correlations holding 18 to 38 action rows each), so the list is kept in
// sequence order and the caller joins by "the first outcome recorded AFTER the approval row". And it does not
// pretend to have looked when it could not: a store without the method — a hand-built stub, or a recording made
// before this existed — yields `available: false` with a reason, not an empty index that would read as "every
// approval has an unrecorded outcome". Same rule as B-L1's anchor.
function actionOutcomeIndex(store, sprintId, limit) {
  if (typeof store.actionOutcomes !== "function") {
    return { by_correlation: {}, rows: 0, available: false,
      reason: "this store does not implement actionOutcomes(), so no tool-call outcome was read" };
  }
  const by_correlation = {};
  const rows = store.actionOutcomes({ sprintId, limit });
  for (const r of rows) {
    if (!r.correlation_id) continue;
    (by_correlation[r.correlation_id] ??= []).push({ seq: r.seq, action: r.action, lifecycle: r.lifecycle, error: r.error ?? null });
  }
  return { by_correlation, rows: rows.length, available: true, reason: null };
}

// `snapshot` is the single argument every view builder below takes. It is plain data: arrays and primitives,
// safe to cache and safe to serialise. The caller decides the sprint; `sprintId: null` spans every sprint.
export function snapshot(store, { sprintId = null, now = nowIso(), limit = null } = {}) {
  const s = scan(store, { limit });
  const messages = foldPrefix(s.groups, "msg:", M.foldMessage, sprintId);
  const threads = foldPrefix(s.groups, "thr:", M.foldThread, sprintId);
  const deliveries = foldPrefix(s.groups, "dlv:", T.foldDelivery, sprintId);
  const tasks = foldPrefix(s.groups, "tsk:", C.foldTask, sprintId);
  const artifacts = foldPrefix(s.groups, "art:", C.foldArtifact, sprintId);
  const escalations = foldPrefix(s.groups, "esc:", C.foldEscalation, sprintId);
  const instances = foldPrefix(s.groups, "inst:", R.foldInstance, sprintId);
  // Reviewer B, finding 6: `last_seq` is the highest seq among kind:"lifecycle" rows — the resume cursor for a
  // stream of those rows — and NOT the store's head, which also counts action/gate/ledger/system rows. It was
  // rendered as "Last recorded row". The alias names it so a caller cannot read it as a store fact; overview()
  // reports the store head separately from the projection.
  return { sprint_id: sprintId, as_of: now, last_seq: s.last_seq, lifecycle_last_seq: s.last_seq,
    messages, threads, deliveries, tasks, artifacts, escalations, instances,
    rows: sprintId ? s.all.filter((e) => e.sprint_id === sprintId) : s.all,
    runtime: s.runtime.filter((e) => !sprintId || e.sprint_id === sprintId),
    launches: s.launches.filter((e) => !sprintId || e.sprint_id === sprintId),
    // Reviewer B, finding 14: this was a store-wide count sitting among sprint-scoped fields, consumed by no
    // view. Sprint-filtered like everything else beside it, so it cannot be rendered wrongly later.
    access_rows: s.access.filter((e) => !sprintId || e.sprint_id === sprintId).length,
    access_rows_store_wide: s.access.length,
    // S-VIS-1: the outcomes of the tool calls these lifecycle rows were written beside. Kept as a plain object
    // so the snapshot stays serialisable, as documented above.
    action_outcomes: actionOutcomeIndex(store, sprintId, limit) };
}

export const messageOf = (snap, id) => snap.messages.find((m) => m.message_id === id) ?? null;
export const deliveryOf = (snap, id) => snap.deliveries.find((d) => d.message_id === id) ?? null;
export const taskOf = (snap, id) => snap.tasks.find((t) => t.task_id === id) ?? null;
export const artifactOf = (snap, id) => snap.artifacts.find((a) => a.artifact_id === id) ?? null;

// ---------- derived label 1: delivery ----------
// The nine presentation states the founder needs, derived from TWO independent state machines and never from
// one. `message_state` is foldMessage's (QUEUED/DELIVERED/ACKNOWLEDGED/FAILED/EXPIRED, transitions enforced);
// `transport_state` is foldDelivery's (pending/claimed/requested/started/accepted/retrieved/acknowledged/
// failed/expired/abandoned). DELIVERED is written ONLY by the recipient's own authenticated read_message, so
// no transport receipt can produce it here.
//
// The runtime milestone is derived from WHICH TIMESTAMPS EXIST, not from `claim.state`. A launch and a resume
// emit transport_launch_requested / transport_runtime_started / transport_accepted in different orders and
// foldDelivery lets the last writer win, so reading the claim state as a ladder would mislabel every resumed
// conversation in the Phase 4.5 record.
export const DELIVERY_LABELS = Object.freeze(["QUEUED", "TRANSPORT REQUESTED", "RUNTIME STARTED", "RUNTIME ACCEPTED",
  "DELIVERED", "ACKNOWLEDGED", "FAILED", "EXPIRED", "ESCALATED"]);

export function deliveryLabel(m, d = null) {
  const claims = d?.claims ?? [];
  const at = (field) => claims.map((c) => c[field]).filter(Boolean).sort().at(-1) ?? null;
  const requested_at = at("requested_at"), started_at = at("started_at"), accepted_at = at("accepted_at");
  const wake_up_call_made = Boolean(requested_at);
  const base = {
    message_state: m.state,
    transport_state: d?.state ?? "none",           // "none": no transport row exists for this message at all
    escalated: Boolean(d && (d.abandoned || d.escalations.length)),
    wake_up_call_made,                              // the hook admitted Atlas's Agent/SendMessage call
    claims: claims.length,
    claim_ordinal: d?.attempts ?? 0,                // claim ORDINAL, not a delivery count
    delivery_attempts: d?.delivery_attempts ?? 0,   // the budget actually spent
    unexecuted_claims: d?.unexecuted_claims ?? 0,   // claims that died without any launch
    batched_under: (d?.batched_under ?? []).map((b) => b.primary_message_id),
    requested_at, started_at, accepted_at,
    delivered_at: m.delivered_at, acknowledged_at: m.acknowledged_at,
    receipts: (m.receipts ?? []).length,
  };
  const terminalTransport = ["failed", "expired", "abandoned"].includes(base.transport_state);
  const openMessage = M.OPEN_STATES.includes(m.state);
  const label =
    m.state === "ACKNOWLEDGED" ? "ACKNOWLEDGED"
      : m.state === "DELIVERED" ? "DELIVERED"
        : base.escalated ? "ESCALATED"
          : m.state === "FAILED" ? "FAILED"
            : m.state === "EXPIRED" ? "EXPIRED"
              : accepted_at && (!started_at || accepted_at >= started_at) ? "RUNTIME ACCEPTED"
                : started_at ? "RUNTIME STARTED"
                  : claims.length ? "TRANSPORT REQUESTED"
                    : "QUEUED";
  // A message nobody ever retrieved whose transport has run out is stuck, not merely queued. The founder's
  // attention centre keys on this; Phase 4.5 demo B run 2 is the real example (msg-3feebb87f235a54b).
  const stalled = openMessage && m.state === "QUEUED" && terminalTransport;
  return { ...base, label, stalled,
    note: label === "TRANSPORT REQUESTED" && !wake_up_call_made
      ? "a wake-up was claimed but the Agent/SendMessage call was never made; no delivery attempt was spent"
      : ["RUNTIME STARTED", "RUNTIME ACCEPTED"].includes(label)
        ? "the runtime accepted the wake-up; this is a transport receipt, NOT a delivery. DELIVERED is written only when the recipient itself reads the message."
        : stalled ? `transport ${base.transport_state} and the recipient never retrieved this message` : null };
}

// ---------- derived label 2: artifact acceptance ----------
// "Accepted at revision X" and "current revision Y" are different facts and are returned as different fields.
// Two independent ways an acceptance stops describing the deliverable:
//   superseded — a later revision was recorded and nobody has accepted it;
//   stale      — the file on disk no longer matches the accepted revision's bytes (C.diskStateOf).
// Neither invents a new approval concept: the acceptance rule is still C.verifiedBy (a non-author's `accepted`
// verdict) and the drift rule is still diskStateOf / verifyTask's `artifact_drift` gap.
export const ACCEPTANCE_STATES = Object.freeze(["accepted", "stale", "superseded", "unreviewed", "not_checked"]);

// ---------- S-OBJ-1: a recorded objection against the revision that was accepted ----------
// A third way an acceptance stops describing what a reader thinks it describes, found in the Scenario A/B store:
// `review_revision` accepted `opportunity.md` rev 3 at seq 1408, and at seq 1671 the critic sent a typed
// DISAGREEMENT whose first clause is "on opportunity.md rev 3", citing five pieces of evidence — which was then
// never delivered (the wake-up budget stopped the retry and escalated it, correctly). Both records are durable
// and honest; they simply never met. The artifact view said `accepted`, full stop.
//
// Nothing here revokes the acceptance. `review_revision` verdicts are per-revision and terminal for that
// revision — mcp/collaboration.js offers no revoke, un-accept or reopen path and gains none — so rev 3 stays
// accepted, which is correct. What changes is that the view stops being silent about a recorded challenge to
// itself. This is the same remedy as the drift rule next door: state the distinction, do not erase it.
//
// How an objection is matched to an artifact, most reliable first:
//   disputes_field — the sender named artifact_id and revision (messaging.js OBJECTION_TYPES). Exact.
//   evidence_ref_artifact_id — an evidence_ref whose ref IS the artifact id. Exact, but states no revision.
//   evidence_ref_path — an evidence_ref whose ref is a path equal to, or ending in, the artifact's recorded
//     path. This is how the one real objection is detectable at all (its `file` ref is an absolute path), and
//     it is the weakest of the three: a suffix match can name a different file whose trailing path is the same.
//     It is reported with exact:false rather than quietly counted as equal to the other two.
// An objection that names its target ONLY in prose is NOT detected. That limitation is the price of not parsing
// bodies, and it is reported in `reason` rather than left for a reader to discover.
export const OBJECTION_MATCHES = Object.freeze(["disputes_field", "evidence_ref_artifact_id", "evidence_ref_path"]);

const matchArtifact = (m, a) => {
  if (m.disputes?.artifact_id === a.artifact_id) return { matched_by: "disputes_field", exact: true, revision: m.disputes.revision, revision_stated: true };
  for (const r of m.evidence_refs ?? []) {
    const ref = String(r?.ref ?? "");
    if (ref === a.artifact_id) return { matched_by: "evidence_ref_artifact_id", exact: true, revision: null, revision_stated: false };
  }
  for (const r of m.evidence_refs ?? []) {
    const ref = String(r?.ref ?? "");
    if (a.path && (ref === a.path || ref.endsWith(`/${a.path}`))) return { matched_by: "evidence_ref_path", exact: false, revision: null, revision_stated: false };
  }
  return null;
};

// Every objection in `messages` that names this artifact, with its delivery state and whether anyone answered
// it. `answered` means A REPLY EXISTS IN THE STORE — any type, because a counter-DISAGREEMENT is as much a
// reply as a RESPONSE is — and it is not a resolution: nothing here reads a reply to decide who was right.
export function objectionsFor(a, messages) {
  const out = [];
  for (const m of messages ?? []) {
    if (!M.OBJECTION_TYPES.includes(m.type)) continue;
    const hit = matchArtifact(m, a);
    if (!hit) continue;
    const answers = (messages ?? []).filter((x) => x.parent_message_id === m.message_id);
    out.push({ message_id: m.message_id, type: m.type, by: m.sender?.address ?? null, to: m.recipient?.address ?? null,
      at: m.created_at ?? null, delivery_state: m.state ?? null, delivered_at: m.delivered_at ?? null,
      evidence_ref_count: (m.evidence_refs ?? []).length, thread_id: m.thread_id ?? null,
      answered: answers.length > 0, answered_by: answers.map((x) => ({ message_id: x.message_id, type: x.type, by: x.sender?.address ?? null })), ...hit });
  }
  return out.sort((x, y) => String(x.at).localeCompare(String(y.at)));
}

export function acceptanceState(a, disk, { messages = null } = {}) {
  const latest = C.latestRevision(a);
  let accepted = null;
  for (const r of a.revisions) { const v = C.verifiedBy(a, r.revision); if (v) accepted = { revision: r.revision, ...v }; }
  const current = latest ? latest.revision : null;
  const drifted = Boolean(disk?.checked && !disk.matches_record);
  const state = !accepted ? "unreviewed"
    : accepted.revision < current ? "superseded"
      : drifted ? "stale"
        : disk?.checked ? "accepted" : "not_checked";
  // Reviewer B, finding 10: `superseded` is tested before `drifted`, so an artifact that was BOTH superseded and
  // changed on disk lost the change-after-approval wording from its label, which is the one phrase §3E requires
  // to be impossible to miss. The state vocabulary is unchanged (a compound state would be a sixth state and a
  // new acceptance semantic), but the label now carries both facts when both are recorded.
  const baseLabel = { accepted: "ACCEPTED", stale: "ACCEPTANCE STALE — ARTIFACT CHANGED AFTER APPROVAL",
    superseded: drifted ? "ACCEPTED AT AN EARLIER REVISION — AND THE FILE CHANGED AFTER APPROVAL" : "ACCEPTED AT AN EARLIER REVISION",
    unreviewed: "NOT REVIEWED BY A NON-AUTHOR", not_checked: "ACCEPTED — FILE NOT CHECKED" }[state];
  // S-OBJ-1. `messages === null` means the mailbox was NOT read, which is not the same answer as "no objection
  // was found" and must not read like it — the same tri-state the drift check next door uses for an unread
  // file. The state vocabulary is deliberately unchanged: a compound state would be a sixth acceptance
  // semantic, where the facts here are two independent facts about one acceptance (the precedent is
  // superseded + drifted above, reviewer B finding 10).
  const disputes = messages === null
    ? { checked: false, against_accepted_revision: [], count: 0,
        reason: "this view did not read the mailbox, so a recorded objection against the accepted revision would not appear here; open the artifact to have it checked" }
    : (() => {
      const all = objectionsFor(a, messages);
      // Which of them bear on the revision that was accepted. An objection that stated a revision is matched on
      // it. One that did not is reported by TIME ordering — recorded at or after the acceptance — which is a
      // recorded fact about two timestamps and is labelled as such, never as a statement about what the sender
      // meant. An objection recorded BEFORE the acceptance is kept out: the accepting reviewer could have read it.
      const bearing = accepted
        ? all.filter((o) => (o.revision_stated ? o.revision === accepted.revision
          : accepted.at && o.at && String(o.at) >= String(accepted.at)))
        : [];
      const open = bearing.filter((o) => !o.answered);
      const byTime = bearing.filter((o) => !o.revision_stated);
      const inexact = bearing.filter((o) => !o.exact);
      return { checked: true, count: all.length, against_accepted_revision: bearing, unanswered: open.length,
        all_objections: all,
        matched_by_time_not_revision: byTime.length, matched_inexactly: inexact.length,
        // When nothing bears on the acceptance, say WHICH exclusion applied rather than one sentence that could
        // mean either: naming a different revision and having been recorded before the acceptance are different
        // facts, and a reader deciding whether to go and read the mailbox needs the one that is true.
        reason: !bearing.length
          ? (!all.length ? "no recorded objection names this artifact"
            : !accepted ? `${all.length} objection(s) name this artifact; there is no non-author acceptance for them to bear on`
              : `${all.length} objection(s) name this artifact but none bears on accepted revision ${accepted.revision}: `
                + `${all.filter((o) => o.revision_stated && o.revision !== accepted.revision).length} named a different revision, `
                + `${all.filter((o) => !o.revision_stated).length} stated no revision and was recorded before the acceptance`)
          : `${bearing.length} recorded objection(s) bear on accepted revision ${accepted.revision}`
            + (open.length ? `, ${open.length} of which nobody has answered` : ", all of which have replies")
            + (byTime.length ? `. ${byTime.length} did not state a revision and is matched by having been recorded after the acceptance` : "")
            + (inexact.length ? `. ${inexact.length} is matched by a path suffix in its evidence_refs, which could name a different file with the same trailing path` : ""),
        not_detected: "an objection that names this artifact only in its prose body is not detected: bodies are not parsed" };
    })();
  const disputed = disputes.checked && disputes.against_accepted_revision.length > 0;
  const label = disputed
    ? `${baseLabel} — DISPUTED BY ${disputes.against_accepted_revision.length} RECORDED OBJECTION(S)`
    : baseLabel;
  const reason = state === "stale" ? disk.reason
    : state === "superseded" ? `revision ${accepted.revision} was accepted by ${accepted.reviewer}; revision ${current} by ${latest.author} has not been accepted by a non-author`
      + (drifted ? `. The file on disk does not match revision ${current} either: ${disk.reason}` : "")
      : state === "unreviewed" ? (C.reviewsFor(a, current).length
        ? `revision ${current} has reviews but none is an acceptance by an agent other than its author ${latest.author}`
        : `revision ${current} by ${latest.author} has not been reviewed by another agent`)
        : state === "not_checked" ? (disk?.reason ?? "the file on disk was not read") : null;
  const disputeNote = disputed
    ? `${disputes.reason}. The acceptance is NOT revoked — review_revision verdicts are per-revision and terminal — but it is not the whole record of what agents said about this revision.`
    : null;
  return { state, label, reason: reason === null ? disputeNote : (disputeNote ? `${reason}. ${disputeNote}` : reason),
    disputed, disputes,
    accepted_revision: accepted?.revision ?? null, accepted_by: accepted?.reviewer ?? null,
    accepted_at: accepted?.at ?? null, accepted_event: accepted?.event_id ?? null, accepted_findings: accepted?.findings ?? null,
    current_revision: current, current_author: latest?.author ?? null, current_recorded_at: latest?.ts ?? null,
    superseded: Boolean(accepted && accepted.revision < current), drifted, on_disk: disk ?? null,
    // Which revision the bytes were compared against. C.diskStateOf compares the file to the LATEST recorded
    // revision's hash, not to the accepted one, so "file matches the recorded revision: no" must not be read as
    // "the file differs from what was approved" when those are different revisions (reviewer B, finding 10).
    disk_compared_against_revision: disk?.checked ? current : null,
    disk_compared_against_accepted: disk?.checked ? accepted?.revision === current : null };
}

// ---------- view B: role vs instance vs runtime execution ----------
// Three different things, three different sources, never merged into one row:
//   role      — an approved definition on disk. A capability, not a process.
//   instance  — a recruited specialist with a lifecycle state, a requester and honest re-recruitment history.
//   execution — a specific Claude Code invocation, evidenced by a runtime agent id on a hook-attributed row.
// Genisis has no daemon, so between wake-ups NO agent is running. There is deliberately no "online" state.
export function directory(snap, { registry = null } = {}) {
  const roles = (registry ? REG.listRoles(registry) : []).map((r) => ({
    role_id: r.id, name: r.name ?? null, specialist: Boolean(r.specialist), status: r.status ?? null,
    capabilities: r.capabilities ?? [], tools: r.tools ?? [], description: r.description ?? null,
    kind: "role", note: "an approved definition; this is a capability, not a running agent" }));

  const execs = new Map();
  for (const e of snap.runtime) {
    if (!e.agent_id) continue;
    const ev = e.payload?.event;
    const x = execs.get(e.agent_id) ?? { runtime_agent_id: e.agent_id, agent_type: e.agent_type ?? null,
      session_id: e.payload?.session_id ?? null, starts: 0, stops: 0, first_started_at: null, last_started_at: null, last_stopped_at: null, first_seq: e.seq, last_seq: e.seq };
    if (ev === "SubagentStart") { x.starts += 1; x.first_started_at ??= e.ts; x.last_started_at = e.ts; }
    else { x.stops += 1; x.last_stopped_at = e.ts; }
    x.agent_type ??= e.agent_type ?? null;
    x.last_seq = Math.max(x.last_seq, e.seq);
    execs.set(e.agent_id, x);
  }
  const executions = [...execs.values()].map((x) => ({ ...x, kind: "execution",
    status: x.starts > x.stops ? "started_not_stopped" : "completed",
    note: x.starts > x.stops
      ? "a SubagentStart with no matching SubagentStop. This is an unfinished invocation record, not proof that a process is running now."
      : "this invocation has ended" })).sort((p, q) => q.last_seq - p.last_seq);

  // Message and collaboration rows carry the runtime agent id that authored them, which is the only evidence
  // that a mailbox address was ever actually spoken for by a runtime.
  const spokenFor = new Map();
  for (const m of snap.messages) {
    for (const h of m.state_history ?? []) {
      if (!h.agent_id && !h.runtime_agent_id) continue;
      const addr = h.by ?? null; if (!addr) continue;
      const list = spokenFor.get(addr) ?? new Set();
      list.add(h.runtime_agent_id ?? h.agent_id); spokenFor.set(addr, list);
    }
  }

  const instances = snap.instances.map((i) => ({
    kind: "instance", instance_id: i.instance_id, role_id: i.role_id, task_id: i.task_id, state: i.state,
    capabilities: i.required_capabilities ?? null, requested_by: i.requesting_agent ?? null,
    requested_at: i.requested_at ?? null, runtime_agent_id: i.runtime_agent_id ?? null,
    reachable: M.REACHABLE_STATES.includes(i.state), phantom: R.isPhantom(i),
    note: M.REACHABLE_STATES.includes(i.state) ? null
      : `${i.state}: this instance will not run again. Its history is preserved and nothing is rerouted to another instance.` }));

  // Core role mailboxes exist whether or not anything ran: the runtime gives a core role no instance identity
  // (ADR-007), so a role address is addressable and has no lifecycle of its own.
  const addresses = new Set([...snap.messages.flatMap((m) => [m.sender?.address, m.recipient?.address])].filter(Boolean));
  const mailboxes = [...addresses].sort().map((address) => ({
    address, kind: addressKind(address),
    runtime_agent_ids: [...(spokenFor.get(address) ?? [])],
    messages_sent: snap.messages.filter((m) => m.sender?.address === address).length,
    messages_received: snap.messages.filter((m) => m.recipient?.address === address).length }));

  return { roles, instances, executions, mailboxes,
    roles_note: registry ? null : "The agent registry was not loaded, so approved role definitions are Not measured here. This is not a claim that no roles exist.",
    counts: { roles: roles.length, instances: instances.length, executions: executions.length, mailboxes: mailboxes.length },
    liveness_note: "Genisis has no daemon and no scheduler. No agent runs between wake-ups, so this directory reports what is RECORDED (definitions, instance states, invocation records) and never claims an agent is online." };
}

// ---------- view C: threads and messages ----------
export const MESSAGE_FILTERS = Object.freeze(["agent", "instance", "task", "thread", "type", "state", "label"]);

function matchesFilters(m, label, f) {
  if (f.agent && m.sender?.address !== f.agent && m.recipient?.address !== f.agent) return false;
  if (f.instance && m.sender?.address !== f.instance && m.recipient?.address !== f.instance) return false;
  if (f.task && m.task_id !== f.task) return false;
  if (f.thread && m.thread_id !== f.thread) return false;
  if (f.type && m.type !== f.type) return false;
  if (f.state && m.state !== f.state) return false;
  if (f.label && label.label !== f.label) return false;
  return true;
}

// One page of threads, newest activity first, with each thread's messages as previews only. Bodies are never
// included here: M.summary gives a bounded preview plus body_chars and body_sha256, and the full body is a
// separate request for one message id.
//
// The page bounds the thread count; perThread bounds each thread's own messages, which is the other half of the
// response size. Without it the only thing keeping a page bounded was the write-side max_messages_per_sprint
// cap, so raising that number in gates.json would have silently unbounded this response.
export function threadList(snap, { filters = {}, cursor = null, limit = 25, perThread = 50, policy = M.DEFAULT_POLICY } = {}) {
  const rows = snap.messages.map((m) => ({ m, label: deliveryLabel(m, deliveryOf(snap, m.message_id)) }));
  const kept = rows.filter(({ m, label }) => matchesFilters(m, label, filters));
  const byThread = new Map();
  for (const { m, label } of kept) {
    const id = m.thread_id ?? `(none):${m.message_id}`;
    const t = byThread.get(id) ?? { thread_id: m.thread_id ?? null, messages: [] };
    t.messages.push({ ...M.summary(m, policy), delivery: label });
    byThread.set(id, t);
  }
  const threads = [...byThread.values()].map((t) => {
    const meta = snap.threads.find((x) => x.thread_id === t.thread_id) ?? null;
    const all = t.messages.sort((a, b) => a.seq - b.seq);
    // The newest are kept, because a clipped thread is read from its latest activity; the true count is reported
    // either way, so the list can never understate how long a conversation is.
    const msgs = all.length > perThread ? all.slice(all.length - perThread) : all;
    const participants = meta?.participants ?? [...new Set(msgs.flatMap((m) => [m.sender?.address, m.recipient?.address]).filter(Boolean))];
    const task_id = msgs.find((m) => m.task_id)?.task_id ?? meta?.task_id ?? null;
    return { thread_id: t.thread_id, root_message_id: meta?.root_message_id ?? msgs[0]?.message_id ?? null,
      created_at: meta?.created_at ?? msgs[0]?.created_at ?? null, created_by: meta?.created_by ?? null,
      status: meta?.status ?? null, participants, task_id, messages: msgs,
      message_count: all.length, messages_returned: msgs.length,
      messages_truncated: msgs.length < all.length,
      first_seq: all[0]?.seq ?? 0, last_seq: all.at(-1)?.seq ?? 0,
      last_activity_at: all.at(-1)?.created_at ?? null,
      open: all.some((m) => M.OPEN_STATES.includes(m.state)),
      stalled: all.some((m) => m.delivery.stalled),
      // Why the conversation started: the ROOT message's own type, resolved through the thread's recorded
      // root_message_id. Reviewer B, finding 5: this read all[0], the earliest message that matched the
      // caller's FILTER, so filtering a thread by type reported the wrong opener as confidently as the right
      // one — a six-message thread opened by strategy with a QUESTION read "started by research" with a
      // RESPONSE chip under a root_message_id that disagreed with both. When the root is not among the
      // matching messages the fields are null, because the answer was filtered out, not discovered.
      ...(() => {
        const rootId = meta?.root_message_id ?? null;
        const root = rootId ? all.find((m) => m.message_id === rootId) ?? null : all[0] ?? null;
        return { initiated_as: root?.type ?? null, initiated_by: root?.sender?.address ?? null,
          root_in_page: Boolean(root),
          root_notice: root ? null : "The message that opened this thread does not match the current filters, so why it started is not shown rather than taken from the earliest message that does match." };
      })() };
  }).sort((a, b) => b.first_seq - a.first_seq || String(a.thread_id).localeCompare(String(b.thread_id)));
  // Reviewer B, finding 12: the cursor used to key on `last_seq`, which RISES when a thread receives a new
  // message, so a thread could move below a cursor already passed and be skipped by a walk across live appends.
  // `first_seq` is the thread's opening row and is immutable, so a page boundary cannot move. Each row still
  // reports `last_seq` and `last_activity_at`, so recency is visible without being the pagination key.
  const after = cursor === null ? threads : threads.filter((t) => t.first_seq < cursor);
  const page = after.slice(0, limit);
  return { threads: page, total: threads.length, returned: page.length,
    next_cursor: after.length > page.length ? page.at(-1).first_seq : null,
    ordered_by: "first_seq descending — the conversation that started most recently first. The key is the thread's opening row, which never changes, so a cursor walk over a store that is still being appended to cannot skip or duplicate a thread.",
    body_notice: M.BODY_NOTICE,
    delivery_notice: "Message state and transport state are separate. A runtime accepting a wake-up is a transport receipt; DELIVERED is written only when the recipient itself reads the message." };
}

// The full stored body of one message, through the existing access-control view (M.full). Nothing is rewritten:
// what the sender wrote is what is returned, as text.
export function messageDetail(snap, id, { policy = M.DEFAULT_POLICY, viewer = M.ATLAS } = {}) {
  const m = messageOf(snap, id);
  if (!m) return null;
  const d = deliveryOf(snap, id);
  const task = m.task_id ? taskOf(snap, m.task_id) : null;
  const artifacts = snap.artifacts.filter((a) => a.task_id === m.task_id
    && (a.revisions.some((r) => (r.responds_to ?? []).includes(id)) || a.reviews.some((r) => r.decision_message_id === id)));
  return { ...M.full(m, policy, viewer), delivery: deliveryLabel(m, d),
    transport: d ? { state: d.state, claims: d.claims.map((c) => ({ claim_id: c.claim_id, attempt: c.attempt, state: c.state, mechanism: c.mechanism,
      runtime_agent_id: c.runtime_agent_id, claimed_at: c.claimed_at, expires_at: c.expires_at, requested_at: c.requested_at,
      started_at: c.started_at, accepted_at: c.accepted_at, settled_at: c.settled_at, failed_at: c.failed_at, failure: c.failure,
      covers: c.covers, ambiguous_starts: c.ambiguous_starts ?? [] })),
      settled: d.settled, escalations: d.escalations, denials: d.denials, batched_under: d.batched_under } : null,
    task: task ? { task_id: task.task_id, objective: task.objective, state: task.state, owner: task.owner } : null,
    related_artifacts: artifacts.map((a) => ({ artifact_id: a.artifact_id, path: a.path })),
    replies: snap.messages.filter((x) => x.parent_message_id === id).map((x) => M.summary(x, policy)) };
}

// ---------- view E: artifact provenance ----------
// A mailbox address is a core role, a recruited specialist instance, or the coordinator. Nothing else can appear:
// every address in the store was validated against M.ADDRESS_RE when the message was written.
export const addressKind = (address) =>
  address === M.ATLAS ? "coordinator" : R.INSTANCE_RE.test(String(address)) ? "instance" : "role";

// A bounded, text-only preview of a deliverable. The path is NEVER taken from a request parameter: it comes from
// the artifact's own store record and is resolved through C.resolveArtifactPath, the same guard the MCP tools use
// (symlinks followed, the company root never escaped, policy.max_file_bytes enforced). The caller renders this as
// text; it is agent-authored content and is never treated as markup.
export function previewOf(companyDir, a, policy, previewBytes, disk) {
  if (!companyDir) return { available: false, reason: "this view was built without a company directory; the file on disk was not read" };
  if (disk.checked && !disk.exists) return { available: false, reason: disk.reason };
  try {
    const file = C.resolveArtifactPath(companyDir, a.path, policy);
    const fd = fs.openSync(file.abs, "r");
    try {
      const buf = Buffer.alloc(Math.min(previewBytes, file.bytes));
      const read = fs.readSync(fd, buf, 0, buf.length, 0);
      return { available: true, display_path: file.display, bytes: file.bytes, preview_bytes: read,
        truncated: read < file.bytes, text: buf.subarray(0, read).toString("utf8"),
        notice: "This is agent-authored content from a file on disk. It is shown as text and is never rendered as markup or executed." };
    } finally { fs.closeSync(fd); }
  } catch (e) { return { available: false, reason: e.message }; }
}

export function artifactDetail(snap, id, { companyDir = null, policy = C.DEFAULT_POLICY, previewBytes = 8000 } = {}) {
  const a = artifactOf(snap, id);
  if (!a) return null;
  // The path comes from the STORE record, never from a request parameter, and is resolved through the same
  // guard the MCP tools use (symlinks followed, the company root never escaped, max_file_bytes enforced).
  const disk = C.diskStateOf(companyDir, a, policy);
  // S-OBJ-1: this is the view the finding names, so this is where the objections are reported in full. The
  // overview and the attention panel read the mailbox too — it is a store row, not a file, so it costs them no
  // file read — but they report only a count and the bearing objections. A caller that passes no `messages` at
  // all gets `disputes.checked:false`, which says the mailbox was not read rather than implying none was found.
  const acceptance = acceptanceState(a, disk, { messages: snap.messages });
  const preview = previewOf(companyDir, a, policy, previewBytes, disk);
  const objecting = new Set((acceptance.disputes.all_objections ?? []).map((o) => o.message_id));
  const related = snap.messages.filter((m) => a.revisions.some((r) => (r.responds_to ?? []).includes(m.message_id))
    || a.reviews.some((r) => r.decision_message_id === m.message_id) || objecting.has(m.message_id));
  return { artifact_id: a.artifact_id, sprint_id: a.sprint_id, task_id: a.task_id,
    path: `${policy.artifact_root}/${a.path.replace(new RegExp(`^${policy.artifact_root}/`), "")}`,
    registered_by: a.registered_by, created_at: a.created_at, revision_count: a.revisions.length,
    revisions: a.revisions.map((r) => ({ revision: r.revision, author: r.author, at: r.ts, original: r.original,
      sha256: r.hash_after, bytes: r.bytes_after, sha256_before: r.hash_before, bytes_before: r.bytes_before,
      bytes_changed: r.bytes_before === null ? null : r.bytes_after - r.bytes_before,
      claimed_improvement: r.claimed_improvement, note: r.note, responds_to: r.responds_to ?? [],
      evidence_refs: r.evidence_refs ?? [], event_id: r.event_id,
      verified_by: C.verifiedBy(a, r.revision) })),
    reviews: a.reviews.map((r) => ({ revision: r.revision, reviewer: r.reviewer, verdict: r.verdict,
      findings: r.findings, at: r.ts, event_id: r.event_id, decision_message_id: r.decision_message_id })),
    acceptance, on_disk: disk, preview,
    // S-OBJ-1: the objections are hoisted out of `acceptance` as well, because a reader looking for "what did
    // anyone say against this" should not have to know that it lives under the acceptance label.
    objections: acceptance.disputes.all_objections ?? [],
    related_messages: related.map((m) => ({ message_id: m.message_id, type: m.type, by: m.sender?.address, to: m.recipient?.address, state: m.state,
      objects_to_this_artifact: objecting.has(m.message_id) })),
    anomalies: a.anomalies ?? [] };
}

// ---------- view D: collaboration and decision timeline ----------
// Every entry is one store row. Nothing is coalesced, nothing is interpolated, and an entry whose row recorded
// no actor says so rather than guessing one. `summary` is a fixed template over RECORDED fields — it is a label
// for the action, never a paraphrase of anything an agent wrote, and it never stands in for a message body.
//
// The timeline deliberately does NOT carry raw payloads: an `agent_message` envelope payload contains the body,
// and the body is only ever served by messageDetail through the access-control view.
// mcp/actions.js:90 owns this constant, but importing that module would run its top-level
// `await server.connect(new StdioServerTransport())` and hang whatever imported it, so the string is repeated
// here. test/missioncontrol.test.js pins it against the real server's own rows, so a rename cannot drift past.
const GATE_BINDING_ACTION = "gate_binding";
// D-M2: mcp/actions.js MAIN_SESSION_CALLER, repeated for the same reason as the constant above. The name a
// `gate_consumed` row carries when the hook recorded no agent identity and `authorize()` therefore inferred
// the orchestrator. It is not an agent name, so this check cannot be satisfied by a real role.
const MAIN_SESSION_CALLER = "main_session";

// `approval` was added for reviewer B, finding 1. `gate_binding` rows (payload event `gate_consumed`) are the
// recorded answers to the founder's approval prompts — the single most audit-relevant row class in the store —
// and they were falling through categoryOf and being dropped before the timeline counted its own total. The view
// that exists to answer "which decisions were accepted" was silently omitting every recorded approval.
export const TIMELINE_CATEGORIES = Object.freeze(["task", "artifact", "escalation", "message", "transport", "recruitment", "runtime", "access", "approval"]);

const categoryOf = (e) => ({
  [C.TASK_ACTION]: "task", [C.ARTIFACT_ACTION]: "artifact", [C.ESCALATION_ACTION]: "escalation",
  [M.MESSAGE_ACTION]: "message", [M.THREAD_ACTION]: "message", [M.ACCESS_ACTION]: "access",
  [T.TRANSPORT_ACTION]: "transport", [T.LAUNCH_ACTION]: "transport", [R.ACTION]: "recruitment", [R.LAUNCH_ACTION]: "recruitment",
  [GATE_BINDING_ACTION]: "approval",
}[e.action] ?? (["SubagentStart", "SubagentStop", "SessionEnd"].includes(e.payload?.event) ? "runtime" : null));

// Who the store says did this. `attribution` is the hook's own verdict and is shown as recorded: "hook" means a
// runtime agent was identified, "system" means the coordinator session wrote it in its own name. Several rows
// record a writer that is not a mailbox at all ("hook", "reconciliation"); that is kept as `recorded_by` and is
// never promoted into an agent address.
const NON_ADDRESS_WRITERS = new Set(["hook", "reconciliation", "coordinator", "store", "founder"]);
const actorOf = (e) => {
  const p = e.payload ?? {};
  const by = p.sender?.address ?? p.by?.address ?? (typeof p.by === "string" ? p.by : null);
  // Reviewer B, finding 2: this used to fall back to `attribution === "system" ? M.ATLAS : null`, which put
  // Atlas's name on 266 rows of one real sprint that record no writer at all — including `instance_cleanup`,
  // written by recruitment's reconciliation pass when some OTHER agent's tool call happens to trigger it. A
  // view whose first rule is "nothing is inferred" must not invent the actor. `attribution: "system"` means the
  // coordinator session held the connection, which is not a claim about who acted, so it is reported as the
  // attribution it is and the address stays null for the UI to render as an unrecorded writer.
  const address = by && !NON_ADDRESS_WRITERS.has(by) ? by : (e.agent_type ?? null);
  return { address, kind: address ? addressKind(address) : null, recorded_by: by, attribution: e.attribution ?? null,
    // True when the store recorded no writer for this row by any of the three routes above. The UI says so in
    // words; it must never be filled in with a plausible agent.
    actor_recorded: Boolean(address),
    agent_type: e.agent_type ?? null, runtime_agent_id: e.agent_id ?? null, claimed_agent: e.claimed_agent ?? null };
};

const REFUSAL_EVENTS = new Set(["duplicate_task_opened_ignored", "duplicate_request_refused", "duplicate_artifact_registered_ignored",
  "duplicate_escalation_opened_ignored", "duplicate_envelope_ignored", "invalid_state_row_ignored", "message_duplicate", "message_denied",
  "transport_denied", "launch_denied", "instance_duplicate", "transport_start_ambiguous", "role_launch_failed"]);

function summarize(e) {
  const p = e.payload ?? {}, ev = p.event ?? "(none)";
  switch (ev) {
    case "task_opened": return `task ${p.task_id ?? e.task_id} opened, owner ${p.owner ?? "(none recorded)"}`;
    case "task_owner_changed": return `task owner changed to ${p.owner ?? "(none recorded)"}`;
    case "contribution_requested": return `contribution requested from ${p.to ?? "(not recorded)"} via ${p.message_type ?? "message"} ${p.message_id ?? "(not recorded)"} (${p.kind ?? "unknown kind"})`;
    // Reviewer B, finding 3: mcp/collaboration.js:533,546 emit `bytes`; the fold normalises it to `bytes_after`
    // but this summariser reads the RAW payload, so every byte count rendered as "?" while the number sat in
    // the row. Both names are accepted: the fold's shape and the writer's shape are both legitimate inputs here.
    case "artifact_registered": return `artifact ${p.path ?? "(no path)"} registered as revision 0 (${p.bytes_after ?? p.bytes ?? "?"} bytes)`;
    case "artifact_revised": return `revision ${p.revision ?? "?"} of ${p.path ?? "(no path)"} recorded (${p.bytes_before ?? "?"} → ${p.bytes_after ?? p.bytes ?? "?"} bytes)`;
    case "revision_reviewed": return `revision ${p.revision ?? "?"} reviewed: ${p.verdict ?? "(no verdict)"}`;
    case "outcome_claimed": return `outcome CLAIMED as ${p.outcome ?? "(none)"} — a claim, not a verification`;
    case "task_closed": return `task closed ${p.outcome ?? "(no outcome)"}, verification ${p.verification ?? "(none)"}${(p.gaps ?? []).length ? `, ${p.gaps.length} gap(s)` : ", 0 gaps"}`;
    case "escalation_opened": return `escalation opened: ${p.question ? "a question was recorded" : "(no question recorded)"}${p.founder_approval_required ? " — founder approval required" : ""}`;
    case "escalation_resolved": return `escalation resolved ${p.resolution ?? "(none)"}`;
    case "message": return `${p.type ?? "message"} ${p.message_id} sent to ${p.recipient?.address ?? "(not recorded)"} (${p.body_chars ?? "?"} chars, body not shown here)`;
    case "message_state": return `message state → ${p.state}${p.method ? ` via ${p.method}` : ""}`;
    case "message_receipt": return `transport receipt (${p.kind ?? "unknown"}) — evidence from the runtime, NOT a delivery`;
    // The recorded answer to a founder approval prompt. `outcome` is the gated call's own outcome, so an
    // approval that was granted and then failed is not shown as a success.
    // D-M2: three distinct cases, and they used to render as two. `agent_type` now holds only an identity the
    // hook actually recorded; `caller` holds the name authorize() acted on, which for a main-session call is
    // the inference `main_session`. A row from before that change carries the sentinel in `agent_type` and no
    // `caller`, so it still renders as its stored identity — the history is read as written, not corrected.
    case "gate_consumed": {
      const who = p.agent_type ? p.agent_type
        : p.caller === MAIN_SESSION_CALLER ? "the main session — no agent identity was recorded, so the caller is inferred from its absence"
        : p.caller ? `${p.caller} (from \`caller\`; no agent_type was recorded)`
        : "agent not recorded";
      return `approval record spent by ${p.tool ?? "(tool not recorded)"} (${who}), outcome ${p.outcome ?? "(not recorded)"}`;
    }
    case "thread": return `thread ${p.thread_id} opened by ${p.created_by ?? "(not recorded)"}`;
    case "thread_participant": return `${p.address} joined thread ${p.thread_id}`;
    case "transport_claim": return `wake-up claimed (${p.mechanism ?? "mechanism not recorded"}) for ${p.recipient?.address ?? "(not recorded)"}, claim ${p.claim_id ?? "(not recorded)"} attempt ${p.attempt ?? "?"}`;
    // Reviewer B, finding 3: mcp/transport.js:384 writes no `mechanism` on this row, so it rendered "(?)" on
    // every one of them. The mechanism belongs to the claim row, which is in this same timeline.
    case "transport_launch_requested": return "wake-up call admitted — one delivery attempt spent (the mechanism is on the transport_claim row)";
    case "transport_launch_bound": return `wake-up bound to runtime ${p.runtime_agent_id ?? "(not recorded)"}`;
    case "transport_runtime_started": return `runtime ${p.runtime_agent_id ?? "(not recorded)"} started`;
    case "transport_accepted": return `the wake-up call returned success`;
    case "transport_settled": return `transport settled: ${p.outcome ?? "(no outcome)"}`;
    case "transport_failed": return `transport failed: ${p.reason ?? "(no reason recorded)"}`;
    case "transport_expired": return `transport claim expired`;
    case "transport_batched": return `covered by an earlier wake-up for ${p.primary_message_id ?? "(not recorded)"} — no second runtime was started`;
    case "transport_escalated": return `transport escalated to the founder: ${p.reason ?? "(no reason recorded)"}`;
    case "instance": return `specialist instance → ${p.state}${p.reason ? ` (${p.reason})` : ""}`;
    case "instance_cleanup": return `activated definition removed from disk (kept: ${p.kept === true})`;
    case "instance_resumed_start": return `resumed runtime ${p.runtime_agent_id ?? "(not recorded)"} started`;
    case "SubagentStart": return `a Claude Code invocation started`;
    case "SubagentStop": return `a Claude Code invocation ended`;
    case "SessionEnd": return `the session ended`;
    case "message_audit_access": return `audit read via ${p.tool ?? "(tool not recorded)"} of ${p.message_id ?? p.thread_id ?? p.mailbox ?? "(target not recorded)"} by ${p.by?.address ?? "(not recorded)"}${p.reason ? ` — ${p.reason}` : ""}`;
    case "message_denied": return `access REFUSED: ${p.reason ?? "(no reason recorded)"}`;
    default: return REFUSAL_EVENTS.has(ev) ? `refused / ignored: ${ev}${p.reason ? ` — ${p.reason}` : ""}` : ev;
  }
}

// A decision is narrower than an event. Following C.taskView: an acceptance by someone other than the author, a
// RESOLVED escalation and the task close are decisions; a suggestion, a review that asks for changes and an
// outcome claim are not. Nothing here infers a decision that was never recorded.
function isDecision(e) {
  const p = e.payload ?? {}, ev = p.event;
  if (ev === "task_closed") return true;
  if (ev === "escalation_resolved") return C.RESOLUTION_STATE[p.resolution] === "RESOLVED";
  // The row itself records both the reviewer (`by`) and the revision's author, so the non-author test needs no
  // cross-referencing and cannot be thrown off by a later revision.
  if (ev === "revision_reviewed") return p.verdict === "accepted" && Boolean(p.by) && p.by !== p.author;
  return false;
}

// A lifecycle row records no `mode`: the mode of the tool call that wrote it is on the sibling kind:"action"
// row. Absence is therefore unknown, not "real", and the UI says so in words rather than showing a false flag.
export const MODE_NOT_RECORDED = "This row recorded no mode. The mode of the tool call that wrote it is on its kind:\"action\" row, which this view does not read. Every Phase 4.3-4.5 collaboration, messaging, transport and recruitment tool is mode \"simulated\".";

// Phase 4.9 finding D-H5: the entry builder was inline in the loop below, so the only way to obtain the
// timeline's reading of a row was to build the whole timeline. /api/event resolves one cited id and needs
// exactly this, which is why it is now a function. Returns null for a row this view does not cover — the
// caller decides whether that is an omission to count (timeline) or a fact to report (the by-id route).
export function timelineEntry(e, { outcomes = null } = {}) {
  const category = categoryOf(e);
  if (!category) return null;
  const p = e.payload ?? {};
  // Phase 4.9 finding S-VIS-1, the display half. An approval row says an approval record was spent; whether the
  // call it was spent on then succeeded or was refused is on that call's kind:"action" row, which this view did
  // not read. The two rows were byte-identical, so 21 refused calls — including the six grounding refusals that
  // are the best evidence in the Phase 4.9 record that Genesis stops an agent overstating — reached no screen.
  const oc = p.event === "gate_consumed" ? outcomeFor(e, outcomes) : null;
  return { seq: e.seq, event_id: e.id, ts: e.ts, category, action: e.action ?? null, event: p.event ?? null,
  actor: actorOf(e), summary: oc ? `${summarize(e)}${oc.suffix}` : summarize(e),
  // Present only on an approval row, and tri-state on purpose: the outcome as the store recorded it, or an
  // explicit statement that it was not read. Never an inferred success.
  tool_outcome: oc ? oc.outcome : null,
  task_id: e.task_id ?? null, thread_id: p.thread_id ?? null, message_id: p.message_id ?? null,
  artifact_id: p.artifact_id ?? null, revision: p.revision ?? null, escalation_id: p.escalation_id ?? null,
  instance_id: p.instance_id ?? null, claim_id: p.claim_id ?? null,
  result: p.outcome ?? p.verdict ?? p.resolution ?? p.state ?? null,
  evidence_refs: (p.evidence_refs ?? []).slice(0, 20), evidence: (e.evidence ?? []).slice(0, 20),
  causation_id: e.causation_id ?? null, correlation_id: e.correlation_id ?? null,
  // `mode` is only required of `action` and `ledger` rows (mcp/store.js:143,147) and is written by `act()`
  // from MODES (mcp/actions.js:170). The collaboration, messaging, transport and recruitment rows this
  // timeline is built from are kind:"lifecycle" and record no mode at all, so `simulated` is tri-state:
  // true/false only when the row itself recorded a mode, and null when it did not. A row that recorded
  // nothing must never be shown as `simulated: false`, which reads as a claim that the event was real.
  // The sprint-wide statement that every Phase 4.3-4.5 tool is simulated lives in overview().simulated.
  mode: e.mode ?? null, simulated: e.mode == null ? null : e.mode === "simulated",
  mode_note: e.mode == null ? MODE_NOT_RECORDED : null, verification: e.verification ?? null,
  // S-VIS-1: an approval spent on a call the store recorded as failed IS a refusal row, and was not flagged as
  // one. The `transport_denied` family keeps its own flag; this adds the class that was missing.
  decision: isDecision(e), refusal: REFUSAL_EVENTS.has(p.event) || oc?.outcome?.lifecycle === "failed" };
}

// The outcome of the tool call an approval row was spent on. Joined by correlation and by sequence — "the first
// action row recorded after this approval" — because a read-only tool called repeatedly with identical
// arguments shares one `arg:` correlation across many action rows. Returns null when there is nothing to say
// beyond what `summarize` already said, and an explicit not-read statement when the index was unavailable.
function outcomeFor(e, outcomes) {
  if (!outcomes) return null;
  if (outcomes.available === false) {
    return { outcome: { read: false, reason: outcomes.reason ?? "tool-call outcomes were not read" },
      suffix: " — this view did not read the outcome of that call" };
  }
  const list = outcomes.by_correlation?.[e.correlation_id] ?? [];
  const hit = list.find((r) => r.seq > e.seq) ?? null;
  if (!hit) {
    // The approval row exists and the call's own outcome row does not. On the Scenario A/B store this is 6 of
    // 326 approvals, all of them `get_instance` and `list_instances` — tools that are not act()-wrapped and so
    // write no kind:"action" row at all, only the hook's PostToolUse row. It can also mean a sprint filter, a
    // scan limit, or a session that died between the two rows. None of those is a success, and the view does
    // not guess which one it is: the PostToolUse row proves the call returned, not that it returned without an
    // error, so the gap is reported as a gap.
    return { outcome: { read: true, found: false, reason: "no kind:\"action\" row for this call was found in this scan; some tools record none" },
      suffix: " — no outcome row for that call was found in this scan (some tools record none)" };
  }
  const outcome = { read: true, found: true, seq: hit.seq, action: hit.action, lifecycle: hit.lifecycle, error: hit.error ?? null };
  const suffix = hit.lifecycle === "failed"
    ? ` — the call then FAILED: ${hit.error ?? "(no reason recorded)"}`
    : ` — the call was recorded ${hit.lifecycle}`;
  return { outcome, suffix };
}
// What /api/event says about a row the timeline does not cover, in the same register as MODE_NOT_RECORDED: the
// row is served, and the reader is told plainly that this view has no reading of it rather than being handed an
// empty entry to interpret.
export const EVENT_NOT_IN_TIMELINE = "This row is recorded in this sprint but the Mission Control timeline does not cover rows of its kind, so there is no timeline entry for it. The row itself is served above, unmodified.";

export function timeline(snap, { cursor = null, limit = 100, categories = null, taskId = null, decisionsOnly = false } = {}) {
  const entries = [];
  // Reviewer B, finding 1: rows this timeline does not cover are counted and named, not silently discarded.
  // `total` counts entries, so without this the omission is invisible in the very number the footer quotes.
  const excluded = new Map();
  // D-M1: the error-bearing subset of the same uncovered rows, counted in the same pass. Keyed by event so the
  // sentence below can name them; see the note at the sentence for why the count comes from `payload.error`
  // rather than from the event's name.
  const errByEvent = new Map();
  for (const e of snap.rows) {
    const entry = timelineEntry(e, { outcomes: snap.action_outcomes ?? null });
    if (!entry) {
      const k = e.payload?.event ?? e.action ?? "(no event)";
      excluded.set(k, (excluded.get(k) ?? 0) + 1);
      if (typeof e.payload?.error === "string" && e.payload.error) errByEvent.set(k, (errByEvent.get(k) ?? 0) + 1);
      continue;
    }
    if (categories && !categories.includes(entry.category)) continue;
    if (taskId && e.task_id !== taskId) continue;
    if (decisionsOnly && !entry.decision) continue;
    entries.push(entry);
  }
  // Deterministic ordering: `seq` is the store's own monotonic sequence, so two entries can never tie and a
  // reconnecting client that resumes from a cursor sees each entry exactly once.
  entries.sort((a, b) => b.seq - a.seq);
  const after = cursor === null ? entries : entries.filter((x) => x.seq < cursor);
  const page = after.slice(0, limit);
  const excludedTotal = [...excluded.values()].reduce((a, b) => a + b, 0);
  // Phase 4.9 finding D-M1. The sentence below used to hardcode three event names — PostToolUse, Stop,
  // SessionStart — and present the remainder as hook audit noise, while the structured field beside it said
  // that 29 of the 496 rows being dismissed were `PostToolUseFailure`: tool calls that failed. §2 requires
  // that failures stay visible, and that was a sentence helping them not be.
  //
  // Two changes. The names in the sentence are now the keys actually counted, so a new excluded event kind
  // cannot be silently folded into a benign list again. And the error-bearing rows are counted from the rows
  // themselves — `payload.error`, which .claude/hooks/log.js:26 writes on exactly these failures — not from a
  // name match on the event, so an event renamed or added still lands in the right half of the sentence.
  const errTotal = [...errByEvent.values()].reduce((a, b) => a + b, 0);
  // Bounded so the sentence cannot grow without limit on a store with many event kinds; everything is in
  // `not_covered_by_event` regardless, which is the field this sentence is now derived from.
  const named = [...excluded.entries()].sort((a, b) => b[1] - a[1]);
  const shown = named.slice(0, 6).map(([k, n]) => `${k} ${n}`).join(", ");
  const rest = named.length > 6 ? `, and ${named.length - 6} further event name(s) listed in \`not_covered_by_event\`` : "";
  return { entries: page, total: entries.length, returned: page.length,
    next_cursor: after.length > page.length ? page.at(-1).seq : null,
    // What this view covers, stated as numbers rather than implied by a count of what it kept.
    rows_in_sprint: snap.rows.length, rows_covered: entries.length, rows_not_covered: excludedTotal,
    not_covered_by_event: Object.fromEntries(named),
    // D-M1: the failure rows among the uncovered ones, counted and named rather than described as audit noise.
    // Always an object, never omitted: an empty one says "none of the uncovered rows recorded an error", which
    // is a different statement from not having checked.
    not_covered_recording_an_error: Object.fromEntries([...errByEvent.entries()].filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1])),
    not_covered_recording_an_error_total: errTotal,
    coverage_rule: excludedTotal
      ? `${entries.length} of ${snap.rows.length} lifecycle rows in this sprint fall into the categories this timeline covers. `
        + `The other ${excludedTotal}, counted by their own recorded event: ${shown}${rest}. `
        + (errTotal
          ? `${errTotal} of those ${excludedTotal} rows recorded an error of their own, so they are NOT routine audit noise; they are named in \`not_covered_recording_an_error\`. `
          : `None of those ${excludedTotal} rows recorded an error of its own. `)
        + "Recorded gate approvals are NOT among them: they are the `approval` category."
      : `Every one of the ${snap.rows.length} lifecycle rows in this sprint is covered by a category.`,
    decision_rule: "A decision is recorded, never inferred: an acceptance by a non-author, a RESOLVED escalation, or a task close. Suggestions, change requests and outcome claims are shown as what they are.",
    mode_rule: `A lifecycle row carries no mode of its own, so an entry reports mode null and simulated null rather than claiming the event was real. ${MODE_NOT_RECORDED}` };
}

// ---------- view A: organisation overview ----------
// The sprint's name and idea are recorded once, as a kind:"system" row. That is a different kind from the
// lifecycle pass, so it is read here with its own bounded, index-backed query rather than guessed at.
export function sprintMeta(store, sprintId) {
  if (!sprintId) return null;
  const rows = store.events({ kind: "system", sprintId, limit: 1000 });
  const start = rows.find((e) => e.payload?.message === "sprint started");
  return start ? { sprint_id: sprintId, name: start.payload.name ?? null, idea: start.payload.idea ?? null,
    started_at: start.ts, today: start.payload.today ?? null, event_id: start.id } : { sprint_id: sprintId, name: null, idea: null, started_at: rows[0]?.ts ?? null, today: null, event_id: null };
}

export const NOT_MEASURED = "Not measured";

// Reviewer B, finding 4: a projection is STORE-WIDE. Its pending gates were counted inside a sprint-scoped
// "Needs the founder" block, so a gate left unanswered in sprint 1 was presented to the founder as sprint 2's
// problem. Gate rows do carry `sprint_id` (mcp/store.js now carries it onto each pending record), but some are
// written before a sprint begins and carry null, which cannot be attributed to a sprint at all. So they are
// partitioned into three honest buckets rather than filtered down to one plausible number.
export function pendingGates(projection, sprintId) {
  const all = projection?.pending_gates ?? [];
  if (!sprintId) return { all, this_sprint: all, unattributed: [], other_sprints: [], scope: "every sprint in this store" };
  return { all,
    this_sprint: all.filter((g) => g.sprint_id === sprintId),
    unattributed: all.filter((g) => !g.sprint_id),
    other_sprints: all.filter((g) => g.sprint_id && g.sprint_id !== sprintId),
    scope: `this sprint, with gates recorded before any sprint began counted separately` };
}

export function overview(snap, { projection = null, meta = null, policies = {} } = {}) {
  const deliveryFor = (m) => deliveryLabel(m, deliveryOf(snap, m.message_id));
  const labelled = snap.messages.map((m) => ({ m, d: deliveryFor(m) }));
  const openTasks = snap.tasks.filter((t) => !t.closed);
  const unsettledEscalations = snap.escalations.filter((x) => C.isUnsettled(x));
  const transportFailures = snap.deliveries.filter((d) => ["failed", "expired", "abandoned"].includes(d.state));
  // S-OBJ-1: the mailbox is in the snapshot already, so unlike the on-disk check this one costs no file read and
  // the overview can answer it honestly rather than deferring it to the artifact page.
  const acceptances = snap.artifacts.map((a) => ({ a, s: acceptanceState(a,
    { checked: false, reason: "the overview does not read files; open the artifact to check it" }, { messages: snap.messages }) }));
  const staleAcceptances = acceptances.filter(({ s }) => s.state === "superseded");
  const disputedAcceptances = acceptances.filter(({ s }) => s.disputed);
  const money = projection ? { revenue: projection.revenue, spend: projection.spend, customers: projection.customers,
    note: "Money is bucketed by the store's own mode × verification vocabulary and is never summed into one headline. A `simulated` bucket is not business performance." } : null;
  return {
    sprint: meta ?? { sprint_id: snap.sprint_id, name: null, idea: null },
    as_of: snap.as_of, last_seq: snap.last_seq,
    // Reviewer B, findings 4 and 6: these are STORE-WIDE facts beside sprint-scoped ones, and `snap.last_seq`
    // is the last LIFECYCLE row this scan saw, not the store's head. Both are now said in the field names.
    store: projection
      ? { events: projection.events, last_seq: projection.last_seq, chain: projection.chain, scope: "the whole store, every sprint" }
      : { events: snap.rows.length, last_seq: snap.last_seq, chain: null, scope: "this sprint only — no store projection was supplied" },
    lifecycle_last_seq: snap.last_seq,
    // Phase 4.9 finding D-H2. `projection.actions` excludes the judgment layer's own calls from its four
    // counters, which is defensible but was invisible, and the field had no reader on any founder-facing page:
    // /state ships it, index.html ignores it, and Mission Control never fetched /state at all. Both buckets are
    // surfaced here, store-wide like `store` above and labelled as such, so the exclusion is something a founder
    // can see rather than something they would have to read mcp/store.js to discover.
    // Three cases, not two. A projection that carries no action counters at all is a different statement from no
    // projection, and both are different from counters that are present: this view is given a projection by its
    // caller and must not assert numbers it was not handed.
    actions: projection?.actions
      ? { business: { planned: projection.actions.planned, attempted: projection.actions.attempted, succeeded: projection.actions.succeeded, failed: projection.actions.failed },
          analysis: projection.actions.analysis ?? null,
          scope: "the whole store, every sprint",
          note: projection.actions.analysis_note ?? "This projection predates the analysis bucket, so the judgment layer's calls are excluded from these counters and are not reported separately." }
      : projection
        ? { business: null, analysis: null, scope: "the projection supplied carried no action counters", note: "This view was given a projection without an `actions` field, so no action count is reported here." }
        : { business: null, analysis: null, scope: "no store projection was supplied", note: "Action counters come from the store projection, which this view was built without." },
    // Phase 4.9 finding S-VIS-1, second half. `projection().research` counts recorded findings by support status
    // and counts the time-sensitive ones nobody verified. Both demonstrations turned on whether the evidence
    // register held up, and `grep -c research dashboard/server.js` and `dashboard/mission.js` were each 0: the
    // counters existed and nothing served them. `unsupported` and `time_sensitive_unverified` are the two the
    // founder most needs, because they are the ones that say a conclusion rests on less than it appears to.
    research: projection?.research
      ? { ...projection.research, scope: "the whole store, every sprint",
          note: "Counted from `record_research` rows the store accepted. `supported`/`contradicted`/`unsupported`/`unknown` are the status each finding was recorded WITH, not an independent verification; `time_sensitive_unverified` counts findings whose own author marked them time-sensitive and unverified. Refused research calls are not here — they are in `actions.analysis.failed`." }
      : { findings: null, scope: projection ? "the projection supplied carried no research counters" : "no store projection was supplied",
          note: "Research counters come from the store projection; this view was not given one that carries them." },
    agents: { role_mailboxes_used: new Set(snap.messages.flatMap((m) => [m.sender?.address, m.recipient?.address]).filter((a) => a && addressKind(a) === "role")).size,
      specialist_instances: snap.instances.length,
      specialist_instances_active: snap.instances.filter((i) => i.state === "ACTIVE").length,
      runtime_executions: new Set(snap.runtime.map((e) => e.agent_id).filter(Boolean)).size,
      // Reviewer B, finding 7: the old wording asserted that an ACTIVE row means a recorded SubagentStart with
      // no SubagentStop. mcp/recruitment.js allows COMPLETED → ACTIVE (`resumeInstance`, on a transport claim,
      // with no SubagentStart at all) and STARTING → ACTIVE "inferred from SubagentStart not observed", and
      // nothing clears ACTIVE until some other tool call happens to trigger reconciliation. The note now says
      // what the state is — the last recorded one — instead of asserting evidence that need not exist.
      note: "ACTIVE is the last instance state the store recorded, not a live process: Genisis has no daemon. It may have been set by a SubagentStart, inferred when a start was not observed, or set by a resume on a later wake-up, and nothing clears it until a tool call triggers reconciliation. Open the Directory to see each instance's own recorded states." },
    tasks: { total: snap.tasks.length, open: openTasks.length, closed: snap.tasks.filter((t) => t.closed).length,
      closed_verified: snap.tasks.filter((t) => t.closed?.verification === "verified").length,
      closed_unverified: snap.tasks.filter((t) => t.closed && t.closed.verification !== "verified").length },
    messages: { total: snap.messages.length,
      by_state: Object.fromEntries(M.STATES.map((st) => [st, snap.messages.filter((m) => m.state === st).length])),
      by_label: Object.fromEntries(DELIVERY_LABELS.map((l) => [l, labelled.filter(({ d }) => d.label === l).length])),
      stalled: labelled.filter(({ d }) => d.stalled).length, threads: snap.threads.length },
    // These are the raw SIGNALS, which are NOT the same thing as the Attention panel's item count: one message
    // that failed transport and then stalled raises two of these numbers and two attention items, and a gate
    // from another sprint belongs to neither. Reviewer C, C2: the Overview card used to be built from these and
    // contradicted the Attention badge in both directions. The card is now built from /api/attention; these
    // stay for API callers, under a name that says what they are.
    signals: { unresolved_escalations: unsettledEscalations.length,
      awaiting_founder: snap.escalations.filter((x) => x.state === "AWAITING_FOUNDER").length,
      transport_failures: transportFailures.length,
      stalled_messages: labelled.filter(({ d }) => d.stalled).length,
      superseded_acceptances: staleAcceptances.length,
      disputed_acceptances: disputedAcceptances.length,
      pending_founder_gates_this_sprint: projection ? pendingGates(projection, snap.sprint_id).this_sprint.length : null,
      pending_founder_gates_store_wide: projection?.pending_gates?.length ?? null,
      pending_founder_gates_no_sprint_recorded: projection ? pendingGates(projection, snap.sprint_id).unattributed.length : null,
      note: "These are counts of individual signals, not of things needing the founder: one message can raise two of them. The Founder Attention Center is the authority on how many items need a decision, and this page's own card is built from it. Stale-on-disk acceptances are not counted here either, because the overview reads no files. A disputed acceptance IS counted: an objection is a store record, not a file." },
    limits: { unresolved_disagreement_cap: policies.messaging?.max_unresolved_disagreements ?? null,
      // Reviewer C, C16: a bare cap in a card whose other rows are used/cap pairs reads as a count. The used
      // value is the same arithmetic the attention item applies, so the two cannot disagree.
      unresolved_disagreements_open: snap.tasks.reduce((n, t) => n + (unresolvedDisagreements(snap, t.task_id).messages.length ? 1 : 0), 0),
      unresolved_disagreement_messages: snap.tasks.reduce((n, t) => n + unresolvedDisagreements(snap, t.task_id).messages.length, 0),
      wakeups_per_sprint_cap: policies.transport?.max_wakeups_per_sprint ?? null,
      wakeups_used: snap.deliveries.reduce((n, d) => n + d.delivery_attempts, 0) },
    money,
    // Phase 4.9 finding D-L2. The first sentence below is still exactly true of the store and is the §10-correct
    // answer: nothing in Genisis writes a token or cost row, and `Not measured` is reported rather than `0`.
    // What went stale is the second sentence, which deferred cost accounting to Phase 4.9 — the milestone that
    // then measured cost WITHOUT building it into the store, by reading the runtime's own per-session cost
    // files. A note that defers to a completed milestone is worse than one that defers to a future one, so it
    // now says where the measurement lives and that this view cannot reach it. The numbers are deliberately not
    // copied here: they are a property of two specific demonstration sessions, not of whatever store this view
    // is pointed at, and pasting them in would be the exact substitution D-L2 exists to prevent.
    resource_usage: { tokens: NOT_MEASURED, cost_usd: NOT_MEASURED, wall_clock: NOT_MEASURED,
      note: "Genisis records no token or cost data today, so this is reported as Not measured rather than as zero. Phase 4.9 measured cost for its own two demonstration sessions from the Claude Code runtime's per-session cost files, which are outside this store and outside this view; that measurement is recorded in docs/audits/PHASE-4.9-REPORT.md section 10. No store row carries a token count or a cost, and this view reports only what the store holds." },
    // Reviewer B, finding 13: `all_collaboration_tools_simulated: true` was a hardcoded constant presented as
    // a statement about this store, on a page whose rule is that nothing on screen is unbacked by a row — and
    // it showed on an empty store. It is a fact about the CODE (the MODES table in mcp/actions.js marks every
    // Phase 4.2-4.5 tool `simulated`), so it is now labelled as one, and the store-derived part of the claim is
    // reported separately from the rows that actually carry a mode.
    simulated: { source: "mcp/actions.js MODES table — a property of the tools, not a row in this store",
      collaboration_tools_declare_mode: "simulated",
      rows_in_this_sprint_recording_a_mode: snap.rows.filter((e) => e.mode != null).length,
      rows_in_this_sprint: snap.rows.length,
      note: "Every Phase 4.2-4.5 collaboration, messaging, transport and recruitment tool declares mode `simulated`: the records describe real agent work with no external side effect. The lifecycle rows themselves carry no mode, so that statement comes from the tool definitions, not from this sprint's rows. A verified task close means the facts were re-derived from the store, NOT that a payment, deployment or customer exists." },
  };
}

// ---------- view F: founder attention centre ----------
// Each item answers five questions from recorded facts: what happened, why it needs the founder, who was involved,
// what the evidence is, and what could be done about it. It offers NO control. Every action named below would be a
// privileged mutation (approving a gate, retrying a wake-up, overriding an acceptance) and the dashboard has no
// mutation path at all: it is a viewer, not an alternative authority. Adding one is a founder decision, not a
// convenience, and §13 of the phase mandate requires asking first.
export const SEVERITIES = Object.freeze(["founder_decision", "blocked", "degraded", "informational"]);

// Every kind attention() can raise. Exported so a caller can render a complete roll-up without discovering the
// vocabulary from whatever happens to be in one store, and so the Overview card and the Attention badge can be
// built from the SAME arithmetic (reviewer C, C2: the two surfaces contradicted each other because the Overview
// counted raw signals while the badge counted items).
export const ATTENTION_KINDS = Object.freeze(["pending_business_gate", "unsettled_escalation", "stalled_message",
  "transport_escalated", "acceptance_stale", "acceptance_superseded", "acceptance_disputed", "open_task_with_gaps",
  "unresolved_disagreements", "phantom_instance", "fold_anomalies", "incomplete_examination"]);

const NO_CONTROL = Object.freeze({ control_available_in_ui: false,
  reason_no_control: "Mission Control exposes no mutation endpoint. Acting on this would require a new privileged write path, which is a founder decision, not a dashboard feature." });

// The disagreement pressure check. C.disagreementPressure is the authority on this rule, but it reaches
// resolutionMarkers, which runs a sprint-wide store scan PER TASK — N+1 across a task list, which §7 forbids. So
// the same rule is applied to rows the single snapshot scan already holds: a DISAGREEMENT counts as unresolved
// only if no resolution marker (escalation opened or resolved, outcome claimed, task closed) carrying that task id
// came after it. `snap.rows` is every lifecycle row in the sprint, so this sees exactly the rows resolutionMarkers
// would assemble from the task correlation plus its escalation filter. test/missioncontrol.test.js asserts the two
// agree on a real fixture store, so this stays a reuse of the rule and not a second interpretation of it.
function unresolvedDisagreements(snap, taskId) {
  const markerEvents = new Set(["escalation_opened", "escalation_resolved", "outcome_claimed", "task_closed"]);
  const lastMarker = snap.rows.filter((e) => e.task_id === taskId && markerEvents.has(e.payload?.event)).at(-1) ?? null;
  const after = lastMarker?.seq ?? -1;
  return { messages: snap.messages.filter((m) => m.task_id === taskId && m.type === "DISAGREEMENT" && (m.first_seq ?? 0) > after),
    resolved_after_seq: after >= 0 ? after : null, resolution_marker: lastMarker ? { event: lastMarker.payload.event, event_id: lastMarker.id, seq: lastMarker.seq } : null };
}

// Reviewer B, finding 9: two of this function's items reach outside the snapshot — C.verifyTask runs a store
// query per open task (an N+1 the module's own §7 rule forbids, and which it avoids two items earlier for
// exactly that reason) and C.diskStateOf reads a file per artifact. Neither was bounded, so a sprint with
// hundreds of open tasks would turn one page load into hundreds of scans and hundreds of file reads. The budgets
// below bound both; what they could not examine is reported rather than quietly treated as clean. The numbers
// are deliberately generous — a real sprint has single digits of each — so an ordinary store is unaffected.
export const ATTENTION_TASK_BUDGET = 40;
export const ATTENTION_FILE_BUDGET = 60;

export function attention(store, snap, { projection = null, policies = {}, companyDir = null,
  taskBudget = ATTENTION_TASK_BUDGET, fileBudget = ATTENTION_FILE_BUDGET } = {}) {
  const items = [];
  const push = (it) => items.push({ ...it, ...NO_CONTROL });
  const budget = { tasks_examined: 0, tasks_not_examined: 0, files_read: 0, files_not_read: 0 };

  // 1. Business gates the founder has not answered. These are the EXISTING approval gates; the dashboard must not
  //    weaken or shortcut them, so they are shown and nothing more.
  //    Reviewer B, finding 4: a projection is store-wide, so a gate from an earlier sprint used to appear as this
  //    sprint's problem. Gates whose row records no sprint at all are still shown — an unanswered gate is a real
  //    unanswered gate — but each item says which sprint it belongs to.
  const gatesHere = pendingGates(projection, snap.sprint_id);
  for (const g of [...gatesHere.this_sprint, ...gatesHere.unattributed]) {
    push({ id: `gate:${g.event_id}`, severity: "founder_decision", kind: "pending_business_gate",
      what_happened: `${g.agent_type ?? g.claimed_agent ?? "an agent"} called the gated action ${g.action} and the turn is waiting for a decision.`,
      why_it_needs_attention: "A gated action does not run until the founder approves it. Nothing has happened yet, and nothing will.",
      agents: [g.claimed_agent ?? g.agent_type].filter(Boolean),
      evidence: [{ type: "event", ref: g.event_id }], recorded_at: g.ts, summary: g.summary ?? null,
      sprint_of_record: g.sprint_id ?? "none recorded — this gate was raised before a sprint began",
      available_action: "Answer the approval prompt in the Claude Code session that raised it. Approving runs the action; denying records a denial.",
      reversible: "Approving a real side effect (a deployment, an email, a charge) is not reversible. Denying is recorded and the agent may retry." });
  }

  // 2. Escalations the agents could not settle themselves.
  for (const x of snap.escalations.filter((e) => C.isUnsettled(e))) {
    push({ id: `escalation:${x.escalation_id}`, severity: x.state === "AWAITING_FOUNDER" ? "founder_decision" : "blocked", kind: "unsettled_escalation",
      what_happened: `Escalation ${x.escalation_id} on task ${x.task_id} is ${x.state}. It was opened by ${x.opened_by ?? "(not recorded)"} with ${(x.positions ?? []).length} recorded position(s).`,
      why_it_needs_attention: x.state === "AWAITING_FOUNDER"
        ? "An agent recorded that this needs the founder's decision. Deferring or resolving it on the agents' behalf was explicitly declined."
        : `An unsettled escalation blocks a \`completed\` close on task ${x.task_id} and stops further wake-ups on it.`,
      // Reviewer B, finding 8: the recorded position shape is {agent, position, evidence_refs, ...}
      // (mcp/collaboration.js:681). Reading `p.by` made filter(Boolean) delete every position holder, so the
      // item counted "2 recorded position(s)" and then named only the opener.
      agents: [x.opened_by, ...(x.positions ?? []).map((p) => p.agent ?? p.by)].filter(Boolean),
      evidence: [{ type: "event", ref: x.escalation_event ?? null }, ...(x.evidence_refs ?? []).map((r) => ({ type: "event", ref: r }))].filter((e) => e.ref),
      recorded_at: x.created_at, question: x.question ?? null, missing_information: x.missing_information ?? null,
      recommended_action: x.recommended_action ?? null, founder_approval_required: Boolean(x.founder_approval_required),
      available_action: "Atlas records the outcome with resolve_escalation (Atlas-only). The founder's decision is relayed through that tool so it lands in the audit trail.",
      reversible: "The resolution is an appended record. It can be superseded by a later escalation but not erased." });
  }

  // 3. Messages nobody ever retrieved whose transport has run out. This is the Phase 4.5 demo B run 2 failure.
  for (const m of snap.messages) {
    const d = deliveryOf(snap, m.message_id);
    const lab = deliveryLabel(m, d);
    if (!lab.stalled) continue;
    push({ id: `stalled:${m.message_id}`, severity: "blocked", kind: "stalled_message",
      what_happened: `${m.type} ${m.message_id} from ${m.sender?.address} to ${m.recipient?.address} is still QUEUED while its transport is ${lab.transport_state}. ${lab.delivery_attempts} of ${policies.transport?.max_attempts_per_message ?? "?"} delivery attempts were spent.`,
      why_it_needs_attention: "The recipient never read it. Anything waiting on this answer — a contribution request, a review — cannot proceed, and no daemon will retry: coordination only happens inside an active Atlas session.",
      agents: [m.sender?.address, m.recipient?.address].filter(Boolean),
      evidence: [{ type: "event", ref: m.envelope_event }, ...(d?.claims ?? []).map((c) => ({ type: "claim", ref: c.claim_id }))],
      recorded_at: m.created_at, task_id: m.task_id, thread_id: m.thread_id, delivery: lab,
      available_action: "Atlas can claim another wake-up with transport_claim if attempts remain, or escalate. Both require a running Atlas session.",
      reversible: "Yes — a further wake-up attempt changes nothing already recorded." });
  }

  // 4. Transport that failed or was abandoned, including a message the coordinator gave up on.
  for (const d of snap.deliveries.filter((x) => x.abandoned || x.escalations.length)) {
    const m = messageOf(snap, d.message_id);
    const to = d.recipient?.address ?? m?.recipient?.address ?? "(not recorded)";
    push({ id: `transport:${d.message_id}`, severity: "founder_decision", kind: "transport_escalated",
      what_happened: `Delivery of ${d.message_id} to ${to} was escalated to the founder${d.abandoned ? " and abandoned by the coordinator" : ""}. Reasons recorded: ${(d.escalations ?? []).map((e) => e.reason).join("; ") || "(none recorded)"}.`,
      why_it_needs_attention: "The transport layer stopped trying. Nothing will reach this recipient without a decision.",
      agents: [m?.sender?.address, to].filter(Boolean),
      evidence: (d.escalations ?? []).map((e) => ({ type: "event", ref: e.event_id })).filter((e) => e.ref),
      recorded_at: d.last_failure_at ?? null, message_state: m?.state ?? null,
      available_action: "Decide whether the work this message carried still matters. Atlas can re-send a fresh message or escalate the underlying question.",
      reversible: "Yes — the abandoned record stays, and a new message is a new record." });
  }

  // 5. Acceptances that no longer describe the deliverable. Two distinct failures: a later revision nobody accepted,
  //    and bytes on disk that changed after the acceptance. The second is checked by reading the file.
  for (const a of snap.artifacts) {
    let disk;
    if (budget.files_read < fileBudget) { disk = C.diskStateOf(companyDir, a, policies.collaboration ?? null); budget.files_read++; }
    else { budget.files_not_read++; disk = { checked: false, reason: `this page read ${fileBudget} artifact files and stopped there; open the artifact to have its bytes checked` }; }
    // S-OBJ-1: the mailbox is read here too. A recorded objection against the revision that was accepted is a
    // third distinct failure, and it is the one a founder would otherwise have had to open every artifact to
    // find. It does not revoke the acceptance; it means the acceptance is not the whole record.
    const acc = acceptanceState(a, disk, { messages: snap.messages });
    const broken = ["stale", "superseded"].includes(acc.state);
    if (!broken && !acc.disputed) continue;
    const objs = acc.disputes.against_accepted_revision;
    const disputeSentence = acc.disputed
      ? ` ${objs.length} recorded objection(s) against revision ${acc.accepted_revision} ${objs.length === 1 ? "is" : "are"} on the record`
        + `${acc.disputes.unanswered ? `, ${acc.disputes.unanswered} of them unanswered` : ", all answered"}`
        + `: ${objs.map((o) => `${o.type} from ${o.by} (${o.delivery_state})`).join("; ")}.`
      : "";
    push({ id: `acceptance:${a.artifact_id}`, severity: "degraded",
      kind: broken ? (acc.state === "stale" ? "acceptance_stale" : "acceptance_superseded") : "acceptance_disputed",
      what_happened: (acc.state === "stale"
        ? `${a.path} was accepted at revision ${acc.accepted_revision} by ${acc.accepted_by}, but the file on disk no longer matches those bytes.`
        : acc.state === "superseded"
          ? `${a.path} was accepted at revision ${acc.accepted_revision} by ${acc.accepted_by}; revision ${acc.current_revision} by ${acc.current_author} has not been accepted by a non-author.`
          : `${a.path} was accepted at revision ${acc.accepted_revision} by ${acc.accepted_by}.`) + disputeSentence,
      why_it_needs_attention: broken
        ? "The approval on record does not cover what the file now says. A reviewed deliverable that changed afterwards is not a reviewed deliverable."
        : "An acceptance and an objection to the same revision are both on the record. The acceptance stands — review_revision verdicts are per-revision and terminal — but it is not the whole record of what the agents said, and nothing resolved the disagreement.",
      agents: [acc.accepted_by, acc.current_author, ...objs.map((o) => o.by)].filter(Boolean),
      evidence: [{ type: "event", ref: acc.accepted_event }, ...objs.map((o) => ({ type: "message", ref: o.message_id }))].filter((e) => e.ref),
      recorded_at: acc.accepted_at, label: acc.label, reason: acc.reason, on_disk: disk,
      disputed: acc.disputed, objections: objs,
      available_action: broken
        ? "Have the change recorded as a revision and reviewed again (record_revision → review_revision). A closed task refuses further records, so this may need a new task."
        : "Read the objection(s) and either have them answered or escalate the disagreement. There is no un-accept action: a further revision and review are the way a verdict is superseded.",
      reversible: broken
        ? "Nothing is overwritten: a further revision and review are additional records."
        : "Nothing is overwritten: the acceptance and the objection both stay on the record." });
  }

  // 6. Open tasks whose dependencies the store cannot show were met.
  for (const t of snap.tasks.filter((x) => !x.closed)) {
    if (budget.tasks_examined >= taskBudget) { budget.tasks_not_examined++; continue; }
    budget.tasks_examined++;
    const v = C.verifyTask(store, t, { artifacts: snap.artifacts.filter((a) => a.task_id === t.task_id),
      escalations: snap.escalations.filter((e) => e.task_id === t.task_id), messages: snap.messages,
      companyDir, policy: policies.collaboration ?? null });
    if (!v.gaps.length) continue;
    push({ id: `task:${t.task_id}`, severity: "blocked", kind: "open_task_with_gaps",
      what_happened: `Task ${t.task_id} (owner ${t.owner}) is still OPEN with ${v.gaps.length} unmet dependenc${v.gaps.length === 1 ? "y" : "ies"}: ${v.gaps.map((g) => `${g.kind} ${g.state ?? ""}`.trim()).join(", ")}.`,
      why_it_needs_attention: "These are exactly the checks a `completed` close would have to pass. Until they are met the task cannot close as completed.",
      agents: [...new Set([t.owner, t.opened_by, ...(t.requests ?? []).flatMap((r) => [r.by, r.to])])].filter(Boolean),
      evidence: [{ type: "event", ref: t.task_event }].filter((e) => e.ref),
      recorded_at: t.created_at, objective: t.objective, gaps: v.gaps, unchecked: v.unchecked,
      available_action: "Either the work finishes and the gaps close, or Atlas closes the task honestly as completed_unverified / blocked with the gaps recorded.",
      reversible: "A close is final for the task; the record of why is permanent." });
  }

  // 7. Disagreement pressure: agents arguing past the policy limit without a resolution marker.
  const cap = policies.messaging?.max_unresolved_disagreements ?? M.DEFAULT_POLICY.max_unresolved_disagreements;
  for (const t of snap.tasks) {
    const u = unresolvedDisagreements(snap, t.task_id);
    if (u.messages.length < cap) continue; // the same at_limit test C.disagreementPressure applies
    push({ id: `disagreement:${t.task_id}`, severity: "blocked", kind: "unresolved_disagreements",
      what_happened: `Task ${t.task_id} has ${u.messages.length} unresolved DISAGREEMENT message(s) and the policy limit is ${cap}.`,
      why_it_needs_attention: "At the limit the server refuses further disagreements on this task: the agents must escalate or settle it. Without a decision the task stalls.",
      agents: [...new Set(u.messages.map((m) => m.sender?.address).filter(Boolean))],
      evidence: u.messages.map((m) => ({ type: "event", ref: m.envelope_event })),
      recorded_at: u.messages.at(-1)?.created_at ?? null, message_ids: u.messages.map((m) => m.message_id),
      available_action: "An agent escalates (escalate), or Atlas resolves the escalation once one exists.",
      reversible: "Yes — nothing is blocked permanently." });
  }

  // 8. Specialist instances whose state the runtime never confirmed.
  for (const i of snap.instances.filter((x) => R.isPhantom(x))) {
    push({ id: `instance:${i.instance_id}`, severity: "degraded", kind: "phantom_instance",
      what_happened: `Instance ${i.instance_id} (${i.role_id}) is ${i.state}, but no runtime ever confirmed that its process stopped. Runtime ${i.runtime_agent_id} was bound to it.`,
      why_it_needs_attention: "The state was inferred from the absence of a stop, not reported by the runtime, so the system cannot tell whether that invocation is still running. The slot stays occupied until the stop is confirmed or the instance is retired.",
      agents: [i.requesting_agent].filter(Boolean),
      evidence: [{ type: "event", ref: i.result_ref }].filter((e) => e.ref), recorded_at: i.updated_at,
      available_action: "Atlas calls transport_reconcile / the recruitment reconciliation, or cancels the instance (cancel_specialist).",
      reversible: "Yes — a cancelled instance's history is preserved and a new instance can be recruited." });
  }

  // 9. Fold anomalies: rows the folds refused to apply. These are integrity signals, not activity.
  const anomalies = [
    ...snap.messages.flatMap((m) => (m.anomalies ?? []).map((an) => ({ where: `message ${m.message_id}`, ...an }))),
    ...snap.tasks.flatMap((t) => (t.anomalies ?? []).map((an) => ({ where: `task ${t.task_id}`, ...an }))),
    ...snap.artifacts.flatMap((a) => (a.anomalies ?? []).map((an) => ({ where: `artifact ${a.artifact_id}`, ...an }))),
  ];
  if (anomalies.length) {
    push({ id: "anomalies", severity: "informational", kind: "fold_anomalies",
      what_happened: `${anomalies.length} store row(s) were recorded but not applied to any projection (duplicate envelopes, invalid state transitions, records that arrived before the entity they belong to).`,
      why_it_needs_attention: "Nothing is lost — the rows are still in the store — but something wrote a record the state machine refused. Worth reading before trusting a count.",
      agents: [], evidence: anomalies.map((an) => ({ type: "event", ref: an.event_id })).filter((e) => e.ref),
      recorded_at: null, anomalies,
      available_action: "Read the rows. No corrective write exists, and none should: the store is append-only and history is not rewritten to tidy a view.",
      reversible: "Not applicable — nothing is being changed." });
  }

  // An examination this page could not afford is reported as an item of its own, because "nothing needs you" and
  // "I stopped looking" must never render the same way.
  if (budget.tasks_not_examined || budget.files_not_read) {
    push({ id: "budget", severity: "informational", kind: "incomplete_examination",
      what_happened: `This page checked ${budget.tasks_examined} open task(s) and read ${budget.files_read} artifact file(s), then stopped at its budget. `
        + `${budget.tasks_not_examined} open task(s) were not dependency-checked and ${budget.files_not_read} artifact file(s) were not read.`,
      why_it_needs_attention: "The list below is therefore not known to be complete. A dependency gap or an artifact changed after approval could exist among the records this page did not examine.",
      agents: [], evidence: [], recorded_at: snap.as_of,
      available_action: "Open the Tasks and Artifacts views, which examine one record at a time, or narrow the sprint. The budget exists so one page load cannot turn into hundreds of store scans and file reads.",
      reversible: "Not applicable — nothing is being changed.", budget });
  }

  const order = { founder_decision: 0, blocked: 1, degraded: 2, informational: 3 };
  items.sort((a, b) => order[a.severity] - order[b.severity] || String(a.id).localeCompare(String(b.id)));
  return { items, counts: Object.fromEntries(SEVERITIES.map((s) => [s, items.filter((i) => i.severity === s).length])),
    by_kind: Object.fromEntries(ATTENTION_KINDS.map((k) => [k, items.filter((i) => i.kind === k).length])),
    total: items.length, examination: { ...budget, task_budget: taskBudget, file_budget: fileBudget,
      complete: !budget.tasks_not_examined && !budget.files_not_read },
    gates_scope: gatesHere.scope,
    gates_in_other_sprints: gatesHere.other_sprints.length,
    empty_state: items.length ? null : "Nothing needs the founder. Every recorded gate is answered, every escalation is settled, every message was retrieved, and every accepted revision still matches the file on disk.",
    authority_note: "This panel reports. It cannot approve, retry or override anything: Mission Control has no mutation endpoint, and the existing approval gates stay where they are." };
}
