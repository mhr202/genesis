// Minimal JSON-RPC-over-stdio client for testing the MCP server in isolation.
import { spawn } from "node:child_process";
import path from "node:path";
import { openStore } from "../../mcp/store.js";
import { correlationId, argsFingerprint } from "../../mcp/common.js";

// TEST-ONLY stand-in for .claude/hooks/gate.js. In production the Claude Code runtime runs the hook
// before every mcp__genesis-actions__* call and the hook writes a gate record attributed to the
// hook payload's agent_type. The server refuses role-restricted writes that lack such a record, so a
// stdio test that wants to exercise a write must first record the authorization the runtime would
// have produced. Nothing in the server or hooks reads this; it is plain data in the same store.
export function simulateHookGate(stateDir, name, args, agentType, { decision = "allow", ts, agentId } = {}) {
  const store = openStore(path.join(stateDir, "genesis.db"));
  try {
    // gate.js attributes a main-session call (no agent_type in the hook payload) as attribution "system" with no agent_type.
    const main = agentType === "atlas";
    return store.append({ kind: "gate", action: name, agent_type: main ? null : agentType, agent_id: main ? null : agentId ?? `test-${agentType}`, attribution: main ? "system" : "hook",
      claimed_agent: args.agent ?? null, idempotency_key: args.idempotency_key ?? null, correlation_id: correlationId(name, args),
      sprint_id: store.getMeta("current_sprint"), ...(ts ? { ts } : {}),
      payload: { level: "auto", decision, summary: "", args_hash: argsFingerprint(args), session_id: "S-test", simulated_hook: true } }).id;
  } finally { store.close(); }
}

export function startServer({ stateDir, companyDir, env = {} }) {
  const child = spawn("node", ["--no-warnings", path.resolve("mcp/actions.js")], {
    // CLAUDE_CODE_SESSION_ID is blanked so a test server never binds to the real chat running the tests (tenancy).
    env: { ...process.env, CLAUDE_CODE_SESSION_ID: "", GENESIS_STATE_DIR: stateDir, GENESIS_COMPANY_DIR: companyDir, STRIPE_SECRET_KEY: "", GENESIS_SOURCE_FETCH: "off", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let buf = ""; let nextId = 1; const pending = new Map(); let stderr = "";
  child.stderr.on("data", (d) => { stderr += d; });
  child.stdout.on("data", (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      if (msg.id !== undefined && pending.has(msg.id)) { pending.get(msg.id)(msg); pending.delete(msg.id); }
    }
  });
  const send = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, resolve);
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    setTimeout(() => { if (pending.has(id)) { pending.delete(id); reject(new Error(`timeout waiting for ${method} (stderr: ${stderr.slice(-300)})`)); } }, 15000);
  });
  const ready = (async () => {
    await send("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  })();
  // call() returns { ok, data, text, isError, error } with the JSON-decoded text when possible.
  // For role-restricted record_* tools, `as` names the runtime agent_type the simulated hook attributes
  // the call to (default: the args.agent claim). Pass { as: null } to reach the server with no gate record.
  const ATLAS_ONLY = new Set(["select_specialist", "review_recruitment", "activate_specialist", "cancel_specialist", "retire_specialist", "list_instances", "get_instance", "list_unresolved_messages", "transport_inspect", "transport_claim", "transport_report", "open_task", "close_task", "resolve_escalation"]);
  const MESSAGING = new Set(["send_message", "read_message", "acknowledge_message", "list_inbox", "list_thread", "lookup_agent"]);
  // Phase 4.5 collaboration tools are agent-attributed like messaging: the caller is the runtime identity the
  // hook payload names, so the simulated gate is attributed to args.agent (defaulting to atlas for the Atlas-only ones above).
  const COLLAB = new Set(["request_contribution", "record_revision", "review_revision", "report_task_outcome", "escalate", "collaboration_inspect"]);
  const call = async (name, args = {}, { as = name.startsWith("record_") ? args.agent ?? null : ATLAS_ONLY.has(name) ? "atlas" : name === "request_specialist" || MESSAGING.has(name) || COLLAB.has(name) ? args.agent ?? "atlas" : null, agentId } = {}) => {
    await ready;
    if (as) simulateHookGate(stateDir, name, args, as, { agentId });
    const msg = await send("tools/call", { name, arguments: args });
    if (msg.error) return { ok: false, error: msg.error, text: msg.error.message, isError: true };
    const text = msg.result?.content?.[0]?.text ?? "";
    let data = null; try { data = JSON.parse(text); } catch { /* plain text */ }
    return { ok: !msg.result?.isError, isError: !!msg.result?.isError, text, data };
  };
  const list = async () => { await ready; return (await send("tools/list", {})).result.tools.map((t) => t.name); };
  const stop = () => new Promise((r) => { child.on("exit", r); child.kill(); });
  return { call, list, stop, stderr: () => stderr };
}
