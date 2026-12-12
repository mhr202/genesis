import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { openStore, ValidationError, REPLAY_NOTE, RECOVERED_NOTE, isReplayNote } from "../mcp/store.js";
import fs from "node:fs";
import path from "node:path";
import { tmpDb } from "./helpers/tmp.js";

describe("schema validation", () => {
  let t, store;
  before(() => { t = tmpDb(); store = openStore(t.db); });
  after(() => { store.close(); t.cleanup(); });

  const rejects = (name, ev, re) => test(name, () => assert.throws(() => store.append(ev), (e) => e instanceof ValidationError && re.test(e.message)));

  rejects("invalid kind", { kind: "bogus" }, /invalid kind/);
  rejects("invalid mode", { kind: "action", action: "x", mode: "real", lifecycle: "attempted" }, /invalid mode/);
  rejects("action needs mode", { kind: "action", action: "x", lifecycle: "attempted" }, /need mode/);
  rejects("ledger stored verified is rejected", { kind: "ledger", mode: "live", lifecycle: "succeeded", verification: "verified", evidence: [{ type: "x", ref: "y" }], payload: { type: "revenue", amount: 1, currency: "USD" } }, /verified/);
  rejects("ledger negative amount", { kind: "ledger", mode: "simulated", lifecycle: "succeeded", payload: { type: "revenue", amount: -5, currency: "USD" } }, /non-negative/);
  rejects("verification needs evidence", { kind: "verification", causation_id: "nope", verification: "verified" }, /need evidence/);
  rejects("live succeeded action needs evidence", { kind: "action", action: "send_email", mode: "live", lifecycle: "succeeded" }, /provider evidence/);
  rejects("simulated can never be verified (direct)", { kind: "action", action: "x", mode: "simulated", lifecycle: "succeeded", verification: "verified", evidence: [{ type: "x", ref: "y" }] }, /verif/);
  rejects("gate needs valid level", { kind: "gate", action: "send_email", payload: { level: "maybe", decision: "ask" } }, /level invalid/);
  rejects("evidence items need type and ref", { kind: "feed", evidence: [{ foo: 1 }], payload: { text: "x" } }, /evidence items/);

  test("valid feed event is stored with id, seq, hash and chain", () => {
    const a = store.append({ kind: "feed", claimed_agent: "atlas", payload: { text: "hello" } });
    assert.equal(typeof a.id, "string"); assert.equal(a.seq, 1); assert.equal(a.prev_hash, null); assert.match(a.hash, /^[0-9a-f]{64}$/);
    const b = store.append({ kind: "feed", claimed_agent: "atlas", payload: { text: "again" } });
    assert.equal(b.prev_hash, a.hash);
    const v = store.verifyChain(); assert.equal(v.ok, true); assert.equal(v.count, 2); assert.equal(v.head, b.hash); assert.deepEqual(v.anchor, { checked: true, count: 2, matches: true });
    assert.equal(a.attribution, "claimed");
  });

  test("verification of a simulated fact is rejected even via a verification event", () => {
    const sim = store.append({ kind: "ledger", mode: "simulated", lifecycle: "succeeded", payload: { type: "revenue", amount: 349, currency: "USD", note: "fake" } });
    assert.throws(() => store.append({ kind: "verification", causation_id: sim.id, verification: "verified", evidence: [{ type: "bank", ref: "stmt" }] }), /never be verified/);
    assert.throws(() => store.append({ kind: "verification", causation_id: "missing", verification: "verified", evidence: [{ type: "bank", ref: "stmt" }] }), /does not exist/);
  });
});

describe("append-only and tamper detection", () => {
  let t, store;
  before(() => { t = tmpDb(); store = openStore(t.db); for (let i = 0; i < 3; i++) store.append({ kind: "feed", payload: { text: "e" + i } }); });
  after(() => { store.close(); t.cleanup(); });

  test("UPDATE and DELETE on events abort", () => {
    const raw = new DatabaseSync(t.db);
    assert.throws(() => raw.exec("UPDATE events SET payload='{}' WHERE seq=1"), /append-only/);
    assert.throws(() => raw.exec("DELETE FROM events WHERE seq=1"), /append-only/);
    raw.close();
    assert.equal(store.verifyChain().ok, true);
  });

  test("a privileged tamperer who drops the trigger is still detected by the chain", () => {
    const raw = new DatabaseSync(t.db);
    raw.exec("DROP TRIGGER events_no_update; UPDATE events SET payload='{\"text\":\"forged\"}' WHERE seq=2");
    raw.close();
    const v = store.verifyChain();
    assert.equal(v.ok, false); assert.equal(v.broken_at_seq, 2);
  });
});

