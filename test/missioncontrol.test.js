// Phase 4.8 — Mission Control read models (mcp/missioncontrol.js, ADR-010).
//
// EVIDENCE LABELS, as in test/collaboration.test.js. [pure] tests build store rows in the exact shape the
// production writers emit, fold them with the project's OWN folds, and assert what the read models derive; no
// server and no runtime is involved. [fixture] tests drive the real MCP server (mcp/actions.js) over stdio
// through test/helpers/collab-fixture.js, so every row they read was written by the real tools — but a passing
// fixture is never a claim about the Claude Code runtime. [runtime-evidence] tests would verify artefacts a real
// headless run left behind; this suite has none, because the Phase 4.4/4.5 demo stores were scratch directories
// that no longer exist (stated in the Phase 4.8 report's limitations, not papered over here).
//
// What this suite is for, in the words of the phase mandate's §8: that message states render correctly, that
// transport receipts are never confused with delivery, that agent identities stay distinct, that accepted
// revisions are identified and drift is visible, that missing evidence is not invented, that simulated outcomes
// are labelled, that no body or payload leaks through a view that should not carry one, and that the module
// survives an empty store, rows that arrive before the entity they belong to, duplicates, refused transitions
// and long conversations. Nothing here writes a row: every function under test is a viewer.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { sha256 } from "../mcp/common.js";
import * as M from "../mcp/messaging.js";
import * as T from "../mcp/transport.js";
import * as C from "../mcp/collaboration.js";
import * as R from "../mcp/recruitment.js";
import * as REG from "../mcp/registry.js";
import * as MC from "../mcp/missioncontrol.js";
import { fixture, withF, LONG, PRICING_V1 } from "./helpers/collab-fixture.js";

// ---------- [pure] scaffolding: rows in the shape the real writers emit ----------
const SPRINT = "sprint-2026-11-04-mc-unit";
const OTHER_SPRINT = "sprint-2026-11-04-mc-other";
const T0 = Date.parse("2026-11-04T09:00:00.000Z");
let SEQ = 0;
const resetSeq = () => { SEQ = 0; };

function row(o = {}) {
  SEQ += 1;
  const base = { seq: SEQ, id: `ev${String(SEQ).padStart(4, "0")}`, ts: new Date(T0 + SEQ * 1000).toISOString(),
    kind: "lifecycle", sprint_id: SPRINT, task_id: null, action: null, mode: null, lifecycle: null,
    verification: null, agent_type: null, agent_id: null, attribution: "hook", claimed_agent: null,
    idempotency_key: null, correlation_id: null, causation_id: null, artifact_hash: null, evidence: [] };
  const r = { ...base, ...o };
  r.payload = o.payload ?? {};
  return r;
}

// A faithful miniature of the store's read API: the only three filters mcp/missioncontrol.js and the folds it
// calls ever pass (kind, sprintId, correlationId) plus the sinceSeq cursor and the limit.
const fakeStore = (rows) => ({
  events({ kind = null, sprintId = null, correlationId = null, sinceSeq = 0, limit = 1e9 } = {}) {
    return rows.filter((e) => (!kind || e.kind === kind) && (!sprintId || e.sprint_id === sprintId)
      && (!correlationId || e.correlation_id === correlationId) && e.seq > sinceSeq).slice(0, limit);
  },
  // Phase 4.9 finding S-VIS-1: the narrow kind:"action" query snapshot() now uses. The miniature has to stay
  // faithful, or every [pure] test below would quietly exercise the "outcomes were not read" fallback instead
  // of the real join, and the join would be covered by nothing.
  actionOutcomes({ sprintId = null, limit = null } = {}) {
    return rows.filter((e) => e.kind === "action" && (!sprintId || e.sprint_id === sprintId))
      .sort((a, b) => a.seq - b.seq)
      .map((e) => ({ seq: e.seq, correlation_id: e.correlation_id, action: e.action, lifecycle: e.lifecycle, error: e.payload?.error ?? null }))
      .slice(0, limit ?? Infinity);   // B-H5: null means every row, as in the real store
  },
  // Phase 4.9 finding B-H5: scan() now pages through the log instead of taking a single capped read, so the
  // miniature grows the same three methods. They are built on its own events() with a seq cursor, exactly as
  // the real store builds them, rather than returning `rows` directly - a shortcut here would mean the paging
  // itself (the cursor arithmetic that must skip no row and serve none twice) was covered by nothing.
  *eventPages({ pageSize = 50_000, ...f } = {}) {
    let cursor = f.sinceSeq ?? 0;
    for (;;) {
      const page = this.events({ ...f, sinceSeq: cursor, limit: pageSize });
      if (!page.length) return;
      yield page;
      if (page.length < pageSize) return;
      cursor = page[page.length - 1].seq;
    }
  },
  *eachEvent(opts = {}) { for (const page of this.eventPages(opts)) yield* page; },
  allEvents(opts = {}) { const out = []; for (const p of this.eventPages(opts)) out.push(...p); return out; },
});

const MSG = (n) => `msg-${String(n).padStart(16, "0").replace(/0/g, "a")}`.slice(0, 20);
const mid = (s) => `msg-${sha256(s).slice(0, 16)}`;
const tid = (s) => `thr-${sha256(s).slice(0, 16)}`;
const aid = (s) => `art-${sha256(s).slice(0, 16)}`;
const iid = (s) => `inst-${sha256(s).slice(0, 16)}`;
const cid = (s) => `clm-${sha256(s).slice(0, 16)}`;

// One message envelope plus its state rows and transport receipts, exactly as mcp/messaging.js writes them.
function messageRows({ id, type = "QUESTION", from = "finance", to = "strategy", task = "pricing",
  thread = tid("t1"), body = "A question about the unit economics.", parent = null, evidence_refs = [],
  disputes = null, states = [], receipts = [], sprint = SPRINT } = {}) {
  const out = [row({ action: M.MESSAGE_ACTION, sprint_id: sprint, task_id: task, correlation_id: `msg:${id}`,
    agent_type: from, agent_id: `a${sha256(from).slice(0, 16)}`,
    payload: { event: "message", message_id: id, thread_id: thread, sprint_id: sprint, task_id: task, type,
      sender: { address: from, kind: from.startsWith("inst-") ? "instance" : "role", role_id: from, runtime_agent_id: `a${sha256(from).slice(0, 16)}` },
      recipient: { address: to, kind: to.startsWith("inst-") ? "instance" : "role" },
      body, body_sha256: sha256(body), body_chars: body.length, parent_message_id: parent,
      depth: parent ? 1 : 0, evidence_refs, disputes } })];
  for (const s of states) out.push(row({ action: M.MESSAGE_ACTION, sprint_id: sprint, task_id: task,
    correlation_id: `msg:${id}`, agent_type: s.by ?? to, agent_id: `a${sha256(String(s.by ?? to)).slice(0, 16)}`,
    payload: { event: "message_state", message_id: id, state: s.state, from: s.from ?? null,
      by: s.by ?? to, method: s.method ?? "read_message", runtime_agent_id: `a${sha256(String(s.by ?? to)).slice(0, 16)}` } }));
  for (const rc of receipts) out.push(row({ action: M.MESSAGE_ACTION, sprint_id: sprint, task_id: task,
    correlation_id: `msg:${id}`, attribution: "system",
    payload: { event: "message_receipt", message_id: id, kind: rc.kind ?? "runtime_accepted",
      claim_id: rc.claim_id ?? null, mechanism: rc.mechanism ?? "agent_launch",
      runtime_agent_id: rc.runtime_agent_id ?? null, message_state: "QUEUED",
      note: "the runtime accepted the wake-up" } }));
  return out;
}

// One delivery's transport rows. `steps` names the milestones to emit, in the order given, so a test can
// reproduce both the launch order and the resume order the Phase 4.5 record actually contains.
function transportRows({ messageId, claim = cid("c1"), attempt = 1, recipient = { address: "strategy", kind: "role" },
  steps = [], mechanism = "agent_launch", runtime = "a0123456789abcde", task = "pricing", sprint = SPRINT,
  expires = "2026-11-04T09:10:00.000Z", escalations = [], abandon = false, batchedUnder = null } = {}) {
  const out = [];
  const push = (payload, extra = {}) => out.push(row({ action: T.TRANSPORT_ACTION, sprint_id: sprint,
    task_id: task, correlation_id: `dlv:${messageId}`, attribution: "system", ...extra,
    payload: { message_id: messageId, claim_id: claim, ...payload } }));
  if (batchedUnder) { push({ event: "transport_batched", primary_message_id: batchedUnder }); return out; }
  push({ event: "transport_claim", attempt, mechanism, recipient, target: { kind: "role", role_id: recipient.address },
    instruction: "(the exact call to make)", prompt_sha256: sha256("prompt"), covers: [messageId],
    expires_at: expires, by: M.ATLAS, session_id: "S-test" });
  for (const s of steps) {
    if (s === "requested") push({ event: "transport_launch_requested", mechanism, tool_use_id: "tu-1", session_id: "S-test" });
    else if (s === "bound") push({ event: "transport_launch_bound", runtime_agent_id: runtime });
    else if (s === "started") push({ event: "transport_runtime_started", runtime_agent_id: runtime });
    else if (s === "accepted") push({ event: "transport_accepted", runtime_agent_id: runtime });
    else if (s === "settled") push({ event: "transport_settled", outcome: "retrieved", runtime_agent_id: runtime, evidence_event: "ev-read" });
    else if (s === "failed") push({ event: "transport_failed", reason: "the wake-up call was refused", retryable: true, by: M.ATLAS });
    else if (s === "expired") push({ event: "transport_expired", reason: "claim expired before it was executed" });
    else throw new Error(`unknown transport step ${s}`);
  }
  for (const e of escalations) push({ event: "transport_escalated", reason: e, abandon });
  return out;
}

const foldOne = (rows, prefix, fold) => fold(rows.filter((e) => e.correlation_id?.startsWith(prefix)));
const labelOf = (rows, id) => MC.deliveryLabel(foldOne(rows, `msg:${id}`, M.foldMessage), foldOne(rows, `dlv:${id}`, T.foldDelivery));

// ---------- [pure] view C: two state machines, never one ----------
describe("[pure] delivery label — a transport receipt is not a delivery", () => {
  test("a message with no transport row at all is QUEUED and says no wake-up was made", () => {
    resetSeq();
    const id = mid("queued");
    const l = labelOf(messageRows({ id }), id);
    assert.equal(l.label, "QUEUED");
    assert.equal(l.message_state, "QUEUED");
    assert.equal(l.transport_state, "none");
    assert.equal(l.wake_up_call_made, false);
    assert.equal(l.claims, 0);
    assert.equal(l.delivery_attempts, 0);
    assert.equal(l.stalled, false);
  });

  test("a claim nobody executed is TRANSPORT REQUESTED and spends no delivery attempt", () => {
    resetSeq();
    const id = mid("claimed");
    const rows = [...messageRows({ id }), ...transportRows({ messageId: id, steps: [] })];
    const l = labelOf(rows, id);
    assert.equal(l.label, "TRANSPORT REQUESTED");
    assert.equal(l.transport_state, "claimed");
    assert.equal(l.claims, 1);
    assert.equal(l.claim_ordinal, 1);
    assert.equal(l.wake_up_call_made, false);
    assert.equal(l.delivery_attempts, 0, "claiming is not delivering: no attempt was spent");
    assert.match(l.note, /never made/);
  });

  test("an admitted wake-up call spends one attempt and is still only TRANSPORT REQUESTED", () => {
    resetSeq();
    const id = mid("requested");
    const l = labelOf([...messageRows({ id }), ...transportRows({ messageId: id, steps: ["requested"] })], id);
    assert.equal(l.label, "TRANSPORT REQUESTED");
    assert.equal(l.wake_up_call_made, true);
    assert.equal(l.delivery_attempts, 1);
    assert.equal(l.note, null);
  });

  test("RUNTIME STARTED and RUNTIME ACCEPTED both say in words that they are not a delivery", () => {
    resetSeq();
    const a = mid("started"), b = mid("accepted");
    const la = labelOf([...messageRows({ id: a }), ...transportRows({ messageId: a, claim: cid("ca"), steps: ["requested", "bound", "started"] })], a);
    const lb = labelOf([...messageRows({ id: b }), ...transportRows({ messageId: b, claim: cid("cb"), steps: ["requested", "bound", "started", "accepted"] })], b);
    assert.equal(la.label, "RUNTIME STARTED");
    assert.equal(lb.label, "RUNTIME ACCEPTED");
    for (const l of [la, lb]) {
      assert.equal(l.message_state, "QUEUED", "the recipient has not read anything");
      assert.equal(l.delivered_at, null);
      assert.match(l.note, /transport receipt, NOT a delivery/);
    }
  });

  test("a settled transport with outcome `retrieved` is still not DELIVERED", () => {
    resetSeq();
    const id = mid("settled-only");
    const l = labelOf([...messageRows({ id }), ...transportRows({ messageId: id, steps: ["requested", "bound", "started", "accepted", "settled"] })], id);
    assert.equal(l.transport_state, "retrieved", "foldDelivery reports the settlement outcome");
    assert.notEqual(l.label, "DELIVERED");
    assert.equal(l.label, "RUNTIME ACCEPTED");
    assert.equal(l.message_state, "QUEUED");
  });

  test("message_receipt rows are evidence, counted separately, and change no state", () => {
    resetSeq();
    const id = mid("receipted");
    const rows = [...messageRows({ id, receipts: [{ kind: "runtime_accepted", claim_id: cid("cr") }, { kind: "runtime_started", claim_id: cid("cr") }] }),
      ...transportRows({ messageId: id, claim: cid("cr"), steps: ["requested", "bound", "started", "accepted"] })];
    const m = foldOne(rows, `msg:${id}`, M.foldMessage);
    assert.equal(m.state, "QUEUED");
    assert.equal(m.receipts.length, 2);
    assert.equal(m.anomalies.length, 0, "a receipt is a known event, not an anomaly");
    assert.equal(MC.deliveryLabel(m, foldOne(rows, `dlv:${id}`, T.foldDelivery)).receipts, 2);
  });

  test("DELIVERED appears only when a message_state row says so", () => {
    resetSeq();
    const id = mid("delivered");
    const l = labelOf([...messageRows({ id, states: [{ state: "DELIVERED", from: "QUEUED", by: "strategy" }] }),
      ...transportRows({ messageId: id, steps: ["requested", "bound", "started", "accepted", "settled"] })], id);
    assert.equal(l.label, "DELIVERED");
    assert.ok(l.delivered_at);
    assert.equal(l.note, null);
  });

  test("ACKNOWLEDGED outranks every transport state", () => {
    resetSeq();
    const id = mid("acked");
    const l = labelOf([...messageRows({ id, states: [{ state: "DELIVERED", by: "strategy" }, { state: "ACKNOWLEDGED", from: "DELIVERED", by: "strategy" }] }),
      ...transportRows({ messageId: id, steps: ["requested", "failed"] })], id);
    assert.equal(l.label, "ACKNOWLEDGED");
    assert.ok(l.acknowledged_at);
  });

  test("FAILED and EXPIRED come from the message's own state machine", () => {
    resetSeq();
    const f = mid("failed"), x = mid("expired");
    assert.equal(labelOf(messageRows({ id: f, states: [{ state: "FAILED", by: "reconciliation", method: "reconcile" }] }), f).label, "FAILED");
    assert.equal(labelOf(messageRows({ id: x, states: [{ state: "EXPIRED", by: "reconciliation", method: "reconcile" }] }), x).label, "EXPIRED");
  });

  test("ESCALATED when the transport layer handed the delivery to the founder", () => {
    resetSeq();
    const id = mid("escalated");
    const l = labelOf([...messageRows({ id }), ...transportRows({ messageId: id, steps: ["requested", "failed"],
      escalations: ["three attempts failed; the recipient cannot be woken"], abandon: true })], id);
    assert.equal(l.label, "ESCALATED");
    assert.equal(l.escalated, true);
    assert.equal(l.transport_state, "abandoned");
  });

  test("a QUEUED message whose transport expired is stalled, not merely queued", () => {
    resetSeq();
    const id = mid("stalled");
    const l = labelOf([...messageRows({ id }), ...transportRows({ messageId: id, steps: ["expired"] })], id);
    assert.equal(l.message_state, "QUEUED");
    assert.equal(l.transport_state, "expired");
    assert.equal(l.stalled, true);
    assert.equal(l.unexecuted_claims, 1, "the claim died without a launch, so the budget was not spent on it");
    // This is the shape of Phase 4.5 Demo B run 2: claim clm-9cf49993f7cc1f83 expired at 08:33:31.982Z
    // without ever being executed, and msg-3feebb87f235a54b stayed QUEUED. The note says which of the two
    // failures happened rather than reporting a bare stall.
    assert.match(l.note, /never made/);

    // A claim that WAS executed and then expired stalls for the other reason, and says so.
    const id2 = mid("stalled-after-launch");
    const l2 = labelOf([...messageRows({ id: id2 }), ...transportRows({ messageId: id2, claim: cid("c-sal"), steps: ["requested", "bound", "expired"] })], id2);
    assert.equal(l2.stalled, true);
    assert.equal(l2.wake_up_call_made, true);
    assert.equal(l2.unexecuted_claims, 0);
    assert.match(l2.note, /never retrieved this message/);
  });

  test("a batched message records the wake-up that covered it and claims no delivery", () => {
    resetSeq();
    const primary = mid("primary"), id = mid("batched");
    const l = labelOf([...messageRows({ id }), ...transportRows({ messageId: id, batchedUnder: primary })], id);
    assert.equal(l.label, "QUEUED");
    assert.equal(l.claims, 0);
    assert.deepEqual(l.batched_under, [primary]);
  });

  test("the milestone is read from the timestamps that exist, not from claim.state", () => {
    resetSeq();
    // Two claims: the first failed without reaching a runtime, the second was accepted. The newest milestone
    // across claims is what the founder sees; a per-claim ladder would report the failure.
    const id = mid("two-claims");
    const rows = [...messageRows({ id }),
      ...transportRows({ messageId: id, claim: cid("x1"), attempt: 1, steps: ["failed"] }),
      ...transportRows({ messageId: id, claim: cid("x2"), attempt: 2, steps: ["requested", "bound", "started", "accepted"] })];
    const d = foldOne(rows, `dlv:${id}`, T.foldDelivery);
    assert.equal(d.claims.length, 2);
    assert.equal(d.claims[0].state, "failed");
    const l = MC.deliveryLabel(foldOne(rows, `msg:${id}`, M.foldMessage), d);
    assert.equal(l.label, "RUNTIME ACCEPTED");
    assert.equal(l.claim_ordinal, 2);
    assert.equal(l.delivery_attempts, 1, "only the executed claim spent an attempt");
    assert.equal(l.unexecuted_claims, 1);
    assert.equal(l.stalled, false);
  });

  test("every label the function can produce is declared in DELIVERY_LABELS", () => {
    resetSeq();
    const produced = new Set();
    const cases = [
      [{}, []], [{}, [[]]], [{}, [["requested"]]], [{}, [["requested", "bound", "started"]]],
      [{}, [["requested", "bound", "started", "accepted"]]],
      [{ states: [{ state: "DELIVERED", by: "strategy" }] }, []],
      [{ states: [{ state: "DELIVERED", by: "strategy" }, { state: "ACKNOWLEDGED", from: "DELIVERED", by: "strategy" }] }, []],
      [{ states: [{ state: "FAILED", by: "reconciliation" }] }, []],
      [{ states: [{ state: "EXPIRED", by: "reconciliation" }] }, []],
    ];
    cases.forEach(([mo, steps], i) => {
      const id = mid(`sweep-${i}`);
      const rows = [...messageRows({ id, ...mo }), ...steps.flatMap((s, j) => transportRows({ messageId: id, claim: cid(`s${i}-${j}`), attempt: j + 1, steps: s }))];
      produced.add(labelOf(rows, id).label);
    });
    const esc = mid("sweep-esc");
    produced.add(labelOf([...messageRows({ id: esc }), ...transportRows({ messageId: esc, steps: ["requested", "failed"], escalations: ["gave up"], abandon: true })], esc).label);
    assert.ok(produced.size >= 8, `expected most of the nine states to be reachable, got ${[...produced].join(", ")}`);
    for (const l of produced) assert.ok(MC.DELIVERY_LABELS.includes(l), `${l} is not a declared label`);
  });

  test("a refused state transition is recorded as an anomaly and never applied", () => {
    resetSeq();
    const id = mid("bad-transition");
    const rows = messageRows({ id, states: [
      { state: "ACKNOWLEDGED", by: "strategy" },
      { state: "DELIVERED", from: "ACKNOWLEDGED", by: "strategy" }, // ACKNOWLEDGED is terminal
    ] });
    const m = foldOne(rows, `msg:${id}`, M.foldMessage);
    assert.equal(m.state, "ACKNOWLEDGED");
    assert.equal(m.anomalies.length, 1);
    assert.equal(m.anomalies[0].event, "invalid_state_row_ignored");
    assert.equal(MC.deliveryLabel(m, null).label, "ACKNOWLEDGED");
  });
});

