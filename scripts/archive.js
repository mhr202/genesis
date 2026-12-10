#!/usr/bin/env node
// Archive the current run's evidence (.genesis/ and company/) into runs/<name>/ with a
// SHA-256 manifest. Copies only — never deletes or rewrites the source. Idempotent for a
// given name: refuses to overwrite an existing archive unless --force is given.
//
//   node scripts/archive.js --name 2026-11-01-baseline [--note "..."] [--force]

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCES = [".genesis", "company"];

export function archiveRun({ name, note = "", force = false } = {}) {
const dest = path.join(ROOT, "runs", name);
if (fs.existsSync(dest) && !force) throw new Error(`refusing to overwrite existing archive ${path.relative(ROOT, dest)} (use --force)`);

function walk(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p)); else if (e.isFile()) out.push(p);
  }
  return out;
}
const sha256 = (p) => crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");

const files = [];
for (const src of SOURCES) {
  const abs = path.join(ROOT, src);
  if (!fs.existsSync(abs)) continue;
  for (const f of walk(abs)) {
    const rel = path.relative(ROOT, f);
    const target = path.join(dest, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(f, target);
    const h = sha256(f);
    if (sha256(target) !== h) throw new Error(`copy verification failed for ${rel}`);
    files.push({ path: rel, sha256: h, bytes: fs.statSync(f).size });
  }
}
let git_commit = null;
try { git_commit = execSync("git rev-parse HEAD", { cwd: ROOT }).toString().trim(); } catch {}

const manifest = {
  name, created: new Date().toISOString(), git_commit, note,
  sources: SOURCES, file_count: files.length,
  files: files.sort((a, b) => a.path.localeCompare(b.path)),
};
fs.writeFileSync(path.join(dest, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
return { dest, manifest };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
  const name = opt("--name") || new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  try {
    const { dest, manifest } = archiveRun({ name, note: opt("--note") || "", force: args.includes("--force") });
    console.log(`archived ${manifest.file_count} files to ${path.relative(ROOT, dest)} (commit ${manifest.git_commit?.slice(0, 7) ?? "n/a"})`);
  } catch (e) { console.error(e.message); process.exit(2); }
}
