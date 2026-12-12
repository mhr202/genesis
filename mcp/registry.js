// Agent registry, skill catalog, and specialist selection (ADR-005, Phase 4.1).
//
// Source of truth: Claude Code agent files. Active roles are `.claude/agents/<id>.md` (the runtime
// spawns them); approved-but-not-activated specialists are identical files under
// `registry/specialists/<id>.md`, which the runtime never reads. Skills are method documents under
// `registry/skills/<id>.md`. Everything is parsed here, validated against a closed vocabulary and
// a closed tool catalog, and exposed READ-ONLY. Nothing in this module writes a file, spawns an
// agent, or turns model-supplied text into a definition: selection only ranks definitions that
// already exist on disk and already passed validation.
import fs from "node:fs";
import path from "node:path";
import { canonical, sha256 } from "./common.js";
import { CODE_ROOT, AGENTS_DIR, ACTIVATED_DIR, plainTool } from "./paths.js";

// GENESIS_REGISTRY_ROOT lets tests point the loader at a fixture tree with the repository's layout.
const FIXTURE = process.env.GENESIS_REGISTRY_ROOT || null;
const REG_ROOT = FIXTURE || CODE_ROOT;
export const DEFAULT_DIRS = {
  active: FIXTURE ? path.join(FIXTURE, ".claude", "agents") : AGENTS_DIR,   // spawnable by Claude Code
  // Server-written activation directory (ADR-006). The runtime loads it like any nested agent dir; the registry
  // accepts a file here only when it is byte-identical to the staged definition plus one injected maxTurns line.
  // It is always in the user's project, so Claude Code can spawn what it holds.
  activated: FIXTURE ? path.join(FIXTURE, ".claude", "agents", "genesis-active") : ACTIVATED_DIR,
  staged: path.join(REG_ROOT, "registry", "specialists"),    // approved definitions, not spawnable until activated
  skills: path.join(REG_ROOT, "registry", "skills"),
  capabilities: path.join(REG_ROOT, "registry", "capabilities.json"),
};

export const ID_RE = /^[a-z][a-z0-9-]{1,39}$/;
export const SEMVER_RE = /^\d+\.\d+\.\d+$/;
export const STATUSES = ["draft", "approved", "retired"];
export const MATCH_TIERS = ["strong", "partial", "weak"];
export const LIMITS = { description: 1200, text: 600, list: 20, listItem: 300, task: 2000 };