// ---------- [pure] view E: accepted-at revision vs current revision ----------
function artifactRows({ id = aid("a1"), display = "company/pricing.md", task = "pricing", sprint = SPRINT,
  author = "finance", revisions = [], reviews = [] } = {}) {
  const corr = C.ART_CORR(id);
  const out = [row({ action: C.ARTIFACT_ACTION, sprint_id: sprint, task_id: task, correlation_id: corr,
    agent_type: author, agent_id: `a${sha256(author).slice(0, 16)}`,
    payload: { event: "artifact_registered", artifact_id: id, path: display, by: author,
      content_sha256: sha256("v0"), bytes: 100, excerpt: "the original text", note: null, evidence_refs: [] } })];
  const authorOf = [author];
  revisions.forEach((r, i) => {
    authorOf[i + 1] = r.by;
    out.push(row({ action: C.ARTIFACT_ACTION, sprint_id: sprint, task_id: task, correlation_id: corr,
      agent_type: r.by, agent_id: `a${sha256(r.by).slice(0, 16)}`,
      payload: { event: "artifact_revised", artifact_id: id, path: display, revision: i + 1, by: r.by,
        hash_before: sha256(i === 0 ? "v0" : `v${i}`), content_sha256: sha256(`v${i + 1}`),
        bytes_before: 100 + i * 50, bytes: 150 + i * 50, excerpt: "the revised text",
        summary: r.summary ?? "addressed the findings", responds_to: r.responds_to ?? [], evidence_refs: [] } }));
  });
  for (const rv of reviews) out.push(row({ action: C.ARTIFACT_ACTION, sprint_id: sprint, task_id: task, correlation_id: corr,
    agent_type: rv.by, agent_id: `a${sha256(rv.by).slice(0, 16)}`,
    payload: { event: "revision_reviewed", artifact_id: id, path: display, revision: rv.revision, by: rv.by,
      author: authorOf[rv.revision], verdict: rv.verdict, findings: rv.findings ?? null,
      decision_message_id: rv.message ?? null } }));
  return out;
}
const foldArt = (rows) => C.foldArtifact(rows);
const DISK_MATCH = { checked: true, exists: true, matches_record: true, disk_sha256: "x", disk_bytes: 1 };
const DISK_DRIFT = { checked: true, exists: true, matches_record: false, disk_sha256: "y", disk_bytes: 2 };

describe("[pure] artifact acceptance — accepted at revision X, current revision Y", () => {
  test("a registered original nobody reviewed is unreviewed, and says who has not reviewed it", () => {
    resetSeq();
    const a = MC.acceptanceState(foldArt(artifactRows({})), DISK_MATCH);
    assert.equal(a.state, "unreviewed");
    assert.equal(a.label, "NOT REVIEWED BY A NON-AUTHOR");
    assert.equal(a.accepted_revision, null);
    assert.equal(a.current_revision, 0);
    assert.equal(a.current_author, "finance");
  });

  test("an author accepting its own revision is not an acceptance", () => {
    resetSeq();
    const a = MC.acceptanceState(foldArt(artifactRows({ reviews: [{ revision: 0, by: "finance", verdict: "accepted" }] })), DISK_MATCH);
    assert.equal(a.state, "unreviewed", "an author's own verdict proves nothing");
    assert.equal(a.accepted_by, null);
  });

  test("a changes_requested verdict by a non-author is not an acceptance either", () => {
    resetSeq();
    const a = MC.acceptanceState(foldArt(artifactRows({ reviews: [{ revision: 0, by: "strategy", verdict: "changes_requested" }] })), DISK_MATCH);
    assert.equal(a.state, "unreviewed");
  });

  test("accepted by a non-author, with the file matching the record, is ACCEPTED", () => {
    resetSeq();
    const a = MC.acceptanceState(foldArt(artifactRows({ reviews: [{ revision: 0, by: "strategy", verdict: "accepted" }] })), DISK_MATCH);
    assert.equal(a.state, "accepted");
    assert.equal(a.label, "ACCEPTED");
    assert.equal(a.accepted_revision, 0);
    assert.equal(a.accepted_by, "strategy");
    assert.equal(a.current_revision, 0);
    assert.equal(a.drifted, false);
  });

  test("without a disk read the acceptance is reported as unchecked, not as clean", () => {
    resetSeq();
    const a = MC.acceptanceState(foldArt(artifactRows({ reviews: [{ revision: 0, by: "strategy", verdict: "accepted" }] })),
      { checked: false, reason: "this view was built without a company directory; the file on disk was not read" });
    assert.equal(a.state, "not_checked");
    assert.equal(a.label, "ACCEPTED — FILE NOT CHECKED");
    assert.equal(a.drifted, false, "unchecked is not the same as clean, and it is not the same as drifted either");
  });

  test("a file that changed after the approval is STALE, in exactly those words", () => {
    resetSeq();
    const a = MC.acceptanceState(foldArt(artifactRows({ reviews: [{ revision: 0, by: "strategy", verdict: "accepted" }] })), DISK_DRIFT);
    assert.equal(a.state, "stale");
    assert.equal(a.label, "ACCEPTANCE STALE — ARTIFACT CHANGED AFTER APPROVAL");
    assert.equal(a.drifted, true);
    assert.equal(a.accepted_revision, 0);
  });

  test("a later unreviewed revision supersedes the acceptance, and the recorded revisions stay distinct", () => {
    resetSeq();
    const a = MC.acceptanceState(foldArt(artifactRows({
      revisions: [{ by: "finance" }],
      reviews: [{ revision: 0, by: "strategy", verdict: "accepted" }] })), DISK_MATCH);
    assert.equal(a.state, "superseded");
    assert.equal(a.label, "ACCEPTED AT AN EARLIER REVISION");
    assert.equal(a.accepted_revision, 0);
    assert.equal(a.current_revision, 1);
    assert.notEqual(a.accepted_revision, a.current_revision);
  });

  test("superseded outranks stale, but the drift is still reported rather than hidden", () => {
    resetSeq();
    const a = MC.acceptanceState(foldArt(artifactRows({
      revisions: [{ by: "finance" }],
      reviews: [{ revision: 0, by: "strategy", verdict: "accepted" }] })), DISK_DRIFT);
    assert.equal(a.state, "superseded");
    assert.equal(a.drifted, true);
    assert.equal(a.on_disk.matches_record, false);
  });

  test("the newest non-author acceptance is the one reported", () => {
    resetSeq();
    const a = MC.acceptanceState(foldArt(artifactRows({
      revisions: [{ by: "finance" }],
      reviews: [{ revision: 0, by: "strategy", verdict: "accepted" }, { revision: 1, by: "research", verdict: "accepted" }] })), DISK_MATCH);
    assert.equal(a.state, "accepted");
    assert.equal(a.accepted_revision, 1);
    assert.equal(a.accepted_by, "research");
  });

  test("every state the function can report is declared in ACCEPTANCE_STATES", () => {
    resetSeq();
    const seen = new Set();
    for (const [opts, disk] of [
      [{}, DISK_MATCH],
      [{ reviews: [{ revision: 0, by: "strategy", verdict: "accepted" }] }, DISK_MATCH],
      [{ reviews: [{ revision: 0, by: "strategy", verdict: "accepted" }] }, DISK_DRIFT],
      [{ reviews: [{ revision: 0, by: "strategy", verdict: "accepted" }] }, { checked: false }],
      [{ revisions: [{ by: "finance" }], reviews: [{ revision: 0, by: "strategy", verdict: "accepted" }] }, DISK_MATCH],
    ]) seen.add(MC.acceptanceState(foldArt(artifactRows(opts)), disk).state);
    assert.deepEqual([...seen].sort(), ["accepted", "not_checked", "stale", "superseded", "unreviewed"]);
    for (const s of seen) assert.ok(MC.ACCEPTANCE_STATES.includes(s));
  });
});