describe("projection", () => {
  let t, store;
  before(() => { t = tmpDb(); store = openStore(t.db); });
  after(() => { store.close(); t.cleanup(); });

  test("simulated revenue is bucketed as simulated/unverified and never as verified", () => {
    store.append({ kind: "ledger", mode: "simulated", lifecycle: "succeeded", payload: { type: "revenue", amount: 349, currency: "USD", customer: "a@example.com" } });
    const p = store.projection();
    assert.equal(p.revenue.simulated.unverified, 349);
    assert.equal(p.revenue.live.verified, 0); assert.equal(p.revenue.live.unverified, 0); assert.equal(p.revenue.test.verified, 0);
    assert.equal(p.customers.simulated, 1); assert.equal(p.customers.live, 0);
    assert.equal(p.explain.revenue[0].mode, "simulated");
  });

  test("live revenue becomes verified only through a verification event with evidence, and can be disputed", () => {
    const act = store.append({ kind: "action", action: "charge_customer", mode: "live", lifecycle: "succeeded", evidence: [{ type: "provider", ref: "ch_123" }], payload: {} });
    const led = store.append({ kind: "ledger", mode: "live", lifecycle: "succeeded", causation_id: act.id, evidence: [{ type: "provider", ref: "ch_123" }], payload: { type: "revenue", amount: 100, currency: "USD", customer: "b@example.com" } });
    assert.equal(store.projection().revenue.live.unverified, 100);
    store.append({ kind: "verification", causation_id: led.id, verification: "verified", evidence: [{ type: "bank", ref: "payout_1" }] });
    let p = store.projection();
    assert.equal(p.revenue.live.verified, 100); assert.equal(p.revenue.live.unverified, 0);
    store.append({ kind: "verification", causation_id: led.id, verification: "disputed", evidence: [{ type: "bank", ref: "chargeback_1" }] });
    p = store.projection();
    assert.equal(p.revenue.live.disputed, 100); assert.equal(p.revenue.live.verified, 0);
  });

  test("action and gate counters come from events", () => {
    store.append({ kind: "gate", action: "post_feed", agent_type: "growth", agent_id: "a1", payload: { level: "auto", decision: "allow" } });
    const g = store.append({ kind: "gate", action: "send_email", agent_type: "growth", agent_id: "a1", correlation_id: "idem:k1", payload: { level: "gated", decision: "ask" } });
    store.append({ kind: "gate", action: "run_ad", agent_type: "growth", agent_id: "a1", payload: { level: "prohibited", decision: "deny" } });
    let p = store.projection();
    assert.equal(p.gates.gated, 1); assert.equal(p.gates.pending, 1); assert.equal(p.pending_gates[0].event_id, g.id);
    store.append({ kind: "action", action: "send_email", mode: "simulated", lifecycle: "attempted", correlation_id: "idem:k1" });
    p = store.projection();
    assert.equal(p.gates.approved, 1); assert.equal(p.gates.pending, 0); assert.equal(p.actions.attempted, 1);
    assert.equal(p.chain.ok, true);
  });

  test("events() filters and exportJsonl round-trips", () => {
    assert.equal(store.events({ kind: "gate" }).length, 3);
    const out = t.dir + "/export.jsonl";
    const n = store.exportJsonl(out);
    assert.equal(n, store.count());
  });
});

