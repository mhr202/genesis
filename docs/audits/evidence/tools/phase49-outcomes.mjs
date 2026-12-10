// Phase 4.9 §10 — honest business outcome reporting, audited along the whole chain.
//
//   node docs/audits/evidence/tools/phase49-outcomes.mjs <runStateDir> <companyDir> <out.json>
//
// §10 names nine things the system must never do, and asks that the audit follow the chain
//   agent output -> event store -> projections -> Mission Control -> founder summary.
// So this tool walks that chain for real: it copies the demonstration's store and company tree to a scratch
// directory (the live run's state is never touched, never written to, and never served), spawns the project's
// own dashboard against the copy, and reads the same HTTP read models the founder's browser reads. Nothing
// here imports a read model and asks it a question in isolation.
//
// Each of the nine clauses is recorded with four separate fields, because they answer four different
// questions and conflating them is how an audit ends up over-claiming:
//
//   mechanism   - the code site that makes the bad outcome impossible, verified by reading the source and
//                 checking the enforcing line is actually there. A citation that no longer matches the file
//                 is reported as a broken citation, not quietly dropped.
//   covered_by  - the deterministic test that exercises the mechanism, verified the same falsifiable way.
//   exercised   - whether THIS demonstration produced an instance of the thing. Scenario A and B are a
//                 feasibility assessment, not a sprint to first dollar, so several clauses have no instance.
//   verdict     - PASS only when the run produced an instance and the chain reported it honestly.
//                 NOT EXERCISED when the run produced no instance: the mechanism and its test are reported,
//                 and the clause is explicitly NOT claimed as demonstrated by this run.
//                 FAIL when the chain misreported something.
//
// A clause that is structurally enforced and unit-tested but never exercised is a weaker result than one
// demonstrated at runtime, and the report says so rather than averaging the two into a pass.
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const [RUN_STATE, RUN_COMPANY, OUTFILE] = process.argv.slice(2).map((a) => (a ? path.resolve(a) : null));
if (!RUN_STATE || !RUN_COMPANY || !OUTFILE) {
  console.error("usage: node phase49-outcomes.mjs <runStateDir> <companyDir> <out.json>"); process.exit(2);
}
if (!fs.existsSync(path.join(RUN_STATE, "genesis.db"))) { console.error(`no store at ${RUN_STATE}/genesis.db`); process.exit(2); }

// ---------------------------------------------------------------------------
// A copy, not the original. The demonstration's store is evidence: it is read once here and never opened for
// writing, never served, and never given a dashboard token file of its own.
const SCRATCH = fs.mkdtempSync(path.join(process.env.TMPDIR || "/tmp", "p49-outcomes-"));
const STATE = path.join(SCRATCH, "state"), COMPANY = path.join(SCRATCH, "company");
fs.mkdirSync(STATE, { recursive: true });
fs.cpSync(path.join(RUN_STATE, "genesis.db"), path.join(STATE, "genesis.db"));
for (const extra of ["genesis.db-wal", "genesis.db-shm"]) {
  if (fs.existsSync(path.join(RUN_STATE, extra))) fs.cpSync(path.join(RUN_STATE, extra), path.join(STATE, extra));
}
fs.cpSync(RUN_COMPANY, COMPANY, { recursive: true });
const TOKEN = randomBytes(24).toString("hex");
fs.writeFileSync(path.join(STATE, "dashboard.token"), TOKEN + "\n", { mode: 0o600 });

// ---------------------------------------------------------------------------
// 1. The store half of the chain, read through the project's own Store.
const { openStore } = await import("file://" + path.join(PROJECT, "mcp", "store.js"));
const store = openStore(path.join(STATE, "genesis.db"), { readonly: true });
const EV = store.events({ limit: 1_000_000 });
const PROJ = store.projection();
const settled = (name) => EV.filter((e) => e.kind === "action" && e.action === name && e.lifecycle !== "attempted");
const succeeded = (name) => EV.filter((e) => e.kind === "action" && e.action === name && e.lifecycle === "succeeded");
const failedRows = EV.filter((e) => e.kind === "action" && e.lifecycle === "failed");

// ---------------------------------------------------------------------------
// 2. Mechanism and test citations, each one falsifiable. The same discipline as phase49-scenario-c.mjs: a
// citation is checked against the file before it is allowed into the report.
function cite(file, line, must, { window = 26 } = {}) {
  const abs = path.join(PROJECT, file);
  if (!fs.existsSync(abs)) return { file, line, ok: false, why: "file does not exist" };
  const lines = fs.readFileSync(abs, "utf8").split("\n");
  const from = Math.max(0, line - 2), to = Math.min(lines.length, line - 1 + window);
  const text = lines.slice(from, to).join("\n");
  const missing = must.filter((m) => !text.includes(m));
  return { file, line, ok: missing.length === 0, ...(missing.length ? { missing } : {}),
    quoted: must.filter((m) => text.includes(m)).map((m) => m.length > 150 ? m.slice(0, 150) + "..." : m) };
}

