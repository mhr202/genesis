#!/usr/bin/env node
// npm run board: start the board on this machine and open the Morning Desk, already signed in.
// Development mode: the board runs as you, on 127.0.0.1 only. The sign-in link carries the board's token, so it is
// printed here in your own terminal and never logged anywhere else. Pass --no-open to only print it.
import "../mcp/env.js";
import fs from "node:fs";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.GENESIS_PORT || 4747);
const env = { ...process.env, GENESIS_DASHBOARD_MODE: process.env.GENESIS_DASHBOARD_MODE || "development" };
const tokenFile = path.join(process.env.GENESIS_TOKEN_DIR || process.env.GENESIS_STATE_DIR || path.join(ROOT, ".genesis"), "dashboard.token");

const child = spawn(process.execPath, ["--no-warnings", path.join(ROOT, "dashboard", "server.js")], { env, stdio: ["ignore", "pipe", "inherit"] });
child.stdout.on("data", (d) => {
  process.stdout.write(d);
  if (!/→ http:\/\/[^\s]+\/auth/.test(String(d))) return;
  let token = null;
  try { token = fs.readFileSync(tokenFile, "utf8").trim(); } catch { /* service mode keeps it elsewhere */ }
  if (!token) return console.log("  (the sign-in token is not in this folder: you are running a service-mode board)");
  const link = `http://127.0.0.1:${PORT}/auth?t=${token}&next=%2Fdesk`;
  console.log(`\n  Your Morning Desk: ${link}\n  (this link signs you in; keep it to yourself)\n`);
  if (!process.argv.includes("--no-open")) execFile(process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open", [link], () => {});
});
child.on("exit", (code) => {
  if (code) console.error(`\nThe board stopped (exit ${code}). If port ${PORT} is busy, set GENESIS_PORT in .env to a free port.`);
  process.exit(code ?? 0);
});
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