// Phase 4.9 §9. projection() is memoised because the log is append-only; these tests pin the three ways the
// memo could go wrong — a stale fold after an append, a stale chain status after the anchor changes, and a
// caller mutating the shared object — plus the two cheap accessors the dashboard now reads instead.
describe("projection memoisation and the cheap head accessors", () => {
  let t, store;
  before(() => { t = tmpDb(); store = openStore(t.db); });
  after(() => { store.close(); t.cleanup(); });

  test("head() and sprintIds() agree with the projection they replace", () => {
    assert.deepEqual(store.head(), { events: 0, last_seq: 0 });
    assert.deepEqual(store.sprintIds(), []);
    store.append({ kind: "feed", sprint_id: "s-1", claimed_agent: "atlas", payload: { text: "one" } });
    store.append({ kind: "feed", claimed_agent: "atlas", payload: { text: "no sprint" } });
    store.append({ kind: "feed", sprint_id: "s-2", claimed_agent: "atlas", payload: { text: "two" } });
    const p = store.projection();
    assert.deepEqual(store.head(), { events: p.events, last_seq: p.last_seq });
    // Same keys in the same order the projection's own map would produce: first appearance, null as "(none)".
    assert.deepEqual(store.sprintIds(), Object.keys(p.sprints));
    assert.deepEqual(store.sprintIds(), ["s-1", "(none)", "s-2"]);
  });

  test("a repeated call is served from the memo, and an append invalidates it", () => {
    const first = store.projection();
    assert.equal(store.projection(), first, "the same object is returned while the head is unchanged");
    store.append({ kind: "feed", sprint_id: "s-2", claimed_agent: "atlas", payload: { text: "three" } });
    const second = store.projection();
    assert.notEqual(second, first, "an append must produce a fresh fold");
    assert.equal(second.events, first.events + 1);
    assert.equal(second.last_seq, first.last_seq + 1);
    assert.equal(second.feed, first.feed + 1);
  });

  test("a changed anchor invalidates the memo, so the chain status is never served stale", () => {
    const good = store.projection();
    assert.equal(good.chain.ok, true);
    assert.equal(good.chain.anchor.matches, true);
    // verifyChain() reads the anchor file rather than the table, so the memo key carries the anchor's stamp.
    // Rewriting it with a wrong count must be visible on the very next read, with no append in between.
    const anchor = path.join(t.dir, "chain.anchor.json");
    const saved = JSON.parse(fs.readFileSync(anchor, "utf8"));
    fs.writeFileSync(anchor, JSON.stringify({ ...saved, count: saved.count + 99 }));
    const after = store.projection();
    assert.notEqual(after, good);
    assert.equal(after.chain.ok, false);
    assert.equal(after.chain.reason, "anchor_mismatch");
    fs.writeFileSync(anchor, JSON.stringify(saved));
    assert.equal(store.projection().chain.anchor.matches, true);
  });

  test("the memo is not defeated by reading, and callers get the same explain block each time", () => {
    const a = store.projection(), b = store.projection();
    assert.equal(a, b);
    assert.ok(Array.isArray(a.explain.revenue));
    // dashboard/server.js's /state route used to `delete p.explain` in place. The memo makes that a bug, so the
    // route now copies. This asserts the invariant the route depends on: explain survives repeated reads.
    const { explain, ...rest } = store.projection();
    assert.ok(explain);
    assert.equal(rest.explain, undefined);
    assert.ok(store.projection().explain, "destructuring a copy must not strip the shared object");
  });
});

// Phase 4.9 finding B-L2. The "a replay was served" note was written in one place and recognised in three by
// matching its English sentence as a literal string, so a typo on either side would have produced a wrong answer
// that looked like a correct one: approved gates resolved as "turn ended without execution". The note now carries
// a structural `payload.replay` marker, readers test that through isReplayNote(), and the sentence is a shared
// exported constant so the two sides cannot drift. These tests pin all three properties, including the one the
// append-only log forces: history written before the marker existed must still be recognised.
describe("the replay note is recognised structurally, not by its prose (B-L2)", () => {
  let t, store;
  before(() => { t = tmpDb(); store = openStore(t.db); });
  after(() => { store.close(); t.cleanup(); });

  const replayed = (key) => {
    const req = { key, action: "send_email", request: { to: "a@b.c" }, mode: "simulated", execute: () => ({ result: { sent: true } }) };
    store.runAction(req);
    return store.runAction(req);
  };

  test("a note written today carries both the marker and the shared sentence", () => {
    const r = replayed("bl2-1");
    assert.equal(r.replayed, true);
    const note = store.events({ kind: "system" }).find((e) => e.payload.replay_of === r.event_id);
    assert.ok(note, "a served replay must leave a note");
    assert.equal(note.payload.replay, true, "the marker readers test is missing");
    assert.equal(note.payload.message, REPLAY_NOTE, "the note must use the exported constant, not a private copy of the sentence");
    assert.ok(isReplayNote(note));
  });

  test("a note written before the marker existed is still recognised, because the log is append-only", () => {
    // Exactly the shape mcp/store.js wrote before this fix: the sentence, no marker. Such rows exist in the
    // repository's own history and can never be amended, so dropping the string clause would reclassify them.
    const old = store.append({ kind: "system", correlation_id: "idem:bl2-legacy", payload: { message: REPLAY_NOTE, replay_of: "whatever" } });
    assert.equal(old.payload.replay, undefined, "precondition: this row models history, so it must not carry the marker");
    assert.ok(isReplayNote(old), "a historical replay note stopped being recognised");
  });

  test("the predicate is not a string search: the same sentence on a non-system row is not a replay", () => {
    const feed = store.append({ kind: "feed", claimed_agent: "atlas", payload: { text: "x", message: REPLAY_NOTE, replay: true } });
    assert.equal(isReplayNote(feed), false, "an agent-authored row claiming to be a replay note was accepted as one");
  });

  test("the projection counts a marked note even if its sentence changes, which is the regression this prevents", () => {
    // The point of the fix. This row's prose matches nothing, so under the old literal comparison it would have
    // been invisible and its gate would have been reported pending; the marker is what makes it count.
    const s2 = (() => { const x = tmpDb(); return { x, st: openStore(x.db) }; })();
    try {
      s2.st.append({ kind: "gate", action: "send_email", correlation_id: "idem:bl2-2", payload: { level: "gated", decision: "ask" } });
      s2.st.append({ kind: "system", correlation_id: "idem:bl2-2", payload: { message: "wording nobody matches any more", replay: true, replay_of: "x" } });
      const p = s2.st.projection();
      assert.equal(p.gates.approved, 1, "a marked replay note did not resolve the gate it was served under");
      assert.equal(p.gates.pending, 0, "the gate was left pending, which is the wrong answer B-L2 warned would look right");
      assert.equal(p.actions.attempted, 0, "a replay must not be counted as a business action");
    } finally { s2.st.close(); s2.x.cleanup(); }
  });
});