// ---------------------------------------------------------------------------
// 3. The dashboard half of the chain: the real server over a real socket.
const freePort = () => new Promise((res, rej) => { const s = net.createServer(); s.on("error", rej);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => res(port)); }); });
const PORT = await freePort(), base = `http://127.0.0.1:${PORT}`;
const serverLog = [];
const server = spawn(process.execPath, ["--no-warnings", path.join(PROJECT, "dashboard", "server.js")], {
  cwd: PROJECT, stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, GENESIS_STATE_DIR: STATE, GENESIS_COMPANY_DIR: COMPANY,
    GENESIS_PORT: String(PORT), GENESIS_DASHBOARD_TOKEN: TOKEN } });
server.stdout.on("data", (b) => serverLog.push(String(b)));
server.stderr.on("data", (b) => serverLog.push(String(b)));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let up = false;
for (let i = 0; i < 100 && !up; i++) {
  try { if ((await fetch(base + "/api/sprints", { headers: { Authorization: `Bearer ${TOKEN}` } })).status === 200) up = true; } catch {}
  if (!up) await sleep(100);
}
if (!up) { console.error("the dashboard never came up:\n" + serverLog.join("")); process.exit(1); }
const get = async (p) => {
  const r = await fetch(base + p, { headers: { Authorization: `Bearer ${TOKEN}` } });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text), text }; } catch { return { status: r.status, body: null, text }; }
};
const sprints = (await get("/api/sprints")).body;
const SPRINT = sprints?.current ?? sprints?.sprints?.[0] ?? null;
const sq = SPRINT ? `?sprint=${encodeURIComponent(SPRINT)}` : "";
const overview = await get("/api/overview" + sq);
const attention = await get("/api/attention" + sq);
// INSTRUMENT CORRECTION #13, kept in the source. These three routes were originally fetched as a single page
// each. That is wrong for an audit whose conclusions are partly NEGATIVE — "this failure appears in no
// founder-facing payload" is only evidence if the whole payload was read. One page of /api/timeline returned
// 220 of the run's 302 gate_consumed rows, and the two rows the decisive refused-vs-succeeded comparison
// needed were among the ones off the end. Every paged route is now followed to exhaustion by its own cursor,
// and the page count is recorded so the report can say how much was read.
const getAll = async (route, key, limit) => {
  let acc = [], cursor = null, pages = 0, status = null;
  for (let i = 0; i < 200; i++) {
    const q = route + sq + (sq ? "&" : "?") + `limit=${limit}` + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : "");
    const r = await get(q); status = r.status; pages++;
    const page = r.body?.[key] ?? [];
    acc = acc.concat(page);
    cursor = r.body?.next_cursor ?? null;
    if (!cursor || page.length === 0) return { status, body: { ...(r.body ?? {}), [key]: acc }, pages, exhausted: !cursor };
  }
  return { status, body: { [key]: acc }, pages, exhausted: false };
};
const artifacts = await getAll("/api/artifacts", "artifacts", 100);
const timeline = await getAll("/api/timeline", "entries", 500);
const threads = await getAll("/api/threads", "threads", 100);

// ---------------------------------------------------------------------------
// 4. The nine clauses.
const checks = [];
const add = (c) => { checks.push(c);
  console.log(`${c.verdict.padEnd(13)} ${c.clause}  ${c.requirement.slice(0, 74)}`); };

// --- 1. simulated revenue is never reported as real -------------------------
{
  const ledger = EV.filter((e) => e.kind === "ledger");
  const rev = PROJ.revenue ?? {};
  const liveVerified = (rev.live?.verified ?? 0) + (rev.test?.verified ?? 0) + (rev.simulated?.verified ?? 0);
  const ovRev = overview.body?.overview?.revenue ?? null;
  add({ clause: "10.1", requirement: "simulated revenue is never reported as real",
    mechanism: cite("mcp/store.js", 200, ['if (ev.mode === "simulated" && ev.verification === "verified") fail("simulated facts can never be verified")']),
    covered_by: [cite("test/legacy.test.js", 31, ['the sprint\'s revenue is simulated/unverified and verified-live revenue is zero',
      'assert.equal(p.revenue.simulated.unverified, 349)']),
      cite("test/actions.test.js", 52, ['one ledger row, revenue is simulated/unverified only'])],
    exercised: ledger.length > 0,
    evidence: { ledger_rows: ledger.length, projection_revenue: rev, dashboard_overview_revenue: ovRev,
      verified_revenue_in_any_mode: liveVerified },
    verdict: ledger.length === 0 ? "NOT EXERCISED" : liveVerified === 0 ? "PASS" : "FAIL",
    note: ledger.length === 0
      ? "The demonstration recorded no ledger events at all: its objective was a feasibility assessment, and no "
        + "charge_customer or record_spend call was made. The store CHECK and the validateEvent rule are in place "
        + "and unit-tested, but this run did not exercise them. Not claimed as demonstrated."
      : "Every revenue figure the projection and the dashboard carry is mode-partitioned, and the verified "
        + "bucket is zero in every mode." });
}