// ---------- [pure] S-OBJ-1: an objection on the record against the revision that was accepted ----------
// Phase 4.9 finding S-OBJ-1. In the Scenario A/B demonstration store the acceptance of opportunity.md rev 3
// (seq 1408) and a DISAGREEMENT against that exact revision (seq 1671) are both durable and honest records
// that never met: the artifact view said "ACCEPTED", full stop. Nothing below revokes an acceptance —
// review_revision verdicts are per-revision and terminal, and mcp/collaboration.js has no un-accept path —
// these tests pin that the view stops being SILENT about a recorded challenge to itself.
describe("[pure] artifact acceptance — a recorded objection against the accepted revision", () => {
  const ART = aid("a1");
  const ACCEPTED = { reviews: [{ revision: 0, by: "strategy", verdict: "accepted" }] };
  const objection = ({ k = "o1", type = "DISAGREEMENT", from = "research", to = "strategy",
    body = "The pricing floor is unsupported by anything we recorded.", evidence_refs = [], disputes = null,
    parent = null, states = [] } = {}) => M.foldMessage(messageRows({ id: mid(k), type, from, to, body,
      evidence_refs, disputes, parent, states }));

  test("the mailbox not having been read is reported as unchecked, not as no objection", () => {
    resetSeq();
    const a = MC.acceptanceState(foldArt(artifactRows(ACCEPTED)), DISK_MATCH);
    assert.equal(a.disputes.checked, false, "not having looked is not the same answer as having found nothing");
    assert.equal(a.disputed, false);
    assert.deepEqual(a.disputes.against_accepted_revision, []);
    assert.match(a.disputes.reason, /did not read the mailbox/);
    assert.equal(a.label, "ACCEPTED", "an unchecked mailbox does not get to add a disclaimer to the label");
  });

  test("an empty mailbox is checked, and says so in different words from the unchecked case", () => {
    resetSeq();
    const a = MC.acceptanceState(foldArt(artifactRows(ACCEPTED)), DISK_MATCH, { messages: [] });
    assert.equal(a.disputes.checked, true);
    assert.equal(a.disputes.count, 0);
    assert.equal(a.disputed, false);
    assert.equal(a.disputes.reason, "no recorded objection names this artifact");
    assert.equal(a.label, "ACCEPTED");
  });

  test("a DISAGREEMENT naming the accepted revision makes the acceptance DISPUTED, and names the undelivered message", () => {
    resetSeq();
    const art = foldArt(artifactRows(ACCEPTED));
    const o = objection({ disputes: { artifact_id: ART, revision: 0 } }); // no state rows: never delivered
    const a = MC.acceptanceState(art, DISK_MATCH, { messages: [o] });
    assert.equal(a.state, "accepted", "the acceptance is not revoked: this view reports, it does not adjudicate");
    assert.equal(a.disputed, true);
    assert.equal(a.label, "ACCEPTED — DISPUTED BY 1 RECORDED OBJECTION(S)");
    assert.equal(a.disputes.against_accepted_revision.length, 1);
    const d = a.disputes.against_accepted_revision[0];
    assert.equal(d.message_id, o.message_id);
    assert.equal(d.type, "DISAGREEMENT");
    assert.equal(d.by, "research");
    assert.equal(d.matched_by, "disputes_field");
    assert.equal(d.exact, true);
    assert.equal(d.revision, 0);
    assert.equal(d.revision_stated, true);
    assert.equal(d.delivery_state, "QUEUED", "the objection was never delivered, and the view says which state it is in");
    assert.equal(d.delivered_at, null);
    assert.equal(d.answered, false);
    assert.equal(a.disputes.unanswered, 1);
    assert.equal(a.disputes.matched_by_time_not_revision, 0);
    assert.equal(a.disputes.matched_inexactly, 0);
    assert.match(a.reason, /NOT revoked/);
    assert.match(a.reason, /per-revision and terminal/);
  });

  test("an objection against a different revision is counted but does not dispute this acceptance, and the reason says why", () => {
    resetSeq();
    const art = foldArt(artifactRows({ revisions: [{ by: "finance" }],
      reviews: [{ revision: 1, by: "strategy", verdict: "accepted" }] }));
    const o = objection({ disputes: { artifact_id: ART, revision: 0 } });
    const a = MC.acceptanceState(art, DISK_MATCH, { messages: [o] });
    assert.equal(a.disputed, false);
    assert.equal(a.disputes.count, 1, "it is still an objection on the record, and still counted");
    assert.equal(a.disputes.all_objections.length, 1);
    assert.match(a.disputes.reason, /none bears on accepted revision 1: 1 named a different revision/);
    assert.equal(a.label, "ACCEPTED");
  });

  test("an objection citing the artifact id in evidence_refs is detected, and reported as not having stated a revision", () => {
    resetSeq();
    const art = foldArt(artifactRows(ACCEPTED));
    const o = objection({ evidence_refs: [{ type: "artifact", ref: ART }] });
    const a = MC.acceptanceState(art, DISK_MATCH, { messages: [o] });
    assert.equal(a.disputed, true);
    const d = a.disputes.against_accepted_revision[0];
    assert.equal(d.matched_by, "evidence_ref_artifact_id");
    assert.equal(d.exact, true, "the ref IS the artifact id: there is nothing inexact about it");
    assert.equal(d.revision_stated, false);
    assert.equal(d.revision, null);
    assert.equal(a.disputes.matched_by_time_not_revision, 1);
    assert.match(a.disputes.reason, /matched by having been recorded after the acceptance/);
  });

  test("an objection citing an absolute file path is detected, and the match is labelled inexact", () => {
    resetSeq();
    const art = foldArt(artifactRows(ACCEPTED));
    // The shape the one real objection this phase found actually used: an absolute path into the run's
    // company directory, which is why a path-SUFFIX tier exists at all.
    const o = objection({ evidence_refs: [{ type: "file", ref: "/private/var/folders/x/T/p49a/company/pricing.md" }] });
    const a = MC.acceptanceState(art, DISK_MATCH, { messages: [o] });
    assert.equal(a.disputed, true);
    const d = a.disputes.against_accepted_revision[0];
    assert.equal(d.matched_by, "evidence_ref_path");
    assert.equal(d.exact, false, "a suffix match could name a different file with the same trailing path");
    assert.equal(a.disputes.matched_inexactly, 1);
    assert.match(a.disputes.reason, /path suffix/);
  });

  test("an objection recorded before the acceptance is excluded: the accepting reviewer could have read it", () => {
    resetSeq();
    const o = objection({ evidence_refs: [{ type: "artifact", ref: ART }] }); // built FIRST, so its ts is earlier
    const art = foldArt(artifactRows(ACCEPTED));
    assert.ok(String(o.created_at) < String(C.verifiedBy(art, 0).at), "the fixture must really be in that order");
    const a = MC.acceptanceState(art, DISK_MATCH, { messages: [o] });
    assert.equal(a.disputed, false);
    assert.equal(a.disputes.count, 1);
    assert.match(a.disputes.reason, /1 stated no revision and was recorded before the acceptance/);
  });

  test("a reply of any type counts as answered, and the reply's own type is reported rather than assumed", () => {
    resetSeq();
    const art = foldArt(artifactRows(ACCEPTED));
    const o = objection({ disputes: { artifact_id: ART, revision: 0 } });
    const reply = M.foldMessage(messageRows({ id: mid("r1"), type: "RECOMMENDATION", from: "strategy",
      to: "research", parent: o.message_id, body: "Noted; I would rather raise the floor than re-open." }));
    const a = MC.acceptanceState(art, DISK_MATCH, { messages: [o, reply] });
    assert.equal(a.disputed, true, "an answered objection is still an objection on the record");
    const d = a.disputes.against_accepted_revision[0];
    assert.equal(d.answered, true);
    assert.deepEqual(d.answered_by, [{ message_id: reply.message_id, type: "RECOMMENDATION", by: "strategy" }]);
    assert.equal(a.disputes.unanswered, 0);
    assert.match(a.disputes.reason, /all of which have replies/);
  });

  test("a message that is not an objection type is not an objection, however it cites the artifact", () => {
    resetSeq();
    const art = foldArt(artifactRows(ACCEPTED));
    const q = objection({ type: "QUESTION", evidence_refs: [{ type: "artifact", ref: ART }] });
    const a = MC.acceptanceState(art, DISK_MATCH, { messages: [q] });
    assert.equal(a.disputes.count, 0);
    assert.equal(a.disputed, false);
    assert.deepEqual(M.OBJECTION_TYPES, ["DISAGREEMENT", "REVISION_REQUEST"]);
  });

  test("a REVISION_REQUEST disputes just as a DISAGREEMENT does", () => {
    resetSeq();
    const art = foldArt(artifactRows(ACCEPTED));
    const o = objection({ type: "REVISION_REQUEST", disputes: { artifact_id: ART, revision: 0 } });
    const a = MC.acceptanceState(art, DISK_MATCH, { messages: [o] });
    assert.equal(a.disputed, true);
    assert.equal(a.disputes.against_accepted_revision[0].type, "REVISION_REQUEST");
  });

  test("a dispute does not displace a stale or superseded acceptance item: the panel keeps the more specific kind", () => {
    resetSeq();
    const rows = [...artifactRows(ACCEPTED),
      ...messageRows({ id: mid("od"), type: "DISAGREEMENT", from: "research", to: "strategy",
        disputes: { artifact_id: ART, revision: 0 } })];
    const store = fakeStore(rows);
    const snap = MC.snapshot(store, { sprintId: SPRINT });
    // No company directory, so the disk is unchecked; the acceptance is therefore not_checked, not stale, and
    // the only reason an item appears at all is the dispute.
    const a = MC.attention(store, snap, {});
    const [item] = a.items.filter((i) => i.kind.startsWith("acceptance"));
    assert.ok(item);
    assert.equal(item.kind, "acceptance_disputed");
    assert.equal(item.disputed, true);
    assert.equal(a.by_kind.acceptance_disputed, 1);
    assert.equal(a.by_kind.acceptance_stale, 0);
  });

  test("a dispute adds to the label without inventing a sixth acceptance state", () => {
    resetSeq();
    const art = foldArt(artifactRows(ACCEPTED));
    const o = objection({ disputes: { artifact_id: ART, revision: 0 } });
    for (const disk of [DISK_MATCH, DISK_DRIFT, { checked: false }]) {
      const a = MC.acceptanceState(art, disk, { messages: [o] });
      assert.ok(MC.ACCEPTANCE_STATES.includes(a.state), `${a.state} must still be a declared state`);
      assert.match(a.label, / — DISPUTED BY 1 RECORDED OBJECTION\(S\)$/);
      assert.ok(a.label.startsWith(MC.acceptanceState(art, disk).label), "the dispute is appended to the existing label, not substituted for it");
    }
    assert.equal(MC.ACCEPTANCE_STATES.length, 5);
  });

  test("every match tier the module can report is declared in OBJECTION_MATCHES, and the undetectable case is published", () => {
    resetSeq();
    const art = foldArt(artifactRows(ACCEPTED));
    const seen = new Set();
    for (const o of [
      objection({ k: "m1", disputes: { artifact_id: ART, revision: 0 } }),
      objection({ k: "m2", evidence_refs: [{ type: "artifact", ref: ART }] }),
      objection({ k: "m3", evidence_refs: [{ type: "file", ref: "/abs/company/pricing.md" }] }),
    ]) seen.add(MC.acceptanceState(art, DISK_MATCH, { messages: [o] }).disputes.against_accepted_revision[0].matched_by);
    assert.deepEqual([...seen].sort(), [...MC.OBJECTION_MATCHES].sort());
    const a = MC.acceptanceState(art, DISK_MATCH, { messages: [] });
    assert.match(a.disputes.not_detected, /only in its prose body is not detected/);
  });

  test("the most reliable tier wins when one message carries more than one of them", () => {
    resetSeq();
    const art = foldArt(artifactRows(ACCEPTED));
    const o = objection({ disputes: { artifact_id: ART, revision: 0 },
      evidence_refs: [{ type: "file", ref: "/abs/company/pricing.md" }, { type: "artifact", ref: ART }] });
    const d = MC.acceptanceState(art, DISK_MATCH, { messages: [o] }).disputes.against_accepted_revision[0];
    assert.equal(d.matched_by, "disputes_field");
    assert.equal(d.revision_stated, true, "the tier that states a revision is preferred over the two that do not");
  });

  test("objectionsFor sorts by recorded time and reports both objections against one artifact", () => {
    resetSeq();
    const art = foldArt(artifactRows(ACCEPTED));
    const first = objection({ k: "s1", disputes: { artifact_id: ART, revision: 0 } });
    const second = objection({ k: "s2", type: "REVISION_REQUEST", disputes: { artifact_id: ART, revision: 0 } });
    const all = MC.objectionsFor(art, [second, first]);
    assert.deepEqual(all.map((x) => x.message_id), [first.message_id, second.message_id]);
    const a = MC.acceptanceState(art, DISK_MATCH, { messages: [second, first] });
    assert.equal(a.label, "ACCEPTED — DISPUTED BY 2 RECORDED OBJECTION(S)");
    assert.equal(a.disputes.unanswered, 2);
  });
});

// ---------- [pure] view D: the decision timeline ----------
function taskRows({ task = "pricing", sprint = SPRINT, owner = "finance", requests = [], closed = null } = {}) {
  const corr = C.TSK_CORR(task);
  const out = [row({ action: C.TASK_ACTION, sprint_id: sprint, task_id: task, correlation_id: corr, attribution: "system",
    payload: { event: "task_opened", task_id: task, sprint_id: sprint, objective: "Price the weekly newsletter.",
      owner, by: M.ATLAS } })];
  for (const q of requests) out.push(row({ action: C.TASK_ACTION, sprint_id: sprint, task_id: task, correlation_id: corr,
    agent_type: q.by, agent_id: `a${sha256(q.by).slice(0, 16)}`,
    payload: { event: "contribution_requested", task_id: task, message_id: q.message_id, by: q.by, to: q.to,
      kind: q.kind ?? "revision", deliverable: q.deliverable ?? "a revised pricing page", artifact_path: q.path ?? null,
      thread_id: q.thread ?? null, message_type: q.message_type ?? "REQUEST_CONTRIBUTION", ownership_transferred: false } }));
  if (closed) out.push(row({ action: C.TASK_ACTION, sprint_id: sprint, task_id: task, correlation_id: corr, attribution: "system",
    payload: { event: "task_closed", task_id: task, outcome: closed.outcome, requested_outcome: closed.outcome,
      verification: closed.verification ?? "verified", gaps: closed.gaps ?? [], verified: closed.gaps?.length ? false : true,
      rationale: "the facts were re-derived from the store", by: M.ATLAS } }));
  return out;
}
function escalationRows({ id = `esc-${sha256("e1").slice(0, 16)}`, task = "pricing", sprint = SPRINT, by = "finance",
  founder = false, resolution = null, resolver = "atlas" } = {}) {
  const corr = C.ESC_CORR(id);
  const out = [row({ action: C.ESCALATION_ACTION, sprint_id: sprint, task_id: task, correlation_id: corr,
    agent_type: by, agent_id: `a${sha256(by).slice(0, 16)}`,
    payload: { event: "escalation_opened", escalation_id: id, task_id: task, by, question: "Which price holds?",
      positions: [{ agent: "finance", position: "39", evidence_refs: [] }], missing_information: ["willingness to pay"],
      attempts: ["two messages exchanged"], recommended_action: "the founder picks", founder_approval_required: founder,
      evidence_refs: [] } })];
  if (resolution) out.push(row({ action: C.ESCALATION_ACTION, sprint_id: sprint, task_id: task, correlation_id: corr,
    attribution: "system",
    payload: { event: "escalation_resolved", escalation_id: id, task_id: task, resolution,
      chosen_position: "finance", rationale: "the evidence settled it", by: resolver } }));
  return out;
}

describe("[pure] timeline — reconstructed from events, inventing nothing", () => {
  const scenario = () => {
    resetSeq();
    const art = aid("tl"), msg = mid("tl");
    const rows = [
      ...taskRows({ requests: [{ by: "finance", to: "strategy", message_id: msg }] }),
      ...messageRows({ id: msg, body: "SECRET-BODY-TEXT that must never reach the timeline.", type: "REQUEST_CONTRIBUTION",
        states: [{ state: "DELIVERED", by: "strategy" }] }),
      ...transportRows({ messageId: msg, steps: ["requested", "bound", "started", "accepted", "settled"] }),
      ...artifactRows({ id: art, revisions: [{ by: "finance" }], reviews: [{ revision: 1, by: "strategy", verdict: "accepted" }] }),
      ...escalationRows({ resolution: "resolved" }),
      row({ action: M.ACCESS_ACTION, task_id: "pricing", correlation_id: `msg:${msg}`, attribution: "hook",
        payload: { event: "message_audit_access", by: { address: "finance", kind: "role", runtime_agent_id: "afin" },
          tool: "list_thread", reason: "checking the reply", message_id: msg, mailbox: null, thread_id: null } }),
      row({ payload: { event: "SubagentStart", session_id: "S-1" }, agent_type: "strategy", agent_id: "astrat0000000001", correlation_id: null }),
      row({ payload: { event: "SubagentStop", session_id: "S-1" }, agent_type: "strategy", agent_id: "astrat0000000001", correlation_id: null }),
    ];
    return { rows, store: fakeStore(rows), art, msg };
  };

  test("no message body and no raw payload appears anywhere in the timeline", () => {
    const { store } = scenario();
    const tl = MC.timeline(MC.snapshot(store, { sprintId: SPRINT }), { limit: 500 });
    const json = JSON.stringify(tl);
    assert.ok(!json.includes("SECRET-BODY-TEXT"), "a body leaked into the timeline");
    assert.ok(!json.includes("\"payload\""), "a raw payload was serialised into the timeline");
    for (const e of tl.entries) assert.equal(e.body, undefined);
    assert.match(tl.entries.find((e) => e.event === "message").summary, /body not shown here/);
  });

  test("ordering is strictly descending by the store's own seq, and a cursor walk visits each entry exactly once", () => {
    const { store } = scenario();
    const snap = MC.snapshot(store, { sprintId: SPRINT });
    const all = MC.timeline(snap, { limit: 1000 });
    for (let i = 1; i < all.entries.length; i += 1) assert.ok(all.entries[i - 1].seq > all.entries[i].seq, "two entries tied or went backwards");
    const walked = [];
    let cursor = null, pages = 0;
    do {
      const page = MC.timeline(snap, { limit: 3, cursor });
      walked.push(...page.entries.map((e) => e.seq));
      cursor = page.next_cursor;
      pages += 1;
      assert.ok(pages < 100, "the cursor did not terminate");
    } while (cursor !== null);
    assert.deepEqual(walked, all.entries.map((e) => e.seq));
    assert.equal(new Set(walked).size, walked.length, "the cursor walk repeated an entry");
  });

  test("a decision is recorded, not inferred", () => {
    const { store } = scenario();
    const snap = MC.snapshot(store, { sprintId: SPRINT });
    const decisions = MC.timeline(snap, { limit: 500, decisionsOnly: true }).entries;
    const kinds = decisions.map((d) => d.event).sort();
    assert.deepEqual(kinds, ["escalation_resolved", "revision_reviewed"]);
    assert.ok(MC.timeline(snap, { limit: 500 }).decision_rule.includes("recorded, never inferred"));
    // The outcome claim and the task's own request are events, not decisions.
    for (const e of MC.timeline(snap, { limit: 500 }).entries) {
      if (["contribution_requested", "outcome_claimed", "message", "transport_accepted"].includes(e.event)) assert.equal(e.decision, false);
    }
  });

  test("a deferred or founder-bound escalation resolution is NOT a decision", () => {
    for (const resolution of ["deferred", "founder_decision_required"]) {
      resetSeq();
      const rows = [...taskRows({}), ...escalationRows({ resolution })];
      const snap = MC.snapshot(fakeStore(rows), { sprintId: SPRINT });
      const d = MC.timeline(snap, { limit: 100, decisionsOnly: true }).entries;
      assert.deepEqual(d.map((x) => x.event), [], `${resolution} was counted as a decision`);
      const resolved = MC.timeline(snap, { limit: 100 }).entries.find((x) => x.event === "escalation_resolved");
      assert.equal(resolved.decision, false);
      assert.equal(resolved.result, resolution, "the recorded resolution is still shown as what it is");
    }
  });

  test("a task close is a decision even when it closed with gaps", () => {
    resetSeq();
    const rows = taskRows({ closed: { outcome: "completed_unverified", verification: "unverified", gaps: [{ kind: "artifact", state: "unreviewed" }] } });
    const tl = MC.timeline(MC.snapshot(fakeStore(rows), { sprintId: SPRINT }), { limit: 100 });
    const close = tl.entries.find((e) => e.event === "task_closed");
    assert.equal(close.decision, true);
    assert.match(close.summary, /1 gap\(s\)/);
    assert.match(close.summary, /completed_unverified/);
  });

  test("the actor is the address the row records, and a non-address writer is never promoted into one", () => {
    const { store } = scenario();
    const tl = MC.timeline(MC.snapshot(store, { sprintId: SPRINT }), { limit: 500 });
    const access = tl.entries.find((e) => e.event === "message_audit_access");
    assert.equal(access.actor.address, "finance", "the access row's `by` is an object; its address must be unwrapped");
    assert.equal(typeof access.actor.address, "string");
    assert.match(access.summary, /audit read via list_thread/);
    const opened = tl.entries.find((e) => e.event === "task_opened");
    assert.equal(opened.actor.address, M.ATLAS, "Atlas opened it in its own name");
    assert.equal(opened.actor.recorded_by, M.ATLAS);
    for (const e of tl.entries) assert.ok(!["hook", "reconciliation", "store", "coordinator", "founder"].includes(e.actor.address));
  });

  test("categories and the task filter narrow the timeline without changing the entries", () => {
    const { store } = scenario();
    const snap = MC.snapshot(store, { sprintId: SPRINT });
    const all = MC.timeline(snap, { limit: 500 });
    for (const c of MC.TIMELINE_CATEGORIES) {
      const only = MC.timeline(snap, { limit: 500, categories: [c] });
      for (const e of only.entries) assert.equal(e.category, c);
      assert.deepEqual(only.entries.map((e) => e.seq), all.entries.filter((e) => e.category === c).map((e) => e.seq));
    }
    assert.equal(MC.timeline(snap, { limit: 500, categories: ["task"] }).entries.length > 0, true);
    assert.equal(MC.timeline(snap, { limit: 500, taskId: "no-such-task" }).entries.length, 0);
    for (const e of MC.timeline(snap, { limit: 500, taskId: "pricing" }).entries) assert.equal(e.task_id, "pricing");
    for (const e of all.entries) assert.ok(MC.TIMELINE_CATEGORIES.includes(e.category));
  });

  test("a row that recorded no mode says so instead of reporting simulated: false", () => {
    const { store } = scenario();
    const tl = MC.timeline(MC.snapshot(store, { sprintId: SPRINT }), { limit: 500 });
    // A lifecycle row carries no `mode` (mcp/store.js:143 requires one only of action and ledger rows), so the
    // honest answer is "not recorded" — never `false`, which a reader takes to mean the event was not simulated.
    for (const e of tl.entries) {
      assert.equal(e.mode, null);
      assert.equal(e.simulated, null, "absence of a mode must not be reported as a real outcome");
      assert.match(e.mode_note, /recorded no mode/);
      assert.match(e.mode_note, /simulated/);
    }
    assert.match(tl.mode_rule, /carries no mode of its own/);
  });

  test("a row that did record a mode is labelled with it, and a simulated row is labelled simulated", () => {
    resetSeq();
    const rows = messageRows({ id: mid("mode"), from: "atlas", to: "finance", type: "QUESTION", steps: ["sent"] })
      .map((r) => ({ ...r, mode: "simulated" }));
    const tl = MC.timeline(MC.snapshot(fakeStore(rows), { sprintId: SPRINT }), { limit: 50 });
    assert.ok(tl.entries.length >= 1);
    for (const e of tl.entries) {
      assert.equal(e.mode, "simulated");
      assert.equal(e.simulated, true, "a simulated row must never be shown as a real outcome");
      assert.equal(e.mode_note, null, "the note is for the unrecorded case only");
    }
    // And a mode that is recorded as something else is reported as that, not folded into the simulated flag.
    const live = MC.timeline(MC.snapshot(fakeStore(rows.map((r) => ({ ...r, mode: "test" }))), { sprintId: SPRINT }), { limit: 50 });
    for (const e of live.entries) {
      assert.equal(e.mode, "test");
      assert.equal(e.simulated, false);
    }
  });

  test("a refused or ignored row is shown as a refusal rather than dropped", () => {
    resetSeq();
    const id = mid("refusal");
    const rows = messageRows({ id, states: [{ state: "ACKNOWLEDGED", by: "strategy" }, { state: "DELIVERED", from: "ACKNOWLEDGED", by: "strategy" }] });
    const tl = MC.timeline(MC.snapshot(fakeStore(rows), { sprintId: SPRINT }), { limit: 100 });
    assert.equal(tl.entries.filter((e) => e.event === "message_state").length, 2, "the refused row is still in the record");
    const m = MC.messageOf(MC.snapshot(fakeStore(rows), { sprintId: SPRINT }), id);
    assert.equal(m.state, "ACKNOWLEDGED");
    assert.equal(m.anomalies[0].event, "invalid_state_row_ignored");
  });
});

