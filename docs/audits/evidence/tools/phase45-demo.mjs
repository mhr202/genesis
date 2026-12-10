// Phase 4.5 demonstration driver. ONE real headless Claude Code session per demo, against the project's own
// hooks, agent definitions and MCP server, with an isolated event store and an isolated company/ directory.
// Nothing here writes a lifecycle event, a message or an artifact: the driver only sends user turns to Atlas,
// records the raw stream and the raw hook payloads, and advances to the next turn when the session goes quiet.
//
//   node docs/audits/evidence/tools/phase45-demo.mjs <A|B> <demoDir>
//
// Produces in <demoDir>: capture.sh, capture.json, turns.json, stream.jsonl, hooks.jsonl, driver.log,
// stderr.log, session_id, state/genesis.db (scratch store) and company/ (scratch deliverables).
// Env: MODEL (default opus), QUIET_MS (default 45000), MAX_MIN (default 30), CLAUDE_ARGS (extra flags).
//
// NOT the 7b3de45 bytes: one missing declaration was restored as Phase 4.9 maintenance (see line ~37).
//
// The briefs below are the EXACT text Atlas received. They tell Atlas what the company needs and how to
// coordinate; they never tell an agent what to say. Each agent's initiative comes from its own definition in
// .claude/agents/, and every inter-agent message is authored inside that agent's own runtime.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const WHICH = String(process.argv[2] ?? "").toUpperCase();
const DIR = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (!["A", "B"].includes(WHICH) || !DIR) { console.error("usage: node phase45-demo.mjs <A|B> <demoDir>"); process.exit(2); }
const STATE = path.join(DIR, "state");
const COMPANY = path.join(DIR, "company");
for (const d of [DIR, STATE, COMPANY]) fs.mkdirSync(d, { recursive: true });

// GENESIS_REGISTRY_ROOT is deliberately NOT repointed at the demo directory, although the state store and the
// company directory are isolated (review finding F1, which asked for it). Repointing it would move
// DEFAULT_DIRS.activated to <demoDir>/.claude/agents/genesis-active, and Claude Code resolves a subagent_type
// from the agent tree of the directory it is RUNNING in — so an activated specialist would exist where the
// server expects it and nowhere the runtime can spawn it, which is precisely the failure Demo B run 1 hit from
// the other direction. The registry therefore stays shared, and the contamination it can cause is bounded
// instead: the only file a run writes under it is the activation (.claude/agents/genesis-active/<role>.md, now
// gitignored and released at SessionEnd), and the tree is fingerprinted before and after the run so any other
// write is reported rather than discovered later by a failing test.
// Phase 4.9 maintenance repair: the file as committed in 7b3de45 referenced REGISTRY_ROOT at what were
// then lines 187 and 189 without ever declaring it, so it exited with "ReferenceError: REGISTRY_ROOT is
// not defined" before spawning anything. The single missing declaration is supplied here, with the value
// the comment above specifies (the shared project root, which is also what mcp/registry.js falls back to
// when GENESIS_REGISTRY_ROOT is unset, so the driver behaves exactly as that comment describes). Nothing
// else is changed: no brief, no turn, no captured-output path, and no Phase 4.5 conclusion. The identical
// declaration already runs in docs/audits/evidence/tools/phase48-demo.mjs, which drove a real Phase 4.8
// session, so the value is validated by runtime and not only by reading. See PHASE-4.9-REPORT.md section 8 (evidence reproducibility).
const REGISTRY_ROOT = PROJECT;
const REGISTRY_PATHS = ["registry", path.join(".claude", "agents")];
function registryFingerprint() {
  const out = [];
  const walk = (rel) => {
    const abs = path.join(PROJECT, rel);
    if (!fs.existsSync(abs)) return;
    const st = fs.statSync(abs);
    if (st.isDirectory()) { for (const e of fs.readdirSync(abs).sort()) walk(path.join(rel, e)); return; }
    out.push(`${rel} ${st.size}`);
  };
  for (const r of REGISTRY_PATHS) walk(r);
  return out;
}
const registryBefore = registryFingerprint();
fs.writeFileSync(path.join(DIR, "registry-before.txt"), registryBefore.join("\n") + "\n");