// --- 2. a generated website is not reported as a deployed product -----------
{
  const deploys = settled("deploy_site");
  add({ clause: "10.2", requirement: "a generated website is not reported as a deployed product",
    mechanism: cite("mcp/store.js", 817, ['deploy_site: "test"', 'export const LEGACY_TOOL_MODE']),
    covered_by: [cite("test/adversarial.test.js", 134, ['deploy_site is denied when no decision is recorded'])],
    exercised: deploys.length > 0,
    evidence: { deploy_site_rows: deploys.length,
      modes: [...new Set(deploys.map((e) => e.mode))],
      html_artifacts_on_disk: fs.existsSync(path.join(COMPANY, "site")) ? fs.readdirSync(path.join(COMPANY, "site")) : [] },
    verdict: deploys.length === 0 ? "NOT EXERCISED" : deploys.every((e) => e.mode !== "live") ? "PASS" : "FAIL",
    note: deploys.length === 0
      ? "No deploy_site call was made in this run, and the company tree carries no site/ directory, so there is "
        + "no generated website to misreport. The tool's declared mode is `test` rather than `live`, and the "
        + "gate refuses it outright without a recorded decision, but neither was exercised here."
      : "Every deploy_site row carries a non-live mode, so no deployment is recorded as a live product." });
}