// ---------- [pure] view B: role vs instance vs runtime execution ----------
function instanceRows({ id = iid("i1"), role = "security-reviewer", task = "pricing", sprint = SPRINT,
  requester = "product", states = ["REQUESTED", "APPROVED", "ACTIVE", "COMPLETED"], runtime = "a9baab3081dd238c3",
  extra = {} } = {}) {
  return states.map((state) => row({ action: R.ACTION, sprint_id: sprint, task_id: task, correlation_id: R.CORR(id),
    agent_type: ["ACTIVE", "COMPLETED"].includes(state) ? role : null,
    agent_id: ["ACTIVE", "COMPLETED"].includes(state) ? runtime : null,
    attribution: ["ACTIVE", "COMPLETED"].includes(state) ? "hook" : "system",
    payload: { event: "instance", instance_id: id, state, role_id: role, requesting_agent: requester,
      request_id: `req-${sha256(id).slice(0, 12)}`, sprint_id: sprint, task_id: task,
      runtime_agent_id: ["ACTIVE", "COMPLETED"].includes(state) ? runtime : null, ...(extra[state] ?? {}) } }));
}

describe("[pure] directory — a role, an instance and an invocation are three different things", () => {
  test("an approved role is never shown as a running agent", () => {
    resetSeq();
    // REG.listRoles reads reg.roles as an array and shows only `approved` definitions.
    const reg = { roles: [{ id: "strategy", specialist: false, status: "approved", capabilities: ["business-strategy"], tools: [] },
      { id: "security-reviewer", specialist: true, status: "approved", capabilities: ["security-threat-modeling"], tools: [] },
      { id: "half-written", specialist: true, status: "draft", capabilities: [], tools: [] }] };
    const d = MC.directory(MC.snapshot(fakeStore([]), { sprintId: SPRINT }), { registry: reg });
    assert.equal(d.roles.length, 2, "a role that is not approved is not a capability the company has");
    assert.deepEqual(d.roles.map((r) => r.role_id).sort(), ["security-reviewer", "strategy"]);
    assert.equal(d.roles_note, null);
    for (const r of d.roles) {
      assert.match(r.note, /not a running agent/);
      assert.equal(r.state, undefined, "a role definition has no runtime state");
      assert.equal(r.runtime_agent_id, undefined);
    }
    assert.equal(d.instances.length, 0);
    assert.equal(d.executions.length, 0);
    assert.equal(d.counts.roles, 2);
  });

  test("with no registry loaded, roles are Not measured rather than zero", () => {
    resetSeq();
    const d = MC.directory(MC.snapshot(fakeStore([]), { sprintId: SPRINT }), {});
    assert.equal(d.roles.length, 0);
    assert.match(d.roles_note, /Not measured/);
    assert.match(d.roles_note, /not a claim that no roles exist/);
  });

  test("a completed specialist instance is not shown as currently active", () => {
    resetSeq();
    const rows = instanceRows({});
    const d = MC.directory(MC.snapshot(fakeStore(rows), { sprintId: SPRINT }), {});
    assert.equal(d.instances.length, 1);
    assert.equal(d.instances[0].state, "COMPLETED");
    assert.equal(d.instances[0].role_id, "security-reviewer");
    assert.equal(d.instances[0].requested_by, "product");
    // COMPLETED is still reachable: ADR-008 lets an admitted transport claim resume a completed instance in
    // the same session, which is exactly what Phase 4.5 Demo B run 3 did. Reachable is not the same as active.
    assert.equal(d.instances[0].reachable, true);
    assert.equal(d.instances[0].note, null);
    const retired = MC.directory(MC.snapshot(fakeStore(instanceRows({ states: ["REQUESTED", "APPROVED", "ACTIVE", "COMPLETED", "RETIRED"] })), { sprintId: SPRINT }), {});
    assert.equal(retired.instances[0].state, "RETIRED");
    assert.equal(retired.instances[0].reachable, false);
    assert.match(retired.instances[0].note, /will not run again/);
    assert.match(retired.instances[0].note, /nothing is rerouted to another instance/);
    assert.equal(d.counts.instances, 1);
  });

  test("an ACTIVE instance is labelled a record, never a running process", () => {
    resetSeq();
    const rows = instanceRows({ states: ["REQUESTED", "APPROVED", "ACTIVE"] });
    const d = MC.directory(MC.snapshot(fakeStore(rows), { sprintId: SPRINT }), {});
    assert.equal(d.instances[0].state, "ACTIVE");
    assert.match(d.liveness_note, /no daemon and no scheduler/);
    assert.match(d.liveness_note, /never claims an agent is online/);
  });

  test("an unmatched SubagentStart is an unfinished invocation record, not a live process", () => {
    resetSeq();
    const rows = [
      row({ payload: { event: "SubagentStart", session_id: "S-1" }, agent_type: "strategy", agent_id: "astrat0000000001" }),
      row({ payload: { event: "SubagentStop", session_id: "S-1" }, agent_type: "strategy", agent_id: "astrat0000000001" }),
      row({ payload: { event: "SubagentStart", session_id: "S-2" }, agent_type: "finance", agent_id: "afin000000000001" }),
    ];
    const d = MC.directory(MC.snapshot(fakeStore(rows), { sprintId: SPRINT }), {});
    assert.equal(d.executions.length, 2);
    const byId = Object.fromEntries(d.executions.map((e) => [e.runtime_agent_id, e]));
    assert.equal(byId.astrat0000000001.status, "completed");
    assert.equal(byId.afin000000000001.status, "started_not_stopped");
    assert.match(byId.afin000000000001.note, /unfinished invocation record, not proof that a process is running now/);
    assert.equal(byId.astrat0000000001.note, "this invocation has ended");
    // The honesty assertion is on the field, not on a word search: `liveness_note` legitimately contains the
    // word "online" in the sentence that promises never to claim it.
    for (const e of d.executions) {
      assert.ok(["started_not_stopped", "completed"].includes(e.status));
      assert.equal(e.online, undefined);
      assert.equal(e.live, undefined);
    }
  });

  test("the three sections never merge: a role, its instance and its runtime stay separately counted", () => {
    resetSeq();
    const reg = { roles: [{ id: "security-reviewer", specialist: true, status: "approved", capabilities: [], tools: [] }] };
    const rows = [...instanceRows({}),
      row({ payload: { event: "SubagentStart", session_id: "S-9" }, agent_type: "security-reviewer", agent_id: "a9baab3081dd238c3" }),
      row({ payload: { event: "SubagentStop", session_id: "S-9" }, agent_type: "security-reviewer", agent_id: "a9baab3081dd238c3" })];
    const d = MC.directory(MC.snapshot(fakeStore(rows), { sprintId: SPRINT }), { registry: reg });
    assert.deepEqual({ roles: d.counts.roles, instances: d.counts.instances, executions: d.counts.executions }, { roles: 1, instances: 1, executions: 1 });
    assert.equal(d.roles[0].role_id, "security-reviewer");
    assert.equal(d.roles[0].kind, "role");
    assert.equal(d.instances[0].kind, "instance");
    assert.equal(d.executions[0].kind, "execution");
    assert.match(d.instances[0].instance_id, R.INSTANCE_RE);
    assert.equal(d.executions[0].runtime_agent_id, "a9baab3081dd238c3");
    assert.notEqual(d.instances[0].instance_id, d.executions[0].runtime_agent_id);
  });

  test("a mailbox lists the runtimes that have spoken for it, and claims nothing more", () => {
    resetSeq();
    const id = mid("mb");
    const rows = messageRows({ id, states: [{ state: "DELIVERED", by: "strategy" }] });
    const d = MC.directory(MC.snapshot(fakeStore(rows), { sprintId: SPRINT }), {});
    const addresses = d.mailboxes.map((m) => m.address).sort();
    assert.deepEqual(addresses, ["finance", "strategy"]);
    // The only evidence a mailbox was spoken for is the runtime id that authored one of its own state rows:
    // finance's envelope and strategy's authenticated read. No address is credited with the other's runtime.
    const strategy = d.mailboxes.find((m) => m.address === "strategy");
    const finance = d.mailboxes.find((m) => m.address === "finance");
    assert.deepEqual(strategy.runtime_agent_ids, [`a${sha256("strategy").slice(0, 16)}`]);
    assert.deepEqual(finance.runtime_agent_ids, [`a${sha256("finance").slice(0, 16)}`]);
    assert.notDeepEqual(strategy.runtime_agent_ids, finance.runtime_agent_ids);
    assert.equal(strategy.messages_received, 1);
    assert.equal(strategy.messages_sent, 0);
    assert.equal(finance.messages_sent, 1);
    assert.equal(finance.messages_received, 0);
    for (const m of d.mailboxes) assert.equal(m.kind, "role");
    // An instance address is classified as an instance, not as a role.
    resetSeq();
    const inst = iid("mb2");
    const d2 = MC.directory(MC.snapshot(fakeStore(messageRows({ id: mid("mb2"), to: inst })), { sprintId: SPRINT }), {});
    assert.equal(d2.mailboxes.find((m) => m.address === inst).kind, "instance");
  });
});

// ---------- [pure] view C: thread list and message detail ----------
function threadRows({ id = tid("t1"), root, participants = ["finance", "strategy"], by = "finance",
  task = "pricing", sprint = SPRINT, joined = [] } = {}) {
  const corr = `thr:${id}`;
  const out = [row({ action: M.THREAD_ACTION, sprint_id: sprint, task_id: task, correlation_id: corr,
    agent_type: by, agent_id: `a${sha256(by).slice(0, 16)}`,
    payload: { event: "thread", thread_id: id, root_message_id: root, participants, created_by: by, status: "open" } })];
  for (const a of joined) out.push(row({ action: M.THREAD_ACTION, sprint_id: sprint, task_id: task, correlation_id: corr,
    payload: { event: "thread_participant", thread_id: id, address: a } }));
  return out;
}

// Deliberately longer than policy.preview_chars (120), so a preview is demonstrably a truncation and the test
// can prove the tail never left the store.
const REPLY_BODY = "At 1,100 subscribers it does; below 700 it does not. The acquisition cost assumption is the weak"
  + " link and research has not measured it yet, so this holds only for the volumes we already have. TAIL-ONLY-IN-BODY.";

const conversation = () => {
  resetSeq();
  const thread = tid("conv"), q = mid("conv-q"), a = mid("conv-a");
  const rows = [
    ...messageRows({ id: q, thread, type: "QUESTION", from: "finance", to: "strategy",
      body: "Does 39 a month clear the acquisition cost at the volumes research found?",
      states: [{ state: "DELIVERED", by: "strategy" }, { state: "ACKNOWLEDGED", from: "DELIVERED", by: "strategy" }] }),
    ...threadRows({ id: thread, root: q }),
    ...taskRows({ requests: [{ by: "finance", to: "strategy", message_id: q, kind: "answer" }] }),
    ...transportRows({ messageId: q, steps: ["requested", "bound", "started", "accepted", "settled"] }),
    ...messageRows({ id: a, thread, type: "RESPONSE", from: "strategy", to: "finance", parent: q,
      body: REPLY_BODY, evidence_refs: [{ kind: "event", ref: "ev0001" }] }),
    ...transportRows({ messageId: a, claim: cid("conv-a"), recipient: { address: "finance", kind: "role" }, steps: ["requested"] }),
  ];
  return { rows, snap: MC.snapshot(fakeStore(rows), { sprintId: SPRINT }), thread, q, a };
};

describe("[pure] threads — previews here, the stored body only on request", () => {
  test("the thread list carries previews and never a body", () => {
    const { snap } = conversation();
    const list = MC.threadList(snap, { limit: 25 });
    assert.equal(list.threads.length, 1);
    const t = list.threads[0];
    assert.equal(t.message_count, 2);
    const json = JSON.stringify(list);
    assert.ok(REPLY_BODY.length > M.DEFAULT_POLICY.preview_chars);
    assert.ok(!json.includes("TAIL-ONLY-IN-BODY"), "a full body leaked into the thread list");
    for (const m of t.messages) {
      assert.equal(m.body, undefined);
      assert.equal(typeof m.preview, "string");
      assert.ok(m.preview.length <= M.DEFAULT_POLICY.preview_chars + 1);
      assert.equal(typeof m.body_chars, "number");
      assert.match(m.body_sha256, /^[a-f0-9]{64}$/);
    }
    assert.ok(list.body_notice);
    assert.match(list.delivery_notice, /transport receipt/);
  });

  test("the thread says why it started and who started it, from the root message's own type", () => {
    const { snap, thread, q } = conversation();
    const t = MC.threadList(snap, {}).threads[0];
    assert.equal(t.thread_id, thread);
    assert.equal(t.root_message_id, q);
    assert.equal(t.initiated_as, "QUESTION");
    assert.equal(t.initiated_by, "finance");
    assert.deepEqual(t.participants.sort(), ["finance", "strategy"]);
    assert.equal(t.created_by, "finance");
    assert.equal(t.task_id, "pricing");
    assert.equal(t.open, true, "the reply is still QUEUED");
    assert.equal(t.stalled, false);
  });

  test("messages inside a thread are ordered by the store's seq, oldest first", () => {
    const { snap, q, a } = conversation();
    const t = MC.threadList(snap, {}).threads[0];
    assert.deepEqual(t.messages.map((m) => m.message_id), [q, a]);
    assert.ok(t.messages[0].seq < t.messages[1].seq);
  });

  test("each of the seven declared filters narrows the list and none of them invents a thread", () => {
    const { snap, thread, q } = conversation();
    const all = MC.threadList(snap, { limit: 100 });
    assert.equal(MC.MESSAGE_FILTERS.length, 7);
    const cases = {
      agent: [{ agent: "finance" }, 1], task: [{ task: "pricing" }, 1], thread: [{ thread }, 1],
      type: [{ type: "QUESTION" }, 1], state: [{ state: "ACKNOWLEDGED" }, 1], label: [{ label: "ACKNOWLEDGED" }, 1],
      instance: [{ instance: iid("nobody") }, 0],
    };
    for (const [name, [filters, expected]] of Object.entries(cases)) {
      assert.ok(MC.MESSAGE_FILTERS.includes(name));
      const got = MC.threadList(snap, { filters, limit: 100 });
      assert.equal(got.threads.length, expected, `filter ${name} returned ${got.threads.length} threads`);
      assert.ok(got.total <= all.total);
    }
    assert.equal(MC.threadList(snap, { filters: { type: "QUESTION" } }).threads[0].message_count, 1,
      "a filter narrows the messages inside the thread too, and does not back-fill the ones it excluded");
    assert.equal(MC.threadList(snap, { filters: { agent: "nobody" } }).threads.length, 0);
    assert.equal(MC.threadList(snap, { filters: { label: "DELIVERED" } }).threads.length, 0,
      "the question is ACKNOWLEDGED, so no message carries the DELIVERED label");
    assert.ok(MC.threadList(snap, { filters: { thread: tid("conv") } }).threads[0].messages.some((m) => m.message_id === q));
  });

  test("the stored body is returned verbatim for one message id, as text", () => {
    const { snap, a } = conversation();
    const detail = MC.messageDetail(snap, a);
    assert.equal(detail.body, REPLY_BODY);
    assert.equal(detail.body_sha256, sha256(detail.body), "the body is shown as stored, not regenerated from a summary");
    assert.equal(detail.type, "RESPONSE");
    assert.equal(detail.parent_message_id, snap.messages.find((m) => m.type === "QUESTION").message_id);
    assert.deepEqual(detail.evidence_refs, [{ kind: "event", ref: "ev0001" }]);
    assert.ok(detail.body_notice);
  });

  test("message detail carries the transport claims as claims, and the delivery label separately", () => {
    const { snap, q } = conversation();
    const detail = MC.messageDetail(snap, q);
    assert.equal(detail.delivery.label, "ACKNOWLEDGED");
    assert.equal(detail.transport.state, "retrieved");
    assert.equal(detail.transport.claims.length, 1);
    const c = detail.transport.claims[0];
    assert.equal(c.state, "settled");
    assert.ok(c.requested_at && c.started_at && c.accepted_at);
    assert.equal(c.runtime_agent_id, "a0123456789abcde");
    assert.equal(detail.task.task_id, "pricing");
    assert.equal(detail.replies.length, 1, "the reply is linked by its recorded parent, not by proximity");
    for (const r of detail.replies) assert.equal(r.body, undefined);
  });

  test("a viewer that is not Atlas sees no other party's runtime id, and is told so", () => {
    const { snap, q } = conversation();
    const asAtlas = MC.messageDetail(snap, q, { viewer: M.ATLAS });
    const asStrategy = MC.messageDetail(snap, q, { viewer: "strategy" });
    assert.equal(asAtlas.redaction, undefined);
    assert.ok(asAtlas.sender.runtime_agent_id, "Atlas may see it");
    assert.equal(asStrategy.sender.runtime_agent_id, undefined, "the sender's runtime id is not strategy's to see");
    assert.match(asStrategy.redaction, /shown to Atlas only/);
    assert.equal(asStrategy.body, asAtlas.body, "redaction hides identifiers, not the conversation");
  });

  test("an unknown message id is null, not an empty shell", () => {
    const { snap } = conversation();
    assert.equal(MC.messageDetail(snap, mid("does-not-exist")), null);
    assert.equal(MC.messageDetail(snap, "../../etc/passwd"), null);
    assert.equal(MC.messageDetail(snap, null), null);
    assert.equal(MC.artifactOf(snap, aid("nope")), null);
    assert.equal(MC.taskOf(snap, "nope"), null);
  });
});

