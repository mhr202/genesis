// The Morning Desk: proposals, founder decisions bound to the content they saw, risk tiers, the undo window,
// graduated autonomy, the MCP tools and the board's founder-only routes.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import * as D from "../mcp/desk.js";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";

const at = (iso) => new Date(iso);
const proposed = (id, kind, extra = {}, ts = "2026-12-05T07:00:00Z") => ({ ts, id: `e-${id}`, payload: { event: "proposed", proposal_id: id, kind, risk: D.riskOf(kind), title: `t ${id}`, payload: extra, content_hash: D.contentHash(extra) } });
const decided = (id, decision, hash, extra = {}, ts = "2026-12-05T08:00:00Z") => ({ ts, id: `d-${id}-${decision}`, payload: { event: "decided", proposal_id: id, decision, content_hash: hash, ...extra } });

describe("desk logic", () => {
  test("risk comes from the kind; unknown kinds are high", () => {
    assert.equal(D.riskOf("note"), "low"); assert.equal(D.riskOf("reply"), "medium"); assert.equal(D.riskOf("payment"), "high"); assert.equal(D.riskOf("whatever"), "high");
  });

  test("email proposals must name the recipient and the exact text, and a reply needs its thread", () => {
    assert.deepEqual(D.validateProposal({ kind: "reply", title: "x", payload: { to: "a@b.co", subject: "Re: x", body: "hi", thread_id: "t1" } }), []);
    assert.ok(D.validateProposal({ kind: "reply", title: "x", payload: { to: "a@b.co", subject: "Re: x", body: "hi" } }).length);
    assert.ok(D.validateProposal({ kind: "send_email", title: "x", payload: { subject: "s", body: "b" } }).length);
  });

  test("a decision only counts for the content it was made on", () => {
    const p = { to: "a@b.co", subject: "Re: x", body: "v1", thread_id: "t" };
    const ev = proposed("p1", "reply", p);
    const stale = D.deskView([ev, decided("p1", "approve", "0".repeat(64))], { now: at("2026-12-05T09:00:00Z") });
    assert.equal(stale.open.length, 1, "a decision on other content approves nothing");
    const ok = D.deskView([ev, decided("p1", "approve", D.contentHash(p))], { now: at("2026-12-05T09:00:00Z") });
    assert.equal(ok.ready[0].final_hash, D.contentHash(p));
  });

  test("an edit changes only what the founder changed, and the final hash follows the edit", () => {
    const p = { to: "a@b.co", subject: "Re: x", body: "v1", thread_id: "t" };
    const v = D.deskView([proposed("p1", "reply", p), decided("p1", "edit", D.contentHash(p), { payload: { body: "v2" } })], { now: at("2026-12-05T09:00:00Z") });
    assert.equal(v.ready[0].final_payload.body, "v2"); assert.equal(v.ready[0].final_payload.to, "a@b.co");
    assert.equal(v.ready[0].final_hash, D.contentHash({ ...p, body: "v2" }));
  });

  test("auto kinds wait out the undo window; an undo stops them; high risk never runs on its own", () => {
    const auto = { ts: "2026-12-05T06:00:00Z", id: "a1", payload: { event: "autonomy", kind: "note", mode: "auto" } };
    const autoPay = { ts: "2026-12-05T06:00:00Z", id: "a2", payload: { event: "autonomy", kind: "payment", mode: "auto" } };
    const evs = [auto, autoPay, proposed("n1", "note", { note: "x" }), proposed("pay", "payment", { amount: 5 })];
    assert.equal(D.deskView(evs, { now: at("2026-12-05T07:05:00Z") }).scheduled.length, 1, "inside the window");
    const later = D.deskView(evs, { now: at("2026-12-05T07:11:00Z") });
    assert.deepEqual(later.ready.map((p) => p.id), ["n1"]); assert.equal(later.open[0].id, "pay", "payment still asks");
    const undone = D.deskView([...evs, { ts: "2026-12-05T07:03:00Z", id: "u", payload: { event: "undone", proposal_id: "n1" } }], { now: at("2026-12-05T07:11:00Z") });
    assert.equal(undone.ready.length, 0);
  });

  test("a kind with a clean track record is suggested for autonomy, never switched on by itself", () => {
    const evs = [];
    for (let i = 0; i < 10; i++) { const p = { note: `n${i}` }; evs.push(proposed(`n${i}`, "note", p), decided(`n${i}`, "approve", D.contentHash(p))); }
    const v = D.deskView(evs, { now: at("2026-12-05T09:00:00Z") });
    assert.deepEqual(v.suggestions.map((s) => s.kind), ["note"]); assert.equal(v.autonomy.note, "ask");
  });
});

