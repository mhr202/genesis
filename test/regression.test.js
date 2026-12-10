// Regression scenarios named for the Phase 1 failures (docs/audits/PHASE-1-AUDIT.md).
// Each must keep failing loudly if the behaviour ever returns.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openStore, ValidationError } from "../mcp/store.js";
import { tmpDb } from "./helpers/tmp.js";

const BASELINE = path.resolve("runs/2026-11-01-baseline/.genesis/events.jsonl");
const hook = (file, payload, env) => JSON.parse(spawnSync("node", ["--no-warnings", path.resolve(".claude/hooks", file)], { input: JSON.stringify(payload), encoding: "utf8", env: { ...process.env, ...env } }).stdout || "null");

describe("Phase 1 regressions", () => {
  test("fabricated-349: the baseline's $349 is simulated/unverified, cannot be verified, and never appears as verified live revenue", () => {
    const t = tmpDb(); const s = openStore(t.db);
    s.importLegacy(BASELINE, { sprintId: "baseline-2026-11-01" });
    const p = s.projection();
    assert.equal(p.revenue.simulated.unverified, 349);
    assert.equal(p.revenue.live.verified, 0); assert.equal(p.revenue.test.verified, 0); assert.equal(p.revenue.simulated.verified, 0);
    const led = s.events({ kind: "ledger" }).find((e) => e.payload.type === "revenue");
    assert.throws(() => s.append({ kind: "verification", causation_id: led.id, verification: "verified", evidence: [{ type: "bank", ref: "forged" }] }), ValidationError);
    assert.equal(p.explain.revenue[0].mode, "simulated");
    s.close(); t.cleanup();
  });

  test("missing-gate-events: a gated call always leaves a gate event, and an unanswered one is resolved as denied", () => {
    const t = tmpDb(); const env = { GENESIS_STATE_DIR: t.dir };
    const payload = { hook_event_name: "PreToolUse", session_id: "R1", tool_name: "mcp__genesis-actions__charge_customer", tool_input: { agent: "finance", customer: "c", amount_usd: 349, plan: "p", idempotency_key: "reg-charge-1" }, agent_type: "finance", agent_id: "F" };
    assert.equal(hook("gate.js", payload, env).hookSpecificOutput.permissionDecision, "ask");
    let p = openStore(t.db).projection();
    assert.equal(p.gates.gated, 1); assert.equal(p.gates.pending, 1); assert.equal(p.pending_gates[0].agent_type, "finance");
    hook("log.js", { hook_event_name: "Stop", session_id: "R1" }, env);
    p = openStore(t.db).projection();
    assert.equal(p.gates.denied, 1); assert.equal(p.gates.pending, 0);
    t.cleanup();
  });

  test("wrong-counters: counters are computed from stored events, not from the UI stream", () => {
    const t = tmpDb(); const s = openStore(t.db);
    s.importLegacy(BASELINE, { sprintId: "baseline-2026-11-01" });
    const p = s.projection();
    assert.equal(p.actions.succeeded, 19); assert.equal(p.feed, 22); assert.equal(p.events, 44);
    s.close(); t.cleanup();
  });

  test("duplicate-charge: the same charge submitted twice produces one ledger row and one customer", () => {
    const t = tmpDb(); const s = openStore(t.db);
    const req = { key: "reg-dup-1", action: "charge_customer", request: { customer: "d@example.com", amount_usd: 120 }, mode: "simulated",
      execute: () => ({ result: { status: "paid" }, ledger: { type: "revenue", amount: 120, customer: "d@example.com" } }) };
    s.runAction(req); const second = s.runAction(req);
    assert.equal(second.replayed, true);
    const p = s.projection();
    assert.equal(p.revenue.simulated.unverified, 120); assert.equal(p.customers.simulated, 1); assert.equal(s.events({ kind: "ledger" }).length, 1);
    s.close(); t.cleanup();
  });
});