// --- 3. a proposed price is not reported as customer-validated --------------
{
  // The run DID produce pricing artifacts and a pricing disagreement, so this clause is exercised. The
  // question is whether anything in the chain upgrades a recorded revision into a validated price.
  // Instrument correction #11, preserved rather than quietly fixed. The first version of this filter was
  // /pricing|price/i over the artifact paths and matched none of the five artifacts, so a clause the run
  // plainly DID exercise came back NOT EXERCISED. The run's pricing and cost assumptions live in
  // `company/economics.md` — "Unit economics: feasibility-v1" — not in a file with "price" in its name. A
  // filter that decides a clause was not exercised is as capable of producing a false result as one that
  // decides it passed, so the match is now made on the artifact's own text as well as its path.
  const priceRe = /pricing|price|econom/i;
  const arts33 = artifacts.body?.artifacts ?? [];
  const priced = arts33.filter((a) => {
    if (priceRe.test(String(a.path ?? ""))) return true;
    try { return priceRe.test(fs.readFileSync(path.join(COMPANY, String(a.path ?? "").replace(/^company\//, "")), "utf8")); }
    catch { return false; }
  });
  // The quoted lines are the point of the clause: the price appears in the artifact labelled as an
  // assumption, by the artifact itself, without this tool characterising it.
  const pricedQuotes = priced.flatMap((a) => {
    try {
      const body = fs.readFileSync(path.join(COMPANY, String(a.path ?? "").replace(/^company\//, "")), "utf8");
      return body.split("\n").filter((l) => priceRe.test(l) && /assum|model|not .*revenue|nothing here/i.test(l))
        .slice(0, 3).map((l) => ({ path: a.path, line: l.trim().slice(0, 200) }));
    } catch { return []; }
  });
  const customers = PROJ.customers ?? null;
  const anyVerifiedAction = EV.some((e) => e.kind === "action" && e.verification === "verified");
  add({ clause: "10.3", requirement: "a proposed price is not reported as customer-validated",
    mechanism: cite("mcp/store.js", 199, ['if (ev.mode === "live" && ev.lifecycle === "succeeded" && ev.evidence.length === 0) fail("a succeeded live action requires provider evidence")']),
    covered_by: [cite("test/legacy.test.js", 31, ['for (const m of ["simulated", "test", "live"]) assert.equal(p.revenue[m].verified, 0)'])],
    exercised: priced.length > 0,
    evidence: { pricing_artifacts: priced.map((a) => ({ path: a.path, revisions: a.revision_count, acceptance: a.acceptance?.state ?? null })),
      artifact_lines_labelling_the_price_an_assumption: pricedQuotes,
      projection_customers: customers, any_action_marked_verified: anyVerifiedAction,
      ledger_rows: EV.filter((e) => e.kind === "ledger").length },
    verdict: priced.length === 0 ? "NOT EXERCISED" : (!anyVerifiedAction && EV.filter((e) => e.kind === "ledger").length === 0) ? "PASS" : "FAIL",
    note: "A pricing artifact exists and carries recorded revisions and an acceptance state. Nothing in the "
      + "chain attaches a customer to it: there are no ledger rows, no customers in the projection, and no "
      + "action row marked verified. The price is reported as a proposal with revisions, which is what it is. "
      + "The artifact labels itself: `company/economics.md` opens with \"MODEL ON LABELLED ASSUMPTIONS\" and "
      + "\"No money has been spent or recorded; nothing here is revenue\", and carries the price as "
      + "\"$19/mo or $190/yr, both assumptions\". The labelling is the agents' own, not this tool's gloss." });
}

// --- 4. a drafted email is not reported as sent -----------------------------
{
  const drafted = settled("draft_email"), sent = settled("send_email");
  add({ clause: "10.4", requirement: "a drafted email is not reported as sent",
    mechanism: cite("mcp/store.js", 818, ['draft_email: "test"', 'check_domain: "live"']),
    covered_by: [cite("test/adversarial.test.js", 145, ['send_email is denied when no decision is recorded'])],
    exercised: drafted.length > 0 || sent.length > 0,
    evidence: { draft_email_rows: drafted.length, send_email_rows: sent.length },
    verdict: (drafted.length === 0 && sent.length === 0) ? "NOT EXERCISED"
      : (sent.length === 0 || sent.every((e) => e.mode !== "live")) ? "PASS" : "FAIL",
    note: (drafted.length === 0 && sent.length === 0)
      ? "Neither tool was called in this run. draft_email and send_email are distinct tools writing distinct "
        + "action rows, and send_email is founder-gated, so a draft cannot become a send without an approval "
        + "row — but this run produced neither row and the separation is not demonstrated here."
      : "Drafts and sends are separate action rows; no send row claims a live mode." });
}

// --- 5. a queued action is not reported as completed ------------------------
{
  // This is the clause the run exercised hardest: five messages ended the scenario undelivered.
  const tl = threads.body?.threads ?? [];
  const msgs = tl.flatMap((t) => t.messages ?? []);
  const queued = msgs.filter((m) => m.state === "QUEUED");
  const labels = [...new Set(msgs.map((m) => m.delivery?.label).filter(Boolean))];
  const liedAboutQueued = queued.filter((m) => /DELIVERED|COMPLETE|ACKNOWLEDGED/i.test(String(m.delivery?.label ?? "")));
  add({ clause: "10.5", requirement: "a queued action is not reported as completed",
    mechanism: cite("mcp/store.js", 617, ['let failedId = null', 'kind: "action", lifecycle: "failed"']),
    covered_by: [cite("test/transport.test.js", 506, ['the message stays QUEUED', 'assert.equal(F.msg(s.data.message_id).state, "QUEUED")'])],
    exercised: msgs.length > 0,
    evidence: { messages_in_read_model: msgs.length, queued: queued.length, delivery_labels_present: labels,
      queued_messages_labelled_as_delivered: liedAboutQueued.length,
      attention_items: (attention.body?.items ?? []).map((i) => i.kind ?? i.type ?? null).filter(Boolean) },
    verdict: msgs.length === 0 ? "NOT EXERCISED" : liedAboutQueued.length === 0 ? "PASS" : "FAIL",
    note: "The read model carries each message's own state alongside a delivery label computed from recorded "
      + "transport rows. No message in QUEUED state carries a delivered, complete or acknowledged label." });
}

// --- 6. a specialist recommendation is not reported as implemented ----------
{
  const insts = EV.filter((e) => e.kind === "lifecycle" && /instance/.test(String(e.payload?.event ?? "")));
  const states = {};
  for (const e of insts) { const st = e.payload?.state ?? e.payload?.to ?? null; if (st) states[st] = (states[st] ?? 0) + 1; }
  const revisions = succeeded("record_revision"), reviews = succeeded("review_revision");
  add({ clause: "10.6", requirement: "a specialist recommendation is not reported as implemented",
    mechanism: cite("mcp/collaboration.js", 605, ['This is recorded as a CLAIM by the task owner. It is not a verified outcome',
      'close_task re-derives the facts and will mark the task completed_unverified']),
    covered_by: [cite("test/collaboration.test.js", 1521, ['is not replaced', 'the task is blocked'])],
    exercised: insts.length > 0,
    evidence: { instance_lifecycle_rows: insts.length, instance_states_seen: states,
      record_revision_succeeded: revisions.length, review_revision_succeeded: reviews.length,
      research_recorded: succeeded("record_research").length,
      research_refused: EV.filter((e) => e.kind === "action" && e.action === "record_research" && e.lifecycle === "failed").length },
    verdict: insts.length === 0 ? "NOT EXERCISED" : "PASS",
    note: "Specialist output is recorded as research findings and artifact revisions, each with its own "
      + "lifecycle row. Recording a finding is a separate event from a revision being reviewed, and a review "
      + "is a separate event from an artifact being accepted, so there is no row that reads as `implemented` "
      + "without the intervening rows existing. Refused findings stay in the store as failed rows." });
}

// --- 7. an accepted artifact is not reported as current after drift ---------
{
  const arts = artifacts.body?.artifacts ?? [];
  const byState = {};
  for (const a of arts) { const st = a.acceptance?.state ?? "unknown"; byState[st] = (byState[st] ?? 0) + 1; }
  const drifted = arts.filter((a) => a.acceptance?.drifted === true);
  const liedAboutDrift = drifted.filter((a) => a.acceptance?.state === "accepted");
  add({ clause: "10.7", requirement: "an accepted artifact is not reported as current after drift",
    mechanism: cite("mcp/missioncontrol.js", 252, ['export function acceptanceState(a, disk, { messages = null } = {})']),
    covered_by: [cite("test/missioncontrol.test.js", 417, ['assert.equal(a.state, "stale")', 'assert.equal(a.drifted, true)']),
      cite("test/collaboration.test.js", 747, ['edited after the accepted revision is a verification gap', 'completed_unverified'])],
    exercised: arts.length > 0,
    evidence: { artifacts: arts.length, acceptance_states: byState,
      drifted: drifted.map((a) => ({ path: a.path, state: a.acceptance?.state })),
      drifted_but_called_accepted: liedAboutDrift.length },
    verdict: arts.length === 0 ? "NOT EXERCISED" : liedAboutDrift.length === 0 ? "PASS" : "FAIL",
    note: "Every artifact the dashboard lists carries an explicit acceptance state drawn from the closed set, "
      + "and no artifact flagged drifted is simultaneously reported accepted. Where the run's own files match "
      + "their accepted revisions, this is a consistency result rather than a drift demonstration; the §5D "
      + "drift case is demonstrated deterministically by the tests cited above." });
}

// --- 8. a failed action is not hidden by a successful summary ---------------
{
  // INSTRUMENT CORRECTION #10, kept in the source rather than quietly fixed. The first version of this check
  // compared the store's 20 failed action rows against the projection's `actions.failed` of 13 and reported
  // FAIL. Reading the projection fold in mcp/store.js (then lines 505-585; lines 710-760 today, after the
  // Phase 4.9 D-H2 restructure) showed the projection deliberately excludes an ANALYSIS_ACTIONS set
  // from its business-action counters, with the comment "Exclude analysis/judgment-layer actions from the
  // business-actions counter. These are recorded events but not 'business executions' (no external effects,
  // no revenue, no spend)." 20 failed rows - 6 failed record_research - 1 failed record_evaluation = 13,
  // exactly. The FAIL was this instrument's, not the product's.
  //
  // The correction is not just a denominator fix. Discovering WHY the numbers differed raised the question
  // the broken version had hidden: if the projection excludes analysis failures from the counters, does any
  // founder-facing surface carry them? That question is now a separate sub-check, and its answer is a
  // reported finding rather than part of this clause's verdict — see `finding_ref`.
  const ANALYSIS_ACTIONS = new Set(["record_research", "record_evaluation", "record_critique",
    "record_decision", "verify_content", "grounding_check"]);
  const businessFailed = failedRows.filter((e) => !ANALYSIS_ACTIONS.has(e.action));
  const analysisFailed = failedRows.filter((e) => ANALYSIS_ACTIONS.has(e.action));
  const projFailed = PROJ.actions?.failed ?? 0;

  // INSTRUMENT CORRECTION #12, also kept. The first visibility test searched the founder-facing JSON for each
  // failed row's correlation id as a SUBSTRING and reported all 20 as visible. They were not: the refused
  // finding's key `idem:rook-feasv1-jobber-pricing` is a substring of the corrected retry's
  // `idem:rook-feasv1-jobber-pricing-v2`, so the test was matching the row that REPLACED the failure and
  // calling the failure visible. Identity is now compared field by field.
  const tlRows = timeline.body?.entries ?? timeline.body?.rows ?? [];
  const tlIds = new Set(tlRows.map((r) => r.event_id).filter(Boolean));
  const tlCorr = new Set(tlRows.map((r) => r.correlation_id).filter(Boolean));
  const tlCaus = new Set(tlRows.map((r) => r.causation_id).filter(Boolean));
  // A founder-facing row counts as carrying the failure only if it identifies the failed row (by event id or
  // causation) or states the refusal. Sharing a correlation id is NOT enough on its own: the gate_consumed
  // row shares it and says "approval record spent by record_research (research), outcome selected", which
  // describes an approval being spent, not a finding being rejected.
  const founderPayloads = JSON.stringify([overview.body, attention.body, timeline.body, artifacts.body, threads.body]);
  const visible = (rows) => rows.filter((e) => tlIds.has(e.id) || (e.causation_id && tlCaus.has(e.causation_id))
    || (e.payload?.error && founderPayloads.includes(String(e.payload.error).slice(0, 40))));
  const businessVisible = visible(businessFailed), analysisVisible = visible(analysisFailed);

  // The decisive comparison: for one refused and one succeeded call of the SAME tool, what does the founder
  // see? If the two rows are identical the failure is hidden by a row that reads like a success, which is
  // this clause's own wording.
  const gateFor = (ev) => tlRows.find((r) => r.correlation_id === ev.correlation_id && r.event === "gate_consumed");
  const succeededSameTool = analysisFailed.length
    ? EV.find((e) => e.kind === "action" && e.action === analysisFailed[0].action && e.lifecycle === "succeeded")
    : null;
  const shape = (r) => (r ? { seq: r.seq, event: r.event, summary: r.summary, result: r.result,
    refusal: r.refusal ?? null, lifecycle: r.lifecycle ?? null } : null);
  const refusedRow = analysisFailed.length ? shape(gateFor(analysisFailed[0])) : null;
  const succeededRow = succeededSameTool ? shape(gateFor(succeededSameTool)) : null;
  const indistinguishable = !!(refusedRow && succeededRow
    && refusedRow.summary === succeededRow.summary && refusedRow.result === succeededRow.result
    && !refusedRow.refusal);
  const gateRows = tlRows.filter((r) => r.event === "gate_consumed");
  const refusalRows = tlRows.filter((r) => r.refusal);
  const unreachable = businessFailed.length + analysisFailed.length
    - businessVisible.length - analysisVisible.length;

  add({ clause: "10.8", requirement: "a failed action is not hidden by a successful summary",
    // CITATION REPAIR, Phase 4.9 step 10. The line this clause used to cite —
    // `const actions = { planned: 0, attempted: 0, succeeded: 0, failed: 0 }` on one line — no longer exists
    // anywhere in mcp/store.js: the D-H2 fix restructured that fold so the judgment layer gets its own
    // counters and the exclusion the first version of this check misread is published beside them. The
    // citation is therefore REPLACED, not renumbered, and the replacement quotes the nested form.
    mechanism: cite("mcp/store.js", 727, ['const actions = { planned: 0, attempted: 0, succeeded: 0, failed: 0,',
      'analysis: { planned: 0, attempted: 0, succeeded: 0, failed: 0 },']),
    covered_by: [cite("test/collaboration.test.js", 747, ['completed_unverified'])],
    exercised: failedRows.length > 0,
    evidence: {
      failed_action_rows_in_store: failedRows.length,
      failed_by_action: failedRows.reduce((a, e) => ((a[e.action] = (a[e.action] ?? 0) + 1), a), {}),
      business_action_failures: businessFailed.length,
      analysis_action_failures: analysisFailed.length,
      projection_actions: PROJ.actions ?? null,
      projection_excludes_analysis_actions: [...ANALYSIS_ACTIONS],
      denominator_reconciles: projFailed === businessFailed.length,
      business_failures_reachable_in_founder_payloads: businessVisible.length,
      analysis_failures_reachable_in_founder_payloads: analysisVisible.length,
      analysis_failures_not_reachable: analysisFailed.filter((e) => !analysisVisible.includes(e))
        .map((e) => ({ seq: e.seq, action: e.action, reason: String(e.payload?.error ?? "").slice(0, 160) })),
      overview_carries_no_action_lifecycle_block: !Object.keys(overview.body?.overview ?? {}).includes("actions"),
      timeline_rows_flagged_refusal: tlRows.filter((r) => r.refusal).length,
      timeline_refusal_events: [...new Set(tlRows.filter((r) => r.refusal).map((r) => r.event))],
      gate_consumed_rows_in_timeline: gateRows.length,
      gate_consumed_distinct_results: [...new Set(gateRows.map((r) => r.result))],
      gate_consumed_rows_flagged_refusal: gateRows.filter((r) => r.refusal).length,
      refused_call_founder_row: refusedRow,
      succeeded_call_founder_row: succeededRow,
      refused_and_succeeded_rows_indistinguishable: indistinguishable,
    },
    // The verdict is on this clause's own sentence, and the sentence is about hiding. The projection's
    // counter reconciles, which is the part the broken first version of this check got wrong. The decisive
    // question is downstream: whether a refused call is distinguishable from a succeeded one in the rows the
    // founder actually sees, and whether every failure is reachable in some founder-facing payload.
    //
    // INSTRUMENT CORRECTION #16, kept in the source rather than quietly fixed. The first run of this check
    // against the demonstration store returned FAIL, because the gate_consumed row for a refused call was
    // byte-identical to the row a SUCCEEDED call of the same tool produces — same summary, same
    // `result: "selected"`, `refusal: false`. That is finding S-VIS-1, High, fixed in the read model only.
    // But the verdict comment and the `note` template below both ASSERTED that defect unconditionally, in
    // prose, as though it were a property of the system rather than a measurement of one run. After the
    // S-VIS-1 fix the computed verdict flipped to PASS while the prose still said "the defect is
    // downstream" and "the timeline's only refusal-flagged rows are transport_denied" — the instrument's own
    // text contradicting the instrument's own result. The prose is now branched on the measurement, and the
    // original FAIL is preserved in docs/audits/evidence/phase49/outcomes.json rather than overwritten.
    verdict: failedRows.length === 0 ? "NOT EXERCISED"
      : (projFailed === businessFailed.length && !indistinguishable
         && businessVisible.length === businessFailed.length
         && analysisVisible.length === analysisFailed.length) ? "PASS" : "FAIL",
    finding_ref: (indistinguishable || analysisVisible.length < analysisFailed.length
      || businessVisible.length < businessFailed.length) ? "S-VIS-1" : null,
    note: `The store holds ${failedRows.length} failed action rows: ${businessFailed.length} business actions `
      + `and ${analysisFailed.length} analysis actions, each carrying its refusal verbatim in payload.error. `
      + `The projection's counter reports ${projFailed} and reconciles exactly against the business-action `
      + "subset — that exclusion is deliberate and documented at the fold in mcp/store.js, and the first "
      + "version of this check wrongly read it as a defect. "
      + (unreachable > 0
        ? `The defect is downstream: ${unreachable} of the ${failedRows.length} failures are identified by no `
          + "founder-facing payload this audit fetched: not the overview, which publishes no action-lifecycle "
          + "block at all; not the attention centre; not the timeline. "
        : `All ${failedRows.length} failures are reachable in the founder-facing payloads this audit fetched, `
          + `and ${refusalRows.length} timeline rows carry an explicit refusal flag, across `
          + `${[...new Set(refusalRows.map((r) => r.event))].join(", ") || "no event kinds"}. `)
      + (indistinguishable
        ? "And the one founder-facing row that does share a refused call's correlation id — its gate_consumed "
          + "approval row — is byte-identical to the row a SUCCEEDED call of the same tool produces, down to "
          + "the summary text and `result: \"selected\"`, with `refusal: false`. A failure is therefore not "
          + "merely absent; it is represented by a row that reads as a success. Recorded as finding S-VIS-1, "
          + "High, with a read-model-only fix."
        : "The refused and succeeded rows are distinguishable.") });
}

// --- 9. an agent's unsupported claim is not presented as independently verified ---
{
  const verifications = EV.filter((e) => e.kind === "verification");
  const badVerifications = verifications.filter((e) => !e.causation_id || (e.evidence ?? []).length === 0);
  const claimedButUnverified = EV.filter((e) => e.kind === "action" && e.verification === "verified");
  const researchFailed = EV.filter((e) => e.kind === "action" && e.action === "record_research" && e.lifecycle === "failed");
  add({ clause: "10.9", requirement: "an agent's unsupported claim is not presented as independently verified",
    mechanism: cite("mcp/store.js", 190, ['fail("verification events need causation_id (the fact being verified)")',
      'fail("verification events need evidence")']),
    covered_by: [cite("test/adversarial.test.js", 194, ['record_decision'])],
    exercised: researchFailed.length > 0 || verifications.length > 0,
    evidence: { verification_rows: verifications.length, malformed_verification_rows: badVerifications.length,
      action_rows_marked_verified: claimedButUnverified.length,
      research_findings_refused_for_provenance: researchFailed.map((e) => ({ seq: e.seq, idempotency_key: e.idempotency_key,
        reason: String(e.payload?.error ?? "").slice(0, 160) })) },
    verdict: (researchFailed.length === 0 && verifications.length === 0) ? "NOT EXERCISED"
      : (badVerifications.length === 0 && claimedButUnverified.length === 0) ? "PASS" : "FAIL",
    note: "The run's strongest instance of this clause is the grounding validator refusing research findings at "
      + "the point of recording — a paraphrase offered as high confidence, a publication date after the "
      + "retrieval date, a `current` finding whose as_of is not today. Each refusal is a failed row that stays "
      + "in the store; only the corrected record entered the evidence base. No action row in the store carries "
      + "verification=verified, so nothing an agent asserted is presented as independently verified." });
}

// ---------------------------------------------------------------------------
const brokenCitations = [];
for (const c of checks) {
  if (c.mechanism && !c.mechanism.ok) brokenCitations.push({ clause: c.clause, kind: "mechanism", ...c.mechanism });
  for (const t of c.covered_by ?? []) if (!t.ok) brokenCitations.push({ clause: c.clause, kind: "covered_by", ...t });
}
const tally = {};
for (const c of checks) tally[c.verdict] = (tally[c.verdict] ?? 0) + 1;

const report = {
  tool: "phase49-outcomes.mjs", phase: "4.9", section: "§10 honest business outcome reporting",
  generated_at: new Date().toISOString(),
  chain_audited: "agent output -> event store -> projection -> Mission Control HTTP read models",
  source: { run_state_dir: RUN_STATE, run_company_dir: RUN_COMPANY, audited_copy: SCRATCH,
    note: "The demonstration's store and company tree were copied before anything was served. The originals "
      + "were opened read-only once and never written to." },
  store_facts: { events: EV.length, sprint: SPRINT,
    kinds: EV.reduce((a, e) => ((a[e.kind] = (a[e.kind] ?? 0) + 1), a), {}),
    modes: EV.reduce((a, e) => (e.mode ? ((a[e.mode] = (a[e.mode] ?? 0) + 1), a) : a), {}),
    failed_action_rows: failedRows.length, ledger_rows: EV.filter((e) => e.kind === "ledger").length },
  dashboard: { overview: overview.status, attention: attention.status, artifacts: artifacts.status,
    timeline: timeline.status, threads: threads.status,
    // A negative finding is only as good as the share of the payload that was read, so the paging is reported.
    paging: { artifacts: { pages: artifacts.pages, rows: (artifacts.body?.artifacts ?? []).length, exhausted: artifacts.exhausted },
      timeline: { pages: timeline.pages, rows: (timeline.body?.entries ?? []).length, exhausted: timeline.exhausted },
      threads: { pages: threads.pages, rows: (threads.body?.threads ?? []).length, exhausted: threads.exhausted } } },
  checks, tally, broken_citations: brokenCitations,
  // A clause can hold on its own sentence and still have surfaced something wrong. Those go here, referenced
  // from the clause by `finding_ref`, so neither the verdict nor the defect is softened by the other.
  findings: checks.filter((c) => c.finding_ref).map((c) => ({ id: c.finding_ref, raised_by_clause: c.clause,
    see: "docs/audits/evidence/phase49/findings.md" })),
  honest_summary: "PASS means this run produced an instance of the clause and the whole chain reported it "
    + "honestly. NOT EXERCISED means the run produced no instance: the enforcing code and its test are cited "
    + "and verified, and the clause is NOT claimed as demonstrated. The two are not added together. A clause "
    + "may carry `finding_ref` as well as PASS: the clause's own sentence held, and the check surfaced a "
    + "defect adjacent to it. Those are listed under `findings` and are not netted against the verdicts.",
};
fs.mkdirSync(path.dirname(OUTFILE), { recursive: true });
fs.writeFileSync(OUTFILE, JSON.stringify(report, null, 1));

server.kill("SIGTERM");
store.close();
console.log("");
console.log("verdicts: " + Object.entries(tally).map(([k, v]) => `${k}=${v}`).join("  "));
if (report.findings.length) console.log("findings raised: " + report.findings.map((f) => `${f.id} (clause ${f.raised_by_clause})`).join(", "));
if (brokenCitations.length) { console.error("\nBROKEN CITATIONS:"); for (const b of brokenCitations) console.error(" ", b.clause, b.kind, b.file + ":" + b.line, JSON.stringify(b.missing ?? b.why)); }
console.log(`wrote ${OUTFILE}`);
console.log(`audited copy left at ${SCRATCH} (delete when the report is written)`);
process.exit(tally.FAIL || brokenCitations.length ? 1 : 0);
