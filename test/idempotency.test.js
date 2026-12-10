import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { openStore, ConflictError, InProgressError, UncertainError, ValidationError } from "../mcp/store.js";
import { tmpDb } from "./helpers/tmp.js";

describe("runAction idempotency", () => {
  let t, store;
  before(() => { t = tmpDb(); store = openStore(t.db); });
  after(() => { store.close(); t.cleanup(); });

  test("same key twice → one execution, one ledger row, replay returns the original result", () => {
    let runs = 0;
    const exec = () => { runs++; return { result: { status: "paid", n: runs }, ledger: { type: "revenue", amount: 349, customer: "x@example.com" } }; };
    const a = store.runAction({ key: "k-charge-1", action: "charge_customer", request: { customer: "x", amount_usd: 349 }, mode: "simulated", execute: exec });
    const b = store.runAction({ key: "k-charge-1", action: "charge_customer", request: { customer: "x", amount_usd: 349 }, mode: "simulated", execute: exec });
    assert.equal(runs, 1); assert.equal(a.replayed, false); assert.equal(b.replayed, true); assert.deepEqual(b.result, a.result);
    const p = store.projection();
    assert.equal(p.revenue.simulated.unverified, 349); assert.equal(p.actions.attempted, 1); assert.equal(p.actions.succeeded, 1);
    assert.equal(store.events({ kind: "ledger" }).length, 1);
  });

  test("same key, different arguments → ConflictError and no execution", () => {
    let runs = 0;
    assert.throws(() => store.runAction({ key: "k-charge-1", action: "charge_customer", request: { customer: "x", amount_usd: 999 }, mode: "simulated", execute: () => { runs++; } }), ConflictError);
    assert.equal(runs, 0);
  });

  test("a failed execution records failed and allows a retry under the same key", () => {
    let calls = 0;
    const flaky = () => { calls++; if (calls === 1) throw new Error("provider down"); return { result: { ok: true } }; };
    assert.throws(() => store.runAction({ key: "k-send-1", action: "send_email", request: { to: "a" }, mode: "simulated", execute: flaky }), /provider down/);
    assert.equal(store.idempotencyGet("k-send-1").status, "failed"); assert.equal(store.projection().actions.failed, 1);
    const r = store.runAction({ key: "k-send-1", action: "send_email", request: { to: "a" }, mode: "simulated", execute: flaky });
    assert.equal(r.replayed, false); assert.equal(calls, 2); assert.equal(store.idempotencyGet("k-send-1").status, "succeeded"); assert.equal(store.idempotencyGet("k-send-1").attempts, 2);
  });

  test("an interrupted execution (in_progress, never finished) is recoverable after the stale window", () => {
    const begun = store.idempotencyBegin("k-deploy-1", "deploy_site", { html: "x" }, { now: "2026-01-01T00:00:00.000Z" });
    assert.equal(begun.claimed, true);
    assert.throws(() => store.idempotencyBegin("k-deploy-1", "deploy_site", { html: "x" }, { now: "2026-01-01T00:00:30.000Z" }), InProgressError);
    const again = store.idempotencyBegin("k-deploy-1", "deploy_site", { html: "x" }, { now: "2026-01-01T00:05:00.000Z" });
    assert.equal(again.claimed, true); assert.equal(again.recovered, true); assert.equal(again.attempt, 2);
    assert.equal(store.idempotencyFinish("k-deploy-1", 2, "succeeded", { url: "u" }, null), true);
    assert.deepEqual(store.idempotencyBegin("k-deploy-1", "deploy_site", { html: "x" }).replay, { url: "u" });
  });

  test("REVIEW-3 fencing: the original attempt's late finish is ignored after a takeover", () => {
    const a = store.idempotencyBegin("k-fence", "deploy_site", { html: "x" }, { now: "2026-01-01T00:00:00.000Z" });
    const b = store.idempotencyBegin("k-fence", "deploy_site", { html: "x" }, { now: "2026-01-01T00:10:00.000Z" });
    assert.equal(a.attempt, 1); assert.equal(b.attempt, 2);
    assert.equal(store.idempotencyFinish("k-fence", a.attempt, "succeeded", { by: "A" }, null), false, "late finish must be fenced");
    assert.equal(store.idempotencyGet("k-fence").status, "in_progress");
    assert.equal(store.idempotencyFinish("k-fence", b.attempt, "succeeded", { by: "B" }, null), true);
    assert.deepEqual(JSON.parse(store.idempotencyGet("k-fence").result), { by: "B" });
  });

  test("REVIEW-1 a recording failure after execution is UNCERTAIN, not retryable, and the effect is not re-run", () => {
    let runs = 0;
    const exec = () => { runs++; return { result: { charged: true } }; }; // live mode without provider evidence → record fails validation
    assert.throws(() => store.runAction({ key: "k-uncertain", action: "charge_customer", request: { c: 1 }, mode: "live", execute: exec }), UncertainError);
    assert.equal(runs, 1); assert.equal(store.idempotencyGet("k-uncertain").status, "uncertain");
    assert.throws(() => store.runAction({ key: "k-uncertain", action: "charge_customer", request: { c: 1 }, mode: "live", execute: exec }), UncertainError);
    assert.equal(runs, 1, "must not re-execute an uncertain action");
    const note = store.events({ kind: "system" }).find((e) => /uncertain/.test(e.payload.message));
    assert.ok(note); assert.equal(note.payload.key, "k-uncertain");
  });

  test("REVIEW-2 an async execute passed to the sync runAction is treated as uncertain, never as success", () => {
    let runs = 0;
    assert.throws(() => store.runAction({ key: "k-async", action: "send_email", request: { to: "z" }, mode: "simulated", execute: async () => { runs++; return { result: { ok: true } }; } }), UncertainError);
    assert.equal(store.idempotencyGet("k-async").status, "uncertain");
    assert.equal(store.events({ kind: "action" }).filter((e) => e.idempotency_key === "k-async" && e.lifecycle === "succeeded").length, 0);
  });

  test("runActionAsync holds the claim across await and records the ledger", async () => {
    let runs = 0;
    const exec = async () => { runs++; await new Promise((r) => setTimeout(r, 20)); return { result: { ok: true }, ledger: { type: "revenue", amount: 10, customer: "q@example.com" } }; };
    const a = await store.runActionAsync({ key: "k-async-ok", action: "charge_customer", request: { c: 2 }, mode: "simulated", execute: exec });
    const b = await store.runActionAsync({ key: "k-async-ok", action: "charge_customer", request: { c: 2 }, mode: "simulated", execute: exec });
    assert.equal(runs, 1); assert.equal(a.replayed, false); assert.equal(b.replayed, true);
    const evs = store.events().filter((e) => e.kind !== "system" && (e.idempotency_key === "k-async-ok" || e.correlation_id === "idem:k-async-ok"));
    assert.deepEqual(evs.map((e) => e.kind + ":" + (e.lifecycle ?? "")), ["action:attempted", "action:succeeded", "ledger:succeeded"]);
  });

  test("REVIEW-16 an empty key is rejected rather than silently disabling idempotency", () => {
    assert.throws(() => store.runAction({ key: "", action: "x", request: {}, mode: "simulated", execute: () => ({}) }), ValidationError);
  });

  test("accepted ≠ succeeded: attempted precedes the effect; failure leaves no ledger row", () => {
    assert.throws(() => store.runAction({ key: "k-charge-2", action: "charge_customer", request: { customer: "y" }, mode: "simulated", execute: () => { throw new Error("card declined"); } }), /declined/);
    const evs = store.events().filter((e) => e.idempotency_key === "k-charge-2");
    assert.deepEqual(evs.map((e) => e.lifecycle), ["attempted", "failed"]); assert.equal(evs[1].causation_id, evs[0].id);
    assert.equal(store.events({ kind: "ledger" }).filter((e) => e.correlation_id === "idem:k-charge-2").length, 0);
  });

  test("chain and anchor remain intact after all of the above", () => { const v = store.verifyChain(); assert.equal(v.ok, true); assert.equal(v.anchor?.matches, true); });
});

