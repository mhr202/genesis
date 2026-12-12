#!/usr/bin/env -S node --no-warnings
// Draw the verdict card for a venture from the log, outside a chat. Read-only on the log; writes the SVG (and a PNG
// when rsvg-convert is installed) into the venture's folder. Nothing is uploaded. See ADR-016.
//
//   node scripts/verdict-card.js [--project DIR] [--venture SPRINT_ID]     (default: the latest venture with a decision)
import path from "node:path";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import { openStore } from "../mcp/store.js";
import { cardDataForVenture, renderVerdictCard, W, H } from "../mcp/verdict-card.js";
import { today } from "../mcp/grounding.js";

const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : null; };
const project = path.resolve(arg("--project") ?? process.cwd());
const db = path.join(project, ".genesis", "genesis.db");
if (!fs.existsSync(db)) { console.error(`No Genesis log at ${db}`); process.exit(1); }
const store = openStore(db);
let id = arg("--venture");
if (!id) {
  const decided = store.events({ limit: 100_000 }).filter((e) => e.kind === "action" && e.action === "record_decision" && e.lifecycle === "succeeded");
  id = decided.at(-1)?.sprint_id;
}
if (!id || !store.sprintIds().includes(id)) { console.error(id ? `No venture ${id}` : "No venture with a decision yet; pass --venture"); process.exit(1); }
const svg = renderVerdictCard(cardDataForVenture(store, id, today()));
store.close();
const dir = path.join(project, "company", "ventures", id); fs.mkdirSync(dir, { recursive: true });
const svgFile = path.join(dir, "verdict-card.svg"), pngFile = path.join(dir, "verdict-card.png");
fs.writeFileSync(svgFile, svg);
console.log(svgFile);
for (const bin of ["rsvg-convert", "/opt/homebrew/bin/rsvg-convert", "/usr/local/bin/rsvg-convert"]) {
  try { execFileSync(bin, ["-w", String(W), "-h", String(H), "-o", pngFile, svgFile], { stdio: "ignore", timeout: 15_000 }); console.log(pngFile); process.exit(0); }
  catch (e) { if (e.code !== "ENOENT") break; }
}
console.log("No PNG: install librsvg (macOS: brew install librsvg) and run this again, or screenshot the SVG in a browser.");
