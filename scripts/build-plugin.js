#!/usr/bin/env node
// npm run build: writes plugin/, the Claude Code plugin users install. Everything in it is generated from the
// sources in this repository; edit the sources, never plugin/ by hand (`npm test` fails if plugin/ is stale).
//
//   plugin/.claude-plugin/plugin.json   the manifest
//   plugin/skills/start, skills/status  /genesis:start <idea> and /genesis:status (from .claude/skills/genesis*)
//   plugin/agents/*.md                  the nine role agents, with Genesis tools under the plugin's tool names
//   plugin/server/actions.mjs           the action server, bundled with its two dependencies (no npm install)
//   plugin/hooks/*.mjs, hooks.json      the gate, guard and logging hooks, bundled
//   plugin/.mcp.json                    starts the server
//   plugin/gates.json, plugin/registry/ trust levels and the specialist catalogue
//
// Pass --out DIR to build somewhere else (the freshness test does).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outArg = process.argv.indexOf("--out");
const OUT = outArg > 0 ? path.resolve(process.argv[outArg + 1]) : path.join(ROOT, "plugin");
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

// Claude Code names a plugin's MCP tools mcp__plugin_<plugin>_<server>__<tool>; an agent's tools: list must use that.
const PLUGIN_TOOLS = (s) => s.replaceAll("mcp__genesis-actions__", "mcp__plugin_genesis_genesis-actions__");
const write = (rel, data) => { const p = path.join(OUT, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, data); };
const copyTree = (from, to, map = (s) => s) => {
  for (const e of fs.readdirSync(from, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const src = path.join(from, e.name), rel = path.join(to, e.name);
    if (e.isDirectory()) copyTree(src, rel, map);
    else if (e.name.endsWith(".md")) write(rel, map(fs.readFileSync(src, "utf8")));
    else write(rel, fs.readFileSync(src));
  }
};

fs.rmSync(OUT, { recursive: true, force: true });

// 1. manifest
write(".claude-plugin/plugin.json", JSON.stringify({
  name: "genesis",
  version: pkg.version,
  description: "Build and sell a business from one sentence with a team of AI agents that cannot go rogue: every action that leaves your machine waits for your approval, spending has a cap, and everything is kept in a tamper-evident log.",
  author: { name: "mhr202" },
  homepage: "https://github.com/mhr202/genesis",
  repository: "https://github.com/mhr202/genesis",
  license: "MIT",
  keywords: ["agents", "business", "approvals", "audit-log", "human-in-the-loop"],
}, null, 2) + "\n");

// 2. skills: /genesis:start and /genesis:status
const skill = (src, name) => fs.readFileSync(path.join(ROOT, ".claude", "skills", src, "SKILL.md"), "utf8").replace(/^name: .*$/m, `name: ${name}`);
write("skills/start/SKILL.md", skill("genesis", "start"));
write("skills/status/SKILL.md", skill("genesis-status", "status"));

// 3. agents: the role definitions only (genesis-active/ holds a project's activated specialists, never shipped)
for (const f of fs.readdirSync(path.join(ROOT, ".claude", "agents")).filter((f) => f.endsWith(".md")).sort())
  write(path.join("agents", f), PLUGIN_TOOLS(fs.readFileSync(path.join(ROOT, ".claude", "agents", f), "utf8")));

// 4. trust levels and the specialist catalogue (specialists are activated into the project as plugin-tool users too)
write("gates.json", fs.readFileSync(path.join(ROOT, "gates.json")));
copyTree(path.join(ROOT, "registry"), "registry", PLUGIN_TOOLS);

// 5. bundles
const HOOKS = ["gate", "guard", "log", "agent", "context"];
const result = await esbuild.build({
  absWorkingDir: ROOT,
  entryPoints: [{ in: "mcp/actions.js", out: "server/actions" }, ...HOOKS.map((h) => ({ in: `.claude/hooks/${h}.js`, out: `hooks/${h}` }))],
  outdir: OUT, outExtension: { ".js": ".mjs" },
  bundle: true, platform: "node", format: "esm", target: "node22",
  // A few dependencies are CommonJS inside; give them a require() in an ES module.
  banner: { js: 'import { createRequire as __genesisRequire } from "node:module"; const require = __genesisRequire(import.meta.url);' },
  legalComments: "eof", metafile: true, logLevel: "warning",
});

// 6. licences of everything bundled
const pkgs = new Set();
for (const input of Object.keys(result.metafile.inputs)) {
  const m = input.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//);
  if (m) pkgs.add(m[1]);
}
let notices = "Genesis bundles the following packages. Their licences follow.\n";
for (const name of [...pkgs].sort()) {
  const dir = path.join(ROOT, "node_modules", name);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const lic = fs.readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
  notices += `\n---\n${name}@${meta.version} (${meta.license})\n\n${lic ? fs.readFileSync(path.join(dir, lic), "utf8").trim() : "(no licence file shipped)"}\n`;
}
write("THIRD_PARTY_LICENSES.txt", notices);
write("LICENSE", fs.readFileSync(path.join(ROOT, "LICENSE")));

// 7. wiring: the server and the hooks
const node = (file) => `node --no-warnings "\${CLAUDE_PLUGIN_ROOT}/${file}"`;
write(".mcp.json", JSON.stringify({ mcpServers: { "genesis-actions": { command: "node", args: ["--no-warnings", "${CLAUDE_PLUGIN_ROOT}/server/actions.mjs"] } } }, null, 2) + "\n");
const TOOLS = "mcp__plugin_genesis_genesis-actions__.*";
const hook = (file, matcher) => ({ ...(matcher ? { matcher } : {}), hooks: [{ type: "command", command: node(`hooks/${file}.mjs`) }] });
write("hooks/hooks.json", JSON.stringify({ hooks: {
  PreToolUse: [hook("gate", TOOLS), hook("guard", "Bash|Write|Edit|MultiEdit|NotebookEdit"), hook("agent", "Agent|Task|TaskStop|SendMessage")],
  PostToolUse: [hook("log", TOOLS), hook("agent", "Agent|Task|TaskStop|SendMessage")],
  PostToolUseFailure: [hook("log", TOOLS), hook("agent", "Agent|Task|SendMessage")],
  SubagentStart: [hook("log")], SubagentStop: [hook("log")], Stop: [hook("log")], SessionEnd: [hook("log")],
  UserPromptSubmit: [hook("context")],
} }, null, 2) + "\n");

if (!process.argv.includes("--quiet")) console.log(`built ${path.relative(process.cwd(), OUT) || "."} (genesis ${pkg.version}; bundled: ${[...pkgs].sort().join(", ")})`);
