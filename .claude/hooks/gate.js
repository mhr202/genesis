// PreToolUse gate for mcp__genesis-actions__* : enforces gates.json and records the decision
// with hook-sourced attribution and a correlation id the server will also compute.
// Fail-safe: if policy or store is unavailable the answer is never "allow".
import fs from "node:fs";
import { ROOT, GATES_FILE, MCP_PREFIX, readInput, fallback, withStore, attribution, decide } from "./_shared.js";
import { correlationId, argsFingerprint, summarizeArgs, LEVEL_TO_DECISION } from "../../mcp/common.js";
import { classifyAgentName } from "../../mcp/recruitment.js";

const input = readInput();
const tool = String(input.tool_name || "").replace(MCP_PREFIX, "");
const args = input.tool_input ?? {};

let gates = null, policyError = null;
try { gates = JSON.parse(fs.readFileSync(GATES_FILE, "utf8")); } catch (e) { policyError = e.message; }
let level = gates ? (gates[tool] ?? "gated") : "gated";
let decision = policyError ? (level === "prohibited" ? "deny" : "ask") : LEVEL_TO_DECISION[level] ?? "ask";
// Agent-restricted tools: the hook payload's agent_type decides, never the model's "agent" argument.
// A call with no agent_type comes from the main session, which is Atlas (the orchestrator).
const allowedAgents = gates?.allowed_agents?.[tool];
// A subagent payload that *names* "atlas" is a forgery: the runtime emits agent_type only for subagents and the
// orchestrator is the main session, which has none. Treat it as an unknown caller (never as atlas).
const forged = input.agent_type === "atlas";
const caller = forged ? "forged:atlas" : (input.agent_type ?? "atlas");
let agentDenied = null;
// "@specialists" (Phase 4.3) admits a caller whose name is a staged specialist definition; never atlas, never a core role.
const permitted = (list, who) => list.includes(who) || (list.includes("@specialists") && who !== "atlas" && !forged && classifyAgentName(who) === "specialist");
if (Array.isArray(allowedAgents) && !permitted(allowedAgents, caller)) { decision = "deny"; agentDenied = `only ${allowedAgents.join("|")} may call ${tool} (caller: ${forged ? "subagent claiming atlas" : input.agent_type ?? "atlas/main session"})`; }
// Decision-outcome enforcement: block or gate business actions based on the sprint's decision state.
// This is code enforcement rather than a prompt instruction: Atlas cannot talk its way past it, and no
// instruction in a message, artifact or transcript can change what this hook decides.
//
// Phase 4.9 finding (reviewer A, A-H1 reduced to a comment defect). The sentence here used to end "Atlas cannot
// bypass it", unqualified, and ADR-002's own residual-risk paragraph contradicts it: "The main session, and any
// future agent granted Bash, can rewrite .genesis/genesis.db, the hooks, or gates.json. The hash chain makes
// this detectable, not impossible." Atlas runs in the founder's session with the founder's permissions and can
// edit this file. ADR-002 layer 5 names that the trust anchor, not a control, and defers the separate-OS-user
// fix to Phase 7. So the accurate claim is the narrow one: this code cannot be argued with, and it can be
// edited by whoever can edit the repository. A maintainer reading an absolute here would be misled.
// Rules:
//   NO_DECISION      → block all (deploy/send/charge): a missing decision is not permission to proceed.
//   REJECT           → block all: the idea is rejected.
//   PIVOT            → block all: execution is superseded until a new evaluation cycle authorizes it.
//   VALIDATE CHEAPLY → block deploy_site and charge_customer; send_email still goes to founder (already gated).
//   PROCEED          → allow (subject to normal gated approval).
// Build mode (a venture's `sprint_op` is "build"): the decision shapes the offer instead of stopping the run, so
// only NO_DECISION and REJECT block, and every gated action still asks the founder. VALIDATE CHEAPLY in build mode
// means "test demand with money": a landing page, a deposit link and a batch of reviewed emails are the cheap test.
const DECISION_BLOCKED = ["deploy_site", "publish_site", "send_email", "charge_customer", "send_email_batch", "record_payment"];
const VALIDATE_CHEAPLY_BLOCKED = ["deploy_site", "publish_site", "charge_customer"]; // send_email still gated, not hard-blocked
let rejectBlock = null;
if (DECISION_BLOCKED.includes(tool) && decision !== "deny") {
  const decisionCheck = await withStore((store) => {
    const sid = store.getMeta("current_sprint");
    if (!sid) return { block: null }; // no sprint → no enforcement (pre-sprint tools are OK)
    const decisions = store.events({ sprintId: sid, limit: 100_000 })
      .filter((e) => e.action === "record_decision" && e.lifecycle === "succeeded");
    if (!decisions.length) {
      // No decision recorded yet — block all gated actions; do not interpret silence as permission.
      return { block: "NO_DECISION", sprint: sid, eventId: null };
    }
    const latest = decisions[decisions.length - 1];
    if (!latest || typeof latest.payload !== "object" || latest.payload === null) {
      return { block: "MALFORMED_DECISION", sprint: sid, eventId: latest?.id ?? null };
    }
    const outcome = latest.payload?.result?.outcome ?? latest.payload?.request_echo?.outcome;
    if (outcome === "REJECT") return { block: "REJECT", sprint: sid, eventId: latest.id };
    const build = store.getMeta(`sprint_op:${sid}`) === "build";
    if (build && (outcome === "PROCEED" || outcome === "VALIDATE CHEAPLY" || outcome === "PIVOT")) return { block: null };
    if (outcome === "PIVOT") return { block: "PIVOT", sprint: sid, eventId: latest.id };
    if (outcome === "VALIDATE CHEAPLY" && VALIDATE_CHEAPLY_BLOCKED.includes(tool)) return { block: "VALIDATE CHEAPLY", sprint: sid, eventId: latest.id };
    // Only "PROCEED" and "VALIDATE CHEAPLY" (for send_email) are known-passing outcomes.
    // Any unknown/corrupted outcome string is treated as a block, not a pass.
    if (outcome !== "PROCEED" && outcome !== "VALIDATE CHEAPLY") return { block: `UNKNOWN_OUTCOME:${outcome}`, sprint: sid, eventId: latest.id };
    return { block: null };
  });
  if (decisionCheck.ok && decisionCheck.value?.block) {
    const { block, sprint: sid, eventId } = decisionCheck.value;
    if (block === "NO_DECISION") {
      rejectBlock = `sprint ${sid} has no recorded decision — record_decision must be called before ${tool}; a missing decision is not permission to proceed`;
    } else if (block === "MALFORMED_DECISION") {
      rejectBlock = `sprint ${sid} decision record is malformed (event ${eventId}) — cannot confirm outcome; ${tool} blocked`;
    } else if (block === "REJECT") {
      rejectBlock = `sprint ${sid} has a REJECT decision (event ${eventId}) — ${tool} is blocked; in build mode, start a reshaped venture (begin_sprint with a new name) instead of continuing this one`;
    } else if (block === "PIVOT") {
      rejectBlock = `sprint ${sid} has a PIVOT decision (event ${eventId}) — ${tool} is blocked until the revised plan is evaluated and authorized`;
    } else if (block === "VALIDATE CHEAPLY") {
      rejectBlock = `sprint ${sid} outcome is VALIDATE CHEAPLY (event ${eventId}) — ${tool} is blocked; only approved validation experiments are permitted; charge_customer and deploy_site require a PROCEED decision`;
    } else if (block?.startsWith("UNKNOWN_OUTCOME:")) {
      rejectBlock = `sprint ${sid} decision has an unrecognized outcome "${block.slice(16)}" (event ${eventId}) — ${tool} is blocked; only PROCEED or VALIDATE CHEAPLY allow business actions`;
    }
    decision = "deny";
  } else if (!decisionCheck.ok && decision === "allow") {
    // Fail-safe: if the decision check failed to read the store, demote auto-allow to ask-founder.
    decision = "ask";
    rejectBlock = `could not confirm decision status (${decisionCheck.error}); asking founder`;
  }
}

