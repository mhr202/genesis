import { createRequire as __genesisRequire } from "node:module"; const require = __genesisRequire(import.meta.url);

// mcp/paths.js
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
var CODE_ROOT = process.env.GENESIS_CODE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
var PLUGIN = fs.existsSync(path.join(CODE_ROOT, ".claude-plugin", "plugin.json"));
var PROJECT_DIR = process.env.GENESIS_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || (PLUGIN ? process.cwd() : CODE_ROOT);
var STATE = process.env.GENESIS_STATE_DIR || path.join(PROJECT_DIR, ".genesis");
var COMPANY = process.env.GENESIS_COMPANY_DIR || path.join(PROJECT_DIR, "company");
var STORE_FILE = path.join(STATE, "genesis.db");
var GATES_FILE = process.env.GENESIS_GATES_FILE || path.join(CODE_ROOT, "gates.json");
var ENV_FILE = path.join(PROJECT_DIR, ".env");
var AGENTS_DIR = PLUGIN ? path.join(CODE_ROOT, "agents") : path.join(CODE_ROOT, ".claude", "agents");
var METHODS_DIR = PLUGIN ? path.join(CODE_ROOT, "methods") : path.join(CODE_ROOT, "docs", "methods");
var ACTIVATED_DIR = path.join(PROJECT_DIR, ".claude", "agents", "genesis-active");
var inUse = () => fs.existsSync(STORE_FILE);

// mcp/grounding.js
var today = (now = /* @__PURE__ */ new Date()) => {
  const off = now.getTimezoneOffset() * 6e4;
  return new Date(now.getTime() - off).toISOString().slice(0, 10);
};

// .claude/hooks/context.js
if (inUse()) process.stdout.write(`[Genesis grounding] Today is ${today()} (local calendar date from the system clock, authoritative). Treat dates, laws, prices and market figures from memory as unverified until checked against a retrieved source; call the genesis-actions ping tool for the server's date.`);
