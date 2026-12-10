// PreToolUse guard (ADR-002 layer 2): business agents may not execute code and may only
// write under company/. Keyed on the hook payload's agent_type — not on anything the model says.
// Emits no opinion for other callers, so normal permission rules apply to them.
import fs from "node:fs";
import path from "node:path";
import { ROOT, COMPANY, readInput, fallback, withStore, attribution, decide } from "./_shared.js";
import { BUSINESS_AGENTS } from "../../mcp/common.js";

const input = readInput();
const agentType = input.agent_type ?? null;
if (!agentType) process.exit(0);
// Recruited specialists (Phase 4.2) are business-class too, and so is every other Genisis role — Phase 4.9
// review finding A-L2: BUSINESS_AGENTS names the six delivery roles, so the three judgment agents (critic,
// evaluator, decision) reached this hook and were waved through with no opinion at all. They have no Write and
// no Bash in their definitions, so nothing escaped; the defect was that the layer-2 guard did not cover them.
// The predicate is now "is this a Genisis agent?" rather than "is this one of six names": `classifyAgentName`
// answers "role" for any definition under .claude/agents/ and "specialist" for a staged or activated one, and
// "other" for the harness's own agent types (general-purpose, Explore, Plan …), which this hook still leaves
// alone. If the registry cannot be consulted an unknown type is treated as business-class (fail closed): the
// deny only ever narrows what a subagent may do.
let business = BUSINESS_AGENTS.includes(agentType);
if (!business) { try { const R = await import("../../mcp/recruitment.js"); business = ["specialist", "role"].includes(R.classifyAgentName(agentType)); } catch { business = true; } }
if (!business) process.exit(0);

// Resolve symlinks on the deepest existing ancestor so a link inside company/ cannot point outside it (review L4).
function realResolve(p) {
  let cur = path.resolve(p), rest = [];
  while (!fs.existsSync(cur)) { const parent = path.dirname(cur); if (parent === cur) break; rest.unshift(path.basename(cur)); cur = parent; }
  try { cur = fs.realpathSync(cur); } catch { /* keep the lexical path */ }
  return path.join(cur, ...rest);
}

const tool = input.tool_name || "";
const args = input.tool_input ?? {};
let reason = null, target = null;

if (tool === "Bash") {
  reason = `GUARD: ${agentType} agents cannot execute shell commands (ADR-002). Use the genesis-actions tools instead.`;
} else if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(tool)) {
  const p = args.file_path ?? args.notebook_path ?? "";
  target = p ? realResolve(path.resolve(input.cwd || ROOT, p)) : "";
  const allowedRoot = realResolve(COMPANY) + path.sep;
  // Phase 4.9 finding A-H3/A-M1: a site/ folder holds the published page, and publishing is founder-gated. A subagent
  // that wrote the file itself published a page without the gate ever firing — demonstrated, not theorised
  // (phase49-security-gatebypass.mjs). The rest of company/ stays writable; this is the narrowest cut that restores
  // the gate. The only way a page reaches a site/ folder is publish_site, with the digest the founder approved.
  const siteRoot = realResolve(path.join(COMPANY, "site")) + path.sep;
  // Phase 4.9 finding S-GUARD-1: the message used to name the allowed root as the literal string "company/"
  // and echo back the unresolved argument, so an agent writing to <ROOT>/company while GENESIS_COMPANY_DIR
  // pointed elsewhere was refused for a path that, as written, was under company/. It retried twice. The
  // predicate below is unchanged; only what the refusal says about itself is.
  if (!p) reason = `GUARD: ${agentType} agents may only write under ${allowedRoot} (no path was given).`;
  else if (!target.startsWith(allowedRoot)) reason = `GUARD: ${agentType} agents may only write under ${allowedRoot} (attempted ${target}, from the argument ${p}).`;
  else if (target.startsWith(siteRoot) || /[\\/]ventures[\\/][^\\/]+[\\/]site[\\/]/.test(target)) reason = `GUARD: ${siteRoot} is the directory that holds the published page (as does every venture's site/ folder), and publishing is founder-gated. ${agentType} agents may not write there directly (attempted ${target}). Write the page anywhere else under ${allowedRoot} and pass its HTML to deploy_site; Atlas publishes it with publish_site, which asks the founder.`;
}

// Tenancy: a chat bound to a venture writes only inside company/ventures/<its sprint>/. A chat with no venture may
// not write into any venture's folder. Both are checked against the store binding for this chat's session.
if (!reason && target) {
  const ventures = realResolve(path.join(COMPANY, "ventures")) + path.sep;
  const bound = await withStore((store) => store.getMeta("current_sprint"));
  const mine = bound.ok ? bound.value : null;
  // A sprint with no venture folder was started outside a chat (script, test, pre-tenancy run) and keeps the
  // single-company layout, as in mcp/actions.js.
  if (mine && fs.existsSync(path.join(COMPANY, "ventures", mine))) {
    const own = realResolve(path.join(COMPANY, "ventures", mine)) + path.sep;
    if (!target.startsWith(own)) reason = `GUARD: this chat's venture is ${mine}; ${agentType} agents may only write under ${own} (attempted ${target}). Put the file in the venture folder.`;
  } else if (target.startsWith(ventures)) reason = `GUARD: this chat has no venture bound (call begin_sprint or use_venture first), so it may not write into ${ventures} (attempted ${target}).`;
}

if (reason) {
  const record = { kind: "gate", action: tool, ...attribution(input), correlation_id: null,
    payload: { level: "prohibited", decision: "deny", summary: target ? `path=${target}` : `cmd=${String(args.command ?? "").slice(0, 120)}`, session_id: input.session_id ?? null, guard: true } };
  const res = await withStore((store) => { record.sprint_id = store.getMeta("current_sprint"); return store.append(record).id; });
  if (!res.ok) fallback({ hook: "guard", error: res.error, record });
  decide("deny", reason);
}
