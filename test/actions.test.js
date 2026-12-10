import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { openStore } from "../mcp/store.js";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";

describe("MCP action server on the store", () => {
  let t, company, srv, db;
  before(async () => {
    t = tmpDb("genesis-actions-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    srv = startServer({ stateDir: t.dir, companyDir: company });
    db = () => openStore(t.db, { readonly: true });
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  test("lists the expected tools and ping reports modes decided by the server", async () => {
    const names = await srv.list();
    for (const n of ["ping", "begin_sprint", "post_feed", "check_domain", "draft_email", "create_stripe_product", "record_spend", "deploy_site", "send_email", "charge_customer", "register_domain", "run_ad"]) assert.ok(names.includes(n), n);
    const p = await srv.call("ping");
    assert.equal(p.data.ok, true); assert.equal(p.data.modes.charge_customer, "simulated"); assert.equal(p.data.modes.create_stripe_product, "simulated"); assert.equal(p.data.modes.check_domain, "live");
  });

  test("begin_sprint tags subsequent events", async () => {
    const s = await srv.call("begin_sprint", { agent: "atlas", name: "Test Sprint", idea: "x" });
    assert.match(s.data.sprint_id, /^sprint-\d{4}-\d{2}-\d{2}-test-sprint$/);
    const f = await srv.call("post_feed", { agent: "atlas", text: "hello" });
    const ev = db().get(f.data.event_id);
    assert.equal(ev.kind, "feed"); assert.equal(ev.sprint_id, s.data.sprint_id); assert.equal(ev.claimed_agent, "atlas"); assert.equal(ev.attribution, "claimed");
  });

  test("REGRESSION duplicate-deploy: same key twice → one staged file, one succeeded event, replay flagged; deploy_site stages but never publishes", async () => {
    const html = "<!doctype html><html><body>" + "x".repeat(300) + "</body></html>";
    const a = await srv.call("deploy_site", { agent: "product", html, idempotency_key: "deploy-test-1" });
    const b = await srv.call("deploy_site", { agent: "product", html, idempotency_key: "deploy-test-1" });
    assert.equal(a.ok, true); assert.equal(a.data.replayed, false); assert.equal(a.data.staged, true);
    assert.equal(b.data.replayed, true); assert.equal(b.data.artifact_hash, a.data.artifact_hash);
    // Phase 4.9s publication boundary: deploy_site writes the HTML to a content-addressed STAGING file only.
    const stagedFile = path.join(t.dir, "pending-site", `${a.data.artifact_hash}.html`);
    assert.equal(fs.readFileSync(stagedFile, "utf8"), html);
    // It must NOT publish: only the founder's token-authenticated dashboard /promote writes the served dir.
    assert.equal(fs.existsSync(path.join(company, "site", "index.html")), false, "deploy_site must not publish — only founder promote does");
    const s = db(); const acts = s.events({ kind: "action" }).filter((e) => e.action === "deploy_site");
    assert.deepEqual(acts.map((e) => e.lifecycle), ["attempted", "succeeded"]); assert.equal(acts[1].mode, "test"); assert.equal(acts[1].artifact_hash, a.data.artifact_hash); s.close();
    const c = await srv.call("deploy_site", { agent: "product", html: html + "<!-- changed -->", idempotency_key: "deploy-test-1" });
    assert.equal(c.isError, true); assert.match(c.text, /^CONFLICT/);
  });

  test("REGRESSION duplicate-send: same key twice → one sent.jsonl row", async () => {
    const args = { agent: "growth", to: "a@example.com", subject: "s", body: "b", idempotency_key: "send-a-1" };
    const a = await srv.call("send_email", args); const b = await srv.call("send_email", args);
    assert.equal(a.data.replayed, false); assert.equal(b.data.replayed, true); assert.equal(a.data.mode, "simulated");
    assert.equal(fs.readFileSync(path.join(company, "outbox", "sent.jsonl"), "utf8").trim().split("\n").length, 1);
  });

  test("REGRESSION duplicate-charge: same key twice → one ledger row, revenue is simulated/unverified only", async () => {
    const args = { agent: "finance", customer: "c@example.com", amount_usd: 120, plan: "Annual", idempotency_key: "charge-c-1" };
    const a = await srv.call("charge_customer", args); const b = await srv.call("charge_customer", args);
    assert.equal(a.data.status, "paid"); assert.equal(b.data.replayed, true);
    const p = db().projection();
    assert.equal(p.revenue.simulated.unverified, 120); assert.equal(p.revenue.live.verified, 0); assert.equal(p.revenue.live.unverified, 0);
    assert.equal(p.customers.simulated, 1); assert.equal(p.customers.live, 0);
  });

  test("gated actions without an idempotency key are rejected before any effect", async () => {
    const r = await srv.call("charge_customer", { agent: "finance", customer: "d@example.com", amount_usd: 5, plan: "p" });
    assert.equal(r.isError, true);
    assert.equal(db().projection().revenue.simulated.unverified, 120);
  });

  test("prohibited tools are refused and the refusal is recorded as a failed action", async () => {
    const r = await srv.call("run_ad", { agent: "growth", platform: "x", budget_usd: 50 });
    assert.equal(r.isError, true); assert.match(r.text, /^PROHIBITED/);
    const failed = db().events({ kind: "action" }).filter((e) => e.action === "run_ad");
    assert.equal(failed.length, 1); assert.equal(failed[0].lifecycle, "failed");
  });

  test("check_domain is a live read-only action with DNS evidence", async () => {
    const r = await srv.call("check_domain", { agent: "product", domain: "genisis-phase2-probe.invalid" });
    assert.equal(r.ok, true, r.text); assert.equal(r.data.mode, "live"); assert.ok(["likely-available", "taken"].includes(r.data.status) || r.data.status.startsWith("unknown"));
    const ev = db().get(r.data.event_id);
    assert.equal(ev.mode, "live"); assert.equal(ev.lifecycle, "succeeded"); assert.equal(ev.evidence[0].type, "dns");
  });

  test("record_spend lands on the ledger as a simulated claim", async () => {
    await srv.call("record_spend", { agent: "finance", amount_usd: 12, note: "domain" });
    const p = db().projection(); assert.equal(p.spend.simulated.unverified, 12); assert.equal(p.spend.live.verified, 0);
  });

  test("the chain is intact after everything above", () => { assert.equal(db().verifyChain().ok, true); });
});