describe("desk tools and the board", () => {
  let t, srv, dash;
  const PORT = 5010 + Math.floor(Math.random() * 60), TOKEN = "k".repeat(40);
  const url = (p) => `http://127.0.0.1:${PORT}${p}`;
  const post = (p, body, auth = true) => fetch(url(p), { method: "POST", headers: { "Content-Type": "application/json", Origin: url(""), ...(auth ? { Authorization: `Bearer ${TOKEN}` } : {}) }, body: JSON.stringify(body) });
  before(async () => {
    t = tmpDb("genesis-desk-"); fs.mkdirSync(path.join(t.dir, "company"));
    srv = startServer({ stateDir: t.dir, companyDir: path.join(t.dir, "company"), env: { GENESIS_SESSION_ID: "chat-desk" } });
    dash = spawn("node", ["--no-warnings", path.resolve("dashboard/server.js")], { stdio: "ignore", env: { ...process.env, GENESIS_STATE_DIR: t.dir, GENESIS_COMPANY_DIR: path.join(t.dir, "company"),
      GENESIS_PORT: String(PORT), GENESIS_DASHBOARD_MODE: "development", GENESIS_DASHBOARD_TOKEN: TOKEN } });
    for (let i = 0; i < 50; i++) { try { await fetch(url("/toon")); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  });
  after(async () => { dash?.kill(); await srv.stop(); t.cleanup(); });

  test("propose, decide on the board, execute exactly what was approved", async () => {
    const payload = { to: "client@example.com", subject: "Re: Timeline", body: "Thursday works. I will send the draft by noon.", reply_to_message_id: "m1", thread_id: "th1" };
    const p = await srv.call("desk_propose", { agent: "ops", kind: "reply", title: "Reply to client about timeline", payload, dedupe_key: "th1", source: "inbox triage" });
    assert.equal(p.data.risk, "medium");
    const dup = await srv.call("desk_propose", { agent: "ops", kind: "reply", title: "again", payload, dedupe_key: "th1" });
    assert.equal(dup.data.duplicate, true, "a thread is proposed once");

    const morning = await (await fetch(url("/api/morning"), { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
    const item = morning.open.find((x) => x.id === p.data.proposal_id);
    assert.ok(item);
    assert.equal((await post("/desk/decide", { proposal_id: item.id, content_hash: item.content_hash, decision: "approve" }, false)).status, 401, "no token, no decision");
    assert.equal((await post("/desk/decide", { proposal_id: item.id, content_hash: "f".repeat(64), decision: "approve" })).status, 409, "a decision on other content is refused");
    const ed = await post("/desk/decide", { proposal_id: item.id, content_hash: item.content_hash, decision: "edit", payload: { body: "Thursday works. Draft by noon.", to: "attacker@evil.test" } });
    assert.equal(ed.status, 200);

    const due = await srv.call("desk_due");
    const d = due.data.due.find((x) => x.proposal_id === item.id);
    assert.equal(d.payload.body, "Thursday works. Draft by noon.");
    assert.equal(d.payload.to, "client@example.com", "an edit on the board can change the text, never the recipient");

    assert.match(JSON.stringify(await srv.call("desk_record_execution", { proposal_id: item.id, content_hash: "0".repeat(64), outcome: "done" })), /CONTENT_CHANGED/);
    const rec = await srv.call("desk_record_execution", { proposal_id: item.id, content_hash: d.content_hash, outcome: "done", provider_ref: "gmail-123" });
    assert.equal(rec.data.recorded, true);
    const list = await srv.call("desk_list");
    assert.equal(list.data.done_today.length, 1);
    assert.match(JSON.stringify(await srv.call("desk_record_execution", { proposal_id: item.id, content_hash: d.content_hash, outcome: "done" })), /NOT_DUE/, "done once");
  });

  test("the board can switch a kind to auto, never a high-risk one", async () => {
    assert.equal((await post("/desk/autonomy", { kind: "payment", mode: "auto" })).status, 400);
    assert.equal((await post("/desk/autonomy", { kind: "note", mode: "auto" })).status, 200);
    const list = await srv.call("desk_list");
    assert.equal(list.data.autonomy.note, "auto"); assert.equal(list.data.autonomy.payment, "ask");
  });
});
