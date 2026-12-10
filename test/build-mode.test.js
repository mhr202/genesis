// Build mode: the decision shapes the offer instead of stopping the run; the founder sets a spend cap and a
// payment link once and approves in batches. Covers the server tools (begin_sprint settings, the spend cap,
// configure_venture, send_email_batch, record_payment), the gate hook's build-mode rule, and the dashboard's
// founder-only "publish online" path against a fake Netlify.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { openStore } from "../mcp/store.js";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";

const POLICY = { schema: "genesis.outreach-policy/v1", sender: { name: "Pat Founder", address: "pat@sender.test" }, postal_address: null };
const SIG = "\n\nThanks,\nPat Founder\npat@sender.test";
const email = (i, extra = {}) => ({
  to: `jane${i}@alpha${i}.test`, person_name: `Jane Smith`, organization: `Alpha ${i}`, subject: `Your Hydrogen post ${i}`, verified_on: "2026-12-05",
  facts: [{ fact: "Jane wrote Building Hydrogen Storefronts for Northwind", source_url: "https://alpha.test/blog/hydrogen" }],
  body: "Hi Jane,\n\nI read your post on building Hydrogen storefronts for Northwind, and the part about custom product pages.\n\n"
    + "I run a small service that audits store accessibility and hands your developers a fix list. There is a sample on request.\n\n"
    + "Would a fixed price audit for one client store be useful this quarter?\n\nIf it is not something you want, no worries at all." + SIG,
  ...extra,
});

