// Phase 4.9s — credential-fallback hardening regression (dashboard/server.js credential custody policy).
//
// Background. Before this, the dashboard resolved its credential directory as `GENESIS_TOKEN_DIR || STATE` and
// minted a live token into it unconditionally. An accidentally launched dashboard (no env set) silently created
// an *active* credential inside the agent-readable store directory — "one unset env var away" from undoing the
// Option A OS boundary. The hardened policy introduces two explicit startup modes:
//
//   service      (DEFAULT, fail-closed) — requires an explicit GENESIS_TOKEN_DIR that is OS-isolated from the
//                agent: it must exist, be owned by this process's own uid, be mode 0700, and have an agent
//                execution identity (GENESIS_AGENT_UID, else the store owner) whose uid DIFFERS from the
//                process uid. Any failure refuses startup and mints nothing.
//   development  (explicit opt-in) — preserves the historical `GENESIS_TOKEN_DIR || STATE` behaviour for
//                single-uid local dev and the test suite, but warns, every start, that there is no OS isolation.
//
// These tests drive the real module in child processes. They never run as root and never chown; GENESIS_AGENT_UID
// models same- vs different-uid custody deterministically. mkdtemp dirs are mode 0700 owned by the test uid —
// exactly the "isolated dir the service owns" that service mode demands, once a *different* agent uid is declared.
// No test reads, prints, or asserts on a raw token value; where a token must be exercised it is read from a file
// the test uid owns and used only as an opaque bearer credential, and every captured stream is scanned to prove
// no 64-hex token value leaked to stdout or stderr.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRV = path.join(PROJECT, "dashboard", "server.js");
const SELF_UID = process.getuid();
const OTHER_UID = SELF_UID + 4242;          // a uid that is NOT ours — stands in for a distinct service identity
const HEX64 = /\b[0-9a-f]{64}\b/;           // the exact shape of a minted token (32 random bytes, hex-encoded)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function tmp(prefix = "credfb-") { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function tokenAt(dir) { return path.join(dir, "dashboard.token"); }

// Build a child env from a scrubbed base so a GENESIS_* var in the outer test runner can never make a case
// pass or fail by accident — every test states its own environment in full.
function childEnv(overrides) {
  const base = { ...process.env };
  for (const k of Object.keys(base)) if (k.startsWith("GENESIS_")) delete base[k];
  return { ...base, ...overrides };
}

