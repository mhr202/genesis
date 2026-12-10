// Run mode per venture: the founder chooses simulated, test or live when a venture starts. `readiness` says what
// each mode needs and never returns a secret; a simulated venture never reaches Stripe even when a test key is set.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";

const FAKE_KEY = "sk_test_" + "x".repeat(24);

describe("run mode", () => {
  let t, company, srv;
  before(async () => {
    t = tmpDb("genesis-runmode-"); company = path.join(t.dir, "company"); fs.mkdirSync(path.join(company, "outreach"), { recursive: true });
    fs.writeFileSync(path.join(company, "outreach", "policy.json"), JSON.stringify({ schema: "genesis.outreach-policy/v1", sender: { name: "Pat Founder", address: "pat@sender.test" }, postal_address: null }));
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-run-mode", STRIPE_SECRET_KEY: FAKE_KEY } });
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  test("readiness names what each mode needs and never returns the key", async () => {
    const r = await srv.call("readiness");
    assert.equal(r.data.modes.simulated.ready, true);
    assert.equal(r.data.modes.test.ready, true, "a TEST key makes test mode ready");
    assert.equal(r.data.modes.live.ready, false);
    assert.ok(r.data.modes.live.missing.includes("postal_address"));
    assert.ok(!JSON.stringify(r).includes(FAKE_KEY), "the key itself never leaves the server");
    assert.ok(r.data.checks.every((c) => typeof c.fix === "string" && c.fix.length > 10), "every check says how to fix it");
  });

  test("a simulated venture never calls Stripe, even with a test key configured", async () => {
    const s = await srv.call("begin_sprint", { agent: "atlas", name: "Sim venture", run_mode: "simulated" });
    assert.equal(s.data.run_mode, "simulated");
    assert.match(s.data.run_mode_rules, /SIMULATED/);
    const p = await srv.call("create_stripe_product", { agent: "finance", name: "Plan", amount_usd: 49, interval: "month" });
    assert.equal(p.data.mode, "simulated");
    assert.equal(p.data.run_mode, "simulated");
  });

  test("the run mode is kept per venture and shown by list_ventures; resuming keeps it", async () => {
    const live = await srv.call("begin_sprint", { agent: "atlas", name: "Live venture", run_mode: "live" });
    assert.match(live.data.run_mode_rules, /LIVE/);
    const again = await srv.call("begin_sprint", { agent: "atlas", name: "Live venture", resume: true });
    assert.equal(again.data.run_mode, "live", "resuming without a run_mode keeps the venture's own");
    const l = await srv.call("list_ventures");
    const byName = Object.fromEntries(l.data.ventures.map((v) => [v.name, v.run_mode]));
    assert.equal(byName["Sim venture"], "simulated");
    assert.equal(byName["Live venture"], "live");
    const bad = await srv.call("begin_sprint", { agent: "atlas", name: "Bad", run_mode: "production" });
    assert.ok(!bad.ok || /invalid|enum|Invalid/i.test(JSON.stringify(bad)), "only simulated, test or live are accepted");
  });
});