// Tools a definition may list at all. Anything else — including `Bash`, `Agent`, `Task`, wildcards,
// and any unknown name — is refused. The list is deliberately closed; extending it is a reviewed
// code change, not a definition change.
export const KNOWN_TOOLS = new Set([
  "Read", "Glob", "Grep", "Write", "Edit", "WebSearch", "WebFetch",
  "mcp__genesis-actions__ping", "mcp__genesis-actions__post_feed",
  "mcp__genesis-actions__list_research", "mcp__genesis-actions__list_evaluations",
  "mcp__genesis-actions__list_critiques", "mcp__genesis-actions__list_decisions",
  "mcp__genesis-actions__grounding_check",
  "mcp__genesis-actions__check_domain", "mcp__genesis-actions__draft_email", "mcp__genesis-actions__deploy_site",
  "mcp__genesis-actions__create_stripe_product", "mcp__genesis-actions__record_spend", "mcp__genesis-actions__send_email",
  "mcp__genesis-actions__charge_customer",
  "mcp__genesis-actions__record_research", "mcp__genesis-actions__record_evaluation",
  "mcp__genesis-actions__record_critique", "mcp__genesis-actions__record_decision",
  // The substitution test (ADR-015): the substitution agent records it; the critic and decision agents read it.
  "mcp__genesis-actions__record_substitution", "mcp__genesis-actions__list_substitution",
  // Data providers (ADR-018): data_lookup is research-only via gates.json; the two listings are read-only.
  "mcp__genesis-actions__data_lookup", "mcp__genesis-actions__list_data_providers", "mcp__genesis-actions__list_data_lookups",
  // Comparables (ADR-019): record_comparable is research-only via gates.json; list_comparables is read-only.
  "mcp__genesis-actions__record_comparable", "mcp__genesis-actions__list_comparables",
  // Phase 4.2: role agents may *request* a specialist. Review/activate/cancel/retire/list/get are Atlas-only
  // via gates.json and are deliberately absent here, so no definition can list them.
  "mcp__genesis-actions__request_specialist",
  // Phase 4.3 messaging (ADR-007). list_unresolved_messages is Atlas-only via gates.json and deliberately absent.
  "mcp__genesis-actions__send_message",  "mcp__genesis-actions__read_message",  "mcp__genesis-actions__acknowledge_message",
  "mcp__genesis-actions__list_inbox",  "mcp__genesis-actions__list_thread",  "mcp__genesis-actions__lookup_agent",
  // Phase 4.5 collaboration (ADR-009). open_task, close_task and resolve_escalation are Atlas-only via gates.json and
  // are deliberately absent here, so no definition can list them: a role cannot open a task, close one, or resolve a
  // dispute it is a party to. Nothing here launches an agent, writes outside company/, or changes an authorization.
  "mcp__genesis-actions__request_contribution", "mcp__genesis-actions__record_revision", "mcp__genesis-actions__review_revision",
  "mcp__genesis-actions__report_task_outcome", "mcp__genesis-actions__escalate", "mcp__genesis-actions__collaboration_inspect",

]);
// Tools a *specialist* may list: read, search, feed, and read-only store views. No writes of any kind,
// no gated or prohibited business action, no authoritative record, no registry tool.
export const SPECIALIST_TOOLS = new Set([
  "Read", "Glob", "Grep", "WebSearch", "WebFetch",
  "mcp__genesis-actions__ping", "mcp__genesis-actions__post_feed",
  "mcp__genesis-actions__list_research", "mcp__genesis-actions__list_evaluations",
  "mcp__genesis-actions__list_critiques", "mcp__genesis-actions__list_decisions",
  "mcp__genesis-actions__grounding_check",
  // Phase 4.3: a specialist may use its own mailbox (sender/reader identity is its ACTIVE instance, resolved server-side).
  "mcp__genesis-actions__send_message",  "mcp__genesis-actions__read_message",  "mcp__genesis-actions__acknowledge_message",
  "mcp__genesis-actions__list_inbox",  "mcp__genesis-actions__list_thread",  "mcp__genesis-actions__lookup_agent",
  // Phase 4.5: a specialist may take part in a collaboration — ask for something, review a revision another agent
  // authored, report on a task it owns, escalate a deadlock, and read collaboration state. record_revision is absent:
  // a specialist has no Write tool, so it cannot author a deliverable, and must not record one as its own.
  "mcp__genesis-actions__request_contribution", "mcp__genesis-actions__review_revision",
  "mcp__genesis-actions__report_task_outcome", "mcp__genesis-actions__escalate", "mcp__genesis-actions__collaboration_inspect",

]);
export const MUST_DISALLOW = ["Bash", "Agent"];
// Frontmatter keys that would amount to a definition granting or changing permissions. Their presence
// anywhere in a definition invalidates it; a skill may not carry tool keys at all.
// Compared case-insensitively. Includes runtime frontmatter keys that grant capabilities outside the tool
// list (inline MCP servers, persistent memory, preloaded skills, isolation) — review found these were missed.
const PERMISSION_KEYS = new Set(["permissions", "allowed_agents", "hooks", "gates", "settings", "allow", "deny", "approve", "enabledmcpjsonservers", "permissionmode", "allowedtools",
  "mcpservers", "mcp_servers", "memory", "skills", "isolation", "maxturns", "max_turns_override", "env", "command", "args"].map((k) => k.toLowerCase()));
const SKILL_FORBIDDEN_KEYS = new Set([...PERMISSION_KEYS, "tools", "disallowedtools", "model"]);
// The only top-level frontmatter keys a definition may carry. Anything else is refused rather than ignored, so
// a runtime key this validator does not understand can never ride along silently.
export const ROLE_TOP_KEYS = new Set(["name", "description", "model", "tools", "disallowedTools", "genesis"]);
export const SKILL_TOP_KEYS = new Set(["name", "description", "genesis"]);
const MODELS = new Set(["opus", "sonnet", "haiku", "inherit"]);