describe("build mode: venture settings, spend cap, batch email, payments", () => {
  let t, company, srv, id;
  before(async () => {
    t = tmpDb("genesis-build-"); company = path.join(t.dir, "company"); fs.mkdirSync(path.join(company, "outreach"), { recursive: true });
    fs.writeFileSync(path.join(company, "outreach", "policy.json"), JSON.stringify(POLICY));
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-build" } });
    id = (await srv.call("begin_sprint", { agent: "atlas", name: "Audit shop", idea: "accessibility audits" })).data.sprint_id;
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  test("a new venture is in build mode with a $150 cap unless told otherwise", async () => {
    const l = await srv.call("list_ventures");
    const v = l.data.ventures.find((x) => x.sprint_id === id);
    assert.equal(v.operating_mode, "build"); assert.equal(v.spend_cap_usd, 150); assert.equal(v.run_mode, "simulated");
  });

  test("spending past the cap is refused until the cap is raised", async () => {
    assert.equal((await srv.call("record_spend", { agent: "finance", amount_usd: 100, note: "email verifier" })).ok, true);
    const over = await srv.call("record_spend", { agent: "finance", amount_usd: 60, note: "more" });
    assert.match(JSON.stringify(over), /SPEND_CAP/);
    const c = await srv.call("configure_venture", { agent: "atlas", spend_cap_usd: 300, idempotency_key: "cap-raise-1" });
    assert.equal(c.data.spend_cap_usd, 300); assert.equal(c.data.spent_usd, 100);
    assert.equal((await srv.call("record_spend", { agent: "finance", amount_usd: 60, note: "more" })).ok, true);
  });

  test("a payment link is stored only when it is a plain https link", async () => {
    assert.match(JSON.stringify(await srv.call("configure_venture", { agent: "atlas", payment_link: "http://buy.stripe.com/x", idempotency_key: "pl-bad-1" })), /https/);
    assert.match(JSON.stringify(await srv.call("configure_venture", { agent: "atlas", payment_link: "https://buy.stripe.com/x?key=sk_test_abc", idempotency_key: "pl-bad-2" })), /secret/);
    const ok = await srv.call("configure_venture", { agent: "atlas", payment_link: "https://buy.stripe.com/test_abc123", idempotency_key: "pl-ok-001" });
    assert.equal(ok.data.payment_link, "https://buy.stripe.com/test_abc123"); assert.equal(ok.data.payment_link_is_stripe, true);
    const r = await srv.call("readiness");
    assert.equal(r.data.checks.find((c) => c.id === "payment_link").ok, true);
  });

  test("a batch passes the outgoing review as a whole or not at all, and a simulated batch is only recorded", async () => {
    const bad = await srv.call("send_email_batch", { agent: "atlas", batch_name: "first", emails: [email(1), email(2, { body: "Hi Jane,\n\nBuy now at https://x.test today!" + SIG })], idempotency_key: "batch-bad-1" });
    assert.match(JSON.stringify(bad), /REVIEW_FAILED/);
    const ok = await srv.call("send_email_batch", { agent: "atlas", batch_name: "first", emails: [email(1), email(2)], idempotency_key: "batch-ok-1" });
    assert.equal(ok.data.simulated, true); assert.equal(ok.data.recorded, 2);
    const sent = fs.readFileSync(path.join(company, "ventures", id, "outbox", "sent.jsonl"), "utf8").trim().split("\n");
    assert.equal(sent.length, 2);
  });

  test("a confirmed payment is recorded as revenue with its provider reference, unverified", async () => {
    const p = await srv.call("record_payment", { agent: "atlas", customer: "First client", amount_usd: 497, provider_ref: "cs_test_123", idempotency_key: "payment-1" });
    assert.equal(p.data.recorded, true); assert.equal(p.data.mode, "test");
    const db = openStore(t.db, { readonly: true });
    assert.equal(db.projection({ sprintId: id }).revenue.test.unverified, 497);
    db.close();
  });

  test("a live venture's batch is approved and saved, never sent by the server", async () => {
    fs.writeFileSync(path.join(company, "outreach", "policy.json"), JSON.stringify({ ...POLICY, postal_address: "1 Test Street, Testville" }));
    const live = (await srv.call("begin_sprint", { agent: "atlas", name: "Live shop", run_mode: "live" })).data.sprint_id;
    const footed = (e) => ({ ...e, body: e.body + "\n1 Test Street, Testville" });
    const r = await srv.call("send_email_batch", { agent: "atlas", batch_name: "live-1", emails: [footed(email(3))], idempotency_key: "batch-live-1" });
    assert.equal(r.data.live, true); assert.equal(r.data.approved, 1);
    assert.ok(fs.existsSync(path.join(company, "ventures", live, "outbox")), "the approved batch is saved in the venture folder");
    assert.ok(!fs.existsSync(path.join(company, "ventures", live, "outbox", "sent.jsonl")), "nothing is recorded as sent");
  });
});

describe("gate hook: build mode lets a cheap-validation venture build and sell", () => {
  test("VALIDATE CHEAPLY blocks deploy_site in validate mode and asks the founder in build mode; REJECT blocks both", () => {
    const t = tmpDb("genesis-build-gate-");
    try {
      const s = openStore(t.db).useSession("S1");
      const run = (tool) => {
        const r = spawnSync("node", ["--no-warnings", path.resolve(".claude/hooks/gate.js")], { encoding: "utf8", env: { ...process.env, GENESIS_STATE_DIR: t.dir },
          input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "S1", cwd: process.cwd(), tool_name: `mcp__genesis-actions__${tool}`, tool_input: { agent: "product", html: "x".repeat(300), idempotency_key: "deploy-k-1" } }) });
        return JSON.parse(r.stdout).hookSpecificOutput.permissionDecision;
      };
      const decide = (sid, outcome) => s.append({ kind: "action", action: "record_decision", mode: "simulated", lifecycle: "succeeded", sprint_id: sid, claimed_agent: "decision", correlation_id: `corr-${sid}-${outcome}`, payload: { result: { outcome }, request_echo: { outcome, rationale: "r" } } });
      s.setMeta("current_sprint", "sprint-2026-12-05-validate-v");
      s.setMeta("sprint_op:sprint-2026-12-05-validate-v", "validate");
      decide("sprint-2026-12-05-validate-v", "VALIDATE CHEAPLY");
      assert.equal(run("deploy_site"), "deny", "validate mode keeps the old block");
      s.setMeta("sprint_op:sprint-2026-12-05-validate-v", "build");
      assert.equal(run("deploy_site"), "ask", "build mode: the founder is asked, nothing is blocked");
      assert.equal(run("send_email_batch"), "ask");
      decide("sprint-2026-12-05-validate-v", "REJECT");
      assert.equal(run("deploy_site"), "deny", "REJECT still blocks in build mode");
      s.close();
    } finally { t.cleanup(); }
  });
});