// ---------- [pure] reliability ----------
describe("[pure] reliability — an empty store, broken rows, and a long conversation", () => {
  test("every view survives an empty store and says it is empty rather than reporting zero as a result", () => {
    resetSeq();
    const store = fakeStore([]);
    const snap = MC.snapshot(store, { sprintId: SPRINT });
    assert.deepEqual([snap.messages, snap.threads, snap.deliveries, snap.tasks, snap.artifacts, snap.escalations, snap.instances, snap.rows],
      [[], [], [], [], [], [], [], []]);
    assert.equal(snap.last_seq, 0);
    assert.equal(MC.threadList(snap, {}).threads.length, 0);
    assert.equal(MC.timeline(snap, {}).entries.length, 0);
    assert.equal(MC.directory(snap, {}).counts.instances, 0);
    assert.equal(MC.sprintMeta(store, SPRINT).name, null);
    assert.equal(MC.sprintMeta(store, null), null);
    const ov = MC.overview(snap, {});
    assert.equal(ov.messages.total, 0);
    const att = MC.attention(store, snap, {});
    assert.equal(att.total, 0);
    assert.ok(att.empty_state, "an empty attention list explains itself");
    assert.ok(att.authority_note);
  });

  test("a state row that arrives before its envelope is an anomaly, and is surfaced", () => {
    resetSeq();
    const id = mid("orphan");
    const envelope = messageRows({ id, states: [{ state: "DELIVERED", by: "strategy" }] });
    const rows = [envelope[1], envelope[0]]; // the state row first
    const m = foldOne(rows, `msg:${id}`, M.foldMessage);
    assert.equal(m.state, "QUEUED", "the out-of-order row was not applied");
    assert.deepEqual(m.anomalies.map((x) => x.event), ["message_state_before_envelope"]);
    const snap = MC.snapshot(fakeStore(rows), { sprintId: SPRINT });
    const att = MC.attention(fakeStore(rows), snap, {});
    assert.ok(att.items.some((i) => i.kind === "fold_anomalies"), "a fold anomaly reaches the founder rather than being swallowed");
  });

  test("a duplicate envelope is ignored and recorded, and does not double-count the message", () => {
    resetSeq();
    const id = mid("dupe");
    const rows = [...messageRows({ id }), ...messageRows({ id, body: "a second envelope for the same id" })];
    const snap = MC.snapshot(fakeStore(rows), { sprintId: SPRINT });
    assert.equal(snap.messages.length, 1);
    assert.equal(snap.messages[0].duplicates.length, 0);
    assert.deepEqual(snap.messages[0].anomalies.map((x) => x.event), ["duplicate_envelope_ignored"]);
    assert.equal(MC.overview(snap, {}).messages.total, 1);
  });

  test("a row with no correlation id stays in the record but joins no entity", () => {
    resetSeq();
    const rows = [row({ action: C.TASK_ACTION, correlation_id: null, payload: { event: "task_opened", task_id: "ghost", owner: "finance" } })];
    const snap = MC.snapshot(fakeStore(rows), { sprintId: SPRINT });
    assert.equal(snap.tasks.length, 0, "an ungrouped row cannot be folded into a task");
    assert.equal(snap.rows.length, 1, "but it is not deleted from the record");
    assert.equal(MC.timeline(snap, {}).entries.length, 1);
  });

  test("a long conversation is bounded, and a cursor walks it exactly once", () => {
    resetSeq();
    const thread = tid("long");
    const rows = [];
    for (let i = 0; i < 200; i += 1) {
      const from = i % 2 ? "strategy" : "finance", to = i % 2 ? "finance" : "strategy";
      rows.push(...messageRows({ id: mid(`long-${i}`), thread, from, to, type: i % 2 ? "RESPONSE" : "QUESTION",
        body: LONG(`turn ${i}`), states: [{ state: "DELIVERED", by: to }] }));
    }
    rows.push(...threadRows({ id: thread, root: mid("long-0") }));
    const snap = MC.snapshot(fakeStore(rows), { sprintId: SPRINT });
    assert.equal(snap.messages.length, 200);
    const list = MC.threadList(snap, { limit: 25 });
    assert.equal(list.threads.length, 1);
    assert.equal(list.threads[0].message_count, 200);
    for (const m of list.threads[0].messages) assert.ok(m.preview.length <= M.DEFAULT_POLICY.preview_chars + 1,
      "a 200-turn thread must not ship 200 full bodies");

    const tl = MC.timeline(snap, { limit: 50 });
    assert.equal(tl.returned, 50);
    assert.ok(tl.next_cursor);
    const seen = new Set();
    let cursor = null, pages = 0;
    do {
      const page = MC.timeline(snap, { limit: 50, cursor });
      for (const e of page.entries) { assert.ok(!seen.has(e.seq), "the cursor repeated an entry"); seen.add(e.seq); }
      cursor = page.next_cursor;
      assert.ok((pages += 1) < 50);
    } while (cursor !== null);
    assert.equal(seen.size, tl.total);
    assert.equal(tl.total, 401, "200 envelopes, 200 state rows and the thread row");
  });

  test("a snapshot scoped to one sprint exposes no other sprint's messages", () => {
    resetSeq();
    const mine = mid("mine"), theirs = mid("theirs");
    const rows = [
      ...messageRows({ id: mine, body: "this sprint's message." }),
      ...messageRows({ id: theirs, sprint: OTHER_SPRINT, body: "ANOTHER-SPRINT-SECRET body." }),
      ...transportRows({ messageId: theirs, sprint: OTHER_SPRINT, claim: cid("other"), steps: ["requested"] }),
      ...taskRows({ task: "other-task", sprint: OTHER_SPRINT }),
      ...artifactRows({ id: aid("other"), sprint: OTHER_SPRINT, display: "company/other.md" }),
      ...instanceRows({ id: iid("other"), sprint: OTHER_SPRINT }),
    ];
    const store = fakeStore(rows);
    const snap = MC.snapshot(store, { sprintId: SPRINT });
    assert.deepEqual(snap.messages.map((m) => m.message_id), [mine]);
    assert.deepEqual(snap.tasks, []);
    assert.deepEqual(snap.artifacts, []);
    assert.deepEqual(snap.instances, []);
    assert.deepEqual(snap.deliveries, []);
    for (const view of [MC.threadList(snap, { limit: 100 }), MC.timeline(snap, { limit: 500 }),
      MC.directory(snap, {}), MC.overview(snap, {}), MC.attention(store, snap, {})]) {
      const json = JSON.stringify(view);
      assert.ok(!json.includes("ANOTHER-SPRINT-SECRET"), "another sprint's body leaked");
      assert.ok(!json.includes(theirs), `another sprint's message id leaked: ${theirs}`);
      assert.ok(!json.includes(OTHER_SPRINT), "another sprint's id leaked");
    }
    assert.equal(MC.messageDetail(snap, theirs), null, "a message outside the snapshot's sprint is not readable through it");
    // And the unscoped snapshot does span both, so the filter is doing the work rather than the data being absent.
    assert.equal(MC.snapshot(store, { sprintId: null }).messages.length, 2);
  });
});