// Load the module in a child WITHOUT listening (loadToken still runs at import, so a mint still happens when the
// policy allows one). A service-mode refusal throws at import → non-zero exit, "READY" never printed.
function tryLoad(overrides) {
  const script = `await import(${JSON.stringify("file://" + SRV)}); console.log("READY"); process.exit(0);`;
  const r = spawnSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script],
    { env: childEnv(overrides), encoding: "utf8", timeout: 20000 });
  return { code: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function freePort() {
  return new Promise((res, rej) => {
    const s = net.createServer();
    s.once("error", rej);
    s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

// Spawn the server as its own process (auto-listens, exactly as the LaunchDaemon and `npm run dashboard` do).
async function spawnServer(overrides) {
  const port = await freePort();
  const child = spawn(process.execPath, ["--no-warnings", SRV],
    { env: childEnv({ ...overrides, GENESIS_PORT: String(port), GENESIS_HOST: "127.0.0.1" }), stdio: ["ignore", "pipe", "pipe"] });
  const streams = { out: "", err: "" };
  child.stdout.on("data", (d) => { streams.out += d; });
  child.stderr.on("data", (d) => { streams.err += d; });
  const base = `http://127.0.0.1:${port}`;
  let up = false;
  for (let i = 0; i < 100 && !up; i++) {
    if (child.exitCode !== null) break;
    try { await fetch(base + "/site"); up = true; } catch { await sleep(50); }
  }
  return { child, base, port, streams, up };
}

function stop(child) {
  return new Promise((res) => {
    if (!child || child.exitCode !== null) return res();
    child.once("exit", () => res());
    try { child.kill("SIGKILL"); } catch { res(); }
  });
}

describe("Phase 4.9s — dashboard credential custody policy", () => {
  test("service mode: an approved isolated credential directory starts and mints only there", () => {
    const state = tmp(); const cust = tmp();
    const r = tryLoad({ GENESIS_DASHBOARD_MODE: "service", GENESIS_STATE_DIR: state, GENESIS_COMPANY_DIR: path.join(state, "company"), GENESIS_TOKEN_DIR: cust, GENESIS_AGENT_UID: String(OTHER_UID) });
    assert.equal(r.code, 0, `expected a clean start; stderr was:\n${r.stderr}`);
    assert.match(r.stdout, /READY/);
    assert.ok(fs.existsSync(tokenAt(cust)), "the credential is minted inside the approved custody dir");
    assert.ok(!fs.existsSync(tokenAt(state)), "nothing is written to the shared store dir");
  });

  test("service mode: a missing credential directory fails closed and mints nothing (negative control)", () => {
    const state = tmp();
    const missing = path.join(tmp(), "not-created-yet");
    const r = tryLoad({ GENESIS_DASHBOARD_MODE: "service", GENESIS_STATE_DIR: state, GENESIS_TOKEN_DIR: missing, GENESIS_AGENT_UID: String(OTHER_UID) });
    assert.notEqual(r.code, 0, "an unsafe/production start with no credential dir must be refused");
    assert.match(r.stderr, /refusing to start \(service mode\)/);
    assert.match(r.stderr, /does not exist/);
    assert.doesNotMatch(r.stdout, /READY/);
    assert.ok(!fs.existsSync(missing), "service mode never creates the credential dir itself");
    assert.ok(!fs.existsSync(tokenAt(state)), "and never falls back to minting in the store");
  });

  test("service mode: GENESIS_TOKEN_DIR is required — refuses when unset and never mints in the store", () => {
    const state = tmp();
    const r = tryLoad({ GENESIS_DASHBOARD_MODE: "service", GENESIS_STATE_DIR: state, GENESIS_AGENT_UID: String(OTHER_UID) });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /GENESIS_TOKEN_DIR is required in service mode/);
    assert.ok(!fs.existsSync(tokenAt(state)), "the store dir is not used as a silent fallback");
  });

  test("service mode: same-uid custody is refused and NOT represented as isolated (the key negative control)", () => {
    const state = tmp(); const cust = tmp();
    // The custody dir is a perfectly good 0700 dir we own — but the agent identity is the SAME uid, so 0700 is
    // not an OS boundary. The mandate forbids treating this as isolation; it must fail closed.
    const r = tryLoad({ GENESIS_DASHBOARD_MODE: "service", GENESIS_STATE_DIR: state, GENESIS_TOKEN_DIR: cust, GENESIS_AGENT_UID: String(SELF_UID) });
    assert.notEqual(r.code, 0, "same-uid custody must fail closed");
    assert.match(r.stderr, /same uid/);
    assert.match(r.stderr, /NOT OS isolation/);
    assert.ok(!fs.existsSync(tokenAt(cust)), "no credential is minted under the non-isolated dir");
  });

  test("service mode: a group/other-accessible credential dir is refused (0700 required)", () => {
    const state = tmp(); const cust = tmp();
    fs.chmodSync(cust, 0o750);                 // group-readable: another account could open the credential
    const r = tryLoad({ GENESIS_DASHBOARD_MODE: "service", GENESIS_STATE_DIR: state, GENESIS_TOKEN_DIR: cust, GENESIS_AGENT_UID: String(OTHER_UID) });
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /must be 0700/);
    assert.ok(!fs.existsSync(tokenAt(cust)), "nothing minted into a dir that grants group/other access");
  });

  test("the DEFAULT mode is fail-closed service mode — an accidental launch does not silently mint", () => {
    // No GENESIS_DASHBOARD_MODE at all. "Secure" is never inferred from an env var being set; the default is the
    // safe one, so a bare `node dashboard/server.js` in an Option A deployment refuses rather than minting into
    // the store the way the old `|| STATE` fallback did.
    const state = tmp();
    const r = tryLoad({ GENESIS_STATE_DIR: state, GENESIS_COMPANY_DIR: path.join(state, "company") });
    assert.notEqual(r.code, 0, "with no mode and no isolated dir, startup is refused");
    assert.match(r.stderr, /service mode/);
    assert.ok(!fs.existsSync(tokenAt(state)), "no credential silently appears in the store");
  });

  test("development mode: the single-uid workflow still works and warns, unmistakably, that there is no isolation", () => {
    const state = tmp();
    const r = tryLoad({ GENESIS_DASHBOARD_MODE: "development", GENESIS_STATE_DIR: state, GENESIS_COMPANY_DIR: path.join(state, "company") });
    assert.equal(r.code, 0, `dev mode must keep working; stderr was:\n${r.stderr}`);
    assert.match(r.stdout, /READY/);
    assert.ok(fs.existsSync(tokenAt(state)), "historical behaviour preserved: dev mode mints in the store dir");
    assert.match(r.stderr, /DEVELOPMENT MODE/);
    assert.match(r.stderr, /NO OS isolation/, "the same-uid limitation is stated out loud");
    assert.doesNotMatch(r.stderr, HEX64, "the warning names the file, never the token value");
  });

  test("no token value is printed to stdout or stderr in any of dev-start, service-start, or service-refusal", () => {
    const okState = tmp(); const okCust = tmp();
    const devState = tmp();
    const badState = tmp();
    const serviceOk = tryLoad({ GENESIS_DASHBOARD_MODE: "service", GENESIS_STATE_DIR: okState, GENESIS_TOKEN_DIR: okCust, GENESIS_AGENT_UID: String(OTHER_UID) });
    const devOk = tryLoad({ GENESIS_DASHBOARD_MODE: "development", GENESIS_STATE_DIR: devState });
    const refusal = tryLoad({ GENESIS_DASHBOARD_MODE: "service", GENESIS_STATE_DIR: badState, GENESIS_AGENT_UID: String(OTHER_UID) });
    for (const [label, r] of [["service-start", serviceOk], ["dev-start", devOk], ["service-refusal", refusal]]) {
      assert.doesNotMatch(r.stdout, HEX64, `no 64-hex token on ${label} stdout`);
      assert.doesNotMatch(r.stderr, HEX64, `no 64-hex token on ${label} stderr`);
    }
  });

  test("credential rotation respects the selected custody directory (SIGHUP re-mints there, not in the store)", async () => {
    const state = tmp(); const cust = tmp();
    const srv = await spawnServer({ GENESIS_DASHBOARD_MODE: "service", GENESIS_STATE_DIR: state, GENESIS_COMPANY_DIR: path.join(state, "company"), GENESIS_TOKEN_DIR: cust, GENESIS_AGENT_UID: String(OTHER_UID) });
    try {
      assert.ok(srv.up, `service-mode server did not come up; stderr:\n${srv.streams.err}`);
      assert.ok(fs.existsSync(tokenAt(cust)), "initial credential is in the custody dir");
      assert.ok(!fs.existsSync(tokenAt(state)), "and not in the store dir");
      // Hash the file (not its value in the clear) so we can prove a change without ever surfacing the token.
      const before = crypto.createHash("sha256").update(fs.readFileSync(tokenAt(cust))).digest("hex");
      srv.child.kill("SIGHUP");
      let rotated = false;
      for (let i = 0; i < 60 && !rotated; i++) {
        await sleep(50);
        try {
          const now = crypto.createHash("sha256").update(fs.readFileSync(tokenAt(cust))).digest("hex");
          if (now !== before) rotated = true;
        } catch { /* mid-write */ }
      }
      assert.ok(rotated, "SIGHUP re-minted the credential in the custody dir");
      assert.ok(!fs.existsSync(tokenAt(state)), "rotation did not spill a credential into the store dir");
    } finally {
      await stop(srv.child);
    }
  });

  test("existing HTTP authentication behaviour is unchanged under the service-mode policy", async () => {
    const state = tmp(); const cust = tmp();
    const srv = await spawnServer({ GENESIS_DASHBOARD_MODE: "service", GENESIS_STATE_DIR: state, GENESIS_COMPANY_DIR: path.join(state, "company"), GENESIS_TOKEN_DIR: cust, GENESIS_AGENT_UID: String(OTHER_UID) });
    try {
      assert.ok(srv.up, `service-mode server did not come up; stderr:\n${srv.streams.err}`);
      // The token file is in a dir this test uid owns (0700), so the test can read it and use it as an opaque
      // bearer credential — it is never logged or asserted on as a value.
      const token = fs.readFileSync(tokenAt(cust), "utf8").trim();
      const noCred = await fetch(srv.base + "/api/overview");
      assert.equal(noCred.status, 401, "a protected route still refuses an unauthenticated request");
      const withCred = await fetch(srv.base + "/api/overview", { headers: { Authorization: `Bearer ${token}` } });
      assert.equal(withCred.status, 200, "a valid bearer token is still accepted");
      // (The S2 Host/DNS-rebinding gate is a separate boundary, exercised in test/dashboard.test.js; fetch
      // forbids overriding the Host header, so it is not re-proven here — this case is about token auth.)
      // And no token value reached the server's own logs.
      assert.doesNotMatch(srv.streams.out, HEX64, "no token on the server's stdout");
      assert.doesNotMatch(srv.streams.err, HEX64, "no token on the server's stderr");
    } finally {
      await stop(srv.child);
    }
  });
});
