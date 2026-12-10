#!/usr/bin/env node
// npm run setup: get a fresh checkout ready. Safe to run again; it never overwrites your data or settings.
//   1. checks Node and Claude Code
//   2. creates .env from .env.example (if missing)
//   3. creates the local store (.genesis/genesis.db) and the company/ folders
//   4. says what to do next
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ok = (m) => console.log(`  ✓ ${m}`), warn = (m) => console.log(`  ! ${m}`), fail = (m) => { console.error(`  ✗ ${m}`); process.exitCode = 1; };
console.log("\nGenesis setup\n");

// 1. Node 22.5+ (the store uses node:sqlite) and Claude Code
const [maj, min] = process.versions.node.split(".").map(Number);
if (maj > 22 || (maj === 22 && min >= 5)) ok(`Node ${process.versions.node}`);
else { fail(`Node ${process.versions.node} is too old: Genesis needs Node 22.5 or newer (it uses node:sqlite).`); process.exit(1); }
let claude = null;
try { claude = execFileSync("claude", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15000 }).trim(); } catch { /* not on PATH */ }
if (claude) ok(`Claude Code ${claude}`);
else warn("The `claude` command is not on your PATH. That is fine if you use the Claude desktop app: open this folder in its Code tab. Otherwise install Claude Code: https://docs.claude.com/en/docs/claude-code");

// 2. .env
const env = path.join(ROOT, ".env");
if (fs.existsSync(env)) ok(".env already exists (left as it is)");
else { fs.copyFileSync(path.join(ROOT, ".env.example"), env); fs.chmodSync(env, 0o600); ok("created .env from .env.example. Add your sender name and email there; never paste keys into a chat."); }

// 3. store and folders
const { openStore } = await import("../mcp/store.js");
const dbFile = path.join(process.env.GENESIS_STATE_DIR || path.join(ROOT, ".genesis"), "genesis.db");
const fresh = !fs.existsSync(dbFile);
const store = openStore(dbFile);
if (fresh) store.append({ kind: "system", payload: { message: "store created by npm run setup" } });
const chain = store.verifyChain();
store.close();
ok(`${fresh ? "created" : "found"} the store at ${path.relative(ROOT, dbFile)} (${chain.count} events, chain ${chain.ok ? "intact" : "BROKEN"})`);
const company = process.env.GENESIS_COMPANY_DIR || path.join(ROOT, "company");
for (const d of ["ventures", "desk", "outreach"]) fs.mkdirSync(path.join(company, d), { recursive: true });
const watch = path.join(company, "desk", "watchlist.md");
if (!fs.existsSync(watch)) fs.writeFileSync(watch, "# Watchlist\n\nOne line per thing to watch: a URL, or a topic to search. The Morning Desk proposes an alert when something changes.\n\n");
ok("company/ folders ready (your ventures, the Desk and outreach records live here and are never committed)");

// 4. next steps
console.log(`
Next:
  1. npm run board            starts the board and opens your Morning Desk in the browser
  2. Open this folder in Claude Code, then:
       /desk                  fill the Morning Desk from your inbox (needs the Gmail connector in Claude)
       /genesis <idea>        build and test a business from one sentence
  3. Read docs/SAFETY.md      what always needs your approval, and how to stop everything
`);
