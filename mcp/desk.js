// The Morning Desk: one person's daily approval inbox.
//
// Agents and watchers PROPOSE (overnight triage, follow-ups due, watchlist alerts). The founder DECIDES on the
// board: approve, edit or reject, or undo something scheduled. A runner EXECUTES what was decided, only for the
// exact content the founder saw. Everything is a `lifecycle` row with action "desk" in the hash-chained store, so
// what was proposed, decided and done is one auditable history.
//
// Risk is set here from the proposal's kind, never by the proposer:
//   low     informational or reversible (a note, a reminder, a watch alert, a draft saved but not sent)
//   medium  goes to another person or changes a shared thing (a reply, a follow-up, archiving)
//   high    irreversible or money (spend, delete, payment, publish); always asks, never runs on its own
// Autonomy is per kind: "ask" (default) or "auto" (runs after an undo window). A kind is SUGGESTED for auto only
// after a track record (enough decisions, nearly all approved unedited), and only the founder can switch it on.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

export const DESK_ACTION = "desk";
export const KIND_RISK = Object.freeze({
  note: "low", reminder: "low", watch_alert: "low", draft_reply: "low",
  reply: "medium", follow_up: "medium", send_email: "medium", archive: "medium", schedule: "medium", task: "medium",
  spend: "high", delete: "high", payment: "high", publish: "high",
});
export const DESK_KINDS = Object.keys(KIND_RISK);
export const EMAIL_KINDS = new Set(["reply", "follow_up", "send_email", "draft_reply"]);
export const riskOf = (kind) => KIND_RISK[kind] ?? "high";
export const UNDO_WINDOW_MINUTES = 10;
export const EXPIRE_DAYS = 3;
export const GRADUATE = Object.freeze({ min_decisions: 10, min_clean_rate: 0.9 });

// Canonical JSON, so the same payload always hashes the same.
const canon = (v) => (v === null || typeof v !== "object") ? JSON.stringify(v)
  : Array.isArray(v) ? `[${v.map(canon).join(",")}]`
  : `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(",")}}`;
export const contentHash = (payload) => crypto.createHash("sha256").update(canon(payload ?? {})).digest("hex");

// What a proposal of each kind must carry. Email kinds name the recipient and the exact text.
export function validateProposal(p) {
  const errors = [];
  if (!DESK_KINDS.includes(p.kind)) errors.push(`kind must be one of ${DESK_KINDS.join(", ")}`);
  if (!p.title || String(p.title).length > 160) errors.push("title is required (at most 160 characters)");
  if (p.summary && String(p.summary).length > 600) errors.push("summary is at most 600 characters");
  if (EMAIL_KINDS.has(p.kind)) {
    const m = p.payload ?? {};
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(m.to ?? ""))) errors.push("an email proposal needs payload.to");
    if (!m.subject || !m.body) errors.push("an email proposal needs payload.subject and payload.body");
    if (String(m.body ?? "").length > 6000) errors.push("payload.body is at most 6000 characters");
    if ((p.kind === "reply" || p.kind === "follow_up") && !m.thread_id && !m.reply_to_message_id) errors.push("a reply or follow-up needs payload.thread_id or payload.reply_to_message_id");
  }
  return errors;
}

// ---------- the decisions file: the board's only write ----------
// The dashboard (founder token) appends one JSON line per decision; the MCP server ingests them into the store.
// A decision binds to the content hash the founder saw; a proposal that changed since is not approved by it.
export const decisionsFile = (stateDir) => path.join(stateDir, "desk", "decisions.jsonl");
export function appendDecision(stateDir, d) {
  const f = decisionsFile(stateDir);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  const line = { ...d, at: d.at ?? new Date().toISOString() };
  line.line_id = crypto.createHash("sha256").update(canon(line)).digest("hex").slice(0, 24);
  fs.appendFileSync(f, JSON.stringify(line) + "\n", { mode: 0o600 });
  return line;
}
export function readDecisions(stateDir) {
  try { return fs.readFileSync(decisionsFile(stateDir), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); }
  catch { return []; }
}

