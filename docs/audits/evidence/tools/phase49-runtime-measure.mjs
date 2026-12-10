// Phase 4.9 section 9: derives the RUNTIME operational measurements from the two demonstration exports.
// Every number here comes from rows the real runs wrote. Nothing is estimated; anything the rows cannot
// answer is emitted as a null with a stated reason rather than as a plausible figure.
import fs from "node:fs";

const stats = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * (s.length - 1)))];
  return { n: s.length, min: +s[0].toFixed(3), p50: +q(0.5).toFixed(3), p90: +q(0.9).toFixed(3), max: +s[s.length - 1].toFixed(3) };
};
const ms = (a, b) => new Date(b).getTime() - new Date(a).getTime();

function measure(label, file) {
  const d = JSON.parse(fs.readFileSync(file, "utf8"));
  const ev = d.raw_events;
  const lc = (action) => ev.filter((e) => e.kind === "lifecycle" && e.action === action);
  const P = (rows) => rows.map((e) => e.payload ?? {});

  // --- Agent execution duration -------------------------------------------------------------------
  // What the store can answer: the span between a runtime agent id's FIRST and LAST attributed row.
  // That is not process lifetime - an agent that thinks for a minute and then writes once looks
  // instantaneous - so it is labelled as the observed write window, not as execution duration.
  const byAgent = new Map();
  for (const e of ev) {
    const id = e.agent_id;
    if (!id) continue;
    const cur = byAgent.get(id) ?? { agent_type: e.agent_type, first: e.ts, last: e.ts, rows: 0 };
    cur.last = e.ts; cur.rows += 1; cur.agent_type ??= e.agent_type;
    byAgent.set(id, cur);
  }
  const windows = [...byAgent.entries()].map(([id, v]) => ({
    runtime_agent_id: id, agent_type: v.agent_type, rows: v.rows, window_ms: ms(v.first, v.last),
  })).sort((a, b) => b.window_ms - a.window_ms);

  // --- Launches -----------------------------------------------------------------------------------
  const launches = P(lc("role_launch"));
  const launchRequested = launches.filter((p) => p.event === "role_launch_requested");
  const launchBound = launches.filter((p) => p.event === "role_launch_bound");
  const launchRefused = launches.filter((p) => String(p.event).includes("refus"));

  // --- Message delivery latency -------------------------------------------------------------------
  // created_at on the `message` row to the ts of the state transition that first reports delivery.
  const msgs = new Map();
  for (const e of lc("agent_message")) {
    const p = e.payload ?? {};
    if (p.event === "message") msgs.set(p.message_id, { created_at: p.created_at, depth: p.depth, type: p.type, states: [] });
    else if (p.event === "message_state") msgs.get(p.message_id)?.states.push({ state: p.state, method: p.method, ts: e.ts });
  }
  const deliveryMs = [], ackMs = [];
  const terminal = new Map();
  for (const [, m] of msgs) {
    const dl = m.states.find((s) => s.state === "DELIVERED");
    const ak = m.states.find((s) => s.state === "ACKNOWLEDGED");
    if (dl && m.created_at) deliveryMs.push(ms(m.created_at, dl.ts));
    if (ak && m.created_at) ackMs.push(ms(m.created_at, ak.ts));
    const last = m.states.at(-1)?.state ?? "QUEUED";
    terminal.set(last, (terminal.get(last) ?? 0) + 1);
  }

  // --- Transport retries --------------------------------------------------------------------------
  const tr = P(lc("message_transport"));
  const attempts = new Map();
  for (const p of tr) if (p.event === "transport_claim") attempts.set(p.message_id, Math.max(attempts.get(p.message_id) ?? 0, p.attempt ?? 1));
  const trEvents = {};
  for (const p of tr) trEvents[p.event] = (trEvents[p.event] ?? 0) + 1;

  // --- Collaboration depth ------------------------------------------------------------------------
  const depths = [...msgs.values()].map((m) => m.depth).filter((x) => typeof x === "number");
  const threads = P(lc("message_thread")).filter((p) => p.event === "thread");
  const perThread = new Map();
  for (const e of lc("agent_message")) { const p = e.payload ?? {}; if (p.event === "message") perThread.set(p.thread_id, (perThread.get(p.thread_id) ?? 0) + 1); }

  // --- Specialist activations ---------------------------------------------------------------------
  const spec = P(lc("specialist_instance"));
  const specStates = {}, specEvents = {};
  for (const p of spec) { specEvents[p.event] = (specEvents[p.event] ?? 0) + 1; if (p.state) specStates[p.state] = (specStates[p.state] ?? 0) + 1; }

  // --- Action executions (the result row is the one that means it ran) -----------------------------
  const acted = ev.filter((e) => e.kind === "action" && e.payload?.result);
  const byAction = {};
  for (const e of acted) byAction[e.action] = (byAction[e.action] ?? 0) + 1;

  // --- Cost and wall clock ------------------------------------------------------------------------
  const costs = d.costs ?? [];
  const perFile = new Map();
  for (const c of costs) {
    const f = perFile.get(c.cost_file) ?? { rows: 0, final_usd: 0, turn_ms: [], tokens: { input: 0, output: 0, cache_creation: 0, cache_read: 0 } };
    f.rows += 1; f.final_usd = c.total_cost_usd ?? f.final_usd;
    if (typeof c.duration_ms === "number") f.turn_ms.push(c.duration_ms);
    const u = c.usage ?? {};
    f.tokens.input += u.input_tokens ?? 0; f.tokens.output += u.output_tokens ?? 0;
    f.tokens.cache_creation += u.cache_creation_input_tokens ?? 0; f.tokens.cache_read += u.cache_read_input_tokens ?? 0;
    perFile.set(c.cost_file, f);
  }

  return {
    label, source: file, events: ev.length,
    gate_rows: ev.filter((e) => e.kind === "gate").length,
    agent_write_windows: {
      note: "The span between a runtime agent id's first and last attributed store row. NOT process lifetime: an agent that reasons for minutes and writes once measures near zero. Reported because it is what the append-only store can actually answer.",
      distinct_runtime_agent_ids: windows.length,
      window_ms: stats(windows.map((w) => w.window_ms)), per_agent: windows,
    },
    launches: {
      // Two instruments count launches and they DISAGREE. The store's role_launch rows are what Mission
      // Control and §2 attribution see; the driver's subagents_launched rows are what the headless session's
      // own stream recorded. Both are published, with the per-type split, because the relationship between
      // them was not determined here - see the discrepancy note in operational-reliability.md. A launch count
      // that does not name its instrument is not a measurement.
      store_role_launch_requested: launchRequested.length,
      store_role_launch_bound: launchBound.length,
      store_role_launch_refused: launchRefused.length,
      store_bound_by_type: launchBound.reduce((a, p) => ({ ...a, [p.subagent_type]: (a[p.subagent_type] ?? 0) + 1 }), {}),
      store_bound_distinct_runtime_agent_ids: new Set(launchBound.map((p) => p.agent_id)).size,
      store_bound_by_session: launchBound.reduce((a, p) => ({ ...a, [p.session_id]: (a[p.session_id] ?? 0) + 1 }), {}),
      driver_subagents_launched_rows: (d.subagents_launched ?? []).length,
      driver_subagents_launched_distinct_task_ids: new Set((d.subagents_launched ?? []).map((r) => r.task_id)).size,
      driver_by_type: (d.subagents_launched ?? []).reduce((a, r) => ({ ...a, [String(r.subagent_type)]: (a[String(r.subagent_type)] ?? 0) + 1 }), {}),
      discrepancy_note: "The store never records a bound launch for product, finance, growth or the specialist, although the driver stream shows Task calls for all of them. The store's requested and bound counts are also exactly equal in both runs, which a per-call PreToolUse record would not produce for an agent that never called a tool. The cause was not determined in Phase 4.9; both counts are published rather than one being chosen.",
    },
    messaging: {
      messages: msgs.size, threads: threads.length,
      messages_per_thread: stats([...perThread.values()]),
      terminal_states: Object.fromEntries([...terminal].sort()),
      created_to_delivered_ms: stats(deliveryMs),
      created_to_acknowledged_ms: stats(ackMs),
      delivery_latency_basis: "message.created_at -> the ts of the first DELIVERED state row for that message. It therefore includes the recipient's own thinking time before it read its mailbox; it is a queue-to-retrieval figure, not a wire latency.",
      depth: stats(depths),
    },
    transport: { claims: attempts.size, max_attempt_per_message: stats([...attempts.values()]), events: Object.fromEntries(Object.entries(trEvents).sort()) },
    specialists: { events: Object.fromEntries(Object.entries(specEvents).sort()), states: Object.fromEntries(Object.entries(specStates).sort()) },
    actions_executed: { total: acted.length, by_action: Object.fromEntries(Object.entries(byAction).sort((a, b) => b[1] - a[1])) },
    cost_and_wall_clock: Object.fromEntries([...perFile].map(([f, v]) => [f, {
      result_rows: v.rows, final_cumulative_usd: v.final_usd, turn_duration_ms: stats(v.turn_ms),
      wall_clock_ms_sum_of_turns: v.turn_ms.reduce((a, b) => a + b, 0), session_tokens: v.tokens,
    }])),
  };
}

