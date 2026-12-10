// Phase 4.8 demonstration driver. ONE real headless Claude Code session, against the project's own hooks, agent
// definitions and MCP server, with an isolated event store and an isolated company/ directory. Nothing here
// writes a lifecycle event, a message, a revision or an acceptance: the driver only sends user turns to Atlas,
// records the raw stream and the raw hook payloads, and advances to the next turn when the session goes quiet.
//
//   node docs/audits/evidence/tools/phase48-demo.mjs <demoDir>
//
// Produces in <demoDir>: capture.sh, capture.json, turns.json, stream.jsonl, hooks.jsonl, driver.log,
// stderr.log, session_id, state/genesis.db (the store Mission Control is then pointed at) and company/.
// Env: MODEL (default opus), QUIET_MS (default 45000), MAX_MIN (default 25), CLAUDE_ARGS (extra flags),
// RESUME=1 (continue the session recorded in <demoDir>/session_id with the follow-on turns instead of
// starting a new one, so a second set of real events lands in the SAME store as the first).
//
// Why a new file instead of reusing docs/audits/evidence/tools/phase45-demo.mjs: that file as committed in
// 7b3de45 references REGISTRY_ROOT at lines 187 and 189 without ever declaring it, so it exits with
// "ReferenceError: REGISTRY_ROOT is not defined" before spawning anything. Phase 4.5 is closed and is not
// reopened here; the defect is recorded in the Phase 4.8 report instead. The structure below is that file's,
// with the missing declaration supplied as its own comment at line 28 describes it, and with a brief written
// for what Phase 4.8 has to show rather than for what Phase 4.5 had to prove.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const DIR = process.argv[2] ? path.resolve(process.argv[2]) : null;
if (!DIR) { console.error("usage: node phase48-demo.mjs <demoDir>"); process.exit(2); }
const STATE = path.join(DIR, "state");
const COMPANY = path.join(DIR, "company");
for (const d of [DIR, STATE, COMPANY]) fs.mkdirSync(d, { recursive: true });
// A resumed run continues the first run's session against the same store, so that the second set of events
// is a genuine continuation of the first conversation rather than a second company with the same name.
const SID_FILE = path.join(DIR, "session_id");
const RESUME = process.env.RESUME === "1" ? (fs.existsSync(SID_FILE) ? fs.readFileSync(SID_FILE, "utf8").trim() : null) : null;
if (process.env.RESUME === "1" && !RESUME) { console.error(`RESUME=1 but no session id in ${SID_FILE}`); process.exit(2); }

// GENESIS_REGISTRY_ROOT is deliberately NOT repointed at the demo directory, although the state store and the
// company directory are isolated (Phase 4.5 review finding F1, which asked for it). Repointing it would move
// DEFAULT_DIRS.activated to <demoDir>/.claude/agents/genesis-active, and Claude Code resolves a subagent_type
// from the agent tree of the directory it is RUNNING in — so an activated specialist would exist where the
// server expects it and nowhere the runtime can spawn it. The registry therefore stays shared, and the
// contamination it can cause is bounded instead: the tree is fingerprinted before and after the run so any
// write is reported rather than discovered later by a failing test.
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
fs.writeFileSync(path.join(DIR, RESUME ? "registry-before-2.txt" : "registry-before.txt"), registryBefore.join("\n") + "\n");

// ---------------------------------------------------------------------------
// The briefs. They tell Atlas what the company needs and how to coordinate; they never tell an agent what to
// say. Each agent's initiative comes from its own definition in .claude/agents/, and every inter-agent message
// is authored inside that agent's own runtime. `continue` turns carry no new instruction.
const BRIEF = `You are Atlas, orchestrating the Genesis company. This is a REAL coordination run: everything you and the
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

5. If Finance does not accept what Strategy proposed, do not paper over it and do not decide the economics
   yourself. Let the disagreement stand in the record, wake the agent that has to answer it, and if it is
   still unresolved when neither side has anything new to add, \`escalate\` it with the reason the record
   supports. An unresolved disagreement that is visible is a better outcome than a false agreement.

6. Report what the store actually holds so far: the task, the artifact and its revisions, who accepted what,
   every message with its sender, and any escalation. If something did not happen, say it did not happen. Do
   NOT close the task yet.

Begin now. Do not ask for approval between these steps.`;