// Phase 4.9 finding B-L1. The anchor is an off-database copy of the chain head, written beside the database and
// advisory: the chain itself is authoritative and verifyChain() verifies it row by row regardless. But when the
// anchor file was unreadable or absent, `result.anchor` was simply left undefined, so `ping`'s report of a chain
// whose anchor had been checked and matched was indistinguishable from one whose anchor was never read. The fix
// reports `{ checked: false, reason }`, mirroring collaboration.js's `unchecked` list: not having looked is
// neither a pass nor a failure, and the caller must be able to tell which of the three it got.
describe("an unchecked anchor is reported as unchecked, not as silence (B-L1)", () => {
  let t, store;
  before(() => { t = tmpDb(); store = openStore(t.db); store.append({ kind: "feed", claimed_agent: "atlas", payload: { text: "x" } }); });
  after(() => { store.close(); t.cleanup(); });
  const anchorPath = () => path.join(t.dir, "chain.anchor.json");

  test("an anchor that was read and matched says so", () => {
    const v = store.verifyChain();
    assert.equal(v.ok, true);
    assert.equal(v.anchor.checked, true); assert.equal(v.anchor.matches, true);
  });

  test("an absent anchor leaves the chain verified but the anchor explicitly unchecked", () => {
    fs.rmSync(anchorPath());
    const v = store.verifyChain();
    assert.equal(v.ok, true, "the chain is authoritative and was verified row by row; a missing advisory file is not a chain failure");
    assert.deepEqual(v.anchor, { checked: false, reason: "anchor unreadable or absent" });
  });

  test("an unparseable anchor is reported the same way, rather than throwing or being swallowed", () => {
    fs.writeFileSync(anchorPath(), "{ not json");
    const v = store.verifyChain();
    assert.equal(v.ok, true);
    assert.equal(v.anchor.checked, false);
    assert.match(v.anchor.reason, /unreadable or absent/);
  });

  test("a caller that asks for no anchor check gets no anchor field at all, which is a different statement", () => {
    // `{ anchor: false }` means the caller chose not to consult it. That is not the same as having tried and
    // failed, so it must not be reported as `checked: false` with a reason that implies a failed read.
    assert.equal(store.verifyChain({ anchor: false }).anchor, undefined);
  });
});