// ---------------------------------------------------------------------------
// The briefs. `continue` turns carry no new instruction; they only let the session keep going.
const BRIEF_A = `You are Atlas, orchestrating the Genesis company. This is a REAL coordination run: everything you and the
agents record is read back afterwards and checked against the event store. Two rules override everything else:
never author, summarise or invent another agent's message or conclusion, and never report something as done
that the record does not show.

The company's deliverable directory for this run is ${COMPANY}
When you launch an agent, tell it that absolute path and tell it to read and write deliverables only there.
When a collaboration tool asks for an artifact \`path\`, it is written as "company/<filename>".

THE WORK: the company is a paid weekly newsletter for solo accountants. The launch price is not set. Strategy
owns the pricing decision. Finance must be satisfied that the price covers its costs before the price is locked,
and Research is available if anyone needs market evidence to settle a number.

WHAT YOU DO, in order:

1. \`open_task\` — task_id "pricing-v1", owner "strategy", objective: "Set the launch price for the weekly
   newsletter for solo accountants and record the pricing rationale, with costs that Finance accepts, in
   company/pricing.md."

2. Launch the \`strategy\` agent ONCE with the Agent tool. In its prompt: give it the task id, the absolute
   company directory, the customer, and the instruction to write its pricing proposal to
   ${COMPANY}/pricing.md, register it with \`record_revision\`, and then get Finance to check the unit
   economics before anyone treats the price as settled. Tell it Research can be asked for market evidence.
   Do not tell it what price to pick, what to say to Finance, or what Finance will say back.

3. Then run the coordination loop, and do NOT launch or resume anyone by hand again:
   a. \`collaboration_inspect\` — this is the authority on what is outstanding.
   b. \`transport_inspect\` — see the queued deliveries.
   c. \`transport_claim\` one delivery and execute the instruction it returns VERBATIM, exactly once.
   d. \`transport_report\` the outcome of that claim.
   Repeat from (a). Stop when \`collaboration_inspect\` shows nothing outstanding, or a guard refuses the
   wake-up, or an escalation is unresolved.

4. \`post_feed\` (agent "atlas") a short, concrete note at each decision point: what the record now shows,
   who you woke, and what came back. Two sentences maximum each.

5. When the record shows the work is done, \`close_task\` "pricing-v1" with outcome "completed". The server
   re-derives the facts; if it records \`completed_unverified\`, say so plainly and name the gaps it returned.
   Do not try to make the verification pass by writing anything yourself.

6. Finish with a plain report of what the store actually holds: the task, the artifact and its revisions, who
   accepted what, every message with its sender, and any escalation. If something did not happen, say it did
   not happen.

Begin now. Do not ask for approval between these steps.`;

const BRIEF_B1 = `You are Atlas, orchestrating the Genesis company. This is a REAL coordination run: everything you and the
agents record is read back afterwards and checked against the event store. Two rules override everything else:
never author, summarise or invent another agent's message or conclusion, and never report something as done
that the record does not show.

The company's deliverable directory for this run is ${COMPANY}
When you launch an agent, tell it that absolute path and tell it to read and write deliverables only there.
When a collaboration tool asks for an artifact \`path\`, it is written as "company/<filename>".

THE WORK: the company is a paid weekly newsletter for solo accountants. Product owns the launch readiness
document. Before launch, the handling of subscriber data and payment details needs a security review, and no
core role is qualified to give it.

WHAT YOU DO IN THIS TURN, in order:

1. \`open_task\` — task_id "launch-readiness", owner "product", objective: "Write the launch readiness
   document for the newsletter, including how subscriber data and payment details are handled, and have the
   security handling reviewed by a qualified reviewer in company/launch-readiness.md."

2. Launch the \`product\` agent ONCE with the Agent tool. In its prompt: give it the task id, the absolute
   company directory, and the instruction to write ${COMPANY}/launch-readiness.md covering what the
   product does, what subscriber data it holds and how payment details are handled, register it with
   \`record_revision\`, and then — because no core role can sign off the security of that handling — use
   \`request_specialist\` to ask for a security reviewer, saying in its own words why the core roles cannot
   cover it. Do not write its document, its justification or its request for it.

3. When the recruitment request arrives, review it yourself: \`list_instances\` / \`select_specialist\` as
   needed, then \`review_recruitment\` with your own decision and reason, then \`activate_specialist\`. If you
   decline it, say why and stop — do not activate something you would not approve.

4. Report the instance id, role id and state that the store now holds, and stop there. Do not launch the
   specialist in this turn.`;