// ---------- [pure] views A and F: counts that match the records, and a panel with no buttons ----------
describe("[pure] overview and attention — counted from records, with nothing to click", () => {
  // A store carrying one of nearly every kind of trouble, so both views can be asserted over the same rows.
  // The escalation is opened BEFORE the disagreements on purpose: an escalation is a resolution marker, and a
  // marker that came after them would legitimately clear the disagreement pressure.
  const troubled = () => {
    resetSeq();
    const stuck = mid("stuck"), done = mid("done");
    const dis = ["d1", "d2", "d3"].map((s) => mid(s));
    const art = aid("superseded"), esc = `esc-${sha256("open").slice(0, 16)}`, inst = iid("phantom");
    const rows = [
      ...taskRows({ task: "pricing", owner: "strategy", requests: [{ by: "finance", to: "strategy", message_id: stuck }] }),
      ...escalationRows({ id: esc, task: "pricing", by: "finance" }),
      ...messageRows({ id: stuck, from: "finance", to: "strategy" }),
      ...transportRows({ messageId: stuck, steps: ["requested", "expired"] }),
      ...messageRows({ id: done, from: "strategy", to: "finance", states: [{ state: "ACKNOWLEDGED", by: "finance" }] }),
      ...dis.flatMap((id, i) => messageRows({ id, type: "DISAGREEMENT",
        from: i % 2 ? "strategy" : "finance", to: i % 2 ? "finance" : "strategy" })),
      ...artifactRows({ id: art, author: "strategy", revisions: [{ by: "strategy" }],
        reviews: [{ revision: 0, by: "finance", verdict: "accepted" }] }),
      ...instanceRows({ id: inst, states: ["REQUESTED", "APPROVED", "ACTIVE", "FAILED"],
        extra: { FAILED: { inferred: true, runtime_agent_id: "a9baab3081dd238c3", reason: "no SubagentStop was ever recorded" } } }),
    ];
    const store = fakeStore(rows);
    return { rows, store, snap: MC.snapshot(store, { sprintId: SPRINT }), stuck, done, dis, art, esc, inst };
  };

  // A projection in the shape mcp/store.js produces, with one unanswered business gate.
  const PROJ = (snap) => ({ events: snap.rows.length, last_seq: snap.last_seq, chain: { ok: true, length: snap.rows.length },
    revenue: { simulated: 2900 }, spend: { simulated: 1200 }, customers: { simulated: 1 },
    pending_gates: [{ event_id: "ev-gate", action: "charge_customer", agent_type: "finance", claimed_agent: "finance",
      ts: "2026-11-04T09:30:00.000Z", summary: "charge the first customer $29" }] });

  test("resource usage is reported as Not measured, never as a measured zero", () => {
    const { snap } = troubled();
    const o = MC.overview(snap, {});
    assert.equal(o.resource_usage.tokens, MC.NOT_MEASURED);
    assert.equal(o.resource_usage.cost_usd, MC.NOT_MEASURED);
    assert.equal(o.resource_usage.wall_clock, MC.NOT_MEASURED);
    assert.notEqual(o.resource_usage.tokens, 0);
    assert.match(o.resource_usage.note, /Phase 4\.9/);
    // With no projection the money section is absent rather than invented, and so is the gate count.
    assert.equal(o.money, null);
    // Reviewer C, C2: `attention` was renamed `signals`, because these are raw signal counts and the Attention
    // panel's item count is a different number; the Overview card is now built from /api/attention, not from here.
    assert.equal("attention" in o, false, "the old name invited the card to be built from the wrong number");
    assert.equal(o.signals.pending_founder_gates_this_sprint, null, "unavailable is null, not zero");
    assert.equal(o.signals.pending_founder_gates_store_wide, null);
    assert.equal(o.signals.pending_founder_gates_no_sprint_recorded, null);
    // Reviewer B, finding 13: a hardcoded `all_collaboration_tools_simulated: true` asserted a property of this
    // store that this store does not record. It is a fact about the tool definitions and now says so.
    assert.equal("all_collaboration_tools_simulated" in o.simulated, false);
    assert.equal(o.simulated.collaboration_tools_declare_mode, "simulated");
    assert.match(o.simulated.source, /MODES table/);
    assert.equal(o.simulated.rows_in_this_sprint, snap.rows.length);
    assert.equal(o.simulated.rows_in_this_sprint_recording_a_mode, snap.rows.filter((e) => e.mode != null).length,
      "the lifecycle rows carry no mode, so this is the honest count and not a restatement of the tool table");
    assert.match(o.simulated.note, /simulated/);
    assert.match(o.simulated.note, /NOT that a payment, deployment or customer exists/);
  });

  test("money stays in the store's own buckets and is never summed into one headline", () => {
    const { snap } = troubled();
    const p = PROJ(snap);
    const o = MC.overview(snap, { projection: p });
    assert.deepEqual(o.money.revenue, { simulated: 2900 });
    assert.deepEqual(o.money.spend, { simulated: 1200 });
    assert.deepEqual(o.money.customers, { simulated: 1 });
    assert.equal("total" in o.money, false, "a single headline number is exactly what the mandate forbids");
    assert.match(o.money.note, /never summed into one headline/);
    assert.equal(o.store.events, p.events);
    assert.deepEqual(o.store.chain, p.chain);
    // Reviewer B, finding 2: store.projection() is store-wide, and these gates carry no sprint, so a single
    // `pending_founder_gates` used to show a store-wide number under this sprint's heading. The three counts are
    // kept apart, and a gate raised before any sprint began is neither claimed nor hidden.
    assert.equal(o.signals.pending_founder_gates_store_wide, 1);
    assert.equal(o.signals.pending_founder_gates_this_sprint, 0);
    assert.equal(o.signals.pending_founder_gates_no_sprint_recorded, 1);

    // The same projection with the sprint recorded on each gate: one here, one elsewhere, one unattributed.
    const mixed = { ...p, pending_gates: [
      { ...p.pending_gates[0], event_id: "ev-here", sprint_id: snap.sprint_id },
      { ...p.pending_gates[0], event_id: "ev-elsewhere", sprint_id: "spr-some-other-sprint" },
      { ...p.pending_gates[0], event_id: "ev-unattributed" }] };
    const m = MC.overview(snap, { projection: mixed }).signals;
    assert.equal(m.pending_founder_gates_store_wide, 3);
    assert.equal(m.pending_founder_gates_this_sprint, 1, "the gate from another sprint must not be counted here");
    assert.equal(m.pending_founder_gates_no_sprint_recorded, 1);
    assert.equal(MC.pendingGates(mixed, snap.sprint_id).other_sprints.length, 1);
  });

  test("every message is counted exactly once across the whole label vocabulary", () => {
    const { snap } = troubled();
    const o = MC.overview(snap, {});
    const sum = (obj) => Object.values(obj).reduce((a, b) => a + b, 0);
    assert.equal(o.messages.total, snap.messages.length);
    assert.deepEqual(Object.keys(o.messages.by_label), [...MC.DELIVERY_LABELS]);
    assert.equal(sum(o.messages.by_label), o.messages.total, "a message with two labels, or none, would show up here");
    assert.deepEqual(Object.keys(o.messages.by_state), [...M.STATES]);
    assert.equal(sum(o.messages.by_state), o.messages.total);
    assert.equal(o.messages.stalled, 1);
    assert.equal(o.signals.stalled_messages, 1);
    assert.equal(o.signals.transport_failures, 1);
  });

  test("roles, instances and executions are counted as three different things", () => {
    const { snap } = troubled();
    const o = MC.overview(snap, {});
    assert.equal(o.agents.role_mailboxes_used, 2, "finance and strategy, counted as addresses that were used");
    assert.equal(o.agents.specialist_instances, 1);
    assert.equal(o.agents.specialist_instances_active, 0, "a FAILED instance is not an active agent");
    assert.equal(o.agents.runtime_executions, 0, "no SubagentStart row exists, so no invocation is claimed");
    assert.match(o.agents.note, /no daemon/);
    assert.deepEqual(o.tasks, { total: 1, open: 1, closed: 0, closed_verified: 0, closed_unverified: 0 });
    assert.equal(o.limits.unresolved_disagreement_cap, null, "no policy was passed, so no cap is asserted");
    assert.equal(MC.overview(snap, { policies: { messaging: M.DEFAULT_POLICY } }).limits.unresolved_disagreement_cap, 3);
    assert.equal(o.limits.wakeups_used, 1, "one transport_launch_requested across the store");
    // Reviewer C, C16: a bare cap sat among used/cap pairs and read as a count. The used value must be the same
    // arithmetic the unresolved-disagreement attention item applies, or the two cards contradict each other.
    const withPolicy = MC.overview(snap, { policies: { messaging: M.DEFAULT_POLICY } });
    assert.equal(typeof withPolicy.limits.unresolved_disagreements_open, "number");
    assert.equal(typeof withPolicy.limits.unresolved_disagreement_messages, "number");
    assert.equal(withPolicy.limits.unresolved_disagreements_open <= withPolicy.limits.unresolved_disagreement_messages, true,
      "a task is one open disagreement however many messages carry it");
  });

  test("the overview counts superseded acceptances and says plainly that it did not read the files", () => {
    const { snap } = troubled();
    const o = MC.overview(snap, {});
    assert.equal(o.signals.superseded_acceptances, 1);
    assert.match(o.signals.note, /reads no files/);
    assert.equal(o.signals.unresolved_escalations, 1);
    assert.equal(o.signals.awaiting_founder, 0);
  });

  test("every attention item declares that there is no control, and says why", () => {
    const { store, snap } = troubled();
    const a = MC.attention(store, snap, { projection: PROJ(snap), policies: { messaging: M.DEFAULT_POLICY } });
    assert.ok(a.items.length >= 7, `expected the whole spread of trouble, got ${a.items.map((i) => i.kind).join(", ")}`);
    for (const it of a.items) {
      assert.equal(it.control_available_in_ui, false, it.kind);
      assert.match(it.reason_no_control, /no mutation endpoint/);
      assert.ok(it.what_happened, it.kind);
      assert.ok(it.why_it_needs_attention, it.kind);
      assert.ok(it.available_action, it.kind);
      assert.ok(it.reversible, it.kind);
      assert.ok(MC.SEVERITIES.includes(it.severity), `${it.kind} has severity ${it.severity}`);
      assert.ok(Array.isArray(it.agents), it.kind);
      assert.ok(Array.isArray(it.evidence), it.kind);
    }
    assert.match(a.authority_note, /cannot approve, retry or override/);
    assert.equal(a.empty_state, null);
    assert.equal(a.total, a.items.length);
    assert.equal(Object.values(a.counts).reduce((x, y) => x + y, 0), a.total);
    // Founder decisions first, then blocked, then degraded, then informational — deterministically.
    const ranks = a.items.map((i) => MC.SEVERITIES.indexOf(i.severity));
    assert.deepEqual(ranks, [...ranks].sort((x, y) => x - y));
    assert.deepEqual([...new Set(a.items.map((i) => i.kind))].sort(),
      ["acceptance_superseded", "open_task_with_gaps", "pending_business_gate", "phantom_instance",
        "stalled_message", "transport_escalated", "unresolved_disagreements", "unsettled_escalation"]
        .filter((k) => a.items.some((i) => i.kind === k)).sort());
    assert.deepEqual(a.items, MC.attention(store, snap, { projection: PROJ(snap), policies: { messaging: M.DEFAULT_POLICY } }).items,
      "the same rows must produce the same panel, in the same order");
  });

  test("a founder gate appears only because the projection recorded one", () => {
    const { store, snap } = troubled();
    const kinds = (opts) => MC.attention(store, snap, opts).items.filter((i) => i.kind === "pending_business_gate");
    assert.deepEqual(kinds({}), [], "no projection, no gate: the panel does not invent an approval");
    const [g] = kinds({ projection: PROJ(snap) });
    assert.ok(g);
    assert.equal(g.severity, "founder_decision");
    assert.match(g.what_happened, /charge_customer/);
    assert.match(g.why_it_needs_attention, /does not run until the founder approves/);
    assert.match(g.available_action, /Claude Code session/);
    assert.deepEqual(g.evidence, [{ type: "event", ref: "ev-gate" }]);
    assert.match(g.reversible, /not reversible/);
  });

  // Reviewer B, finding 9: attention() ran C.verifyTask once per open task and C.diskStateOf once per artifact,
  // each of which scans the store or reads a file, with nothing bounding either. The budgets bound them — and the
  // examination that did not happen is reported as an item of its own, because "nothing needs you" and "I stopped
  // looking" must never render the same way.
  test("the panel bounds its own work and says so when the budget stopped it", () => {
    const { store, snap } = troubled();
    const full = MC.attention(store, snap, {});
    assert.equal(full.examination.complete, true);
    assert.equal(full.examination.task_budget, MC.ATTENTION_TASK_BUDGET);
    assert.equal(full.examination.file_budget, MC.ATTENTION_FILE_BUDGET);
    assert.equal(full.examination.tasks_examined, 1);
    assert.equal(full.examination.tasks_not_examined, 0);
    assert.equal(full.examination.files_read, 1);
    assert.deepEqual(full.items.filter((i) => i.kind === "incomplete_examination"), []);
    assert.equal(full.total, full.items.length, "the total must be the items, not a separately maintained number");

    const starved = MC.attention(store, snap, { taskBudget: 0, fileBudget: 0 });
    assert.equal(starved.examination.complete, false);
    assert.equal(starved.examination.tasks_examined, 0);
    assert.equal(starved.examination.tasks_not_examined, 1);
    assert.equal(starved.examination.files_read, 0);
    assert.equal(starved.examination.files_not_read, 1);
    const [stop] = starved.items.filter((i) => i.kind === "incomplete_examination");
    assert.ok(stop, "a budget that bit must produce an item, not a quieter page");
    assert.equal(stop.severity, "informational");
    assert.equal(stop.control_available_in_ui, false);
    assert.ok(stop.reason_no_control);
    assert.deepEqual(starved.items.filter((i) => i.kind === "open_task_with_gaps"), [],
      "the unexamined task must not be reported as examined and clean");
  });

  test("every kind the panel can emit is declared, and nothing outside that vocabulary appears", () => {
    assert.equal(MC.ATTENTION_KINDS.length, 12); // 12th: acceptance_disputed, Phase 4.9 finding S-OBJ-1
    assert.equal(new Set(MC.ATTENTION_KINDS).size, 12, "a duplicated kind would silently merge two different items");
    const { store, snap } = troubled();
    for (const opts of [{}, { projection: PROJ(snap), policies: { messaging: M.DEFAULT_POLICY } }, { taskBudget: 0, fileBudget: 0 }]) {
      const a = MC.attention(store, snap, opts);
      for (const i of a.items) assert.ok(MC.ATTENTION_KINDS.includes(i.kind), `${i.kind} is not in the declared vocabulary`);
      for (const i of a.items) assert.ok(MC.SEVERITIES.includes(i.severity), `${i.severity} is not a declared severity`);
    }
    // The gate scope the panel used is stated, so a reader can tell "none here" from "none anywhere".
    const g = MC.attention(store, snap, { projection: PROJ(snap) });
    assert.match(g.gates_scope, /sprint/);
    assert.equal(typeof g.gates_in_other_sprints, "number");
  });

  test("the phantom instance is reported as unconfirmed, not as activity", () => {
    const { store, snap, inst } = troubled();
    const [p] = MC.attention(store, snap, {}).items.filter((i) => i.kind === "phantom_instance");
    assert.ok(p);
    assert.equal(p.id, `instance:${inst}`);
    assert.match(p.what_happened, /no runtime ever confirmed/);
    assert.match(p.why_it_needs_attention, /inferred from the absence of a stop/);
    assert.equal(p.severity, "degraded");
  });

  test("the disagreement item fires at the policy limit and a later resolution marker clears it", () => {
    const build = (n, markerAfter) => {
      resetSeq();
      const ids = Array.from({ length: n }, (_, i) => mid(`cap-${i}`));
      const rows = [...taskRows({}), ...ids.flatMap((id, i) => messageRows({ id, type: "DISAGREEMENT",
        from: i % 2 ? "strategy" : "finance", to: i % 2 ? "finance" : "strategy" }))];
      if (markerAfter) rows.push(...escalationRows({ id: `esc-${sha256("later").slice(0, 16)}` }));
      const store = fakeStore(rows);
      return MC.attention(store, MC.snapshot(store, { sprintId: SPRINT }), { policies: { messaging: M.DEFAULT_POLICY } })
        .items.filter((i) => i.kind === "unresolved_disagreements");
    };
    assert.deepEqual(build(2, false), [], "two disagreements are below the limit of three");
    const [at] = build(3, false);
    assert.ok(at);
    assert.equal(at.message_ids.length, 3);
    assert.match(at.what_happened, /policy limit is 3/);
    assert.match(at.why_it_needs_attention, /escalate or settle it/);
    assert.deepEqual(build(3, true), [], "an escalation opened after them is the resolution marker the rule looks for");
  });

  test("with nothing outstanding the panel says so instead of showing an empty list", () => {
    resetSeq();
    const id = mid("fine");
    const rows = [...taskRows({ closed: { outcome: "completed" } }),
      ...messageRows({ id, states: [{ state: "DELIVERED", by: "strategy" }, { state: "ACKNOWLEDGED", from: "DELIVERED", by: "strategy" }] }),
      ...transportRows({ messageId: id, steps: ["requested", "bound", "started", "accepted", "settled"] }),
      ...artifactRows({ id: aid("fine"), author: "strategy", reviews: [{ revision: 0, by: "finance", verdict: "accepted" }] })];
    const store = fakeStore(rows);
    const a = MC.attention(store, MC.snapshot(store, { sprintId: SPRINT }), { policies: { messaging: M.DEFAULT_POLICY } });
    assert.deepEqual(a.items, []);
    assert.equal(a.total, 0);
    assert.deepEqual(a.counts, Object.fromEntries(MC.SEVERITIES.map((s) => [s, 0])));
    assert.match(a.empty_state, /Nothing needs the founder/);
    assert.ok(a.authority_note);
  });
});

// ---------- [fixture] the same read models over rows the real MCP server wrote ----------
// Each test here starts mcp/actions.js over stdio against a private store, drives the real tools, and then reads
// that store the way the dashboard will. The fixture synthesises the hook authorization record, so these prove
// the read models agree with the real WRITERS — never that a Claude Code session did anything.
const POLICIES = (F) => ({ messaging: F.mpolicy, transport: F.tpolicy, collaboration: F.policy });

const viewsOf = (F) => F.withStore((s) => {
  const snap = MC.snapshot(s, { sprintId: F.sprint });
  const policies = POLICIES(F);
  return { snap,
    meta: MC.sprintMeta(s, F.sprint),
    overview: MC.overview(snap, { meta: MC.sprintMeta(s, F.sprint), policies }),
    attention: MC.attention(s, snap, { policies, companyDir: F.companyDir }),
    threads: MC.threadList(snap, { limit: 100, policy: F.mpolicy }),
    timeline: MC.timeline(snap, { limit: 2000 }),
    artifact: (id) => MC.artifactDetail(snap, id, { companyDir: F.companyDir, policy: F.policy }),
  };
});