// Phase 4.9 finding D-H2. The projection's four action counters deliberately exclude the judgment layer's own
// tool calls — record_research, record_evaluation, record_critique, record_decision, verify_content and
// grounding_check — because an analysis tool that declines to record a finding is not the same kind of event as
// an effect tool that fails to do something. The exclusion is defensible; being invisible was not. On the
// Scenario B store, 21 action rows had failed, 7 of them analysis refusals, and `actions.failed` simply read 14
// with nothing saying where the other 7 had gone — and six of those seven were the evidence-gathering failures a
// founder most needs to see. The counters now carry an `analysis` bucket and a note naming the tools that define
// it, so the two numbers add up to every failed action row in the store.
describe("the action counters state their own exclusion (D-H2)", () => {
  let t, store;
  const rows = [
    // Business actions: things with an effect, or an attempt at one.
    ["send_email", "simulated", "attempted"], ["send_email", "simulated", "succeeded"],
    ["send_email", "simulated", "failed"], ["charge_customer", "simulated", "failed"],
    ["draft_email", "test", "planned"],
    // The judgment layer's own calls. The three refusals are the rows that used to vanish.
    ["record_research", "live", "failed"], ["record_research", "live", "failed"],
    ["record_evaluation", "simulated", "failed"], ["record_evaluation", "simulated", "succeeded"],
    ["verify_content", "live", "attempted"], ["grounding_check", "simulated", "planned"],
  ];
  before(() => {
    t = tmpDb(); store = openStore(t.db);
    for (const [action, mode, lifecycle] of rows) store.append({ kind: "action", action, mode, lifecycle, claimed_agent: "atlas", payload: {} });
  });
  after(() => { store.close(); t.cleanup(); });

  test("business counters count only business actions", () => {
    const a = store.projection().actions;
    assert.deepEqual({ planned: a.planned, attempted: a.attempted, succeeded: a.succeeded, failed: a.failed },
      { planned: 1, attempted: 1, succeeded: 1, failed: 2 });
  });

  test("the judgment layer's calls are counted in their own bucket rather than discarded", () => {
    const a = store.projection().actions;
    assert.deepEqual(a.analysis, { planned: 1, attempted: 1, succeeded: 1, failed: 3 });
  });

  test("the two failure counts together are every failed action row in the store, which is the invariant D-H2 asked for", () => {
    const a = store.projection().actions;
    const actual = store.events({ kind: "action" }).filter((e) => e.lifecycle === "failed").length;
    assert.equal(actual, 5, "precondition: this store has five failed action rows");
    assert.equal(a.failed + a.analysis.failed, actual,
      "a failed action row is counted in neither bucket, which is the silent loss this finding reported");
  });

  test("the note names the tools the exclusion is defined by, so the boundary is readable without opening store.js", () => {
    const note = store.projection().actions.analysis_note;
    for (const tool of ["record_research", "record_evaluation", "record_critique", "record_decision", "verify_content", "grounding_check"])
      assert.ok(note.includes(tool), `the note does not name ${tool}, so the bucket's boundary is not stated anywhere a reader can see it`);
  });
});