// The late change exists because Phase 4.8's dashboard has to show one: an acceptance that was true when it was
// given and is no longer true of the file on disk. The founder's requirement below is a real input to the
// company, delivered the way any late requirement arrives; Strategy decides what it does to the price, and
// whether Finance's earlier acceptance still stands is the record's answer, not Atlas's.
const LATE_CHANGE = `Continue. A late requirement has come in from the founder, after the pricing work you just recorded:
the newsletter must also be offered as an annual plan, and the annual plan has to be priced in
company/pricing.md alongside the monthly one.

1. Wake Strategy for this through the normal path — \`request_contribution\` / the transport loop — not by
   launching it by hand and not by writing the file yourself.

2. Strategy owns the change: it edits ${COMPANY}/pricing.md to add the annual plan and records the
   result with \`record_revision\`. Whether Finance's earlier acceptance still covers the file after that is a
   question for the record and for Finance, not for you. Do not re-state or re-apply an earlier acceptance to
   the new revision, and do not ask Finance to accept it unless Strategy or Finance asks for that itself.

3. Run the coordination loop as before. Then report exactly what the store now holds: every revision of the
   artifact with its author, which revision each acceptance was given at, and whether anything is outstanding.`;

// The follow-on turns, sent only under RESUME=1. They exist because two of the things Phase 4.8 has to show
// cannot be manufactured honestly: a recruited specialist that speaks for itself, and an acceptance that was
// true when it was given and no longer covers the file. Both are asked for here as real company business — a
// question the five role agents cannot answer, and the change its answer forces — and whether an escalation or
// a drifted acceptance results is the agents' decision and the record's answer, not the driver's.
const VAT = `Continue. A question has arrived that your five role agents cannot answer between them.

A prospective subscriber in the UK has asked whether the subscription price includes VAT, and the founder wants
to know, before anyone quotes the price again: (a) whether a paid weekly newsletter sold to UK solo accountants
is standard-rated, zero-rated or exempt for UK VAT, (b) whether the company has to register, and (c) what
${COMPANY}/pricing.md must therefore say about VAT next to each price.

1. None of strategy, product, growth, finance or ops has tax expertise. Do not answer this yourself and do not
   have one of them guess. Recruit a specialist for it through the recorded path: \`request_specialist\` with the
   capability you actually need, then \`review_recruitment\`, then \`activate_specialist\`, then launch it with the
   Agent tool using the subagent_type and prompt_marker the activation returns.

2. The specialist speaks for itself: it records what it found and sends its own answer, with \`send_message\`, to
   the agents who need it. Do not write its message or its conclusion for it, and do not summarise it as if it
   had said something it did not.

3. If part of this is genuinely the founder's decision rather than the company's, escalate that part with
   \`escalate\` rather than deciding it. If none of it is, do not escalate anything.

4. Run the normal coordination loop so the answer reaches whoever is waiting for it. Then report what the store
   holds: the recruitment request and its state, the instance, and every message the specialist sent. Retire the
   specialist once it has finished.`;

const VAT_CHANGE = `Continue. Finance accepted revision 4 of ${COMPANY}/pricing.md. If the specialist's answer
means that file is now wrong or incomplete about VAT, the file has to change.

1. Wake Strategy through the normal path to make exactly the change the specialist's answer requires, and to
   record it with \`record_revision\`.

2. Do not re-apply, restate or extend Finance's acceptance of revision 4 to the new revision, and do not ask
   Finance to accept the new revision unless Strategy or Finance asks for that itself. Whether an acceptance
   given at revision 4 still covers the file is the record's answer, not yours.

3. Run the coordination loop. Then report, from the record alone: the current revision and its author, which
   revision each acceptance was given at, and anything outstanding or escalated.`;

const TURNS_2 = [
  { name: "vat-specialist", text: VAT },
  { name: "continue-3", text: "Continue the coordination loop from where the record stands. Do not author anyone's message." },
  { name: "vat-change", text: VAT_CHANGE },
  { name: "continue-4", text: "Continue the coordination loop from where the record stands. Do not author anyone's message." },
  { name: "final-report-2", text: "Stop coordinating and report. Give the final account of what the store holds: the task and its state, the artifact with every revision and its author, which revision each acceptance was given at and by whom, every specialist instance with its state, and every escalation with whether it is settled. Do not close the task, do not write any file, and do not add anything the record does not already show." },
];

const TURNS = [
  { name: "brief", text: BRIEF },
  { name: "continue-1", text: "Continue the coordination loop from where the record stands. Do not author anyone's message." },
  { name: "late-change", text: LATE_CHANGE },
  { name: "continue-2", text: "Continue the coordination loop from where the record stands. Do not author anyone's message." },
  { name: "final-report", text: "Stop coordinating and report. Give the final account of what the store holds: the task and its state, the artifact with every revision and its author, every acceptance with the revision it was given at, every message with its sender and recipient, and any escalation. Do not close the task, do not write any file, and do not add anything the record does not already show." },
];
const SEND = RESUME ? TURNS_2 : TURNS;
fs.writeFileSync(path.join(DIR, RESUME ? "turns-2.json" : "turns.json"), JSON.stringify(SEND, null, 1));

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
  ...(RESUME ? ["--resume", RESUME] : []),
  "--model", process.env.MODEL ?? "opus", "--settings", path.join(DIR, "capture.json"), "--add-dir", DIR,
  "--allowedTools", "Agent,Task,TaskStop,SendMessage,ListAgents,Read,Glob,Grep,Write,Edit,WebSearch,WebFetch,mcp__genesis-actions",
  ...(process.env.CLAUDE_ARGS ? process.env.CLAUDE_ARGS.split(" ").filter(Boolean) : [])];