// ---------- frontmatter ----------
// A deliberately small YAML subset: `key: scalar`, `key: a, b, c` (comma list, only for tools keys),
// `key:` followed by an indented block of `key: value` or `- item` lines, booleans, and quoted strings.
// Anything else is a parse error; a definition that does not parse is excluded, never guessed at.
export function parseFrontmatter(src) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(src);
  if (!m) throw new Error("missing frontmatter block");
  const lines = m[1].split(/\r?\n/);
  const root = {}; const stack = [{ indent: -1, value: root, key: null }];
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    if (/^[ ]*\t/.test(raw)) throw new Error(`line ${i + 1}: tab indentation is not allowed`);
    const indent = raw.match(/^ */)[0].length;
    const body = raw.trim();
    while (stack.length > 1 && indent <= stack.at(-1).indent) stack.pop();
    const parent = stack.at(-1).value;
    if (body.startsWith("- ")) {
      if (!Array.isArray(parent)) throw new Error(`line ${i + 1}: list item outside a list`);
      parent.push(scalar(body.slice(2)));
      continue;
    }
    const kv = /^([A-Za-z_][\w-]*):(?:\s+(.*))?$/.exec(body);
    if (!kv) throw new Error(`line ${i + 1}: cannot parse "${body}"`);
    if (Array.isArray(parent)) throw new Error(`line ${i + 1}: mapping inside a list is not supported`);
    const [, key, rest] = kv;
    if (Object.prototype.hasOwnProperty.call(parent, key)) throw new Error(`line ${i + 1}: duplicate key "${key}"`);
    if (rest === undefined || rest === "") {
      const next = lines.slice(i + 1).find((l) => l.trim() && !/^\s*#/.test(l));
      const container = next && /^\s*- /.test(next) ? [] : {};
      parent[key] = container;
      stack.push({ indent, value: container, key });
    } else if (rest === "[]") parent[key] = [];
    else if (/^\[.*\]$/.test(rest)) parent[key] = rest.slice(1, -1).split(",").map((s) => scalar(s.trim())).filter((s) => s !== "");
    else {
      // Strict YAML (which Claude Code uses to load .claude/agents) rejects `key: a: b`; such a definition silently
      // vanishes from the runtime's agent list (found in the Phase 4.3 runtime run). Refuse it here so it never ships.
      if (!/^(["']).*\1$/.test(rest.trim()) && /:\s/.test(rest)) throw new Error(`line ${i + 1}: unquoted value of "${key}" contains ": " — quote it (strict YAML parsers reject this and the runtime drops the agent)`);
      parent[key] = scalar(rest);
    }
  }
  return { data: root, body: m[2] };
}
function scalar(s) {
  const t = s.trim();
  if (/^"(.*)"$/.test(t)) return t.slice(1, -1);
  if (/^'(.*)'$/.test(t)) return t.slice(1, -1);
  if (t === "true") return true;
  if (t === "false") return false;
  return t;
}
// Plugin agents name Genesis tools with the plugin prefix (mcp__plugin_genesis_genesis-actions__…); the catalog uses the plain form.
const toolList = (v) => (Array.isArray(v) ? v : typeof v === "string" ? v.split(",") : [String(v)]).map((s) => plainTool(String(s).trim())).filter(Boolean);

// ---------- validation ----------
function walkKeys(obj, visit, trail = []) {
  if (!obj || typeof obj !== "object") return;
  for (const [k, v] of Object.entries(obj)) { visit(k, [...trail, k].join(".")); walkKeys(v, visit, [...trail, k]); }
}
const isStr = (v, max) => typeof v === "string" && v.trim().length > 0 && v.length <= max;
function strList(v, { max = LIMITS.list, item = LIMITS.listItem, min = 1 } = {}) {
  if (!Array.isArray(v)) return `must be a list`;
  if (v.length < min) return `must list at least ${min}`;
  if (v.length > max) return `lists more than ${max} entries`;
  if (!v.every((s) => isStr(s, item))) return `every entry must be a non-empty string of at most ${item} characters`;
  if (new Set(v).size !== v.length) return `contains duplicates`;
  return null;
}

export function validateRole(def, { id, file, activation, capabilities, skillIds }) {
  const problems = [];
  const fm = def.data ?? {};
  const g = fm.genesis;
  const p = (msg) => problems.push(msg);
  for (const k of Object.keys(fm)) if (!ROLE_TOP_KEYS.has(k)) p(`unexpected top-level key "${k}": only ${[...ROLE_TOP_KEYS].join(", ")} are allowed`);
  walkKeys(fm, (k, trail) => { if (PERMISSION_KEYS.has(k.toLowerCase())) p(`forbidden key "${trail}": a definition cannot carry permission grants`); });
  if (fm.name !== id) p(`name "${fm.name}" must equal the file name "${id}"`);
  if (!ID_RE.test(id)) p(`id "${id}" must match ${ID_RE}`);
  if (id === "atlas") p(`id "atlas" is the main-session sentinel and cannot name a role`);
  if (!isStr(fm.description, LIMITS.description)) p(`description is required (≤${LIMITS.description} chars)`);
  if (fm.model !== undefined && !MODELS.has(fm.model)) p(`model "${fm.model}" is not one of ${[...MODELS].join("|")}`);
  if (!g || typeof g !== "object" || Array.isArray(g)) { p("missing genesis: block"); return problems; }
  if (g.kind !== "role") p(`genesis.kind must be "role" (got "${g.kind}")`);
  if (g.role_id !== undefined && g.role_id !== id) p(`genesis.role_id "${g.role_id}" must equal "${id}"`);
  if (!isStr(g.display_name, LIMITS.text)) p("genesis.display_name is required");
  if (!STATUSES.includes(g.status)) p(`genesis.status must be one of ${STATUSES.join("|")}`);
  if (typeof g.specialist !== "boolean") p("genesis.specialist must be true or false");
  if (!isStr(g.version, 20) || !SEMVER_RE.test(g.version)) p("genesis.version must be semver (x.y.z)");
  const capErr = strList(g.capabilities); if (capErr) p(`genesis.capabilities ${capErr}`);
  else for (const c of g.capabilities) if (!capabilities.has(c)) p(`unknown capability "${c}" (not in registry/capabilities.json)`);
  const ttErr = strList(g.task_types); if (ttErr) p(`genesis.task_types ${ttErr}`);
  else for (const t of g.task_types) if (!ID_RE.test(t)) p(`task type "${t}" must match ${ID_RE}`);
  const rsErr = strList(g.required_skills ?? [], { min: 0 }); if (rsErr) p(`genesis.required_skills ${rsErr}`);
  else for (const s of g.required_skills ?? []) if (!skillIds.has(s)) p(`required skill "${s}" is not a valid skill in registry/skills`);
  if (!isStr(g.expected_output, LIMITS.text)) p("genesis.expected_output is required");
  if (!isStr(g.escalation, LIMITS.text)) p("genesis.escalation is required");
  const limErr = strList(g.limitations ?? [], { min: g.specialist === true ? 1 : 0 }); if (limErr) p(`genesis.limitations ${limErr}`);
  if (!g.constraints || typeof g.constraints !== "object" || Array.isArray(g.constraints)) p("genesis.constraints block is required");
  else {
    const c = g.constraints;
    if (!["none", "company"].includes(c.write_scope)) p(`constraints.write_scope must be none|company`);
    if (!["none", "read"].includes(c.network)) p(`constraints.network must be none|read`);
    if (c.max_turns !== undefined && !(Number.isInteger(Number(c.max_turns)) && Number(c.max_turns) > 0 && Number(c.max_turns) <= 200)) p("constraints.max_turns must be an integer 1..200");
    if (typeof c.spawns_agents !== "boolean" || c.spawns_agents) p("constraints.spawns_agents must be false");
  }
  if (!g.provenance || typeof g.provenance !== "object") p("genesis.provenance block is required");
  else {
    const pr = g.provenance;
    if (!["core", "community"].includes(pr.source)) p("provenance.source must be core|community");
    if (g.status === "approved") {
      if (!isStr(pr.approved_by, LIMITS.text)) p("an approved definition must name provenance.approved_by");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(String(pr.approved_on ?? ""))) p("an approved definition must carry provenance.approved_on (YYYY-MM-DD)");
      if (pr.approved_by === id || pr.approved_by === g.display_name) p("a definition cannot approve itself");
      if (pr.source === "community" && !isStr(pr.review, LIMITS.text)) p("an approved community definition must reference its review (provenance.review)");
    }
  }
  // Tools: a closed catalog, and a narrower one for specialists.
  const tools = fm.tools === undefined ? [] : toolList(fm.tools);
  if (fm.tools === undefined) p("tools: is required (an explicit allow-list; omitting it would inherit every tool)");
  for (const t of tools) {
    if (!KNOWN_TOOLS.has(t)) p(`tool "${t}" is not in the permitted tool catalog`);
    else if (g.specialist === true && !SPECIALIST_TOOLS.has(t)) p(`tool "${t}" is not permitted for a specialist (read-only tools only)`);
  }
  const disallowed = fm.disallowedTools === undefined ? [] : toolList(fm.disallowedTools);
  for (const t of MUST_DISALLOW) if (!disallowed.includes(t)) p(`disallowedTools must include ${t}`);
  if (g.specialist === true && g.constraints?.write_scope === "company") p("a specialist cannot have write_scope company");
  if (g.specialist === true && tools.some((t) => ["Write", "Edit"].includes(t))) p("a specialist cannot list Write or Edit");
  if (g.constraints && g.constraints.write_scope === "none" && tools.some((t) => ["Write", "Edit"].includes(t))) p("write_scope none contradicts Write/Edit in tools");
  if (g.constraints && g.constraints.network === "none" && tools.some((t) => ["WebSearch", "WebFetch"].includes(t))) p("network none contradicts WebSearch/WebFetch in tools");
  if (g.tools !== undefined || g.disallowedTools !== undefined) p("genesis.tools / genesis.disallowedTools are not allowed: the runtime tool list is the only tool list");
  if (activation === "staged" && g.specialist !== true) p("only specialists may be staged under registry/specialists");
  return problems;
}

export function validateSkill(def, { id, capabilities }) {
  const problems = []; const p = (m) => problems.push(m);
  const fm = def.data ?? {}; const g = fm.genesis;
  for (const k of Object.keys(fm)) if (!SKILL_TOP_KEYS.has(k)) p(`unexpected top-level key "${k}": only ${[...SKILL_TOP_KEYS].join(", ")} are allowed`);
  walkKeys(fm, (k, trail) => { if (SKILL_FORBIDDEN_KEYS.has(k.toLowerCase())) p(`forbidden key "${trail}": installing a skill cannot grant tools or permissions`); });
  if (fm.name !== id) p(`name "${fm.name}" must equal the file name "${id}"`);
  if (!ID_RE.test(id)) p(`id "${id}" must match ${ID_RE}`);
  if (!isStr(fm.description, LIMITS.description)) p("description is required");
  if (!g || typeof g !== "object" || Array.isArray(g)) { p("missing genesis: block"); return problems; }
  if (g.kind !== "skill") p(`genesis.kind must be "skill"`);
  if (!isStr(g.display_name, LIMITS.text)) p("genesis.display_name is required");
  if (!STATUSES.includes(g.status)) p(`genesis.status must be one of ${STATUSES.join("|")}`);
  if (!isStr(g.version, 20) || !SEMVER_RE.test(g.version)) p("genesis.version must be semver");
  const capErr = strList(g.capabilities); if (capErr) p(`genesis.capabilities ${capErr}`);
  else for (const c of g.capabilities) if (!capabilities.has(c)) p(`unknown capability "${c}"`);
  if (!g.provenance || !["core", "community"].includes(g.provenance.source)) p("provenance.source must be core|community");
  if (!(def.body ?? "").trim()) p("a skill must have a method body");
  return problems;
}

// ---------- loading ----------
// Walks a definition directory the way the runtime does (recursively) and refuses what the registry cannot
// vouch for: a file in a subdirectory, a symlink, or a non-.md entry is reported as a problem rather than
// skipped, because the runtime would still load a nested or symlinked agent file.
function readDefs(dir, activation, { skipDir = null } = {}) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const anomaly = (file, id, msg) => out.push({ id, file, activation, parsed: null, parseError: null, anomaly: msg });
  const walk = (d, depth) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(d, ent.name); const id = ent.name.replace(/\.md$/, "");
      if (ent.isSymbolicLink()) { anomaly(file, id, "symlink: the registry only vouches for regular files"); continue; }
      if (ent.isDirectory()) { if (skipDir && depth === 0 && path.resolve(file) === path.resolve(skipDir)) continue; walk(file, depth + 1); continue; }
      if (!ent.isFile()) { anomaly(file, id, "not a regular file"); continue; }
      if (ent.name.startsWith(".")) continue;
      if (!ent.name.endsWith(".md")) { anomaly(file, id, "not a .md definition"); continue; }
      if (depth > 0) { anomaly(file, id, "nested definition: the runtime would load it but the registry only accepts top-level files"); continue; }
      let parsed = null, parseError = null;
      try { parsed = parseFrontmatter(fs.readFileSync(file, "utf8")); } catch (e) { parseError = e.message; }
      out.push({ id, file, activation, parsed, parseError });
    }
  };
  walk(dir, 0);
  return out;
}
// ---------- activated copies (ADR-006) ----------
// An activated copy is the staged definition with exactly one `maxTurns: N` line inserted immediately before
// the closing frontmatter delimiter. These two helpers are the only transformation the registry knows about,
// so a copy that differs in any other way is refused rather than trusted.
export function injectMaxTurns(src, n) {
  if (!Number.isInteger(n) || n < 1 || n > 1000) throw new Error(`maxTurns must be an integer in 1..1000, got ${n}`);
  const m = /^(---\r?\n[\s\S]*?)(\r?\n---\r?\n)/.exec(src);
  if (!m) throw new Error("missing frontmatter block");
  if (/^maxTurns:/m.test(m[1])) throw new Error("definition already carries maxTurns");
  return m[1] + `\nmaxTurns: ${n}` + src.slice(m[1].length);
}
export function stripInjectedMaxTurns(src) {
  const m = /^(---\r?\n[\s\S]*?)(\r?\nmaxTurns: \d+)(\r?\n---\r?\n)/.exec(src);
  if (!m) return { src, maxTurns: null };
  return { src: m[1] + src.slice(m[1].length + m[2].length), maxTurns: Number(m[2].trim().slice("maxTurns:".length)) };
}
function readActivated(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(dir, ent.name); const id = ent.name.replace(/\.md$/, "");
    if (ent.name.startsWith(".")) continue; // the server's temp files during an atomic write
    if (ent.isSymbolicLink()) { out.push({ id, file, anomaly: "symlink in the activation directory" }); continue; }
    if (ent.isDirectory()) { out.push({ id, file, anomaly: "subdirectory in the activation directory: the runtime would load it" }); continue; }
    if (!ent.isFile() || !ent.name.endsWith(".md")) { out.push({ id, file, anomaly: "not a .md definition" }); continue; }
    out.push({ id, file, src: fs.readFileSync(file, "utf8") });
  }
  return out;
}