const out = {
  tool: "scratchpad/p49-runtime-measure.mjs", phase: "4.9", section: "9 (operational reliability) - runtime half",
  generated_at: new Date().toISOString(),
  what_this_is: "Operational measurements derived from the two real demonstration runs' exported event rows. Store-side and dashboard-side figures live in performance.json / performance-after-fix.json / performance-after-step9.json; this file covers the measurements that only a real run can produce. Every figure is traceable to rows in the named export. Nothing is estimated.",
  runs: [measure("scenario-a", "docs/audits/evidence/phase49/scenario-a/run.json"),
         measure("scenario-b", "docs/audits/evidence/phase49/scenario-b/run.json")],
};
// The two demonstrations SHARE one demo directory and one store: Scenario B resumed Scenario A's session,
// so scenario-b/run.json legitimately carries both cost families and scenario-b's 2392 events are a superset
// of scenario-a's 1787. Summing across runs would therefore double-count Scenario A - the same shape as
// instrument correction #14, one level up. The union is taken over distinct cost_file names instead, and the
// per-run event counts are published as cumulative store sizes rather than as two independent totals.
const finals = new Map();
for (const r of out.runs) for (const [f, v] of Object.entries(r.cost_and_wall_clock)) finals.set(f, v.final_cumulative_usd);
out.combined_measured_cost_usd = +[...finals.values()].reduce((a, b) => a + b, 0).toFixed(6);
out.combined_cost_basis = Object.fromEntries(finals);
out.combined_cost_note = "total_cost_usd is cumulative WITHIN a session, so a total is the sum of each session's FINAL value and never a sum of the column (instrument correction #14). The two runs share one demo directory, so the union is taken over distinct cost_file names: summing the per-run subtotals would report $53.027 and double-count Scenario A's session.";
out.shared_store_note = "Both runs used $TMPDIR/p49a/state. scenario-b's 2392 events INCLUDE scenario-a's 1787; the per-run blocks below are cumulative snapshots of one store, not two disjoint runs. Scenario A's own figures are the scenario-a block; Scenario B's incremental contribution is the difference.";
fs.writeFileSync("docs/audits/evidence/phase49/runtime-measurements.json", JSON.stringify(out, null, 2) + "\n");
console.log("combined_measured_cost_usd", out.combined_measured_cost_usd);
for (const r of out.runs) console.log(r.label, "events", r.events, "msgs", r.messaging.messages, "threads", r.messaging.threads, "launches(store/driver)", r.launches.store_role_launch_bound + "/" + r.launches.driver_subagents_launched_rows, "actions", r.actions_executed.total);