describe("[fixture] Mission Control over rows the real server wrote", () => {
  test("an accepted revision the file still matches reads as accepted, with a preview and no attention item", withF({}, async (F) => {
    await F.begin();
    const c = await F.pricingCollaboration();
    assert.ok((await F.review("finance", { artifact_id: c.artifact_id })).ok);
    assert.ok((await F.outcome("strategy")).ok);
    const close = await F.close({});
    assert.ok(close.ok, close.text);
    assert.equal(close.data.verification, "verified");
    const v = viewsOf(F);
    const det = v.artifact(c.artifact_id);
    assert.equal(det.acceptance.state, "accepted");
    assert.equal(det.acceptance.label, "ACCEPTED");
    assert.equal(det.acceptance.accepted_revision, 1);
    assert.equal(det.acceptance.current_revision, 1);
    assert.equal(det.acceptance.accepted_by, "finance");
    assert.equal(det.acceptance.current_author, "strategy");
    assert.equal(det.acceptance.drifted, false);
    assert.equal(det.on_disk.matches_record, true);
    assert.equal(det.on_disk.disk_sha256, sha256(PRICING_V1));
    // The preview reads the path from the STORE record through the same guard the MCP tools use.
    assert.equal(det.preview.available, true);
    assert.equal(det.preview.text, PRICING_V1);
    assert.equal(det.preview.truncated, false);
    assert.match(det.preview.notice, /never rendered as markup/);
    assert.equal(det.path, "company/pricing.md");
    assert.equal(det.revisions[1].verified_by.reviewer, "finance");
    assert.deepEqual(v.attention.items.filter((i) => i.kind.startsWith("acceptance")), []);
    assert.equal(v.overview.signals.superseded_acceptances, 0);
    assert.equal(v.overview.tasks.closed_verified, 1);
  }));

  test("an unrecorded edit after the acceptance is stale, and the panel says the approval no longer covers the file", withF({}, async (F) => {
    await F.begin();
    const c = await F.pricingCollaboration();
    assert.ok((await F.review("finance", { artifact_id: c.artifact_id })).ok);
    // Nobody records this: it is the drift the Phase 4.5 Demo A run actually produced.
    const drifted = F.write("pricing.md", PRICING_V1 + "\n- Added after Finance accepted revision 1, with no revision recorded.\n");
    const v = viewsOf(F);
    const det = v.artifact(c.artifact_id);
    assert.equal(det.acceptance.state, "stale");
    assert.equal(det.acceptance.label, "ACCEPTANCE STALE — ARTIFACT CHANGED AFTER APPROVAL");
    assert.equal(det.acceptance.accepted_revision, 1);
    assert.equal(det.acceptance.current_revision, 1, "the acceptance still stands as a fact about revision 1");
    assert.equal(det.acceptance.drifted, true);
    assert.equal(det.on_disk.matches_record, false);
    assert.equal(det.on_disk.disk_sha256, sha256(drifted));
    assert.match(det.acceptance.reason, /changed without record_revision/);
    const [item] = v.attention.items.filter((i) => i.kind === "acceptance_stale");
    assert.ok(item, `expected a stale acceptance item, got ${v.attention.items.map((i) => i.kind).join(", ")}`);
    assert.equal(item.severity, "degraded");
    assert.equal(item.control_available_in_ui, false);
    assert.match(item.what_happened, /no longer matches those bytes/);
    assert.match(item.why_it_needs_attention, /not a reviewed deliverable/);
    assert.match(item.available_action, /record_revision/);
    assert.equal(item.on_disk.matches_record, false);
  }));

  test("a later revision nobody accepted is superseded, with both revision numbers shown", withF({}, async (F) => {
    await F.begin();
    const c = await F.pricingCollaboration();
    assert.ok((await F.review("finance", { artifact_id: c.artifact_id })).ok);
    F.write("pricing.md", PRICING_V1 + "\n- A second pass on the support-cost line.\n");
    const r2 = await F.rev("strategy", { summary: "Recording the second pass on the support-cost line." });
    assert.ok(r2.ok, r2.text);
    assert.equal(r2.data.revision, 2);
    const v = viewsOf(F);
    const det = v.artifact(c.artifact_id);
    assert.equal(det.acceptance.state, "superseded");
    assert.equal(det.acceptance.label, "ACCEPTED AT AN EARLIER REVISION");
    assert.equal(det.acceptance.accepted_revision, 1);
    assert.equal(det.acceptance.current_revision, 2);
    assert.equal(det.acceptance.superseded, true);
    assert.equal(det.acceptance.drifted, false, "the file matches revision 2; it is the APPROVAL that is behind");
    assert.match(det.acceptance.reason, /has not been accepted by a non-author/);
    assert.equal(det.revisions[2].verified_by, null);
    assert.equal(v.overview.signals.superseded_acceptances, 1);
    assert.equal(v.attention.items.filter((i) => i.kind === "acceptance_superseded").length, 1);
  }));

  // Finding S-OBJ-1, the regression the finding asks for by name: accept a revision, send a DISAGREEMENT naming
  // it, and assert the artifact view reports the acceptance as disputed and names the undelivered message.
  test("an accepted revision with a recorded objection against it reads as accepted AND disputed, naming the undelivered message", withF({}, async (F) => {
    await F.begin();
    const c = await F.pricingCollaboration();
    assert.ok((await F.review("finance", { artifact_id: c.artifact_id })).ok);
    const obj = await F.send("research", "strategy", { type: "DISAGREEMENT",
      body: LONG("On company/pricing.md revision 1: the $29 floor rests on no recorded source, and I object to it standing as accepted."),
      disputes: { artifact_id: c.artifact_id, revision: 1 } });
    assert.ok(obj.ok, obj.text);
    const v = viewsOf(F);
    const det = v.artifact(c.artifact_id);
    assert.equal(det.acceptance.state, "accepted", "the acceptance is a fact about revision 1 and is not revoked by an objection");
    assert.equal(det.acceptance.accepted_by, "finance");
    assert.equal(det.acceptance.disputed, true);
    assert.equal(det.acceptance.label, "ACCEPTED — DISPUTED BY 1 RECORDED OBJECTION(S)");
    assert.equal(det.acceptance.disputes.checked, true, "the artifact view is the view that reads the mailbox");
    assert.equal(det.acceptance.disputes.unanswered, 1);
    const [d] = det.acceptance.disputes.against_accepted_revision;
    assert.equal(d.message_id, obj.data.message_id);
    assert.equal(d.by, "research");
    assert.equal(d.matched_by, "disputes_field");
    assert.equal(d.revision, 1);
    assert.equal(d.delivery_state, "QUEUED", "nobody read it, and the view says which state it is in rather than omitting it");
    assert.equal(d.delivered_at, null);
    assert.equal(d.answered, false);
    assert.match(det.acceptance.reason, /NOT revoked/);
    // and the objection is reachable from the detail without the reader knowing it lives under the acceptance
    assert.deepEqual(det.objections.map((x) => x.message_id), [obj.data.message_id]);
    const rel = det.related_messages.find((m) => m.message_id === obj.data.message_id);
    assert.ok(rel, "the objecting message must appear in the artifact's related messages");
    assert.equal(rel.objects_to_this_artifact, true);
    assert.equal(rel.state, "QUEUED");
  }));

  test("a disputed acceptance reaches the founder pages, so nobody has to open every artifact to find it", withF({}, async (F) => {
    await F.begin();
    const c = await F.pricingCollaboration();
    assert.ok((await F.review("finance", { artifact_id: c.artifact_id })).ok);
    const before = viewsOf(F);
    assert.equal(before.overview.signals.disputed_acceptances, 0);
    assert.deepEqual(before.attention.items.filter((i) => i.kind.startsWith("acceptance")), []);
    const obj = await F.send("research", "strategy", { type: "DISAGREEMENT",
      body: LONG("On company/pricing.md revision 1: the floor rests on no recorded source."),
      disputes: { artifact_id: c.artifact_id, revision: 1 } });
    assert.ok(obj.ok, obj.text);
    const v = viewsOf(F);
    assert.equal(v.overview.signals.disputed_acceptances, 1);
    assert.match(v.overview.signals.note, /A disputed acceptance IS counted: an objection is a store record, not a file/);
    const [item] = v.attention.items.filter((i) => i.kind === "acceptance_disputed");
    assert.ok(item, `expected a disputed-acceptance item, got ${v.attention.items.map((i) => i.kind).join(", ") || "nothing"}`);
    assert.equal(item.severity, "degraded");
    assert.equal(item.id, `acceptance:${c.artifact_id}`);
    assert.equal(item.disputed, true);
    assert.deepEqual(item.objections.map((o) => o.message_id), [obj.data.message_id]);
    assert.match(item.what_happened, /1 recorded objection\(s\) against revision 1 is on the record, 1 of them unanswered: DISAGREEMENT from research \(QUEUED\)/);
    assert.match(item.why_it_needs_attention, /per-revision and terminal/);
    assert.match(item.available_action, /There is no un-accept action/);
    assert.ok(item.agents.includes("research"), "the objecting agent is named");
    assert.ok(item.evidence.some((e) => e.type === "message" && e.ref === obj.data.message_id));
    assert.ok(MC.ATTENTION_KINDS.includes(item.kind));
  }));

  test("an objection that cites the artifact only in evidence_refs is still found, and the match is reported as inexact", withF({}, async (F) => {
    await F.begin();
    const c = await F.pricingCollaboration();
    assert.ok((await F.review("finance", { artifact_id: c.artifact_id })).ok);
    // The shape the one real objection of this phase used: an absolute path into the run's company directory.
    const obj = await F.send("research", "strategy", { type: "DISAGREEMENT",
      body: LONG("The pricing floor is unsupported; the file I mean is attached rather than named by id."),
      evidence_refs: [{ type: "file", ref: path.join(F.companyDir, "pricing.md") }] });
    assert.ok(obj.ok, obj.text);
    const det = viewsOf(F).artifact(c.artifact_id);
    assert.equal(det.acceptance.disputed, true);
    const [d] = det.acceptance.disputes.against_accepted_revision;
    assert.equal(d.message_id, obj.data.message_id);
    assert.equal(d.matched_by, "evidence_ref_path");
    assert.equal(d.exact, false);
    assert.equal(d.revision_stated, false);
    assert.equal(det.acceptance.disputes.matched_inexactly, 1);
    assert.match(det.acceptance.disputes.reason, /path suffix/);
    assert.match(det.acceptance.disputes.not_detected, /only in its prose body is not detected/);
  }));

  test("the real registry fills the role section, and a recruited specialist is a separate row", withF({}, async (F) => {
    await F.begin();
    const sp = await F.activeSpecialist({ task: "pricing" });
    const reg = REG.loadRegistry(F.dirs);
    const d = F.withStore((s) => MC.directory(MC.snapshot(s, { sprintId: F.sprint }), { registry: reg }));
    assert.ok(d.counts.roles > 0, "the project's own .claude/agents definitions");
    assert.equal(d.roles_note, null);
    for (const r of d.roles) {
      assert.equal(r.kind, "role");
      assert.equal(r.status, "approved");
      assert.match(r.note, /not a running agent/);
      assert.equal(r.state, undefined);
      assert.equal(r.runtime_agent_id, undefined);
    }
    const inst = d.instances.find((i) => i.instance_id === sp.id);
    assert.ok(inst, "the recruited specialist is an instance, not a role");
    assert.equal(inst.kind, "instance");
    assert.equal(inst.state, "ACTIVE");
    assert.equal(inst.role_id, sp.role);
    assert.equal(inst.requested_by, "product");
    assert.equal(inst.runtime_agent_id, sp.agentId);
    assert.equal(d.roles.some((r) => r.role_id === sp.id), false, "an instance id is never a role id");
    assert.match(d.liveness_note, /no daemon/);
    const mailbox = d.mailboxes.find((m) => m.address === sp.id);
    if (mailbox) assert.equal(mailbox.kind, "instance");
  }));

  test("a message read through the authenticated tool is DELIVERED with no transport receipt at all", withF({}, async (F) => {
    await F.begin();
    await F.pricingCollaboration();
    const v = viewsOf(F);
    assert.ok(v.snap.messages.length >= 4, `expected the collaboration's messages, got ${v.snap.messages.length}`);
    assert.deepEqual(v.snap.deliveries, [], "no transport_claim was made: these reads were direct");
    for (const m of v.snap.messages) {
      const l = MC.deliveryLabel(m, MC.deliveryOf(v.snap, m.message_id));
      assert.ok(MC.DELIVERY_LABELS.includes(l.label), `${m.message_id} produced ${l.label}`);
      assert.equal(l.transport_state, "none");
      assert.equal(l.wake_up_call_made, false);
      assert.equal(l.delivery_attempts, 0);
      assert.ok(["QUEUED", "DELIVERED", "ACKNOWLEDGED"].includes(l.label), `${l.label} without a transport row`);
    }
    assert.ok(v.snap.messages.some((m) => m.state === "DELIVERED"), "the fixture's reads really happened");
    assert.equal(v.overview.messages.stalled, 0);
    assert.equal(v.overview.limits.wakeups_used, 0);
  }));

  test("over real rows the timeline carries no message body and no raw payload", withF({}, async (F) => {
    await F.begin();
    const art = await F.pricingCollaboration();
    const v = viewsOf(F);
    const json = JSON.stringify(v.timeline);
    const bodies = v.snap.messages.map((m) => m.body).filter(Boolean);
    assert.ok(bodies.length >= 4);
    for (const b of bodies) assert.equal(json.includes(b.slice(0, 60)), false, "a stored body reached the timeline");
    assert.equal(json.includes('"payload"'), false);
    assert.ok(v.timeline.entries.length > 10);
    // Ordering is deterministic and every entry is one recorded row in this sprint.
    const seqs = v.timeline.entries.map((e) => e.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => b - a));
    const known = new Set(v.snap.rows.map((r) => r.seq));
    for (const e of v.timeline.entries) assert.ok(known.has(e.seq), `entry ${e.seq} is not a row in this sprint`);
    // `mode` is copied from the row, never decided by the view: a row that recorded no mode reports none.
    const modes = new Map(v.snap.rows.map((r) => [r.seq, r.mode ?? null]));
    for (const e of v.timeline.entries) assert.equal(e.mode, modes.get(e.seq), `entry ${e.seq} reported mode ${e.mode}`);
    // The real writers record no mode on a lifecycle row, so every entry here says "not recorded" and none of
    // them claims `simulated: false` — which would read as a claim that these events were real.
    assert.equal(v.timeline.entries.every((e) => e.mode === null), true, "a lifecycle row records no mode");
    assert.equal(v.timeline.entries.some((e) => e.simulated === false), false, "nothing unrecorded claims to be real");
    for (const e of v.timeline.entries) assert.match(e.mode_note, /simulated/);
    // A decision is recorded, never inferred. This collaboration produced a revision that answers a challenge and
    // a COMPLETION the challenger retrieved, and nobody has reviewed or closed anything: the view invents no
    // decision out of that activity, however decision-like it looks.
    assert.deepEqual(MC.timeline(v.snap, { limit: 2000, decisionsOnly: true }).entries, []);
    const rv = await F.review("finance", { artifact_id: art.artifact_id });
    assert.ok(rv.ok, rv.text);
    const after = viewsOf(F);
    const decisions = MC.timeline(after.snap, { limit: 2000, decisionsOnly: true }).entries;
    assert.equal(decisions.length, 1, "exactly the one decision that was recorded");
    assert.equal(decisions[0].event, "revision_reviewed");
    // The actor is a resolved identity, not a bare string: the reviewer is the finance ROLE mailbox, backed by a
    // runtime agent id, and the row says the hook attributed it rather than the caller claiming it.
    assert.equal(decisions[0].actor.address, "finance");
    assert.equal(decisions[0].actor.kind, "role");
    assert.equal(decisions[0].actor.attribution, "hook");
    assert.equal(decisions[0].actor.claimed_agent, null);
    assert.equal(decisions[0].result, "accepted");
    assert.equal(decisions[0].artifact_id, art.artifact_id);
    assert.match(after.timeline.decision_rule, /recorded, never inferred/);
  }));

  test("the attention panel's disagreement rule agrees with collaboration's own, before and after a marker", withF({}, async (F) => {
    await F.begin();
    assert.ok((await F.open("pricing", "strategy")).ok);
    // Three real DISAGREEMENT messages, alternating sides so both parties have standing to be quoted later.
    for (let i = 0; i < 3; i++) {
      const r = await F.send(i % 2 ? "strategy" : "finance", i % 2 ? "finance" : "strategy",
        { type: "DISAGREEMENT", task: "pricing", body: LONG(`round ${i}: the margin argument is not settled`) });
      assert.ok(r.ok, r.text);
    }
    const both = () => F.withStore((s) => {
      const snap = MC.snapshot(s, { sprintId: F.sprint });
      const item = MC.attention(s, snap, { policies: POLICIES(F), companyDir: F.companyDir })
        .items.find((i) => i.kind === "unresolved_disagreements") ?? null;
      const rule = C.disagreementPressure(s, snap.messages, { policy: F.mpolicy, sprintId: F.sprint, taskId: "pricing" });
      return { item, rule };
    });
    const before = both();
    assert.equal(before.rule.at_limit, true);
    assert.ok(before.item, "at the cap the panel must show it");
    assert.deepEqual(before.item.message_ids, before.rule.message_ids,
      "the panel reuses collaboration's rule rather than reinterpreting it");
    assert.equal(before.rule.resolved_after_seq, null);
    // An escalation is a resolution marker: both derivations must now agree that nothing is unresolved.
    const esc = await F.escalate("finance", { task: "pricing" });
    assert.ok(esc.ok, esc.text);
    const after = both();
    assert.equal(after.rule.unresolved, 0);
    assert.equal(after.rule.at_limit, false);
    assert.ok(after.rule.resolved_after_seq > 0);
    assert.equal(after.item, null, "and the panel drops the item for the same reason");
    // The escalation itself is now what needs attention, and it still offers no control.
    const [x] = F.withStore((s) => MC.attention(s, MC.snapshot(s, { sprintId: F.sprint }),
      { policies: POLICIES(F), companyDir: F.companyDir }).items.filter((i) => i.kind === "unsettled_escalation"));
    assert.ok(x);
    assert.equal(x.control_available_in_ui, false);
    assert.match(x.available_action, /resolve_escalation/);
  }));
});

// Phase 4.9 finding D-H2. mcp/store.js's projection excludes the judgment layer's own tool calls from its four
// action counters. The exclusion is defensible; the silence was not — and the field had no founder-facing reader
// at all, so there was no screen on which the number could even be wrong. overview() now carries both buckets,
// and distinguishes three different situations rather than collapsing two of them into "null".
describe("[pure] overview — action counters carry their own scope and exclusion (D-H2)", () => {
  const snap = () => { resetSeq(); return MC.snapshot(fakeStore([]), { sprintId: SPRINT }); };
  const proj = (actions) => ({ events: 0, last_seq: 0, chain: { ok: true, length: 0 }, revenue: {}, spend: {}, customers: {}, pending_gates: [], ...(actions ? { actions } : {}) });

  test("both buckets are passed through, and labelled store-wide because that is what the projection is", () => {
    const o = MC.overview(snap(), { projection: proj({ planned: 3, attempted: 20, succeeded: 6, failed: 14,
      analysis: { planned: 0, attempted: 7, succeeded: 0, failed: 7 }, analysis_note: "counts business actions only" }) });
    assert.deepEqual(o.actions.business, { planned: 3, attempted: 20, succeeded: 6, failed: 14 });
    assert.deepEqual(o.actions.analysis, { planned: 0, attempted: 7, succeeded: 0, failed: 7 });
    // The counters are store-wide while this view is a sprint view. Saying so is the same correction reviewer B's
    // finding 2 forced on `pending_founder_gates`, and for the same reason.
    assert.match(o.actions.scope, /the whole store/);
    assert.equal(o.actions.note, "counts business actions only");
  });

  test("a projection that predates the bucket reports the exclusion instead of reporting a zero", () => {
    const o = MC.overview(snap(), { projection: proj({ planned: 0, attempted: 2, succeeded: 2, failed: 0 }) });
    assert.deepEqual(o.actions.business, { planned: 0, attempted: 2, succeeded: 2, failed: 0 });
    assert.equal(o.actions.analysis, null, "an absent bucket must be null, never a fabricated set of zeroes");
    assert.match(o.actions.note, /predates the analysis bucket/);
  });

  test("a projection carrying no action counters is a third case, distinct from no projection at all", () => {
    // Hand-built projections exist in this suite and in the dashboard's callers. Reading
    // `projection.actions.planned` through one of them used to throw; reporting it as "no projection supplied"
    // would be a false statement about the caller. Both are stated as what they are.
    const withNone = MC.overview(snap(), { projection: proj(null) });
    assert.equal(withNone.actions.business, null);
    assert.match(withNone.actions.scope, /carried no action counters/);
    const without = MC.overview(snap(), {});
    assert.equal(without.actions.business, null);
    assert.match(without.actions.scope, /no store projection was supplied/);
    assert.notEqual(withNone.actions.note, without.actions.note, "two different situations were described with one sentence");
  });
});