describe("concurrent processes", () => {
  let t;
  before(() => { t = tmpDb(); });
  after(() => t.cleanup());

  test("REVIEW-T1 six overlapping processes on one key → exactly one execution, others blocked or replayed with the executor's result", () => {
    const store = openStore(t.db); store.close();
    const markers = path.join(t.dir, "markers"); fs.mkdirSync(markers);
    const child = path.resolve("test/helpers/concurrent-child.mjs");
    const parallel = spawnSync("sh", ["-c", Array.from({ length: 6 }, () => `node --no-warnings "${child}" "${t.db}" race-key "${markers}" &`).join(" ") + " wait"], { encoding: "utf8" });
    const lines = parallel.stdout.trim().split("\n").filter(Boolean).map(JSON.parse);
    const executed = lines.filter((l) => l.replayed === false);
    const replayed = lines.filter((l) => l.replayed === true);
    const blocked = lines.filter((l) => l.error === "IN_PROGRESS");
    assert.equal(executed.length, 1, JSON.stringify(lines));
    assert.equal(executed.length + replayed.length + blocked.length, 6, JSON.stringify(lines));
    assert.ok(blocked.length >= 1, "expected genuine overlap: " + JSON.stringify(lines));
    for (const r of replayed) assert.equal(r.result.by, executed[0].result.by);
    assert.equal(fs.readdirSync(markers).length, 1);
    const s2 = openStore(t.db);
    assert.equal(s2.idempotencyGet("race-key").status, "succeeded");
    assert.equal(s2.events({ kind: "action" }).filter((e) => e.lifecycle === "succeeded").length, 1);
    assert.equal(s2.verifyChain().ok, true);
    s2.close();
  });
});