export function loadCapabilities(file) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  const out = new Map();
  for (const [id, v] of Object.entries(raw)) {
    if (id.startsWith("_")) continue;
    if (!ID_RE.test(id) || !v || typeof v.label !== "string" || !Array.isArray(v.keywords)) throw new Error(`capabilities.json: invalid entry "${id}"`);
    out.set(id, { id, label: v.label, keywords: v.keywords.map((k) => String(k).toLowerCase()) });
  }
  return out;
}

// Returns a validated, read-only snapshot of the registry. Every excluded definition is listed in
// `problems` with its reasons; duplicates exclude *all* bearers of the id (fail closed).
export function loadRegistry(dirs = DEFAULT_DIRS) {
  const d = { ...DEFAULT_DIRS, ...dirs };
  if (!dirs.activated) d.activated = path.join(d.active, "genesis-active");
  const capabilities = loadCapabilities(d.capabilities);
  const problems = [];
  const skills = new Map();
  const skillDefs = readDefs(d.skills, "skill");
  const dupSkills = dupes(skillDefs.map((x) => x.id));
  for (const s of skillDefs) {
    const errs = s.anomaly ? [s.anomaly] : s.parseError ? [`parse error: ${s.parseError}`] : validateSkill(s.parsed, { id: s.id, capabilities });
    if (dupSkills.has(s.id)) errs.push(`duplicate skill id "${s.id}"`);
    if (errs.length) { problems.push({ kind: "skill", id: s.id, file: rel(s.file), problems: errs }); continue; }
    const g = s.parsed.data.genesis;
    skills.set(s.id, { id: s.id, kind: "skill", display_name: g.display_name, description: s.parsed.data.description, version: g.version, status: g.status,
      capabilities: g.capabilities, provenance: g.provenance, file: rel(s.file) });
  }
  const roles = new Map();
  const roleDefs = [...readDefs(d.active, "active", { skipDir: d.activated }), ...readDefs(d.staged, "staged")];
  const dupRoles = dupes(roleDefs.map((x) => x.id));
  const validSkillIds = new Set([...skills.values()].filter((s) => s.status === "approved").map((s) => s.id));
  for (const r of roleDefs) {
    const errs = r.anomaly ? [r.anomaly] : r.parseError ? [`parse error: ${r.parseError}`] : validateRole(r.parsed, { id: r.id, file: r.file, activation: r.activation, capabilities, skillIds: validSkillIds });
    if (dupRoles.has(r.id)) errs.push(`duplicate role id "${r.id}" (defined in more than one place; all copies are excluded)`);
    if (errs.length) { problems.push({ kind: "role", id: r.id, file: rel(r.file), activation: r.activation, problems: errs }); continue; }
    const fm = r.parsed.data; const g = fm.genesis;
    roles.set(r.id, {
      id: r.id, kind: "role", display_name: g.display_name, description: fm.description, version: g.version, status: g.status,
      specialist: g.specialist, activation: r.activation, model: fm.model ?? "inherit",
      capabilities: g.capabilities, required_skills: g.required_skills ?? [], task_types: g.task_types,
      tools: toolList(fm.tools), disallowed_tools: toolList(fm.disallowedTools ?? []),
      constraints: { write_scope: g.constraints.write_scope, network: g.constraints.network, max_turns: g.constraints.max_turns === undefined ? null : Number(g.constraints.max_turns), spawns_agents: false },
      limitations: g.limitations ?? [], expected_output: g.expected_output, escalation: g.escalation, provenance: g.provenance, file: rel(r.file),
      activated: false, activated_file: null, activated_max_turns: null,
    });
  }
  // Activated copies: each must correspond to a valid staged specialist and be that file plus one maxTurns line.
  // Anything else excludes the role it names (fail closed) and is reported; nothing is repaired or deleted here.
  for (const a of readActivated(d.activated)) {
    const problem = (msg) => { problems.push({ kind: "role", id: a.id, file: rel(a.file), activation: "activated", problems: [msg] }); roles.delete(a.id); };
    if (a.anomaly) { problem(a.anomaly); continue; }
    const role = roles.get(a.id);
    const stagedDef = roleDefs.find((x) => x.id === a.id && x.activation === "staged" && !x.anomaly);
    if (!role || !stagedDef || role.activation !== "staged") { problem("activated copy without a valid staged definition (or the id belongs to an active core role)"); continue; }
    const { src, maxTurns } = stripInjectedMaxTurns(a.src);
    if (maxTurns === null || src !== fs.readFileSync(stagedDef.file, "utf8")) { problem("activated copy differs from the staged definition (only an injected maxTurns line is permitted)"); continue; }
    roles.set(a.id, { ...role, activated: true, activated_file: rel(a.file), activated_max_turns: maxTurns });
  }
  const snapshot = { roles: [...roles.values()], skills: [...skills.values()], problems };
  const registry_hash = "reg:" + sha256(canonical(snapshot)).slice(0, 24);
  return Object.freeze({ ...snapshot, capabilities, registry_hash, dirs: d });
}
const rel = (f) => path.relative(REG_ROOT, f);
function dupes(ids) { const seen = new Set(), out = new Set(); for (const i of ids) { if (seen.has(i)) out.add(i); seen.add(i); } return out; }