// ---------------------------------------------------------------------------------------------------
// Phase 4.9 finding B-C1 — the most severe finding of the four independent reviews, confirmed verbatim.
//
// `_succeed` commits the `succeeded` event inside a transaction and calls `idempotencyFinish` outside it. A
// process death in that window leaves the key `in_progress`, and the begin path read only the `idempotency`
// table, so after `staleMs` a second attempt was granted and THE EFFECT RAN AGAIN. In this build every gated
// mode is still "simulated", so the worst case today is a duplicated simulated ledger row and an inflated
// projection revenue figure — a §10 business-outcome-integrity defect rather than a financial one. It is
// Critical in design because `mcp/actions.js:41-62` is the only place modes are decided, and flipping one row
// to "live" converts it back with no other code change.
//
// The crash is simulated by writing the `idempotency` table back to the state a death would have left it in —
// `events` is append-only and untouched, which is the point: the event log is the evidence the fix reads.
describe("an abandoned attempt is reconciled against the event log, not re-executed (B-C1)", () => {
  let t, store;
  before(() => { t = tmpDb(); store = openStore(t.db); });
  after(() => { store.close(); t.cleanup(); });

  let runs = 0;
  const req = (key, to = "a@b.c") => ({ key, action: "send_email", request: { to }, mode: "simulated",
    execute: () => { runs++; return { result: { sent: true, run: runs }, ledger: { type: "spend", amount: 1 } }; } });
  // What a process death between the two writes leaves behind: the succeeded event is committed, the
  // bookkeeping row never got its update, and `updated_at` is old enough to be stale.
  const crash = (key, agoMs = 10 * 60_000) => store.db.prepare(
    "UPDATE idempotency SET status='in_progress', result=NULL, event_id=NULL, updated_at=? WHERE key=?")
    .run(new Date(Date.now() - agoMs).toISOString(), key);

  test("the effect does not run a second time, and the first result is served", () => {
    const before = runs;
    const first = store.runAction(req("bc1-1"));
    assert.equal(runs, before + 1, "precondition: the first call executes");
    crash("bc1-1");
    const second = store.runAction(req("bc1-1"));
    assert.equal(runs, before + 1, "THE DEFECT: the effect ran a second time after an abandoned attempt");
    assert.equal(second.replayed, true);
    assert.equal(second.recovered_from_events, true, "a recovered replay must say it was recovered");
    assert.deepEqual(second.result, first.result, "the served result is not the one that was recorded");
    assert.equal(second.event_id, first.event_id, "the replay points at a different event than the one that happened");
  });

  test("exactly one succeeded row and one ledger row exist for the key, so no simulated figure is inflated", () => {
    const succeeded = store.events({ kind: "action" })
      .filter((e) => e.idempotency_key === "bc1-1" && e.lifecycle === "succeeded");
    assert.equal(succeeded.length, 1, "a second succeeded row means the effect was recorded twice");
    const ledger = store.events({ kind: "ledger" }).filter((e) => e.correlation_id === "idem:bc1-1");
    assert.equal(ledger.length, 1, "a second ledger row is the §10 defect this finding is really about");
  });

  test("the bookkeeping row is repaired, so the next call takes the ordinary replay path", () => {
    const row = store.idempotencyGet("bc1-1");
    assert.equal(row.status, "succeeded", "the row was left in_progress, so the next stale window reopens the race");
    assert.ok(row.event_id, "the repaired row does not point at the event it is a record of");
    const third = store.runAction(req("bc1-1"));
    assert.equal(third.replayed, true);
    assert.equal(third.recovered_from_events, undefined, "an ordinary replay must not claim to be a recovery");
  });

  test("the recovery is on the record, with what was abandoned and for how long", () => {
    const note = store.events({ kind: "system" })
      .find((e) => e.payload.message === RECOVERED_NOTE && e.payload.idempotency_key === "bc1-1");
    assert.ok(note, "a crash was recovered from and nothing in the log says so");
    assert.equal(note.payload.replay, true, "the structural marker gate accounting reads is missing");
    assert.ok(isReplayNote(note), "a recovered replay must still classify as a replay, or an approved gate reads as abandoned");
    assert.notEqual(note.payload.message, REPLAY_NOTE, "a recovered replay and an ordinary one must not read identically");
    assert.equal(note.payload.recovered_from_events, true);
    assert.equal(note.payload.succeeded_events_under_key, 1);
    assert.ok(note.payload.abandoned_for_ms >= 9 * 60_000, `abandoned_for_ms was ${note.payload.abandoned_for_ms}`);
    assert.match(String(note.payload.abandoned_at), /^\d{4}-/, "the note does not say when the attempt was abandoned");
  });

  test("a FAILED attempt that was abandoned still gets its retry, because the effect did not happen", () => {
    let attempts = 0;
    const flaky = { key: "bc1-fail", action: "send_email", request: { to: "f@b.c" }, mode: "simulated",
      execute: () => { attempts++; if (attempts === 1) throw new Error("provider refused"); return { result: { sent: true } }; } };
    assert.throws(() => store.runAction(flaky), /provider refused/);
    crash("bc1-fail");
    const out = store.runAction(flaky);
    assert.equal(attempts, 2, "a crash after a FAILED row must not be mistaken for a completed effect");
    assert.deepEqual(out.result, { sent: true });
    assert.equal(out.replayed, false);
  });

  test("a key abandoned before anything succeeded is claimed as a fresh attempt, unchanged", () => {
    const begun = store.idempotencyBegin("bc1-virgin", "send_email", { to: "v@b.c" },
      { now: new Date(Date.now() - 10 * 60_000).toISOString() });
    assert.deepEqual(begun, { claimed: true, attempt: 1 });
    const again = store.idempotencyBegin("bc1-virgin", "send_email", { to: "v@b.c" });
    assert.equal(again.claimed, true, "no succeeded event exists under this key, so the retry is correct");
    assert.equal(again.recovered, true, "the recovery of an abandoned row is still reported as such");
    assert.equal(again.attempt, 2);
  });

  test("a key still inside its stale window is refused, so the fix did not loosen the in-progress guard", () => {
    store.idempotencyBegin("bc1-hot", "send_email", { to: "h@b.c" });
    assert.throws(() => store.idempotencyBegin("bc1-hot", "send_email", { to: "h@b.c" }), /already in progress/);
  });

  test("a double execution that happened before this fix is served from the earliest row and its divergence is published", () => {
    const first = store.runAction(req("bc1-dup", "dup@b.c"));
    // A second succeeded row under one key is exactly what the unfixed code produced. It is written here
    // directly because the fix makes it unreachable through runAction — which is the point of the fix.
    const second = store.append({ kind: "action", action: "send_email", mode: "simulated", lifecycle: "succeeded",
      idempotency_key: "bc1-dup", correlation_id: "idem:bc1-dup", payload: { result: { sent: true, run: 999 } } });
    crash("bc1-dup");
    const out = store.runAction(req("bc1-dup", "dup@b.c"));
    assert.equal(out.event_id, first.event_id, "the later of two divergent records was served");
    assert.notEqual(out.event_id, second.id);
    const note = store.events({ kind: "system" })
      .find((e) => e.payload.message === RECOVERED_NOTE && e.payload.idempotency_key === "bc1-dup");
    assert.equal(note.payload.succeeded_events_under_key, 2,
      "a previous double execution must be visible, not collapsed into a single clean-looking record");
  });

  test("the recovery lookup is answered by its own index rather than by scanning the event table", () => {
    const plan = store.db.prepare(`EXPLAIN QUERY PLAN SELECT id, seq, sprint_id, payload FROM events
      WHERE idempotency_key = ? AND kind = 'action' AND lifecycle = 'succeeded' ORDER BY seq`).all("bc1-1");
    const detail = plan.map((r) => r.detail).join(" | ");
    assert.match(detail, /events_idem/, `the begin path would scan every event: ${detail}`);
    assert.doesNotMatch(detail, /SCAN events/, `the begin path scans the event table: ${detail}`);
  });

  test("the chain still verifies, because recovery writes a note and repairs a table — it rewrites no history", () => {
    const v = store.verifyChain();
    assert.equal(v.ok, true, v.reason ?? "");
  });
});