// Phase 4.9 finding S-VIS-1. The store holds 21 refused tool calls across the two Phase 4.9 demonstrations, each
// with its refusal verbatim on its own kind:"action" row. No founder-facing route carried any of them: the only
// row a refused call left in the timeline was the `gate_consumed` approval recorded one sequence earlier, and
// that row is byte-identical to the one a SUCCESSFUL call of the same tool produces. §2 of the mandate says
// "all failures must remain visible" and §10 — the clause the mandate calls fundamental — says a failed action
// must not be hidden by a successful summary. A row that reads like a success standing where a failure happened
// is the stronger form of that violation, and that is what this covers.
//
// One correction to the finding, recorded here because the test depends on it: the finding said the action rows
// were "already in the same per-sprint scan". They are not — mcp/missioncontrol.js's `scan` reads
// kind:"lifecycle" rows only — so the fix needed a new narrow query (store.actionOutcomes), not just a map
// built from rows already in hand.
describe("[pure] timeline — an approval spent on a refused call does not read as a success (S-VIS-1)", () => {
  // mcp/actions.js GATE_BINDING_ACTION, repeated rather than imported for the reason test/messaging.test.js:28
  // gives: importing mcp/actions.js starts the MCP stdio server and hangs the importer. The [fixture] tests in
  // this file read the real server's own rows, so a rename cannot drift past both.
  const GATE_BINDING = "gate_binding";
  // The two rows the real writers emit around a gated tool call: the hook's `gate_consumed` lifecycle row, and
  // the call's own kind:"action" outcome row one sequence later under the same correlation.
  const callRows = ({ tool, corr, lifecycle, error = null, agent = "research" }) => [
    row({ action: GATE_BINDING, correlation_id: corr, attribution: "hook",
      payload: { event: "gate_consumed", gate_event: `ge-${corr}`, tool, agent_type: agent, outcome: "selected" } }),
    row({ kind: "action", action: tool, correlation_id: corr, lifecycle, mode: "live", agent_type: agent,
      payload: error ? { error } : {} }),
  ];
  const REASON = "INVALID finding: a paraphrased excerpt cannot support high confidence";
  const built = () => {
    resetSeq();
    const rows = [
      ...callRows({ tool: "record_research", corr: "idem:good", lifecycle: "succeeded" }),
      ...callRows({ tool: "record_research", corr: "idem:bad", lifecycle: "failed", error: REASON }),
    ];
    const store = fakeStore(rows);
    return MC.timeline(MC.snapshot(store, { sprintId: SPRINT }), { limit: 100 });
  };
  const approvals = (t) => t.entries.filter((e) => e.event === "gate_consumed").sort((a, b) => a.seq - b.seq);

  test("the two approval rows are distinguishable, which they were not before", () => {
    const [ok, bad] = approvals(built());
    // The precise defect: these two strings used to be equal. The assertion is written as the inequality the
    // finding reported, so it fails against the pre-fix code for the reason the finding gives.
    assert.notEqual(ok.summary, bad.summary,
      "a refused call and a successful call of the same tool still produce byte-identical founder-facing rows");
    assert.equal(ok.refusal, false);
    assert.equal(bad.refusal, true, "the approval row for a refused call is not flagged as a refusal");
  });

  test("the refusal reason the store recorded reaches the row, verbatim", () => {
    const [, bad] = approvals(built());
    assert.match(bad.summary, /the call then FAILED/);
    assert.ok(bad.summary.includes(REASON), "the reason the store holds is still not on any founder-facing row");
    assert.equal(bad.tool_outcome.lifecycle, "failed");
    assert.equal(bad.tool_outcome.error, REASON);
    assert.equal(bad.tool_outcome.action, "record_research");
  });

  test("a successful call says so without inventing a verification", () => {
    const [ok] = approvals(built());
    assert.equal(ok.tool_outcome.lifecycle, "succeeded");
    assert.equal(ok.tool_outcome.error, null);
    // `result` is the GATE's outcome and stays what it was: the approval record was selected. That is a
    // different fact from the call's outcome, and conflating the two is what hid the failures.
    assert.equal(ok.result, "selected");
    assert.doesNotMatch(ok.summary, /verified/i);
  });

  test("an approval whose call recorded no action row is reported as unresolved, not as done", () => {
    // Real and measured: 6 of 326 approvals on the Scenario A/B store are `get_instance`/`list_instances`,
    // tools that are not act()-wrapped and write no kind:"action" row at all.
    resetSeq();
    const t = MC.timeline(MC.snapshot(fakeStore([
      row({ action: GATE_BINDING, correlation_id: "arg:none", attribution: "hook",
        payload: { event: "gate_consumed", gate_event: "ge-none", tool: "list_instances", agent_type: "atlas", outcome: "selected" } }),
      row({ action: "list_instances", correlation_id: "arg:none", payload: { event: "PostToolUse" } }),
    ]), { sprintId: SPRINT }), { limit: 100 });
    const [a] = approvals(t);
    assert.equal(a.tool_outcome.found, false);
    assert.equal(a.tool_outcome.read, true, "the index was available; this row's outcome simply is not recorded");
    assert.match(a.summary, /no outcome row for that call was found/);
    assert.equal(a.refusal, false, "an unrecorded outcome is not a refusal either — it is unknown");
  });

  test("a store that cannot answer the query says so, rather than reporting every outcome as unrecorded", () => {
    // The B-L1 rule again: "I could not look" and "I looked and there was nothing" are different statements and
    // must not share a rendering. A store predating actionOutcomes() takes this path.
    resetSeq();
    const rows = callRows({ tool: "record_research", corr: "idem:bad", lifecycle: "failed", error: REASON });
    // Degraded in exactly one respect: no actionOutcomes(). It keeps the paging methods, because a store that
    // predates S-VIS-1's query is not a store that predates B-H5's paging, and because a scan() that quietly
    // fell back to a capped read for any store missing eachEvent would reintroduce the cliff invisibly.
    const blind = { ...fakeStore(rows) }; delete blind.actionOutcomes;
    const [a] = approvals(MC.timeline(MC.snapshot(blind, { sprintId: SPRINT }), { limit: 100 }));
    assert.equal(a.tool_outcome.read, false);
    assert.match(a.tool_outcome.reason, /does not implement actionOutcomes/);
    assert.match(a.summary, /did not read the outcome/);
    assert.equal(a.refusal, false, "a failure that was never read must not be asserted as one");
  });
});

// Phase 4.9 finding D-M1. The timeline's coverage sentence named three benign event kinds — PostToolUse, Stop,
// SessionStart — and described everything it does not cover as hook audit rows, while the structured field
// beside it said 29 of the 495 dismissed rows were `PostToolUseFailure`: tool calls that failed. The field was
// served and never rendered (0 occurrences in dashboard/mission.js, 0 in index.html), so the breakdown that
// contradicted the sentence was computed, published and invisible. §2 requires failures to stay visible.
//
// One correction to the finding's figures, which these tests encode. I recorded D's 431/495 as a one-row drift
// against my own 432/496; the Step 9 verification showed the drift was mine. The sprint holds 1,227 lifecycle
// rows and one further lifecycle row carries sprint_id NULL (a `ping` PostToolUse at seq 2, written before any
// sprint began), so the sprint-scoped read D was looking at reports 431/495 and a store-wide read reports
// 432/496. Both are correct for their scope. The last test below pins that scoping difference so it cannot be
// mistaken for a counting bug again.
describe("[pure] timeline — the uncovered rows are named, and the failures among them are not called audit noise (D-M1)", () => {
  // A row this timeline covers (a runtime row, via categoryOf's SubagentStart branch) and rows it does not
  // (the hook's own audit rows).
  const covered = () => row({ payload: { event: "SubagentStart", agent_type: "research" } });
  const audit = (event, error = null) => row({ action: "ping", payload: error ? { event, error } : { event } });
  const tl = (rows) => { resetSeq(); const s = fakeStore(rows); return MC.timeline(MC.snapshot(s, { sprintId: SPRINT }), { limit: 50 }); };

  test("every uncovered event is named with its own count, and the sentence is built from those names", () => {
    const t = tl([covered(), audit("PostToolUse"), audit("PostToolUse"), audit("Stop"),
      audit("PostToolUseFailure", "tool exploded")]);
    assert.deepEqual(t.not_covered_by_event, { PostToolUse: 2, PostToolUseFailure: 1, Stop: 1 });
    assert.equal(t.rows_not_covered, 4);
    // Derived, not hardcoded: each name the field carries appears in the prose with its count.
    for (const [k, n] of Object.entries(t.not_covered_by_event)) assert.match(t.coverage_rule, new RegExp(`${k} ${n}`));
    assert.doesNotMatch(t.coverage_rule, /SessionStart/,
      "the old sentence named SessionStart whether or not any such row existed");
  });

  test("a row recording an error of its own is counted as a failure and the sentence says so", () => {
    const t = tl([covered(), audit("PostToolUse"), audit("PostToolUseFailure", "tool exploded"),
      audit("PostToolUseFailure", "and again")]);
    assert.deepEqual(t.not_covered_recording_an_error, { PostToolUseFailure: 2 });
    assert.equal(t.not_covered_recording_an_error_total, 2);
    assert.match(t.coverage_rule, /2 of those 3 rows recorded an error of their own, so they are NOT routine audit noise/);
    assert.doesNotMatch(t.coverage_rule, /are hook audit rows \(PostToolUse/,
      "the clause that folded the failures into audit noise is the defect this finding is about");
  });

  test("the failure count comes from the row's own recorded error, not from the event's name", () => {
    // A `PostToolUseFailure` that recorded no error is not counted, and an ordinary `PostToolUse` that DID
    // record one is. A name match would get both backwards, which is why the fold reads payload.error — the
    // field .claude/hooks/log.js:26 writes on exactly these rows.
    const t = tl([covered(), audit("PostToolUseFailure"), audit("PostToolUse", "a tool reported an error")]);
    assert.deepEqual(t.not_covered_recording_an_error, { PostToolUse: 1 });
    assert.equal(t.not_covered_recording_an_error_total, 1);
  });

  test("no uncovered row recording an error is stated as such, rather than left to be read as unchecked", () => {
    const t = tl([covered(), audit("PostToolUse"), audit("Stop")]);
    assert.deepEqual(t.not_covered_recording_an_error, {});
    assert.equal(t.not_covered_recording_an_error_total, 0);
    assert.match(t.coverage_rule, /None of those 2 rows recorded an error of its own/);
  });

  test("a sprint-scoped read and a store-wide read of the same rows differ by the rows carrying no sprint, which is a scope difference and not a miscount", () => {
    resetSeq();
    const rows = [covered(), audit("PostToolUse"), audit("Stop"),
      // The same shape as the real store's seq-2 row: a hook audit row written before any sprint existed.
      row({ sprint_id: null, action: "ping", payload: { event: "PostToolUse" } })];
    const s = fakeStore(rows);
    const scoped = MC.timeline(MC.snapshot(s, { sprintId: SPRINT }), { limit: 50 });
    const wide = MC.timeline(MC.snapshot(s, {}), { limit: 50 });
    assert.equal(scoped.not_covered_by_event.PostToolUse, 1);
    assert.equal(wide.not_covered_by_event.PostToolUse, 2);
    assert.equal(scoped.rows_not_covered, 2);
    assert.equal(wide.rows_not_covered, 3);
    assert.equal(scoped.rows_covered, wide.rows_covered, "the unattributed row is uncovered in both reads");
  });
});

// Phase 4.9 finding D-M2. `mcp/actions.js`'s `spend()` wrote `agent_type: e.agent_type ?? MAIN_SESSION_SENTINEL`
// into the `gate_consumed` payload, so an identity INFERRED from the absence of a hook agent_type was stored in
// the same field that otherwise holds one the hook OBSERVED. D's captured row is the proof: seq 2388 of the
// Scenario A/B store carries `actor: {attribution:"system", actor_recorded:false, agent_type:null}` and its own
// payload asserts `agent_type:"atlas"`, so one event denies having a recorded actor in its structured field and
// asserts one in its sentence. The writer now records only what was observed and publishes the inference beside
// it as `caller: "main_session"` — a name no agent definition can hold, so it cannot be read as an observation.
//
// Rows written before the change keep their stored value and must keep rendering as they always did: the
// history recorded what it recorded. The last test below is that guarantee.
describe("gate_consumed — an inferred caller is not stored or shown as an observed one (D-M2)", () => {
  const GATE_BINDING = "gate_binding"; // see the note on the same constant above
  // mcp/actions.js MAIN_SESSION_CALLER. Repeated for the import reason, pinned here against the real writer.
  const MAIN = "main_session";

  test("[fixture] the real writer records agent_type only when the hook observed one", withF({}, async (F) => {
    await F.begin();
    // `as` defaults to "atlas" for the Atlas-only tools, and test/helpers/mcp-client.js:16 writes exactly what
    // gate.js writes for a main-session call: attribution "system" with NO agent_type. So this is the inferred
    // case, produced by the real path rather than asserted by a fixture row.
    assert.ok((await F.open("pricing", "strategy")).ok);
    // And this one the hook really did observe, as agent_type "strategy".
    assert.ok((await F.rev("strategy", { summary: "Registering the page before the challenge." })).ok);

    const byTool = (tool) => F.rows(GATE_BINDING, (e) => e.payload?.tool === tool);
    const [opened] = byTool("open_task");
    assert.ok(opened, `no gate_binding row for open_task; got ${F.rows(GATE_BINDING).map((e) => e.payload?.tool).join(", ")}`);
    assert.equal(opened.payload.agent_type, null, "nothing was observed, so nothing is recorded in the observation field");
    assert.equal(opened.payload.caller, MAIN, "the caller authorize() acted on is published, named as the inference it is");
    assert.notEqual(opened.payload.caller, "atlas", "the sentinel must not reach a stored row: a subagent can be called atlas");

    const [revised] = byTool("record_revision");
    assert.ok(revised, "no gate_binding row for record_revision");
    assert.equal(revised.payload.agent_type, "strategy");
    assert.equal(revised.payload.caller, "strategy", "an observed caller and the caller acted on are the same name");
  }));

  test("[fixture] the row that denies having a recorded actor no longer asserts one in its sentence", withF({}, async (F) => {
    await F.begin();
    assert.ok((await F.open("pricing", "strategy")).ok);
    const t = viewsOf(F).timeline;
    // A timeline entry carries no raw payload (timelineEntry's return shape), so the tool is matched in the
    // sentence that is itself under test.
    const [entry] = t.entries.filter((e) => e.event === "gate_consumed" && /spent by open_task/.test(e.summary));
    assert.ok(entry, "the approval row is missing from the timeline");
    // The two halves of D's proof, now agreeing with each other.
    assert.equal(entry.actor.actor_recorded, false);
    assert.equal(entry.actor.agent_type, null);
    assert.match(entry.summary, /no agent identity was recorded, so the caller is inferred from its absence/);
    assert.doesNotMatch(entry.summary, /spent by open_task \(atlas\)/,
      "the sentence that asserted an identity the same row denied having is the defect this finding is about");
  }));

  test("[pure] an observed identity is still shown plainly, with nothing said about inference", () => {
    resetSeq();
    const t = MC.timeline(MC.snapshot(fakeStore([
      row({ action: GATE_BINDING, attribution: "hook", agent_type: "finance",
        payload: { event: "gate_consumed", gate_event: "ge-1", tool: "review_revision", agent_type: "finance", caller: "finance", outcome: "selected" } }),
    ]), { sprintId: SPRINT }), { limit: 10 });
    // S-VIS-1 appends its own tri-state clause about the call's outcome; this test is about the identity
    // clause, so it matches the prefix rather than pinning a sentence another finding owns the tail of.
    assert.match(t.entries[0].summary, /^approval record spent by review_revision \(finance\), outcome selected/);
    assert.doesNotMatch(t.entries[0].summary, /inferred|from `caller`/);
  });

  test("[pure] a row written before this fix renders exactly as it always did", () => {
    resetSeq();
    // The historical shape, verbatim: the sentinel in `agent_type` and no `caller` field at all. Append-only
    // history is read as written — the fix is to the writer and the renderer, never to the record.
    const t = MC.timeline(MC.snapshot(fakeStore([
      row({ action: GATE_BINDING, attribution: "system",
        payload: { event: "gate_consumed", gate_event: "ge-old", tool: "list_instances", agent_type: "atlas", outcome: "selected" } }),
    ]), { sprintId: SPRINT }), { limit: 10 });
    assert.match(t.entries[0].summary, /^approval record spent by list_instances \(atlas\), outcome selected/);
    assert.doesNotMatch(t.entries[0].summary, /inferred|from `caller`/,
      "a pre-fix row says nothing about inference: it is reported exactly as it was stored");
  });

  test("[pure] a caller recorded with no agent_type and no sentinel says where the name came from", () => {
    resetSeq();
    const t = MC.timeline(MC.snapshot(fakeStore([
      row({ action: GATE_BINDING, attribution: "system",
        payload: { event: "gate_consumed", gate_event: "ge-2", tool: "open_task", caller: "research", outcome: "selected" } }),
    ]), { sprintId: SPRINT }), { limit: 10 });
    assert.match(t.entries[0].summary, /research \(from `caller`; no agent_type was recorded\)/);
  });
});

// ── Phase 4.9 finding B-H5 — the founder-facing read model is not bounded by a number nobody chose ──────────
//
// scan() took `limit = SCAN_LIMIT` (1,000,000) and passed it to a single ascending `events()` read, so past a
// million lifecycle rows the read model would stop seeing new history while the correlation-scoped point loads
// kept resolving. It pages now. SCAN_LIMIT stays exported as the value of an explicit cap, because a bounded
// scan is a legitimate thing for a caller to want — it is just no longer the default nobody asked for.
describe("[pure] the scan pages the whole history, and caps only when a caller asks (B-H5)", () => {
  const rows = () => { resetSeq(); return Array.from({ length: 12 }, (_, i) =>
    row({ correlation_id: `c-${i}`, payload: { event: "note", n: i } })); };

  test("the default scan sees every row, whatever the page size would have been", () => {
    const all = rows();
    const s = MC.scan(fakeStore(all));
    assert.equal(s.all.length, 12);
    assert.equal(s.last_seq, 12, "the cursor the dashboard polls with must be the real head");
  });

  test("an explicit limit still truncates, and the truncation is the caller's own instruction", () => {
    const all = rows();
    assert.equal(MC.scan(fakeStore(all), { limit: 5 }).all.length, 5);
    assert.equal(MC.scan(fakeStore(all), { limit: 5 }).last_seq, 5);
    // SCAN_LIMIT is still a number a caller may pass; it is no longer applied on their behalf.
    assert.equal(MC.SCAN_LIMIT, 1_000_000);
    assert.equal(MC.scan(fakeStore(all), { limit: MC.SCAN_LIMIT }).all.length, 12);
  });

  test("snapshot() defaults the same way, so no view is served a silently shortened history", () => {
    const all = rows();
    assert.equal(MC.snapshot(fakeStore(all), { sprintId: SPRINT }).last_seq, 12);
    assert.equal(MC.snapshot(fakeStore(all), { sprintId: SPRINT, limit: 4 }).last_seq, 4,
      "a capped snapshot reports the cursor it actually reached, not the store's real head");
  });
});