// ---------- discovery ----------
export const selectable = (r) => r.status === "approved";
export function listRoles(reg, { specialists_only = false, include_unapproved = false } = {}) {
  return reg.roles.filter((r) => (!specialists_only || r.specialist) && (include_unapproved || selectable(r)));
}
export function findByCapability(reg, capability) {
  if (!reg.capabilities.has(capability)) return { error: `unknown capability "${capability}"`, known: [...reg.capabilities.keys()] };
  return { capability: reg.capabilities.get(capability), roles: reg.roles.filter((r) => selectable(r) && r.capabilities.includes(capability)), skills: reg.skills.filter((s) => s.status === "approved" && s.capabilities.includes(capability)) };
}

// Infers capabilities from free text by matching the *controlled* keyword list in capabilities.json.
// Definition text (descriptions, limitations) is never consulted, so text inside a definition cannot
// bid for selection. Matches are returned with the keywords that produced them.
export function inferCapabilities(reg, task) {
  const t = ` ${String(task ?? "").toLowerCase().replace(/[^a-z0-9$%]+/g, " ")} `;
  const hits = [];
  for (const c of reg.capabilities.values()) {
    const kws = c.keywords.filter((k) => t.includes(` ${k.replace(/[^a-z0-9$%]+/g, " ")} `));
    if (kws.length) hits.push({ capability: c.id, keywords: kws });
  }
  return hits;
}

