// Tests added for the findings in docs/audits/evidence/phase2-c1-review.md.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openStore, ValidationError, StoreError, REPLAY_NOTE, isReplayNote } from "../mcp/store.js";
import { canonical, correlationId, redact } from "../mcp/common.js";
import { tmpDb } from "./helpers/tmp.js";

describe("validation rules from the review", () => {
  let t, store;
  before(() => { t = tmpDb(); store = openStore(t.db); });
  after(() => { store.close(); t.cleanup(); });
  const ev = (o) => ({ type: "provider", ref: "x", ...o });

  test("REVIEW-7 empty or malformed evidence is rejected", () => {
    assert.throws(() => store.append({ kind: "action", action: "a", mode: "live", lifecycle: "succeeded", evidence: [{ type: "", ref: "" }] }), /non-empty/);
    assert.throws(() => store.append({ kind: "action", action: "a", mode: "live", lifecycle: "succeeded", evidence: [{ type: "bad type!", ref: "r" }] }), /must match/);
  });
  test("REVIEW-8 only verification events may carry verified/disputed; targets must be succeeded", () => {
    assert.throws(() => store.append({ kind: "action", action: "a", mode: "live", lifecycle: "succeeded", verification: "verified", evidence: [ev({})] }), /only verification events/);
    const att = store.append({ kind: "action", action: "a", mode: "live", lifecycle: "attempted" });
    assert.throws(() => store.append({ kind: "verification", causation_id: att.id, verification: "verified", evidence: [ev({ type: "bank" })] }), /succeeded facts/);
  });
  test("REVIEW-6 a ledger cannot claim a different mode than its causing action, and verification walks to the cause", () => {
    const sim = store.append({ kind: "action", action: "charge_customer", mode: "simulated", lifecycle: "succeeded" });
    assert.throws(() => store.append({ kind: "ledger", mode: "live", lifecycle: "succeeded", causation_id: sim.id, evidence: [ev({})], payload: { type: "revenue", amount: 349, currency: "USD" } }), /does not match/);
    const led = store.append({ kind: "ledger", mode: "simulated", lifecycle: "succeeded", causation_id: sim.id, payload: { type: "revenue", amount: 349, currency: "USD" } });
    assert.throws(() => store.append({ kind: "verification", causation_id: led.id, verification: "verified", evidence: [ev({ type: "bank" })] }), /never be verified/);
  });
  test("REVIEW-14 attribution=hook requires agent_type; a caller-supplied agent_type alone yields claimed/system", () => {
    assert.throws(() => store.append({ kind: "feed", attribution: "hook", payload: { text: "x" } }), /requires agent_type/);
    assert.equal(store.append({ kind: "feed", agent_type: "growth", payload: { text: "x" } }).attribution, "system");
    assert.equal(store.append({ kind: "feed", claimed_agent: "growth", payload: { text: "x" } }).attribution, "claimed");
  });
  test("REVIEW-10/11 canonicalisation round-trips through JSON so Dates and Maps cannot break the chain or fake a replay", () => {
    assert.equal(canonical({ a: new Date(0) }), canonical({ a: "1970-01-01T00:00:00.000Z" }));
    assert.notEqual(correlationId("x", { when: new Date(0) }), correlationId("x", { when: new Date(1000) }));
    store.append({ kind: "feed", payload: { at: new Date(0), m: new Map([["k", 1]]) } });
    assert.equal(store.verifyChain().ok, true);
  });
  test("REVIEW-13 stored requests are redacted", () => {
    const r = redact({ api_key: "sk_test_abc", card: "4242424242424242", note: "x".repeat(1000), nested: { token: "t" } });
    assert.match(r.api_key, /^sha256:/); assert.match(r.card, /^sha256:/); assert.match(r.nested.token, /^sha256:/); assert.match(r.note, /…\[1000 chars\]$/);
  });
  test("REVIEW-17 inserting outside a transaction is refused", () => {
    assert.throws(() => store.appendInTx({ kind: "feed", payload: { text: "x" } }), (e) => e instanceof StoreError && e.code === "NO_TX");
    assert.equal(store.verifyChain().ok, true);
  });
});

