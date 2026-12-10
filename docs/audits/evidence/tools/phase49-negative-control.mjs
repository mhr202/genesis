// Phase 4.9 §6 — the negative control for the security harness.
//
// A security suite that reports 324 of 324 passing tells you nothing until you know it can fail. This tool
// makes a throwaway copy of dashboard/server.js with three guards deliberately removed, runs the same
// phase49-security.mjs against the copy, and deletes it. The expected result is a specific set of failures:
// if the suite still passes with the guards gone, the suite is decoration.
//
//   node docs/audits/evidence/tools/phase49-negative-control.mjs <dir> <report.json>
//
// The project's own dashboard/server.js is never written to. The copy must live inside dashboard/ because
// server.js resolves ROOT from its own location and imports ../mcp/*, so a copy anywhere else would not run.
// It is dot-prefixed, removed in a finally block, and git-ignored by the leading dot only incidentally — the
// removal is what keeps it out of a commit, so the filename is checked before writing and after deleting.
//
// EVIDENCE LABEL: [runtime - deliberately weakened copy, used to validate the instrument]
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const DIR = process.argv[2] ? path.resolve(process.argv[2]) : null;
const OUT = process.argv[3] ? path.resolve(process.argv[3]) : null;
if (!DIR || !OUT) { console.error("usage: node phase49-negative-control.mjs <dir> <report.json>"); process.exit(2); }

const REAL = path.join(PROJECT, "dashboard", "server.js");
const COPY = path.join(PROJECT, "dashboard", ".p49-negative-control-server.js");

// Each weakening names the guard it removes and the checks that must notice. An anchor that no longer matches
// is a hard failure: it means the guard was refactored and this control is silently testing nothing.
const WEAKENINGS = [
  { id: "W1", guard: "the /site realpath containment test",
    expect: "family 2 (symlink traversal) and the /site rows of family 4 must fail",
    from: '      if (real !== root && !real.startsWith(root + path.sep)) return send(403, "forbidden", "text/plain");',
    to: "      /* NEGATIVE CONTROL W1: containment check removed */" },
  { id: "W2", guard: "the refusal of a query-string token outside /auth",
    expect: "the four `?t= is not accepted` checks in family 7 must fail",
    from: "    const authed = tokenOk(presented(req));",
    to: '    const authed = tokenOk(presented(req)) || tokenOk(url.searchParams.get("t")); /* NEGATIVE CONTROL W2 */' },
  { id: "W3", guard: "the Object.hasOwn allowlist for next=",
    expect: "the next=__proto__ / constructor / toString checks in family 7 must fail",
    from: '      const to = Object.hasOwn(PAGES, next) ? next : "/mission";',
    to: '      const to = PAGES[next] ? next : "/mission"; /* NEGATIVE CONTROL W3 */' },
];

let src = fs.readFileSync(REAL, "utf8");
const applied = [];
for (const w of WEAKENINGS) {
  const hits = src.split(w.from).length - 1;
  if (hits !== 1) {
    console.error(`anchor ${w.id} matched ${hits} times, expected exactly 1.\n`
      + `The guard for ${w.guard} has moved or changed. Fix this control before trusting the suite.`);
    process.exit(1);
  }
  src = src.replace(w.from, w.to);
  applied.push({ id: w.id, guard: w.guard, expect: w.expect });
}

const HEADER = "// GENERATED, THROWAWAY, NEVER COMMITTED. A deliberately weakened copy of dashboard/server.js, used\n"
  + "// once to prove the Phase 4.9 §6 security checks can fail. Created and deleted by\n"
  + "// docs/audits/evidence/tools/phase49-negative-control.mjs. If you are reading this file, that tool crashed\n"
  + "// between writing and deleting it: delete it by hand and do not commit it.\n";

let report = null;
try {
  fs.writeFileSync(COPY, HEADER + src);
  console.log(`weakened copy at ${path.relative(PROJECT, COPY)} (${applied.map((a) => a.id).join(", ")})`);
  const run = spawnSync(process.execPath, [path.join(PROJECT, "docs", "audits", "evidence", "tools", "phase49-security.mjs"), DIR, OUT],
    { cwd: PROJECT, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GENESIS_P49_SERVER: COPY }, maxBuffer: 64 * 1024 * 1024 });
  if (run.status !== 0) { console.error(String(run.stderr)); process.exit(1); }
  report = JSON.parse(fs.readFileSync(OUT, "utf8"));
} finally {
  // The removal is what keeps this out of a commit, so it is not allowed to be skipped by an error above.
  try { fs.rmSync(COPY, { force: true }); } catch {}
  if (fs.existsSync(COPY)) console.error(`WARNING: could not remove ${COPY} — delete it by hand, do not commit it.`);
  else console.log("weakened copy removed");
}

// Annotate the report so it can never be mistaken for a clean run of the real server.
report.negative_control = {
  what_this_is: "phase49-security.mjs run against a deliberately weakened COPY of dashboard/server.js. The failures below are the point: they are what the suite is supposed to catch. This file is NOT a finding about the committed system.",
  real_server: path.relative(PROJECT, REAL),
  weakened_copy: path.relative(PROJECT, COPY) + " (deleted after the run)",
  weakenings: applied,
};
fs.writeFileSync(OUT, JSON.stringify(report, null, 1) + "\n");

const failedFamilies = Object.entries(report.families).filter(([, v]) => v.fail);
console.log(`\n  ${report.summary.total} checks: ${report.summary.pass} pass, ${report.summary.fail} FAIL, ${report.summary.leaks} with a leak`);
for (const [f, v] of failedFamilies) console.log(`   ${v.fail}/${v.total}  ${f}`);
console.log(`\nwrote ${OUT}`);
if (report.summary.fail === 0) {
  console.error("\nNEGATIVE CONTROL FAILED: three guards were removed and the suite still passed. The suite does not test what it claims.");
  process.exit(1);
}
console.log("negative control satisfied: removing the guards makes the suite fail.");
