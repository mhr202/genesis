import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { openStore } from "../mcp/store.js";
import { tmpDb } from "./helpers/tmp.js";

const BASELINE = path.resolve("runs/2026-11-01-baseline/.genesis/events.jsonl");
const MANIFEST = JSON.parse(fs.readFileSync(path.resolve("runs/2026-11-01-baseline/manifest.json"), "utf8"));

describe("legacy import of the baseline sprint", () => {
  let t, store;
  before(() => { t = tmpDb(); store = openStore(t.db); });
  after(() => { store.close(); t.cleanup(); });

  test("baseline file still matches its manifest hash", () => {
    const h = crypto.createHash("sha256").update(fs.readFileSync(BASELINE)).digest("hex");
    assert.equal(h, MANIFEST.files.find((f) => f.path === ".genesis/events.jsonl").sha256);
    assert.equal(h, "02f022f085e6a173d1f126d728274f94edef9b7fb5f6088fd7a34c2f38668e9f", "REVIEW-T4 pinned baseline hash");
  });

  test("imports 44 raw lines, derives 44 events, and re-import adds nothing", () => {
    const r = store.importLegacy(BASELINE, { sprintId: "baseline-2026-11-01" });
    assert.deepEqual(r, { imported: 44, skipped: 0, derived: 44, undecodable: 0, drifted: 0 });
    assert.equal(store.legacyCount(), 44); assert.equal(store.count(), 44);
    assert.deepEqual(store.importLegacy(BASELINE, { sprintId: "baseline-2026-11-01" }), { imported: 0, skipped: 44, derived: 0, undecodable: 0, drifted: 0 });
    assert.equal(store.count(), 44);
  });

  test("REGRESSION fabricated-349: the sprint's revenue is simulated/unverified and verified-live revenue is zero", () => {
    const p = store.projection();
    assert.equal(p.revenue.simulated.unverified, 349);
    for (const m of ["simulated", "test", "live"]) assert.equal(p.revenue[m].verified, 0);
    assert.equal(p.revenue.live.unverified, 0);
    assert.equal(p.customers.live, 0);
  });

  test("REGRESSION wrong-counters: 19 succeeded actions and 22 feed posts are counted from events", () => {
    const p = store.projection();
    assert.equal(p.actions.succeeded, 19); assert.equal(p.feed, 22);
  });

  test("REGRESSION missing-gate-events: the baseline recorded no gate decisions, and the projection says so", () => {
    const p = store.projection();
    assert.equal(p.gates.gated + p.gates.auto + p.gates.prohibited, 0);
  });

  test("derived events carry legacy attribution, evidence pointing at the source line, and explicit modes", () => {
    const acts = store.events({ kind: "action" });
    assert.ok(acts.every((e) => e.attribution === "legacy" && e.evidence[0].type === "legacy" && /events\.jsonl#\d+/.test(e.evidence[0].ref)));
    const byTool = Object.fromEntries(acts.map((e) => [e.action, e.mode]));
    assert.equal(byTool.check_domain, "live"); assert.equal(byTool.deploy_site, "test"); assert.equal(byTool.send_email, "simulated"); assert.equal(byTool.charge_customer, "simulated");
    assert.equal(store.verifyChain().ok, true);
  });
});

describe("legacy import of hook-produced lines (pre-check test D)", () => {
  let t, store;
  const lines = [
    '{"t":"2026-11-01T05:14:07.282Z","kind":"hook","event":"SubagentStart","agent_type":"growth","agent_id":"acd68bd8f7db8aa54"}',
    '{"t":"2026-11-01T05:14:09.167Z","kind":"gate","tool":"post_feed","level":"auto","agent":"growth","summary":"text=gate-verification-D"}',
    '{"t":"2026-11-01T05:14:09.179Z","kind":"feed","agent":"growth","text":"gate-verification-D"}',
    '{"t":"2026-11-01T05:14:09.205Z","kind":"hook","event":"PostToolUse","tool":"post_feed","agent":"growth","agent_type":"growth","agent_id":"acd68bd8f7db8aa54"}',
    '{"t":"2026-11-01T05:14:09.875Z","kind":"gate","tool":"send_email","level":"gated","agent":"growth","summary":"to=gate-verification-D@example.com, subject=D, body=D"}',
    '{"t":"2026-11-01T05:14:12.127Z","kind":"hook","event":"SubagentStop","agent_type":"growth","agent_id":"acd68bd8f7db8aa54"}',
  ];
  before(() => { t = tmpDb(); store = openStore(t.db); fs.writeFileSync(path.join(t.dir, "events.jsonl"), lines.join("\n") + "\n"); });
  after(() => { store.close(); t.cleanup(); });

  test("gate levels, decisions, and hook attribution are preserved", () => {
    store.importLegacy(path.join(t.dir, "events.jsonl"), { sprintId: "precheck" });
    const p = store.projection();
    assert.equal(p.gates.auto, 1); assert.equal(p.gates.gated, 1); assert.equal(p.gates.pending, 1);
    const life = store.events({ kind: "lifecycle" });
    assert.equal(life.length, 3); assert.ok(life.every((e) => e.agent_type === "growth" && e.attribution === "hook"));
  });
});
