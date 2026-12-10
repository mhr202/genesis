// Phase 4.9s — the protected publication boundary (deploy_site staging + dashboard POST /promote).
//
// The premise this file proves out: a store event can never authorize privileged publication, because the
// agent (uid 501) owns the store files and can forge any row or rewrite the whole chain. So deploy_site only
// STAGES — it writes a content-addressed file the agent can write but the daemon does not serve — and the one
// path that writes the served directory is POST /promote on the dashboard, authenticated with the dashboard
// token the agent provably cannot read, and bound to the exact SHA-256 digest the founder approved.
//
// EVIDENCE LABEL: [DETERMINISTIC-TEST]. The MCP server and the dashboard here are the project's own code against
// a private temp store; both run as THIS uid (501). These tests verify the LOGIC of the boundary — token
// required, digest match enforced, symlink/TOCTOU refused, method/auth gating, store left read-only. They do
// NOT and cannot verify the cross-uid OS ownership that makes the served directory unwritable by the agent in
// production; that is the gated real-OS verification (§10), marked NOT VERIFIED until the privileged cutover.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import crypto from "node:crypto";
import { openStore } from "../mcp/store.js";
import { fixture } from "./helpers/collab-fixture.js";

// Deliberately not 32 hex characters, so "this value never appears" assertions are about a value nothing else
// could produce. 37 characters clears the server's 32-character floor.
const TOKEN = "phase-4-9s-publication-boundary-token";
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const page = (marker) => `<!doctype html><html><head><meta charset="utf-8"></head><body><h1>${marker}</h1>`
  + "<p>" + "landing copy ".repeat(40) + "</p></body></html>";

const F = fixture();
const STAGE_DIR = path.join(F.stateDir, "pending-site");       // deploy_site default: <STATE>/pending-site
const SERVE_DIR = path.join(F.companyDir, "site");              // what the dashboard serves
const SERVED = path.join(SERVE_DIR, "index.html");
const PROMOTE_LOG = path.join(F.stateDir, "promotions.jsonl");  // dev-mode TOKEN_DIR == STATE

// The dashboard reads its configuration once, at import. Point it at the fixture store first.
process.env.GENESIS_STATE_DIR = F.stateDir;
process.env.GENESIS_COMPANY_DIR = F.companyDir;
process.env.GENESIS_GATES_FILE = F.gatesFile;
process.env.GENESIS_DASHBOARD_TOKEN = TOKEN;
process.env.GENESIS_DASHBOARD_MODE = "development"; // single-uid temp-dir test; service mode has its own suite
const { server } = await import("../dashboard/server.js");
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const PORT = server.address().port;
const BASE = `http://127.0.0.1:${PORT}`;

after(async () => { await new Promise((r) => server.close(r)); await F.srv.stop(); await F.cleanup(); });

// ---- helpers ----
const stage = async (html) => {
  const r = await F.call("deploy_site", { agent: "product", html, idempotency_key: `stage-${sha256(html).slice(0, 12)}` });
  assert.ok(r.ok, r.text);
  return r.data.artifact_hash;
};
const promote = (digest, { token = TOKEN, body, headers = {}, method = "POST" } = {}) =>
  fetch(`${BASE}/promote`, {
    method, redirect: "manual",
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), "Content-Type": "application/json", ...headers },
    body: body !== undefined ? body : JSON.stringify({ digest }),
  });
const promoteJson = async (digest, opts) => { const r = await promote(digest, opts); let b = null; try { b = await r.json(); } catch { /* non-json */ } return { status: r.status, body: b }; };
const servedNow = () => { try { return fs.readFileSync(SERVED, "utf8"); } catch { return null; } };
const storeState = () => { const s = openStore(F.db, { readonly: true }); try { return { count: s.count(), head: s.verifyChain({ anchor: false }) }; } finally { s.close(); } };
// A POST written on the socket by hand, so the Host header can be forged (fetch forbids setting it).
const rawPost = (pathLine, headers, bodyStr) => new Promise((resolve) => {
  const s = net.connect(PORT, "127.0.0.1", () => s.write(
    `${pathLine} HTTP/1.1\r\n` + headers.map((h) => `${h}\r\n`).join("")
    + `Content-Length: ${Buffer.byteLength(bodyStr)}\r\nConnection: close\r\n\r\n${bodyStr}`));
  let b = ""; s.on("data", (d) => (b += d)); s.on("end", () => resolve(b)); s.on("error", () => resolve(b));
});

describe("deploy_site stages but does not publish", () => {
  test("staging writes a content-addressed file and leaves the served directory untouched", async () => {
    const html = page("STAGE-ONLY-1");
    const digest = await stage(html);
    assert.equal(digest, sha256(html));
    assert.equal(fs.readFileSync(path.join(STAGE_DIR, `${digest}.html`), "utf8"), html);
    // The served file is not created by staging — appending to the (agent-owned, forgeable) store publishes nothing.
    assert.equal(servedNow(), null, "deploy_site must not write the served directory");
  });
});

describe("POST /promote authentication (the C1 token is the anchor)", () => {
  test("a promote with no token is refused and publishes nothing", async () => {
    const digest = await stage(page("NO-TOKEN"));
    const r = await promoteJson(digest, { token: null });
    assert.equal(r.status, 401);
    assert.equal(r.body.error, "UNAUTHORIZED");
    assert.notEqual(servedNow(), page("NO-TOKEN"));
  });
  test("a wrong token of the right length is refused", async () => {
    const digest = await stage(page("WRONG-TOKEN"));
    const wrong = "Z".repeat(TOKEN.length); assert.notEqual(wrong, TOKEN);
    assert.equal((await promote(digest, { token: wrong })).status, 401);
    assert.equal((await promote(digest, { token: "short" })).status, 401);
    assert.notEqual(servedNow(), page("WRONG-TOKEN"));
  });
});

