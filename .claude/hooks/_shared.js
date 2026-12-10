// Shared plumbing for Genisis hooks. Hooks must never crash the tool call: every export
// here swallows its own errors and reports them through `fallback` instead.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PROJECT_DIR, STATE, COMPANY, GATES_FILE, STORE_FILE, inUse, plainTool, plainAgent } from "../../mcp/paths.js";

export { STATE, COMPANY, GATES_FILE, inUse };
// Relative paths in a hook payload are the project's (the folder Claude Code runs in).
export const ROOT = PROJECT_DIR;
export const MCP_PREFIX = "mcp__genesis-actions__";

// The hook payload carries the chat's session_id. withStore binds the store to it so `current_sprint` is that
// chat's own venture (mcp/store.js useSession), never another chat's.
let INPUT = null;
export function readInput() {
  try { INPUT = JSON.parse(fs.readFileSync(0, "utf8")); } catch { INPUT = {}; }
  // Installed as a plugin, Claude Code reports Genesis tools and agents with the plugin's prefix
  // (mcp__plugin_genesis_genesis-actions__ping, genesis:research). Every rule and record uses the plain names.
  if (INPUT && typeof INPUT === "object") {
    if (INPUT.tool_name) INPUT.tool_name = plainTool(INPUT.tool_name);
    if (INPUT.agent_type) INPUT.agent_type = plainAgent(INPUT.agent_type);
    if (INPUT.tool_input && typeof INPUT.tool_input.subagent_type === "string") INPUT.tool_input.subagent_type = plainAgent(INPUT.tool_input.subagent_type);
  }
  return INPUT;
}

// Last-resort record when the store cannot be reached: never lose a decision.
export function fallback(record) {
  const line = JSON.stringify({ t: new Date().toISOString(), ...record }) + "\n";
  for (const p of [path.join(STATE, "hook-fallback.jsonl"), path.join(os.tmpdir(), "genisis-hook-fallback.jsonl")]) {
    try { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.appendFileSync(p, line); return p; } catch { /* try next */ }
  }
  return null;
}

export async function withStore(fn) {
  let mod, store;
  try { mod = await import("../../mcp/store.js"); store = mod.openStore(STORE_FILE); store.useSession?.(INPUT?.session_id ?? process.env.GENESIS_SESSION_ID ?? null); }
  catch (e) { return { ok: false, error: `store unavailable: ${e.message}` }; }
  try { return { ok: true, value: fn(store, mod) }; }
  catch (e) { return { ok: false, error: `store write failed: ${e.message}` }; }
  finally { try { store.close(); } catch { /* ignore */ } }
}

export function attribution(input) {
  return { agent_type: input.agent_type ?? null, agent_id: input.agent_id ?? null, attribution: input.agent_type ? "hook" : "system" };
}

export function decide(decision, reason, extra = {}) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason, ...extra } }));
}
