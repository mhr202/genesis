// Spawned by the concurrency test: every child races to run the same keyed action and holds
// the execution open for 300 ms so the in-progress window genuinely overlaps.
import fs from "node:fs";
import path from "node:path";
import { openStore } from "../../mcp/store.js";
const [dbPath, key, markerDir] = process.argv.slice(2);
const store = openStore(dbPath);
try {
  const r = store.runAction({ key, action: "charge_customer", request: { customer: "c", amount_usd: 1 }, mode: "simulated",
    execute: () => { fs.writeFileSync(path.join(markerDir, `${key}-${process.pid}.ran`), "1"); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300); return { result: { by: process.pid } }; } });
  console.log(JSON.stringify({ pid: process.pid, replayed: r.replayed, result: r.result }));
} catch (e) {
  console.log(JSON.stringify({ pid: process.pid, error: e.code || e.message }));
} finally { store.close(); }