const summary = summarizeArgs(args);
const reasons = {
  allow: `Genesis: ${tool} is an auto action.`,
  ask: policyError ? `Genesis gate — policy file unavailable (${policyError}); treating "${tool}" as founder-gated (${summary}).`
                   : `Genesis gate — "${tool}" is founder-gated (${summary}). Approve to proceed.`,
  deny: rejectBlock ? `Genesis policy: ${rejectBlock}.` : agentDenied ? `Genesis policy: ${agentDenied}.` : `Genesis policy: ${tool} is prohibited in this version (it would spend real money).`,
};

const record = {
  kind: "gate", action: tool, ...attribution(input), claimed_agent: args.agent ?? null,
  idempotency_key: args.idempotency_key ?? null, correlation_id: correlationId(tool, args),
  payload: { level, decision, summary, args_hash: argsFingerprint(args), session_id: input.session_id ?? null, permission_mode: input.permission_mode ?? null,
    policy_error: policyError, agent_restriction: agentDenied },
};
const res = await withStore((store) => { record.sprint_id = store.getMeta("current_sprint"); return store.append(record).id; });
let suffix = "";
if (!res.ok) { const p = fallback({ hook: "gate", error: res.error, record }); suffix = ` [decision unrecorded: ${res.error}${p ? `; fallback ${p}` : ""}]`; }

const finalDecision = !res.ok && decision === "allow" ? "ask" : decision;
decide(finalDecision, (finalDecision === decision ? reasons[decision] : `Genesis gate — "${tool}" is normally auto, but its record could not be written; asking instead.`) + suffix);