// ── Phase 4.9 finding B-H5 — a capped read of the whole log truncates the NEWEST rows ──────────────────────
//
// `events()` orders ascending and applies a `LIMIT`, so a cap drops the end of the history, not the beginning.
// Every whole-history reader used `limit: 1_000_000` as a stand-in for "all of it": past a million matching rows
// the lists would quietly stop seeing new history while the correlation-scoped point loads kept resolving from
// their own queries, and `exportJsonl` would write a backup that looked complete. Reduced from High to Medium
// (the trigger is 10^6 lifecycle rows against a present store of 2,392) and fixed anyway, because it is cheap.
//
// Reviewer B prescribed a `newest: true` flag for those reads. These tests cover what was built instead — a
// cursor pager — because no call site in this repository wants newest-first: they fold the whole history into
// entities (where dropping the OLDEST rows loses the creation row and yields half-built entities), look for the
// earliest matching row, or walk an ascending cursor. That disagreement is recorded in the Phase 4.9 report.
describe("the whole log is read by paging, not by a cap large enough to look safe (B-H5)", () => {
  let t, store;
  before(() => {
    t = tmpDb(); store = openStore(t.db);
    for (let i = 1; i <= 9; i++) {
      store.append({ kind: "lifecycle", sprint_id: i % 2 ? "s-odd" : "s-even", correlation_id: `c-${i % 3}`,
        claimed_agent: "atlas", payload: { event: "note", n: i } });
    }
    store.append({ kind: "feed", claimed_agent: "atlas", payload: { text: "a different kind" } });
  });
  after(() => { store.close(); t.cleanup(); });

  const seqs = (rows) => rows.map((r) => r.seq);

  test("THE DEFECT: an ascending capped read keeps the oldest rows and silently drops the newest", () => {
    // Pinned deliberately rather than changed. `events()` is the right shape for a cursor feed, where the cap is
    // the page size and the next call collects what this one left; it is the wrong shape for a reader that must
    // see everything, and that distinction is now documented in code, in this test, and in the report.
    assert.deepEqual(seqs(store.events({ limit: 3 })), [1, 2, 3]);
    assert.equal(store.count(), 10);
    assert.equal(store.events({ limit: 3 }).some((r) => r.seq === 10), false, "the newest row is the one lost");
  });

  test("the pager returns every row exactly once, in order, across many pages", () => {
    const all = store.allEvents({ pageSize: 2 });
    assert.deepEqual(seqs(all), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(new Set(seqs(all)).size, all.length, "no row may be served twice");
    assert.deepEqual(all, store.allEvents(), "the default page size must not change the answer");
    assert.deepEqual(seqs([...store.eachEvent({ pageSize: 2 })]), seqs(all), "eachEvent and allEvents agree");
  });

  test("a page that exactly fills the window terminates, rather than looping or repeating its last row", () => {
    // 10 rows at pageSize 5 is the boundary case: two full pages, then a query that returns nothing. A pager
    // that stopped on a short page only would be correct here by accident and wrong on the empty follow-up.
    const pages = [...store.eventPages({ pageSize: 5 })].map(seqs);
    assert.deepEqual(pages, [[1, 2, 3, 4, 5], [6, 7, 8, 9, 10]]);
    assert.deepEqual([...store.eventPages({ pageSize: 10 })].map(seqs), [[1, 2, 3, 4, 5, 6, 7, 8, 9, 10]]);
    assert.deepEqual([...store.eventPages({ pageSize: 1 })].map(seqs).flat(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });

  test("the filters and the cursor survive paging, so a paged read answers the same question as a capped one", () => {
    assert.deepEqual(seqs(store.allEvents({ kind: "lifecycle", pageSize: 2 })), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    assert.deepEqual(seqs(store.allEvents({ sprintId: "s-even", pageSize: 2 })), [2, 4, 6, 8]);
    assert.deepEqual(seqs(store.allEvents({ correlationId: "c-1", pageSize: 1 })), [1, 4, 7]);
    assert.deepEqual(seqs(store.allEvents({ sinceSeq: 7, pageSize: 2 })), [8, 9, 10]);
    assert.deepEqual(store.allEvents({ kind: "lifecycle", sprintId: "s-odd", pageSize: 2 }),
      store.events({ kind: "lifecycle", sprintId: "s-odd", limit: 1_000_000 }),
      "below the cap the two must be indistinguishable, which is why nothing else had to change");
  });

  test("an empty result pages to nothing instead of one empty page", () => {
    assert.deepEqual(store.allEvents({ sprintId: "s-nonexistent" }), []);
    assert.deepEqual([...store.eventPages({ sprintId: "s-nonexistent" })], []);
    assert.deepEqual(store.allEvents({ sinceSeq: 10 }), [], "a cursor at the head yields nothing, not a loop");
  });

  test("a page size that is not a positive integer is refused rather than silently looping forever", () => {
    for (const bad of [0, -1, 1.5, "5", null]) {
      assert.throws(() => [...store.eventPages({ pageSize: bad })],
        (e) => e instanceof ValidationError && /pageSize/.test(e.message), `pageSize ${JSON.stringify(bad)}`);
    }
  });

  test("exportJsonl writes every row across page boundaries, which is the backup B-H5 named as the worst case", () => {
    const out = path.join(path.dirname(t.db), "export-paged.jsonl");
    const n = store.exportJsonl(out, { pageSize: 3 });
    const text = fs.readFileSync(out, "utf8");
    assert.equal(n, 10);
    assert.equal(text.endsWith("\n"), true);
    assert.equal(/\n\n/.test(text), false, "a page boundary must not write a blank line into the backup");
    const lines = text.trimEnd().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 10, "a backup that silently stops including new history still looks complete");
    assert.deepEqual(seqs(lines), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual(lines, store.allEvents(), "the export is the log, not a summary of it");
  });

  test("an empty store exports an empty file and reports zero", () => {
    const t2 = tmpDb(); const s2 = openStore(t2.db);
    try {
      const out = path.join(path.dirname(t2.db), "empty.jsonl");
      assert.equal(s2.exportJsonl(out), 0);
      assert.equal(fs.readFileSync(out, "utf8"), "");
    } finally { s2.close(); t2.cleanup(); }
  });

  test("actionOutcomes takes `limit: null` as every row, which is what snapshot() now passes", () => {
    // The regression this pins is not hypothetical: passing the old 1,000,000 default down as null reached
    // SQLite as a bound parameter for `LIMIT ?` and the dashboard answered 500 datatype mismatch.
    store.runAction({ key: "bh5-a", action: "send_email", mode: "simulated", claimedAgent: "atlas",
      request: { to: "x@y.z" }, execute: () => ({ result: { sent: true } }) });
    const all = store.actionOutcomes();
    assert.ok(all.length >= 2, "an act() writes an attempted and a succeeded row");
    assert.deepEqual(store.actionOutcomes({ limit: null }), all);
    assert.equal(store.actionOutcomes({ limit: 1 }).length, 1, "an explicit cap still caps");
    assert.deepEqual(store.actionOutcomes({ limit: 1 })[0], all[0], "and it is still the oldest row that survives");
  });
});

describe("verifyChain and concurrent writers", () => {
  test("an event appended by another process between reading the rows and the anchor is not reported as tampering", () => {
    const t = tmpDb(), store = openStore(t.db), other = openStore(t.db);
    try {
      store.append({ kind: "feed", payload: { text: "one" } });
      store.append({ kind: "feed", payload: { text: "two" } });
      // Simulate the race: the second writer appends (and moves the anchor) right after the rows were read.
      const read = store.readAnchor.bind(store);
      let raced = false;
      store.readAnchor = () => { if (!raced) { raced = true; other.append({ kind: "feed", payload: { text: "three" } }); } return read(); };
      const v = store.verifyChain();
      assert.equal(raced, true);
      assert.equal(v.ok, true, JSON.stringify(v));
      assert.equal(v.count, 3);
    } finally { other.close(); store.close(); t.cleanup(); }
  });
});