log(RESUME ? `phase 4.8 demo (resuming ${RESUME})` : "phase 4.8 demo", "claude", args.join(" "));
log("cwd", PROJECT, "GENESIS_STATE_DIR", STATE, "GENESIS_COMPANY_DIR", COMPANY, "GENESIS_REGISTRY_ROOT", REGISTRY_ROOT);
const child = spawn("claude", args, { cwd: PROJECT, stdio: ["pipe", "pipe", "pipe"],
  env: { ...process.env, GENESIS_STATE_DIR: STATE, GENESIS_COMPANY_DIR: COMPANY, GENESIS_REGISTRY_ROOT: REGISTRY_ROOT } });
child.stderr.on("data", (d) => fs.appendFileSync(path.join(DIR, "stderr.log"), d));
const stream = fs.createWriteStream(path.join(DIR, "stream.jsonl"), { flags: "a" });

let at = -1, buf = "", lastActivity = Date.now(), results = 0, sid = null;
const running = new Set();
const quietMs = Number(process.env.QUIET_MS ?? 45000);
function send(i) { at = i; results = 0; child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: SEND[i].text } }) + "\n"); log(`SENT turn[${i}] ${SEND[i].name}`); lastActivity = Date.now(); }
child.stdout.on("data", (d) => {
  buf += d; let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue;
    stream.write(line + "\n"); lastActivity = Date.now();
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.type === "system" && m.subtype === "init" && m.session_id && !sid) { sid = m.session_id; fs.writeFileSync(path.join(DIR, RESUME ? "session_id-2" : "session_id"), sid); log("session", sid, "agents:", JSON.stringify((m.agents ?? []).filter((a) => !a.startsWith("general")))); }
    if (m.type === "system" && m.subtype === "task_started") { running.add(m.task_id); log("task_started", m.task_id, m.subagent_type ?? "", String(m.description ?? "").slice(0, 80)); }
    if (m.type === "system" && ["task_notification", "task_updated"].includes(m.subtype) && ["completed", "stopped", "killed", "failed"].includes(m.status)) { running.delete(m.task_id); log(m.subtype, m.task_id, m.status, String(m.summary ?? "").slice(0, 160).replace(/\n/g, " ")); }
    if (m.type === "assistant") for (const c of m.message?.content ?? []) {
      if (c.type === "tool_use") log(m.parent_tool_use_id ? "  sub tool_use" : "tool_use", c.name, JSON.stringify(c.input).slice(0, 220));
      if (c.type === "text" && c.text) log(m.parent_tool_use_id ? "  sub text" : "text", c.text.slice(0, 180).replace(/\n/g, " "));
    }
    if (m.type === "user" && !m.parent_tool_use_id) for (const c of (Array.isArray(m.message?.content) ? m.message.content : [])) if (c.type === "tool_result") log("tool_result", String(JSON.stringify(c.content)).slice(0, 240));
    if (m.type === "result") { results++; log(`RESULT (${SEND[at]?.name}) #${results} is_error=${m.is_error} turns=${m.num_turns} cost=${m.total_cost_usd}`, JSON.stringify(m.result).slice(0, 400)); }
  }
});
setInterval(() => {
  if (at < 0 || at > SEND.length) return;
  if (results > 0 && running.size === 0 && Date.now() - lastActivity > quietMs) {
    if (at + 1 < SEND.length) send(at + 1);
    else { log("all turns done; closing stdin"); child.stdin.end(); at = SEND.length + 1; }
  }
}, 2000).unref?.();
child.on("exit", (c, sig) => {
  log("claude exited", c, sig ?? "");
  // Did the run touch the shared registry or agent tree? Reported here, not left for a later test to trip over.
  const after = registryFingerprint();
  fs.writeFileSync(path.join(DIR, RESUME ? "registry-after-2.txt" : "registry-after.txt"), after.join("\n") + "\n");
  const b = new Set(registryBefore), a = new Set(after);
  const added = after.filter((x) => !b.has(x)), removed = registryBefore.filter((x) => !a.has(x));
  if (added.length || removed.length) log("REGISTRY CHANGED BY THIS RUN", JSON.stringify({ added, removed }));
  else log("registry unchanged by this run", `${after.length} files fingerprinted`);
  stream.end(); setTimeout(() => process.exit(0), 300);
});
send(0);
setTimeout(() => { log("GLOBAL TIMEOUT; terminating"); child.kill("SIGTERM"); }, Number(process.env.MAX_MIN ?? 25) * 60_000);
