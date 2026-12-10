import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { openStore } from "../mcp/store.js";
import { tmpDb } from "./helpers/tmp.js";

const BASELINE = path.resolve("runs/2026-11-01-baseline/.genesis/events.jsonl");

// Phase 4.8 put a token in front of every data route (dashboard/server.js, §5 of that phase's mandate). These
// tests are about what the server REPORTS, not about who may ask, so they present the token on every request;
// that the server refuses a request without one is asserted once below and exhaustively in test/dashboard.test.js.
const TOKEN = "projection-suite-dashboard-token";

// A port the kernel has just told us is free, rather than a guess in a range: the founder's own dashboard and any
// demo server run on this machine, and a collision used to turn this suite red for a reason that was not its own.
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer();
  s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

describe("dashboard server reports the store truthfully", () => {
  let t, child, base;
  const GET = (p) => fetch(base + p, { headers: { Authorization: `Bearer ${TOKEN}` } });
  before(async () => {
    t = tmpDb("genesis-dash-");
    const s = openStore(t.db); s.importLegacy(BASELINE, { sprintId: "baseline-2026-11-01" }); s.close();
    const port = await freePort(); base = `http://127.0.0.1:${port}`;
    // GENESIS_DASHBOARD_MODE=development: single-uid temp-dir run, so use the explicit development posture rather
    // than the fail-closed service mode that now requires an OS-isolated GENESIS_TOKEN_DIR (Phase 4.9s hardening).
    child = spawn("node", ["--no-warnings", path.resolve("dashboard/server.js")], { env: { ...process.env, GENESIS_DASHBOARD_MODE: "development", GENESIS_STATE_DIR: t.dir, GENESIS_COMPANY_DIR: path.join(t.dir, "company"), GENESIS_PORT: String(port), GENESIS_DASHBOARD_TOKEN: TOKEN }, stdio: "ignore" });
    for (let i = 0; i < 50; i++) { try { await GET("/state"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  });
  after(() => { child.kill(); t.cleanup(); });

  test("the same routes are refused without the token", async () => {
    for (const p of ["/state", "/events", "/state?explain=1"]) assert.equal((await fetch(base + p)).status, 401, p);
  });

  test("REGRESSION fabricated-349 on the wire: verified live revenue is 0, simulated is 349, and they are separate fields", async () => {
    const s = await (await GET("/state?explain=1")).json();
    assert.equal(s.revenue.live.verified, 0); assert.equal(s.revenue.simulated.unverified, 349);
    assert.equal(s.explain.revenue.length, 1); assert.equal(s.explain.revenue[0].mode, "simulated");
    assert.ok(s.explain.revenue[0].event_id);
  });
  test("REGRESSION wrong-counters on the wire: 19 succeeded actions, 0 failed, 3 gated-or-fewer gates reported from events", async () => {
    const s = await (await GET("/state")).json();
    assert.equal(s.actions.succeeded, 19); assert.equal(s.actions.failed, 0); assert.equal(s.gates.gated, 0); assert.equal(s.chain.ok, true);
    assert.equal(s.explain, undefined);
  });
  test("/events pages by sequence and every event carries provenance fields", async () => {
    const a = await (await GET("/events?since=0&limit=10")).json();
    assert.equal(a.events.length, 10); assert.equal(a.last_seq, 10); assert.equal(a.total, 44);
    const b = await (await GET("/events?since=10")).json();
    assert.equal(b.events.length, 34);
    for (const e of a.events) { assert.ok(e.id && e.hash && e.attribution && e.kind); }
  });
  test("/site/ is 404 when nothing is deployed", async () => { assert.equal((await GET("/site/")).status, 404); });
});
