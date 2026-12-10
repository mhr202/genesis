#!/usr/bin/env node
// Start a new run WITHOUT destroying evidence: archive .genesis/ and company/ (hash-verified), then remove the
// working copies and create a fresh, empty store.
//
//   npm run reset [-- <archive name>] [--drop-outreach]
//
// company/outreach/ is kept by default: it is the ledger of REAL emails already sent from the founder's mailbox,
// and the reply watcher and the follow-up rules read it. Archiving it would make a sent email look unsent.
// Pass --drop-outreach to archive and remove it with everything else.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { archiveRun } from "./archive.js";
import { openStore } from "../mcp/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const dropOutreach = args.includes("--drop-outreach");
const name = args.find((a) => !a.startsWith("--")) || new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

// A chat's MCP server keeps the store open. Resetting under it leaves that chat writing to a deleted file.
let running = [];
try { running = execSync("pgrep -fl 'mcp/actions.js'", { encoding: "utf8" }).trim().split("\n").filter(Boolean); } catch { /* none */ }
if (running.length) console.warn(`warning: ${running.length} Genesis MCP server(s) are running (open chats). Restart those chats after the reset so they open the new store.`);

const company = path.join(ROOT, "company"), outreach = path.join(company, "outreach");
const hasState = fs.existsSync(path.join(ROOT, ".genesis")) || fs.existsSync(company);
let keptOutreach = null;
if (hasState) {
  const { dest, manifest } = archiveRun({ name, note: "archived by scripts/reset.js" });
  console.log(`archived ${manifest.file_count} files to ${path.relative(ROOT, dest)}`);
  if (!dropOutreach && fs.existsSync(outreach)) { keptOutreach = path.join(ROOT, `.outreach-keep-${process.pid}`); fs.renameSync(outreach, keptOutreach); }
  fs.rmSync(path.join(ROOT, ".genesis"), { recursive: true, force: true });
  fs.rmSync(company, { recursive: true, force: true });
}
fs.mkdirSync(path.join(company, "ventures"), { recursive: true });
if (keptOutreach) { fs.renameSync(keptOutreach, outreach); console.log("kept company/outreach/ (real emails already sent; pass --drop-outreach to archive it too)"); }
const store = openStore(path.join(ROOT, ".genesis", "genesis.db"));
store.append({ kind: "system", payload: { message: "fresh store created by reset", archived_as: hasState ? name : null } });
store.close();
console.log("fresh store ready at .genesis/genesis.db");
console.log("next: npm run dashboard, open the /auth link it prints, then run /genesis <idea> in one chat per idea.");