// ---------- the view ----------
// events: desk lifecycle rows in order. pending: decision lines not yet ingested (the board shows them at once).
export function deskView(events, { now = new Date(), pending = [] } = {}) {
  const props = new Map(), autonomy = {};
  const rows = [...events.map((e) => ({ ...e.payload, _ts: e.ts, _id: e.id })),
    ...pending.map((d) => ({ ...d, event: d.type === "autonomy" ? "autonomy" : d.decision === "undo" ? "undone" : "decided", _ts: d.at, _pending: true }))];
  for (const r of rows) {
    if (r.event === "proposed") props.set(r.proposal_id, { id: r.proposal_id, kind: r.kind, risk: r.risk, title: r.title, summary: r.summary ?? null, payload: r.payload ?? {},
      source: r.source ?? null, venture: r.venture ?? null, dedupe_key: r.dedupe_key ?? null, proposed_at: r._ts, content_hash: r.content_hash, status: "proposed", decided_at: null, decision: null, final_payload: null, final_hash: null, executed_at: null, result: null, edited: false });
    if (r.event === "autonomy" && r.kind && ["ask", "auto"].includes(r.mode)) autonomy[r.kind] = r.mode;
  }
  for (const r of rows) {
    const p = props.get(r.proposal_id);
    if (!p) continue;
    if (r.event === "decided" && !p.decision && !p.executed_at) {
      if (r.content_hash && r.content_hash !== p.content_hash) continue; // decided on content that is no longer the proposal's
      p.decision = r.decision; p.decided_at = r._ts; p.decision_pending_ingest = Boolean(r._pending);
      if (r.decision === "edit") { p.edited = true; p.final_payload = { ...p.payload, ...(r.payload ?? {}) }; }
      else if (r.decision === "approve") p.final_payload = p.payload;
      p.final_hash = p.final_payload ? contentHash(p.final_payload) : null;
    }
    if (r.event === "undone" && !p.executed_at) { p.decision = "undo"; p.decided_at = r._ts; p.final_payload = null; p.final_hash = null; }
    if (r.event === "executed") { p.executed_at = r._ts; p.result = { outcome: r.outcome, provider_ref: r.provider_ref ?? null, note: r.note ?? null }; }
  }
  const t = now.getTime(), list = [...props.values()];
  for (const p of list) {
    const age = t - Date.parse(p.proposed_at);
    const auto = autonomy[p.kind] === "auto" && p.risk !== "high";
    p.run_after = auto ? new Date(Date.parse(p.proposed_at) + UNDO_WINDOW_MINUTES * 60_000).toISOString() : null;
    if (p.executed_at) p.status = p.result?.outcome === "failed" ? "failed" : "done";
    else if (p.decision === "reject") p.status = "rejected";
    else if (p.decision === "undo") p.status = "undone";
    else if (p.decision === "approve" || p.decision === "edit") p.status = "ready";
    else if (auto) { p.status = t >= Date.parse(p.run_after) ? "ready" : "scheduled"; if (p.status === "ready") { p.final_payload = p.payload; p.final_hash = p.content_hash; p.auto = true; } }
    else if (age > EXPIRE_DAYS * 86_400_000) p.status = "expired";
    else p.status = "proposed";
  }
  // Track record per kind: decisions made by the founder, and how many were approved without an edit.
  const stats = {};
  for (const p of list) {
    if (!p.decision || p.auto) continue;
    const s = (stats[p.kind] ??= { decided: 0, approved_clean: 0, edited: 0, rejected: 0 });
    s.decided++;
    if (p.decision === "approve") s.approved_clean++; else if (p.decision === "edit") s.edited++; else if (p.decision === "reject") s.rejected++;
  }
  const suggestions = Object.entries(stats)
    .filter(([k, s]) => riskOf(k) !== "high" && (autonomy[k] ?? "ask") === "ask" && s.decided >= GRADUATE.min_decisions && s.approved_clean / s.decided >= GRADUATE.min_clean_rate)
    .map(([k, s]) => ({ kind: k, decided: s.decided, approved_clean: s.approved_clean, rate: Math.round((s.approved_clean / s.decided) * 100) }));
  const by = (st) => list.filter((p) => p.status === st);
  const riskOrder = { high: 0, medium: 1, low: 2 };
  const open = by("proposed").sort((a, b) => riskOrder[a.risk] - riskOrder[b.risk] || a.proposed_at.localeCompare(b.proposed_at));
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  return {
    generated_at: now.toISOString(), open, scheduled: by("scheduled"), ready: by("ready"),
    done_today: list.filter((p) => (p.status === "done" || p.status === "failed") && Date.parse(p.executed_at) >= today.getTime()),
    counts: { open: open.length, scheduled: by("scheduled").length, ready: by("ready").length, rejected: by("rejected").length, expired: by("expired").length, done: by("done").length },
    autonomy: Object.fromEntries(DESK_KINDS.map((k) => [k, riskOf(k) === "high" ? "ask" : autonomy[k] ?? "ask"])), stats, suggestions,
    undo_window_minutes: UNDO_WINDOW_MINUTES,
  };
}
