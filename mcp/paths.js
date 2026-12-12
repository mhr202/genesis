// Where Genesis's code lives and where the user's data lives. One answer, used by the action server and every hook.
//
// Two layouts run the same code:
//   - the repository (development): code and data share the repo root; agents are in .claude/agents/.
//   - the Claude Code plugin (what users install): the code is a bundle in the plugin folder, which Claude Code may
//     replace on every update, so the user's data lives in the project they run /genesis from.
// Bundles sit one folder below the plugin root (server/, hooks/), and this file sits one folder below the repo root
// (mcp/), so ".." from here is the code root in both layouts.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CODE_ROOT = process.env.GENESIS_CODE_ROOT || path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const PLUGIN = fs.existsSync(path.join(CODE_ROOT, ".claude-plugin", "plugin.json"));
// The project: the folder the user runs Claude Code in. Claude Code sets CLAUDE_PROJECT_DIR for hooks and for a
// plugin's MCP server, and starts the server in that folder.
export const PROJECT_DIR = process.env.GENESIS_PROJECT_DIR || process.env.CLAUDE_PROJECT_DIR || (PLUGIN ? process.cwd() : CODE_ROOT);
export const STATE = process.env.GENESIS_STATE_DIR || path.join(PROJECT_DIR, ".genesis");
export const COMPANY = process.env.GENESIS_COMPANY_DIR || path.join(PROJECT_DIR, "company");
export const STORE_FILE = path.join(STATE, "genesis.db");
// Trust levels ship with the code. They are not read from the project, so nothing an agent writes there can change them.
export const GATES_FILE = process.env.GENESIS_GATES_FILE || path.join(CODE_ROOT, "gates.json");
export const ENV_FILE = path.join(PROJECT_DIR, ".env");
// Role agents: the plugin's agents/ folder, or .claude/agents/ in the repository. Activated specialists must be
// spawnable by Claude Code in this project, so they always go in the project's own .claude/agents/genesis-active/.
export const AGENTS_DIR = PLUGIN ? path.join(CODE_ROOT, "agents") : path.join(CODE_ROOT, ".claude", "agents");
// The written methods agents follow (docs/methods in the repository, methods/ in the plugin).
export const METHODS_DIR = PLUGIN ? path.join(CODE_ROOT, "methods") : path.join(CODE_ROOT, "docs", "methods");
export const ACTIVATED_DIR = path.join(PROJECT_DIR, ".claude", "agents", "genesis-active");

// Genesis has been used in this project once the store exists. Hooks that fire on every session (subagent starts,
// prompts, session end) do nothing before that, so installing the plugin never litters other projects.
export const inUse = () => fs.existsSync(STORE_FILE);

// Claude Code names a plugin's tools mcp__plugin_<plugin>_<server>__<tool> and its agents <plugin>:<agent>. Genesis
// records and checks the plain names, so both layouts produce the same rows and the same decisions.
const PLUGIN_TOOL_PREFIX = /^mcp__plugin_genesis_genesis-actions__/;
export const plainTool = (name) => (typeof name === "string" ? name.replace(PLUGIN_TOOL_PREFIX, "mcp__genesis-actions__") : name);
export const plainAgent = (name) => (typeof name === "string" && name.startsWith("genesis:") ? name.slice("genesis:".length) : name);