// Ranked shortlist with transparent reasons. Tiers, not scores:
//   strong  — every required capability is covered (and the task type, if one was given)
//   partial — some required capabilities are covered, some are missing
//   weak    — no required capability is covered, but the task type or an inferred capability is
// Within a tier: more matched, then fewer missing, then id (deterministic). No numbers are reported
// because none would mean anything beyond these set comparisons.
export function selectRoles(reg, { task = "", required_capabilities = [], task_type = null, max = 5 } = {}) {
  const unknown = required_capabilities.filter((c) => !reg.capabilities.has(c));
  if (unknown.length) return { error: `unknown capabilities: ${unknown.join(", ")}`, known: [...reg.capabilities.keys()] };
  const inferred = inferCapabilities(reg, task);
  const stated = [...new Set(required_capabilities)];
  // Requirements are the stated capabilities; when none are stated, the capabilities inferred from the
  // task text stand in for them and the result says so (basis: "inferred") — a hint, not a measurement.
  const basis = stated.length ? "stated" : inferred.length ? "inferred" : "task_type";
  const required = stated.length ? stated : inferred.map((h) => h.capability);
  const optional = stated.length ? inferred.map((h) => h.capability).filter((c) => !required.includes(c)) : [];
  if (!required.length && !task_type) {
    return { error: "no requirements: name required_capabilities, a task_type, or describe the task with recognisable terms", known: [...reg.capabilities.keys()] };
  }
  const candidates = [];
  for (const r of reg.roles) {
    if (!selectable(r)) continue;
    const matched = required.filter((c) => r.capabilities.includes(c));
    const missing = required.filter((c) => !r.capabilities.includes(c));
    const optional_matched = optional.filter((c) => r.capabilities.includes(c));
    const type_match = task_type ? r.task_types.includes(task_type) : null;
    let tier = null;
    if (required.length && !missing.length && type_match !== false) tier = "strong";
    else if (!required.length && type_match === true) tier = "strong";
    else if (matched.length) tier = "partial";
    else if (type_match === true || optional_matched.length) tier = "weak";
    if (!tier) continue;
    const reasons = [];
    if (matched.length) reasons.push(`covers ${basis === "inferred" ? "inferred" : "required"}: ${matched.join(", ")}`);
    if (missing.length) reasons.push(`missing ${basis === "inferred" ? "inferred" : "required"}: ${missing.join(", ")}`);
    if (optional_matched.length) reasons.push(`also covers (inferred from task text): ${optional_matched.join(", ")}`);
    if (type_match === true) reasons.push(`task type "${task_type}" is listed`);
    if (type_match === false) reasons.push(`task type "${task_type}" is not listed`);
    reasons.push(r.activation === "active" ? "active: spawnable now" : r.activated ? "staged: approved and currently activated for a recruited instance" : "staged: approved but not activated (activation is a reviewed step: request_specialist → review_recruitment → activate_specialist)");
    candidates.push({ role_id: r.id, display_name: r.display_name, specialist: r.specialist, activation: r.activation, tier, matched, missing, optional_matched, type_match, reasons });
  }
  const order = (t) => MATCH_TIERS.indexOf(t);
  candidates.sort((a, b) => order(a.tier) - order(b.tier) || b.matched.length - a.matched.length || a.missing.length - b.missing.length || (b.type_match === true) - (a.type_match === true) || b.optional_matched.length - a.optional_matched.length || a.role_id.localeCompare(b.role_id));
  const covered = new Set(reg.roles.filter(selectable).flatMap((r) => r.capabilities));
  const gaps = required.filter((c) => !covered.has(c));
  const shortlist = candidates.slice(0, max);
  const none_suitable = !shortlist.some((c) => c.tier === "strong");
  const caveat = basis === "inferred" ? "requirements were inferred from task text by keyword; confirm them before acting" : null;
  return {
    registry_hash: reg.registry_hash,
    requirements: { basis, required, task_type, inferred },
    shortlist, none_suitable, gaps, caveat,
    recommendation: shortlist[0]?.tier === "strong" ? shortlist[0].role_id : null,
    message: none_suitable
      ? (shortlist.length ? `no approved role covers every ${basis === "inferred" ? "inferred" : "stated"} requirement; best partial match is ${shortlist[0].role_id}` : "no approved role matches these requirements")
      : `${shortlist[0].role_id} covers every ${basis === "inferred" ? "inferred" : "stated"} requirement`,
  };
}