describe("projection rules from the review", () => {
  let t, store;
  before(() => { t = tmpDb(); store = openStore(t.db); });
  after(() => { store.close(); t.cleanup(); });

  test("REVIEW-5 an attempted action approves only the oldest preceding pending gate with its correlation id", () => {
    const g1 = store.append({ kind: "gate", action: "send_email", correlation_id: "idem:k", payload: { level: "gated", decision: "ask" } });
    store.append({ kind: "action", action: "send_email", mode: "simulated", lifecycle: "attempted", correlation_id: "idem:k" });
    const g2 = store.append({ kind: "gate", action: "send_email", correlation_id: "idem:k", payload: { level: "gated", decision: "ask" } });
    let p = store.projection();
    assert.equal(p.gates.approved, 1); assert.equal(p.gates.pending, 1); assert.equal(p.pending_gates[0].event_id, g2.id);
    store.append({ kind: "action", action: "send_email", mode: "simulated", lifecycle: "attempted", correlation_id: "idem:k" });
    p = store.projection(); assert.equal(p.gates.approved, 2); assert.equal(p.gates.pending, 0); assert.ok(g1.id);
  });
  test("REVIEW-4/T3 explicit resolutions resolve exactly once and are not counted as requests", () => {
    const g = store.append({ kind: "gate", action: "deploy_site", correlation_id: "idem:d", payload: { level: "gated", decision: "ask" } });
    store.append({ kind: "gate", action: "deploy_site", correlation_id: "idem:d", causation_id: g.id, payload: { level: "gated", decision: "ask", resolves: g.id, resolution: "denied" } });
    store.append({ kind: "gate", action: "deploy_site", correlation_id: "idem:d", causation_id: g.id, payload: { level: "gated", decision: "ask", resolves: g.id, resolution: "approved" } }); // duplicate, ignored
    const p = store.projection();
    assert.equal(p.gates.gated, 3); assert.equal(p.gates.denied, 1); assert.equal(p.gates.approved, 2); assert.equal(p.gates.pending, 0);
  });
  test("REVIEW-15/18 money sums in cents; customers need a customer field, an amount, and no dispute", () => {
    for (const a of [0.1, 0.2, 0.3]) store.append({ kind: "ledger", mode: "simulated", lifecycle: "succeeded", payload: { type: "revenue", amount: a, currency: "USD", customer: "c" + a } });
    store.append({ kind: "ledger", mode: "simulated", lifecycle: "succeeded", payload: { type: "revenue", amount: 5, currency: "USD", note: "no customer field" } });
    store.append({ kind: "ledger", mode: "simulated", lifecycle: "succeeded", payload: { type: "revenue", amount: 0, currency: "USD", customer: "zero" } });
    const p = store.projection();
    assert.equal(p.revenue.simulated.unverified, 5.6); assert.equal(p.customers.simulated, 3);
  });
});

describe("chain anchor and legacy integrity", () => {
  let t, store;
  before(() => { t = tmpDb(); store = openStore(t.db); for (let i = 0; i < 4; i++) store.append({ kind: "feed", payload: { text: "e" + i } }); });
  after(() => { store.close(); t.cleanup(); });

  test("REVIEW-9/T2 tail truncation by a privileged editor is detected through the anchor", () => {
    assert.deepEqual(store.verifyChain().anchor, { checked: true, count: 4, matches: true }); // B-L1: `checked` is explicit so an unread anchor cannot be served as silence
    const raw = new DatabaseSync(t.db);
    raw.exec("DROP TRIGGER events_no_delete; DELETE FROM events WHERE seq = 4");
    raw.close();
    const v = store.verifyChain();
    assert.equal(v.ok, false); assert.equal(v.reason, "anchor_mismatch"); assert.equal(v.count, 3);
    assert.equal(store.verifyChain({ anchor: false }).ok, true, "without the anchor, truncation is invisible — which is why the anchor exists");
  });

  test("REVIEW-12 legacy import: resolved-path dedupe, undecodable lines kept raw, drift reported, integrity check", () => {
    const f = path.join(t.dir, "legacy.jsonl");
    fs.writeFileSync(f, [
      '{"t":"2026-01-01T00:00:00Z","kind":"feed","agent":"atlas","text":"ok"}',
      '{"t":"2026-01-01T00:00:01Z","kind":"gate","tool":"send_email","level":"founder"}',
      'not json at all',
      '{"kind":"ledger","type":"revenue","amount":7,"note":"a@example.com — plan"}',
    ].join("\n") + "\n");
    const s2 = openStore(t.db);
    const r = s2.importLegacy(f, { sprintId: "L" });
    assert.deepEqual(r, { imported: 4, skipped: 0, derived: 2, undecodable: 2, drifted: 0 });
    assert.deepEqual(s2.importLegacy(path.relative(process.cwd(), f), { sprintId: "L" }), { imported: 0, skipped: 4, derived: 0, undecodable: 0, drifted: 0 });
    const led = s2.events({ kind: "ledger" }).at(-1); assert.equal(led.payload.customer, "a@example.com"); assert.equal(led.payload.ts_missing, true);
    assert.equal(s2.legacyCount(), 4); assert.equal(s2.verifyLegacy().ok, true);
    fs.appendFileSync(f, ""); fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace('"text":"ok"', '"text":"EDITED"'));
    assert.equal(s2.importLegacy(f, { sprintId: "L" }).drifted, 1);
    s2.close();
  });
});

describe("replay recording", () => {
  test("a replayed gated action records a replay note that approves its gate without a new effect", () => {
    const t = tmpDb(); const s = openStore(t.db);
    let runs = 0;
    const req = { key: "rp-1", action: "send_email", request: { to: "a" }, mode: "simulated", execute: () => { runs++; return { result: { ok: true } }; } };
    s.append({ kind: "gate", action: "send_email", correlation_id: "idem:rp-1", payload: { level: "gated", decision: "ask" } });
    s.runAction(req);
    s.append({ kind: "gate", action: "send_email", correlation_id: "idem:rp-1", payload: { level: "gated", decision: "ask" } });
    const r = s.runAction(req);
    assert.equal(r.replayed, true); assert.equal(runs, 1);
    const p = s.projection();
    assert.equal(p.gates.approved, 2); assert.equal(p.gates.pending, 0); assert.equal(p.actions.attempted, 1); assert.equal(p.actions.succeeded, 1);
    const note = s.events({ kind: "system" }).find(isReplayNote);
    assert.equal(note.payload.message, REPLAY_NOTE); assert.equal(note.payload.replay, true); // B-L2
    assert.equal(note.correlation_id, "idem:rp-1"); assert.equal(note.payload.replay_of, s.events({ kind: "action" }).find((e) => e.lifecycle === "succeeded").id);
    s.close(); t.cleanup();
  });
});