describe("POST /promote is digest-bound and TOCTOU/symlink-safe", () => {
  test("a valid token + matching staged digest publishes exactly the approved bytes", async () => {
    const html = page("PUBLISHED-OK");
    const digest = await stage(html);
    const before = storeState();                                  // after staging, before promote
    const r = await promoteJson(digest);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.published, true);
    assert.equal(r.body.digest, digest);
    assert.equal(servedNow(), html, "served bytes must equal the staged, approved bytes");
    // The dashboard's store connection is read-only: a promote writes the served dir and the promotion log, never the store.
    const after = storeState();
    assert.equal(after.count, before.count, "promote must not append to the event store");
    assert.equal(after.head.head, before.head.head, "promote must not alter the chain head");
  });

  test("the end-to-end result is actually served at /site/", async () => {
    const html = page("SERVED-E2E");
    const digest = await stage(html);
    assert.equal((await promoteJson(digest)).status, 200);
    const r = await fetch(`${BASE}/site/`, { redirect: "manual" });
    assert.equal(r.status, 200);
    assert.match(await r.text(), /SERVED-E2E/);
  });

  test("a promote is refused when the staged bytes no longer hash to the requested digest (content TOCTOU)", async () => {
    const html = page("TAMPER");
    const digest = await stage(html);
    // Simulate a post-stage content swap: same digest-named file, different bytes. The promoter re-hashes under
    // O_NOFOLLOW and must refuse, because the bytes it would publish are not the ones the founder approved.
    fs.writeFileSync(path.join(STAGE_DIR, `${digest}.html`), page("SWAPPED-IN-DIFFERENT-BYTES"));
    const r = await promoteJson(digest);
    assert.equal(r.status, 409);
    assert.equal(r.body.error, "DIGEST_MISMATCH");
    assert.notEqual(servedNow(), page("SWAPPED-IN-DIFFERENT-BYTES"), "mismatched bytes must never reach the served dir");
  });

  test("a symlink planted under a digest name does not redirect the read (O_NOFOLLOW)", async () => {
    const secretDigest = "a".repeat(64);
    const link = path.join(STAGE_DIR, `${secretDigest}.html`);
    try { fs.unlinkSync(link); } catch { /* fresh */ }
    fs.symlinkSync(F.gatesFile, link); // point the "staged artifact" at a secret the agent should not get published
    const r = await promoteJson(secretDigest);
    assert.equal(r.status, 404, "a symlinked staged entry must be refused, not followed");
    const served = servedNow();
    if (served !== null) assert.doesNotMatch(served, /"messaging"|"collaboration"|"transport"/, "the secret must not have been published through the symlink");
  });

  test("an unknown digest is NOT_STAGED (404)", async () => {
    const r = await promoteJson("b".repeat(64));
    assert.equal(r.status, 404);
    assert.equal(r.body.error, "NOT_STAGED");
  });

  test("a malformed digest is rejected before any filesystem touch (400)", async () => {
    for (const bad of ["not-hex", "A".repeat(64), "abc", "a".repeat(63), "a".repeat(65)]) {
      const r = await promoteJson(bad);
      assert.equal(r.status, 400, `digest ${JSON.stringify(bad)} was not rejected`);
      assert.equal(r.body.error, "BAD_REQUEST");
    }
  });

  test("an oversized body is refused (413) before parsing", async () => {
    const r = await promote("a".repeat(64), { body: JSON.stringify({ digest: "a".repeat(64), pad: "x".repeat(4000) }) });
    assert.equal(r.status, 413);
  });

  test("a non-JSON body is a bad request (400)", async () => {
    const r = await promoteJson("a".repeat(64), { body: "}{ not json" });
    assert.equal(r.status, 400);
    assert.equal(r.body.error, "BAD_REQUEST");
  });
});

describe("POST /promote is the only write route, and the network boundary guards it", () => {
  test("a non-POST method on /promote is 405 (Allow: POST)", async () => {
    for (const method of ["GET", "PUT", "PATCH", "DELETE"]) {
      // GET/HEAD may not carry a body per the fetch spec; the others may. The method gate runs regardless.
      const init = { method, redirect: "manual", headers: { Authorization: `Bearer ${TOKEN}` } };
      if (method !== "GET" && method !== "HEAD") init.body = JSON.stringify({ digest: "a".repeat(64) });
      const r = await fetch(`${BASE}/promote`, init);
      assert.equal(r.status, 405, `${method} /promote answered ${r.status}`);
      assert.equal(r.headers.get("allow"), "POST");
    }
  });

  test("a foreign Host is refused on /promote before authentication, even with a valid token", async () => {
    const html = page("DNS-REBIND"); const digest = await stage(html);
    const body = JSON.stringify({ digest });
    const resp = await rawPost("POST /promote", ["Host: evil.example", `Authorization: Bearer ${TOKEN}`, "Content-Type: application/json"], body);
    assert.match(resp.split("\r\n")[0], /403/, "foreign-Host promote must be refused by the network boundary");
    assert.match(resp, /forbidden/);
    assert.notEqual(servedNow(), html, "a rebinding promote must not publish");
  });
});

describe("a promote records an append-only audit row in the dashboard-owned log", () => {
  test("a successful promote appends to promotions.jsonl with the digest", async () => {
    const html = page("AUDIT-LOGGED"); const digest = await stage(html);
    const r = await promoteJson(digest);
    assert.equal(r.status, 200);
    assert.equal(r.body.logged, true);
    const rows = fs.readFileSync(PROMOTE_LOG, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(rows.some((row) => row.digest === digest && row.bytes === Buffer.byteLength(html)), "the promotion must be recorded");
  });
});