describe("dashboard: publish online is founder-only and goes to Netlify", () => {
  let t, company, srv, dash, fake, calls = [], sprint;
  const PORT = 4910 + Math.floor(Math.random() * 60), FAKE = PORT + 70, TOKEN = "d".repeat(40);
  before(async () => {
    t = tmpDb("genesis-build-pub-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-pub" } });
    sprint = (await srv.call("begin_sprint", { agent: "atlas", name: "Pub shop" })).data.sprint_id;
    fake = http.createServer((req, res) => {
      let body = []; req.on("data", (c) => body.push(c)); req.on("end", () => {
        calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, size: Buffer.concat(body).length });
        res.setHeader("Content-Type", "application/json");
        if (req.method === "POST" && req.url === "/api/v1/sites") return res.end(JSON.stringify({ id: "site-1", ssl_url: "https://pub-shop.netlify.app" }));
        if (req.method === "POST" && req.url === "/api/v1/sites/site-1/deploys") { const sha = JSON.parse(Buffer.concat(body).toString()).files["/index.html"]; return res.end(JSON.stringify({ id: "dep-1", required: [sha], ssl_url: "https://pub-shop.netlify.app" })); }
        if (req.method === "PUT" && req.url === "/api/v1/deploys/dep-1/files/index.html") return res.end(JSON.stringify({ ok: true }));
        res.statusCode = 404; res.end("{}");
      });
    }).listen(FAKE, "127.0.0.1");
    dash = spawn("node", ["--no-warnings", path.resolve("dashboard/server.js")], { stdio: "ignore", env: { ...process.env, GENESIS_STATE_DIR: t.dir, GENESIS_COMPANY_DIR: company,
      GENESIS_PORT: String(PORT), GENESIS_DASHBOARD_MODE: "development", GENESIS_DASHBOARD_TOKEN: TOKEN, NETLIFY_AUTH_TOKEN: "nfp_fake_token", NETLIFY_API_BASE: `http://127.0.0.1:${FAKE}` } });
    for (let i = 0; i < 50; i++) { try { await fetch(`http://127.0.0.1:${PORT}/toon`); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  });
  after(async () => { dash?.kill(); fake?.close(); await srv.stop(); t.cleanup(); });

  test("a staged page is published locally and online with one founder action; nothing without the token", async () => {
    const html = "<!doctype html><html><body><h1>Pub shop</h1>" + "x".repeat(300) + "</body></html>";
    const digest = crypto.createHash("sha256").update(html).digest("hex");
    fs.mkdirSync(path.join(t.dir, "pending-site"), { recursive: true });
    fs.writeFileSync(path.join(t.dir, "pending-site", `${digest}.html`), html);
    const post = (headers) => fetch(`http://127.0.0.1:${PORT}/promote`, { method: "POST", headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${PORT}`, ...headers }, body: JSON.stringify({ digest, sprint, public: true }) });
    assert.equal((await post({})).status, 401, "no dashboard token, no publishing");
    assert.equal(calls.length, 0);
    const r = await post({ Authorization: `Bearer ${TOKEN}` });
    const j = await r.json();
    assert.equal(r.status, 200, JSON.stringify(j));
    assert.equal(j.public.url, "https://pub-shop.netlify.app");
    assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), ["POST /api/v1/sites", "POST /api/v1/sites/site-1/deploys", "PUT /api/v1/deploys/dep-1/files/index.html"]);
    assert.ok(calls.every((c) => c.auth === "Bearer nfp_fake_token"));
    assert.ok(!JSON.stringify(j).includes("nfp_fake_token"), "the Netlify token never comes back");
    const sites = await (await fetch(`http://127.0.0.1:${PORT}/api/sites?sprint=${sprint}`, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
    assert.equal(sites.public_hosting, true); assert.equal(sites.public_url, "https://pub-shop.netlify.app");
  });
});