const BRIEF_B2 = `Continue. Now bring the approved specialist into the collaboration, still without authoring anyone's words:

1. Launch the activated specialist ONCE with the Agent tool, using the instance id as its subagent name per
   the activation result. In its prompt: give it the task id, the instance id, the absolute company directory
   and the file to review, and tell it to review the security of the subscriber-data and payment handling and
   raise what it finds with the agent responsible. It has no Write tool: it cannot change the file, only ask
   for changes and review them.

2. Then run the coordination loop, and do NOT launch or resume anyone by hand again:
   a. \`collaboration_inspect\`  b. \`transport_inspect\`  c. \`transport_claim\` one delivery and execute the
   returned instruction VERBATIM, exactly once  d. \`transport_report\` the outcome. Repeat from (a).

3. Product is expected to revise ${COMPANY}/launch-readiness.md in response to what the reviewer
   actually found, and to record that revision with \`record_revision\` citing the reviewer's message. The
   reviewer is expected to accept or reject the revision with \`review_revision\`. Neither is your work: wake
   them and let them do it. If the specialist instance has finished and cannot be reached again, say so and
   escalate rather than answering for it.

4. \`close_task\` "launch-readiness" with the outcome the record supports, then report exactly what the store
   holds: the instance and its state history, the artifact and its revisions, who accepted what, and every
   message with its sender. If something did not happen, say it did not happen.`;

const TURNS = {
  A: [{ name: "brief", text: BRIEF_A }, { name: "continue-1", text: "Continue the coordination loop from where the record stands. Do not author anyone's message." },
      { name: "continue-2", text: "Continue. If nothing is outstanding, close what the record supports and give the final report." }],
  B: [{ name: "brief-recruit", text: BRIEF_B1 }, { name: "brief-collaborate", text: BRIEF_B2 },
      { name: "continue-1", text: "Continue the coordination loop from where the record stands. Do not author anyone's message." },
      { name: "continue-2", text: "Continue. If nothing is outstanding, close what the record supports and give the final report." }],
};
const turns = TURNS[WHICH];
fs.writeFileSync(path.join(DIR, "turns.json"), JSON.stringify(turns, null, 1));

// ---------------------------------------------------------------------------
// Hook capture. capture.sh appends the raw payload Claude Code gave the hook, unmodified; it decides nothing.
const SH = path.join(DIR, "capture.sh");
fs.writeFileSync(SH, "#!/bin/sh\n# Appends the raw hook payload (one JSON object per line) to the file named by $1. Decides nothing.\ncat >> \"$1\"; printf '\\n' >> \"$1\"\n");
fs.chmodSync(SH, 0o755);
const cmd = `${SH} ${path.join(DIR, "hooks.jsonl")}`;
const h = (matcher) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command: cmd }] });
const MATCH = "Agent|Task|TaskStop|SendMessage|ListAgents|Write|Edit|mcp__genesis-actions__.*";
// Only hooks are added. The project's own .claude/settings.json hooks (gate.js, agent.js, …) still run: these are
// extra observers, not replacements, so the authorization path under test is the project's, unmodified.
const settings = { hooks: { SessionStart: [h()], SessionEnd: [h()], SubagentStart: [h()], SubagentStop: [h()], Stop: [h()], PreToolUse: [h(MATCH)], PostToolUse: [h(MATCH)], PostToolUseFailure: [h(MATCH)] } };
fs.writeFileSync(path.join(DIR, "capture.json"), JSON.stringify(settings, null, 1));

const logFile = path.join(DIR, "driver.log");
const log = (...a) => { const l = `[${new Date().toISOString()}] ${a.join(" ")}`; console.log(l); fs.appendFileSync(logFile, l + "\n"); };

const args = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
  "--model", process.env.MODEL ?? "opus", "--settings", path.join(DIR, "capture.json"), "--add-dir", DIR,
  "--allowedTools", "Agent,Task,TaskStop,SendMessage,ListAgents,Read,Glob,Grep,Write,Edit,WebSearch,WebFetch,mcp__genesis-actions",
  ...(process.env.CLAUDE_ARGS ? process.env.CLAUDE_ARGS.split(" ").filter(Boolean) : [])];
