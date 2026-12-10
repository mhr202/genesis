#!/usr/bin/env node
// Import pre-schema JSONL logs into the store. Never modifies the sources.
//  - the archived baseline sprint (hash-checked against its manifest) → sprint "baseline-2026-11-01"
//  - lines appended to the live .genesis/events.jsonl after the baseline (pre-check tests) → sprint "phase2-prechecks"
//  - the baseline ledger.jsonl → raw legacy rows only (its facts are already in events.jsonl)
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { openStore } from "../mcp/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const STATE = process.env.GENESIS_STATE_DIR || path.join(ROOT, ".genesis");
const BASE = path.join(ROOT, "runs", "2026-11-01-baseline");
const sha = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

const manifest = JSON.parse(fs.readFileSync(path.join(BASE, "manifest.json"), "utf8"));
const baseEvents = path.join(BASE, ".genesis", "events.jsonl");
const baseLedger = path.join(BASE, ".genesis", "ledger.jsonl");
for (const [p, rel] of [[baseEvents, ".genesis/events.jsonl"], [baseLedger, ".genesis/ledger.jsonl"]]) {
  const expected = manifest.files.find((f) => f.path === rel)?.sha256;
  if (sha(p) !== expected) { console.error(`hash mismatch for ${rel}: baseline archive has been altered`); process.exit(2); }
}
const store = openStore(path.join(STATE, "genesis.db"));
const r1 = store.importLegacy(baseEvents, { sprintId: "baseline-2026-11-01" });
const r2 = store.importLegacy(baseLedger, { sprintId: "baseline-2026-11-01", deriveEvent: () => null });
console.log(`baseline events.jsonl: ${JSON.stringify(r1)}; ledger.jsonl (raw only): ${JSON.stringify(r2)}`);

// --live <path> lets the post-baseline lines be imported from an archive after a reset
const liveArg = process.argv.indexOf("--live");
const live = liveArg >= 0 ? path.resolve(process.argv[liveArg + 1]) : path.join(STATE, "events.jsonl");
if (fs.existsSync(live)) {
  const baseLines = fs.readFileSync(baseEvents, "utf8").split("\n").filter(Boolean);
  const liveLines = fs.readFileSync(live, "utf8").split("\n").filter(Boolean);
  const prefixMatches = baseLines.every((l, i) => liveLines[i] === l);
  if (!prefixMatches) console.warn("live events.jsonl does not start with the baseline; importing it whole as sprint 'legacy-live'");
  const r3 = store.importLegacy(live, { sprintId: prefixMatches ? "phase2-prechecks" : "legacy-live", fromLine: prefixMatches ? baseLines.length + 1 : 1 });
  console.log(`live events.jsonl${prefixMatches ? ` from line ${baseLines.length + 1}` : ""}: ${JSON.stringify(r3)}`);
}
// Gates asked in legacy sessions (before gate resolution existed) that never led to an action are
// resolved explicitly as denied, so they cannot linger as "pending approvals" on the dashboard.
{
  const before = store.projection();
  let n = 0;
  for (const g of before.pending_gates) {
    const ev = store.get(g.event_id);
    if (ev.attribution !== "legacy") continue;
    store.append({ kind: "gate", action: ev.action, sprint_id: ev.sprint_id, attribution: "system", correlation_id: ev.correlation_id, causation_id: ev.id,
      payload: { level: "gated", decision: "ask", resolves: ev.id, resolution: "denied", reason: "legacy session ended without execution (resolved by migration)" } });
    n++;
  }
  if (n) console.log(`resolved ${n} legacy pending gate(s) as denied`);
}
const p = store.projection();
console.log(`events: ${p.events}; legacy rows: ${store.legacyCount()}; chain: ${p.chain.ok ? "ok" : "BROKEN"}`);
console.log(`revenue simulated/unverified: $${p.revenue.simulated.unverified}; live/verified: $${p.revenue.live.verified}; actions succeeded: ${p.actions.succeeded}; gates gated: ${p.gates.gated}`);
store.close();
