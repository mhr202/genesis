// Regression coverage for docs/deploy/dashboard-service/verify-isolation.sh.
//
// The instrument's historical defect (Phase 4.9s operational verification) was that step [1] used
// `[ -e "$TOKEN_FILE" ]`, which is false BOTH when the token is missing AND when its 0700 parent
// directory cannot be traversed by the founder's uid — so a correctly-hardened install was misreported
// as "token not present yet" (exit 2) and the forbidden-read assertion was never reached.
//
// These tests pin the fix: the classifier must distinguish an ACTUAL open() that fails with ENOENT
// (genuinely missing, parent traversable) from one that fails with EACCES (parent or file protected).
// They shell out to the script's own `--self-test` and `--classify` subcommands so the production code
// path is exercised, not a reimplementation. No install, no sudo, no network.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, chmodSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "docs",
  "deploy",
  "dashboard-service",
  "verify-isolation.sh",
);

const runningAsRoot = process.getuid && process.getuid() === 0;

function classify(file) {
  return execFileSync("bash", [SCRIPT, "--classify", file], { encoding: "utf8" }).trim();
}

test("verify-isolation.sh has valid bash syntax", () => {
  const r = spawnSync("bash", ["-n", SCRIPT], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
});

test("--self-test passes: the EACCES/ENOENT distinction holds", { skip: runningAsRoot }, () => {
  const r = spawnSync("bash", [SCRIPT, "--self-test"], { encoding: "utf8" });
  assert.equal(r.status, 0, `self-test failed:\n${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /SELF-TEST: PASS/);
});

test("classifier distinguishes the four credential-access states", { skip: runningAsRoot }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "verifyiso-"));
  try {
    // (A) traversable dir, file absent → ENOENT → STATE_MISSING
    mkdirSync(path.join(dir, "a"));
    assert.equal(classify(path.join(dir, "a", "dashboard.token")), "STATE_MISSING");

    // (B) parent dir not traversable, file present → EACCES@dir → STATE_PARENT_PROTECTED
    //     (the exact shape of the real 0700 service dir — must NOT look like "missing")
    mkdirSync(path.join(dir, "b"));
    writeFileSync(path.join(dir, "b", "dashboard.token"), "");
    chmodSync(path.join(dir, "b"), 0o000);
    assert.equal(classify(path.join(dir, "b", "dashboard.token")), "STATE_PARENT_PROTECTED");
    chmodSync(path.join(dir, "b"), 0o700);

    // (C) traversable dir, file unreadable → EACCES@file, sentinel ENOENT → STATE_FILE_PROTECTED
    mkdirSync(path.join(dir, "c"));
    writeFileSync(path.join(dir, "c", "dashboard.token"), "");
    chmodSync(path.join(dir, "c", "dashboard.token"), 0o000);
    assert.equal(classify(path.join(dir, "c", "dashboard.token")), "STATE_FILE_PROTECTED");

    // (D) readable file → READABLE → STATE_READABLE (boundary fails)
    mkdirSync(path.join(dir, "d"));
    writeFileSync(path.join(dir, "d", "dashboard.token"), "not-a-real-token");
    assert.equal(classify(path.join(dir, "d", "dashboard.token")), "STATE_READABLE");
  } finally {
    try { chmodSync(path.join(dir, "b"), 0o700); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the critical invariant: ENOENT (missing) is NOT the same label as EACCES@dir (parent-protected)", { skip: runningAsRoot }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), "verifyiso-"));
  try {
    mkdirSync(path.join(dir, "present"));
    const missing = classify(path.join(dir, "present", "dashboard.token")); // ENOENT

    mkdirSync(path.join(dir, "locked"));
    writeFileSync(path.join(dir, "locked", "dashboard.token"), "");
    chmodSync(path.join(dir, "locked"), 0o000);
    const protectedParent = classify(path.join(dir, "locked", "dashboard.token")); // EACCES@dir
    chmodSync(path.join(dir, "locked"), 0o700);

    assert.equal(missing, "STATE_MISSING");
    assert.equal(protectedParent, "STATE_PARENT_PROTECTED");
    assert.notEqual(missing, protectedParent, "a protected parent dir must not be classified as a missing file");
  } finally {
    try { chmodSync(path.join(dir, "locked"), 0o700); } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});