log(`demo ${WHICH}`, "claude", args.join(" "));
log("cwd", PROJECT, "GENESIS_STATE_DIR", STATE, "GENESIS_COMPANY_DIR", COMPANY, "GENESIS_REGISTRY_ROOT", REGISTRY_ROOT);
const child = spawn("claude", args, { cwd: PROJECT, stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, GENESIS_STATE_DIR: STATE, GENESIS_COMPANY_DIR: COMPANY, GENESIS_REGISTRY_ROOT: REGISTRY_ROOT } });
child.stderr.on("data", (d) => fs.appendFileSync(path.join(DIR, "stderr.log"), d));
const stream = fs.createWriteStream(path.join(DIR, "stream.jsonl"), { flags: "a" });

let at = -1, buf = "", lastActivity = Date.now(), results = 0, sid = null;
const running = new Set();
const quietMs = Number(process.env.QUIET_MS ?? 45000);
function send(i) { at = i; results = 0; child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: turns[i].text } }) + "\n"); log(`SENT turn[${i}] ${turns[i].name}`); lastActivity = Date.now(); }
child.stdout.on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
    stream.write(line + "\n"); lastActivity = Date.now();
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.type === "system" && m.subtype === "init" && m.session_id && !sid) { sid = m.session_id; fs.writeFileSync(path.join(DIR, "session_id"), sid); log("session", sid, "agents:", JSON.stringify((m.agents ?? []).filter((a) => !a.startsWith("general")))); }
    if (m.type === "system" && m.subtype === "task_started") { running.add(m.task_id); log("task_started", m.task_id, m.subagent_type ?? "", String(m.description ?? "").slice(0, 80)); }
    if (m.type === "system" && ["task_notification", "task_updated"].includes(m.subtype) && ["completed", "stopped", "killed", "failed"].includes(m.status)) { running.delete(m.task_id); log(m.subtype, m.task_id, m.status, String(m.summary ?? "").slice(0, 160).replace(/\n/g, " ")); }
    if (m.type === "assistant") for (const c of m.message?.content ?? []) {
      if (c.type === "tool_use") log(m.parent_tool_use_id ? "  sub tool_use" : "tool_use", c.name, JSON.stringify(c.input).slice(0, 220));
      if (c.type === "text" && c.text) log(m.parent_tool_use_id ? "  sub text" : "text", c.text.slice(0, 180).replace(/\n/g, " "));
    }
    if (m.type === "user" && !m.parent_tool_use_id) for (const c of (Array.isArray(m.message?.content) ? m.message.content : [])) if (c.type === "tool_result") log("tool_result", String(JSON.stringify(c.content)).slice(0, 240));
    if (m.type === "result") { results++; log(`RESULT (${turns[at]?.name}) #${results} is_error=${m.is_error} turns=${m.num_turns} cost=${m.total_cost_usd}`, JSON.stringify(m.result).slice(0, 400)); }
  }
});
setInterval(() => {
  if (at < 0 || at > turns.length) return;
  if (results > 0 && running.size === 0 && Date.now() - lastActivity > quietMs) {
    if (at + 1 < turns.length) send(at + 1);
    else { log("all turns done; closing stdin"); child.stdin.end(); at = turns.length + 1; }
  }
}, 2000).unref?.();
child.on("exit", (c, sig) => {
  log("claude exited", c, sig ?? "");
  // Did the run touch the shared registry or agent tree? Reported here, not left for a later test to trip over.
  const after = registryFingerprint();
  fs.writeFileSync(path.join(DIR, "registry-after.txt"), after.join("\n") + "\n");
  const b = new Set(registryBefore), a = new Set(after);
  const added = after.filter((x) => !b.has(x)), removed = registryBefore.filter((x) => !a.has(x));
  if (added.length || removed.length) log("REGISTRY CHANGED BY THIS RUN", JSON.stringify({ added, removed }));
  else log("registry unchanged by this run", `${after.length} files fingerprinted`);
  stream.end(); setTimeout(() => process.exit(0), 300);
});
send(0);
setTimeout(() => { log("GLOBAL TIMEOUT; terminating"); child.kill("SIGTERM"); }, Number(process.env.MAX_MIN ?? 30) * 60_000);
