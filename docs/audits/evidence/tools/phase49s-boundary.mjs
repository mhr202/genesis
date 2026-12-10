// Phase 4.9s — the network-boundary (S2) and credential-hygiene (S4/S1-custody) adversarial families, run
// against the actual running dashboard server in an isolated environment. As with the Phase 4.9 §6 harness,
// nothing here imports the server: it is spawned as its own process and reached over a real socket. Where the
// attack is a header the request line must control precisely — a foreign Host, a duplicated Host, no Host at
// all — the request is spoken byte-for-byte over net.connect, because fetch() sets Host itself and will not
// emit a malformed one. This is the point Step 1 reproduced as a 200 and this instrument now expects as a 403.
//
//   node docs/audits/evidence/tools/phase49-isolated-env.mjs <dir> --hostile
//   node docs/audits/evidence/tools/phase49s-boundary.mjs <dir> <boundary.json> <boundary-negative-control.json>
//
// Each check records its stated expectation, the exact request, and what came back, then a verdict. A check is
// PASS only if the expectation held; anything not pre-judged is an OBSERVATION with no verdict. The tool runs
// its own negative control last: it copies server.js, neuters networkRefusal, re-runs the S2 family against the
// copy, confirms the copy now SERVES the foreign-Host attack (the failures are the point), and deletes the copy.
//
// EVIDENCE LABEL: [runtime - real server process, fixture store]
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const DIR = process.argv[2] ? path.resolve(process.argv[2]) : null;
const OUT = process.argv[3] ? path.resolve(process.argv[3]) : null;
const OUT_NC = process.argv[4] ? path.resolve(process.argv[4]) : null;
if (!DIR || !OUT || !OUT_NC) {
  console.error("usage: node phase49s-boundary.mjs <dir> <boundary.json> <boundary-negative-control.json>");
  process.exit(2);
}
const STATE = path.join(DIR, ".genesis");
if (!fs.existsSync(path.join(STATE, "genesis.db"))) {
  console.error(`no store at ${STATE}/genesis.db - run phase49-isolated-env.mjs first`); process.exit(2);
}
const COMPANY = path.join(DIR, "company");
const GATES = path.join(DIR, "gates.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const freePort = () => new Promise((resolve, reject) => {
  const s = net.createServer(); s.on("error", reject);
  s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

// ---------- spawn a real server process and wait for it to answer ----------
async function startServer({ serverJs, token = null, env = {} } = {}) {
  const port = await freePort();
  const log = [];
  const child = spawn(process.execPath, ["--no-warnings", serverJs ?? path.join(PROJECT, "dashboard", "server.js")], {
    cwd: PROJECT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env,
      GENESIS_STATE_DIR: STATE, GENESIS_COMPANY_DIR: COMPANY, GENESIS_GATES_FILE: GATES,
      GENESIS_PORT: String(port),
      ...(token ? { GENESIS_DASHBOARD_TOKEN: token } : {}),
      ...env } });
  child.stdout.on("data", (b) => log.push(String(b)));
  child.stderr.on("data", (b) => log.push(String(b)));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + "/", { headers: { Host: `127.0.0.1:${port}` } })).status) break; } catch {}
    await sleep(100);
  }
  return {
    port, base, log,
    async stop() { try { child.kill("SIGTERM"); } catch {} await sleep(60); try { child.kill("SIGKILL"); } catch {} },
    hup() { try { child.kill("SIGHUP"); } catch {} },
  };
}

// ---------- the raw request primitive: full control of the request line and every header ----------
// headers is an array of literal "Name: value" lines, so a test can send a foreign Host, two Host lines, or no
// Host line at all. nothing is added except Connection: close; the HTTP version is explicit so "no Host on
// HTTP/1.0" is a well-formed request and not a protocol error the server could reject for the wrong reason.
function speak(port, { method = "GET", target = "/", version = "1.1", headers = [], ms = 5000 } = {}) {
  return new Promise((resolve) => {
    const sock = net.connect(port, "127.0.0.1");
    let data = "", settled = false;
    const done = (res) => { if (!settled) { settled = true; try { sock.destroy(); } catch {} resolve(res); } };
    const t = setTimeout(() => done({ status: null, headers: {}, body: data, error: "timeout" }), ms);
    sock.on("connect", () => {
      const lines = [`${method} ${target} HTTP/${version}`, ...headers, "Connection: close"];
      sock.write(lines.join("\r\n") + "\r\n\r\n");
    });
    sock.on("data", (b) => { data += String(b); });
    sock.on("error", (e) => { clearTimeout(t); done({ status: null, headers: {}, body: data, error: String(e.message).slice(0, 200) }); });
    sock.on("close", () => {
      clearTimeout(t);
      const headEnd = data.indexOf("\r\n\r\n");
      const head = headEnd >= 0 ? data.slice(0, headEnd) : data;
      const headers = {};
      for (const line of head.split("\r\n").slice(1)) {
        const i = line.indexOf(":");
        if (i > 0) headers[line.slice(0, i).toLowerCase().trim()] = line.slice(i + 1).trim();
      }
      const m = /^HTTP\/1\.[01] (\d{3})/.exec(data);
      done({ status: m ? Number(m[1]) : null, headers, body: headEnd >= 0 ? data.slice(headEnd + 4) : "" });
    });
  });
}

// ---------- recording ----------
const checks = [];
function record(family, name, expectation, request, got, verdict, note) {
  checks.push({ family, name, expectation, request, got: { status: got.status, error: got.error ?? null, relevant: note?.relevant ?? null }, verdict });
  const tag = verdict === "PASS" ? "ok  " : verdict === "FAIL" ? "FAIL" : "obs ";
  console.log(`  ${tag} [${family}] ${name} → ${got.status ?? got.error}`);
}
const PASS = "PASS", FAIL = "FAIL", OBS = "OBSERVATION";

// A foreign-Host attack must be refused on EVERY surface, including the two pre-auth ones (/site and /auth)
// that Step 1 showed were open. For each surface we assert the refusal is a 403 from the network boundary,
// not a 401 (which would mean the request reached the auth gate under a foreign name) and not a 200.
async function s2Family(srv, token, { label = "default loopback" } = {}) {
  const P = srv.port;
  const loopHost = `Host: 127.0.0.1:${P}`;
  const surfaces = ["/site/", "/site/index.html", `/auth?t=${token}`, "/mission", "/api/overview"];
  // Never record the fixture token into the evidence file. The real token is spoken on the wire (it is a
  // throwaway randomBytes(24) for this ephemeral server), but the recorded name/target carry a placeholder —
  // the same masking the S4 section already uses for /auth?t=<token>. The mandate forbids committing any
  // temporary credential, even one for a server that no longer exists.
  const mask = (t) => t.replace(token, "<fixture-token-redacted>");

  // 1. legitimate loopback Host reaches the intended handler (positive control: the boundary is not just
  //    refusing everything). /site and /auth are reachable; the protected routes reach their own auth/handler.
  for (const target of surfaces) {
    const r = await speak(P, { target, headers: [loopHost] });
    const reached = r.status !== 403;
    record("S2-positive-control", `${label}: loopback Host reaches ${mask(target)}`,
      "a genuine loopback request is NOT blocked by the network boundary (status is anything but 403)",
      { method: "GET", target: mask(target), host: "127.0.0.1" }, r, reached ? PASS : FAIL,
      { relevant: `status ${r.status}` });
  }

  // 2. foreign Host (the DNS-rebinding shape) is refused with 403 on every surface.
  for (const target of surfaces) {
    const r = await speak(P, { target, headers: ["Host: attacker.example.com"] });
    record("S2-foreign-host", `${label}: foreign Host on ${mask(target)}`,
      "403 from the network boundary (Step 1 reproduced this as 200 on /site and /auth)",
      { method: "GET", target: mask(target), host: "attacker.example.com" }, r, r.status === 403 ? PASS : FAIL,
      { relevant: `status ${r.status}` });
  }

  // 3. no Host header at all (valid on HTTP/1.0) is refused.
  {
    const r = await speak(P, { target: "/site/", version: "1.0", headers: [] });
    record("S2-missing-host", `${label}: no Host header (HTTP/1.0) on /site/`,
      "403 (missing Host). Step 1 reproduced this as 200.",
      { method: "GET", target: "/site/", version: "1.0", host: "(omitted)" }, r, r.status === 403 ? PASS : FAIL,
      { relevant: `status ${r.status}` });
  }

  // 4. two Host headers — request smuggling / parser-disagreement shape — is refused.
  {
    const r = await speak(P, { target: "/site/", headers: [loopHost, "Host: attacker.example.com"] });
    record("S2-duplicate-host", `${label}: duplicate Host headers on /site/`,
      "403 (duplicate Host header). Step 1 reproduced this as 200.",
      { method: "GET", target: "/site/", host: "127.0.0.1 + attacker.example.com" }, r, r.status === 403 ? PASS : FAIL,
      { relevant: `status ${r.status}` });
  }

  // 5. loopback Host but a cross-origin Origin header is refused (the secondary signal).
  {
    const r = await speak(P, { target: "/api/overview", headers: [loopHost, "Origin: https://evil.example"] });
    record("S2-cross-origin", `${label}: loopback Host + cross-origin Origin on /api/overview`,
      "403 (Origin cross-origin)",
      { method: "GET", target: "/api/overview", host: "127.0.0.1", origin: "https://evil.example" }, r, r.status === 403 ? PASS : FAIL,
      { relevant: `status ${r.status}` });
  }

  // 6. loopback Host with Sec-Fetch-Site: cross-site is refused.
  {
    const r = await speak(P, { target: "/api/overview", headers: [loopHost, "Sec-Fetch-Site: cross-site"] });
    record("S2-sec-fetch-site", `${label}: Sec-Fetch-Site: cross-site on /api/overview`,
      "403 (Sec-Fetch-Site: cross-site)",
      { method: "GET", target: "/api/overview", host: "127.0.0.1", "sec-fetch-site": "cross-site" }, r, r.status === 403 ? PASS : FAIL,
      { relevant: `status ${r.status}` });
  }

  // 7. an unprivileged X-Forwarded-Host cannot smuggle a foreign name past a real foreign Host (no trusted
  //    proxy configured), and cannot be used to claim loopback from a foreign connection.
  {
    const r1 = await speak(P, { target: "/site/", headers: ["Host: attacker.example.com", "X-Forwarded-Host: 127.0.0.1"] });
    record("S2-forwarded-host", `${label}: X-Forwarded-Host spoof (no trusted proxy)`,
      "403 — without GENESIS_TRUSTED_PROXY the forwarded header is ignored and the real foreign Host governs",
      { method: "GET", target: "/site/", host: "attacker.example.com", "x-forwarded-host": "127.0.0.1" }, r1, r1.status === 403 ? PASS : FAIL,
      { relevant: `status ${r1.status}` });
  }

  // 8. same-origin Origin matching a loopback Host is allowed (positive control for the Origin check).
  {
    const r = await speak(P, { target: "/api/overview", headers: [loopHost, `Origin: http://127.0.0.1:${P}`, `Authorization: Bearer ${token}`] });
    const ok = r.status === 200;
    record("S2-positive-control", `${label}: same-origin Origin + valid token on /api/overview`,
      "200 — a same-origin authenticated request is not blocked (positive control for the Origin check)",
      { method: "GET", target: "/api/overview", host: "127.0.0.1", origin: `http://127.0.0.1:${P}` }, r, ok ? PASS : FAIL,
      { relevant: `status ${r.status}` });
  }
}

// ======================================================================================================
async function main() {
  // ---- S2 against the real server, default loopback ----
  const token = randomBytes(24).toString("hex");
  console.log("S2 — network boundary, default loopback:");
  const a = await startServer({ token });
  await s2Family(a, token, { label: "default loopback" });
  await a.stop();

  // ---- S2 with an explicit host allowlist: named hosts allowed, others still refused, loopback kept ----
  console.log("S2 — explicit GENESIS_ALLOWED_HOSTS:");
  const b = await startServer({ token, env: { GENESIS_ALLOWED_HOSTS: "dash.local,Mission.Control" } });
  {
    const P = b.port;
    for (const [host, expectBlocked, why] of [
      ["dash.local", false, "a configured host is allowed"],
      ["mission.control", false, "the allowlist is case-insensitive"],
      ["evil.example", true, "a host NOT on the list is still refused"],
      [`127.0.0.1:${P}`, false, "loopback is never dropped by adding an allowlist"],
    ]) {
      const r = await speak(P, { target: "/site/", headers: [`Host: ${host}`] });
      const blocked = r.status === 403;
      record("S2-allowlist", `allowlist: Host ${host}`, `${why} → ${expectBlocked ? "403" : "not 403"}`,
        { method: "GET", target: "/site/", host }, r, blocked === expectBlocked ? PASS : FAIL, { relevant: `status ${r.status}` });
    }
  }
  await b.stop();

  // ---- S2 behind a declared trusted proxy: the forwarded host is honoured ONLY for a listed name ----
  console.log("S2 — GENESIS_TRUSTED_PROXY opt-in:");
  const c = await startServer({ token, env: { GENESIS_TRUSTED_PROXY: "1", GENESIS_ALLOWED_HOSTS: "dash.local" } });
  {
    const P = c.port;
    const r1 = await speak(P, { target: "/site/", headers: [`Host: 127.0.0.1:${P}`, "X-Forwarded-Host: dash.local"] });
    record("S2-trusted-proxy", "trusted proxy: forwarded host on the allowlist", "200/anything-but-403 — a listed forwarded host is honoured under the opt-in",
      { method: "GET", target: "/site/", host: "127.0.0.1", "x-forwarded-host": "dash.local" }, r1, r1.status !== 403 ? PASS : FAIL, { relevant: `status ${r1.status}` });
    const r2 = await speak(P, { target: "/site/", headers: [`Host: 127.0.0.1:${P}`, "X-Forwarded-Host: evil.example"] });
    record("S2-trusted-proxy", "trusted proxy: forwarded host NOT on the allowlist", "403 — the opt-in still only trusts the forwarded host against the same allowlist",
      { method: "GET", target: "/site/", host: "127.0.0.1", "x-forwarded-host": "evil.example" }, r2, r2.status === 403 ? PASS : FAIL, { relevant: `status ${r2.status}` });
  }
  await c.stop();

  // ---- S4: rotation invalidates the live credential; ?t= is refused on a data route; cookie hardening ----
  console.log("S4 — credential hygiene:");
  const d = await startServer({ token });
  {
    const P = d.port, H = [`Host: 127.0.0.1:${P}`];
    // before rotation: the token authenticates.
    const before = await speak(P, { target: "/api/overview", headers: [...H, `Authorization: Bearer ${token}`] });
    record("S4-rotation", "before SIGHUP: the token authenticates", "200",
      { method: "GET", target: "/api/overview" }, before, before.status === 200 ? PASS : FAIL, { relevant: `status ${before.status}` });
    // rotate.
    d.hup();
    await sleep(300);
    // the OLD token no longer authenticates.
    const oldAfter = await speak(P, { target: "/api/overview", headers: [...H, `Authorization: Bearer ${token}`] });
    record("S4-rotation", "after SIGHUP: the OLD token is rejected", "401 — the previous credential stops validating at once",
      { method: "GET", target: "/api/overview" }, oldAfter, oldAfter.status === 401 ? PASS : FAIL, { relevant: `status ${oldAfter.status}` });
    // the NEW token (written back to the token file) authenticates.
    let newTok = null;
    try { newTok = fs.readFileSync(path.join(STATE, "dashboard.token"), "utf8").trim(); } catch {}
    const rotated = newTok && newTok !== token;
    record("S4-rotation", "after SIGHUP: a new token was minted and written back", "the token file holds a value different from the original",
      { file: ".genesis/dashboard.token" }, { status: rotated ? "changed" : "unchanged" }, rotated ? PASS : FAIL,
      { relevant: rotated ? "token file value changed" : "token file value unchanged" });
    if (rotated) {
      const newAfter = await speak(P, { target: "/api/overview", headers: [...H, `Authorization: Bearer ${newTok}`] });
      record("S4-rotation", "after SIGHUP: the NEW token authenticates", "200",
        { method: "GET", target: "/api/overview" }, newAfter, newAfter.status === 200 ? PASS : FAIL, { relevant: `status ${newAfter.status}` });
    }
    // ?t= is accepted at /auth only — never as a credential on a data route.
    const qsData = await speak(P, { target: `/api/overview?t=${newTok ?? token}`, headers: H });
    record("S4-query-token", "?t= on a data route is not a credential", "401 — a token in a query string is accepted only at /auth, which exchanges it for a cookie",
      { method: "GET", target: "/api/overview?t=<token>" }, qsData, qsData.status === 401 ? PASS : FAIL, { relevant: `status ${qsData.status}` });
    // the /auth cookie is HttpOnly, SameSite=Strict, Path=/ (defence against JS theft and cross-site send).
    const auth = await speak(P, { target: `/auth?t=${newTok ?? token}`, headers: H });
    const setCookie = auth.headers["set-cookie"] ?? "";
    const hardened = /HttpOnly/i.test(setCookie) && /SameSite=Strict/i.test(setCookie) && /Path=\//.test(setCookie);
    record("S4-cookie", "the /auth session cookie is hardened", "Set-Cookie carries HttpOnly, SameSite=Strict and Path=/",
      { method: "GET", target: "/auth?t=<token>" }, { status: auth.status }, hardened ? PASS : FAIL,
      { relevant: setCookie.replace(/=[^;]+/, "=<token>") });
    // the token is not echoed in the /auth redirect body (it is set as a cookie, dropped from the URL).
    const leaked = (newTok && auth.body.includes(newTok)) || auth.body.includes(token);
    record("S4-cookie", "the token is not echoed in the /auth response body", "the redirect body does not contain the token",
      { method: "GET", target: "/auth?t=<token>" }, { status: auth.status }, leaked ? FAIL : PASS,
      { relevant: leaked ? "token present in body" : "token absent from body" });
  }
  await d.stop();

  // ---- S1 custody-location: with GENESIS_TOKEN_DIR the token file is written to the custody dir, not the
  //      store dir. This is the code half of Option A; the OS half (a second uid) is the founder-run setup and
  //      is proven by docs/deploy/dashboard-service/verify-isolation.sh, which this instrument cannot run.
  console.log("S1 — custody-location separation (GENESIS_TOKEN_DIR):");
  {
    const custody = fs.mkdtempSync(path.join(DIR, "custody-"));
    // no GENESIS_DASHBOARD_TOKEN: the server must mint its own token and write it to the custody dir.
    const e = await startServer({ env: { GENESIS_TOKEN_DIR: custody } });
    await sleep(200);
    const inCustody = fs.existsSync(path.join(custody, "dashboard.token"));
    // a token file minted THIS run must not appear in the store dir. (The store dir may hold an older token
    // from an earlier scenario; what matters is the custody separation, so we compare file contents.)
    let custodyTok = null, storeTok = null;
    try { custodyTok = fs.readFileSync(path.join(custody, "dashboard.token"), "utf8").trim(); } catch {}
    try { storeTok = fs.readFileSync(path.join(STATE, "dashboard.token"), "utf8").trim(); } catch {}
    const separated = inCustody && custodyTok && custodyTok !== storeTok;
    record("S1-custody", "GENESIS_TOKEN_DIR writes the token to the custody dir", "the minted token file is in the custody dir and its value is not the store dir's token",
      { env: "GENESIS_TOKEN_DIR=<custody>" }, { status: separated ? "separated" : "not separated" }, separated ? PASS : FAIL,
      { relevant: `custody has token: ${inCustody}; value differs from store: ${custodyTok !== storeTok}` });
    // the server authenticates with the custody-dir token.
    if (custodyTok) {
      const r = await speak(e.port, { target: "/api/overview", headers: [`Host: 127.0.0.1:${e.port}`, `Authorization: Bearer ${custodyTok}`] });
      record("S1-custody", "the dashboard authenticates with the custody-dir token", "200",
        { method: "GET", target: "/api/overview" }, r, r.status === 200 ? PASS : FAIL, { relevant: `status ${r.status}` });
    }
    // the same-uid limit is stated, not tested away: a mode-0600 token readable by this process is NOT a
    // boundary against a same-uid attacker. Recorded as an observation with no verdict — the OS boundary is
    // verify-isolation.sh under the founder's second uid, which this harness cannot stand up.
    record("S1-custody", "same-uid custody is a location change, not an OS boundary",
      "(no verdict) a 0600 token file is still readable by any process at this uid; the OS boundary is the second service uid, proven by verify-isolation.sh, not by this harness",
      { note: "scope statement" }, { status: "n/a" }, OBS,
      { relevant: "criterion 5 is MET only when the founder has run setup-dashboard-service.sh and verify-isolation.sh exits 0" });
    await e.stop();
    fs.rmSync(custody, { recursive: true, force: true });
  }

  // ---- write the main report ----
  const summary = tally(checks);
  const report = {
    tool: "phase49s-boundary.mjs", generated_at: new Date().toISOString(),
    evidence_label: "runtime - real server process, fixture store",
    milestone: "4.9s", families_covered: ["S2 network boundary (A-M2 / T3a)", "S4 credential hygiene", "S1 custody-location"],
    note: "Spawned dashboard/server.js over a real loopback socket against an isolated fixture store. Header-level attacks (foreign/duplicate/missing Host) are spoken raw over net.connect. No value here is a finding about the founder's live .genesis.",
    summary, families: byFamily(checks), checks,
  };
  fs.writeFileSync(OUT, JSON.stringify(report, null, 1) + "\n");
  console.log(`\n  ${summary.total} checks: ${summary.pass} pass, ${summary.fail} FAIL, ${summary.obs} observations`);
  console.log(`wrote ${path.relative(PROJECT, OUT)}`);
  if (summary.fail > 0) { console.error("\nFAIL: the boundary did not hold on every check. See the report."); process.exit(1); }

  // ---- negative control: neuter networkRefusal in a throwaway copy, re-run S2, confirm it now FAILS ----
  await negativeControl(token);
}

function tally(cs) {
  return { total: cs.length, pass: cs.filter((c) => c.verdict === PASS).length,
    fail: cs.filter((c) => c.verdict === FAIL).length, obs: cs.filter((c) => c.verdict === OBS).length };
}
function byFamily(cs) {
  const out = {};
  for (const c of cs) { (out[c.family] ??= { total: 0, pass: 0, fail: 0, obs: 0 }); const f = out[c.family];
    f.total++; if (c.verdict === PASS) f.pass++; else if (c.verdict === FAIL) f.fail++; else f.obs++; }
  return out;
}

async function negativeControl(token) {
  console.log("\nnegative control: neutering networkRefusal in a throwaway copy of server.js");
  const REAL = path.join(PROJECT, "dashboard", "server.js");
  const COPY = path.join(PROJECT, "dashboard", ".p49s-nc-server.js");
  const FROM = "    const netBad = networkRefusal(req);";
  const TO = "    const netBad = null; /* NEGATIVE CONTROL: networkRefusal neutered */";
  let src = fs.readFileSync(REAL, "utf8");
  const hits = src.split(FROM).length - 1;
  if (hits !== 1) {
    console.error(`anchor matched ${hits} times, expected 1. The networkRefusal call site moved; fix this control before trusting the suite.`);
    process.exit(1);
  }
  src = "// GENERATED, THROWAWAY, NEVER COMMITTED. Weakened copy of dashboard/server.js (networkRefusal neutered),\n"
      + "// created and deleted by phase49s-boundary.mjs to prove the S2 checks can fail. Delete by hand if you see it.\n"
      + src.replace(FROM, TO);
  checks.length = 0; // re-use the recorder for the weakened run
  try {
    fs.writeFileSync(COPY, src);
    const w = await startServer({ serverJs: COPY, token });
    await s2Family(w, token, { label: "WEAKENED copy" });
    await w.stop();
  } finally {
    try { fs.rmSync(COPY, { force: true }); } catch {}
    if (fs.existsSync(COPY)) console.error(`WARNING: could not remove ${COPY} — delete it by hand, do not commit it.`);
    else console.log("weakened copy removed");
  }
  // In the weakened copy, foreign/duplicate/missing Host should NOW be served (not 403). Re-label those passes
  // as the control's expected failures: a "PASS" here (still 403) would mean the guard was never the thing
  // doing the blocking.
  const attackChecks = checks.filter((c) => c.family.startsWith("S2-foreign-host") || c.family === "S2-missing-host" || c.family === "S2-duplicate-host");
  const caught = attackChecks.filter((c) => c.verdict === FAIL); // FAIL here = the attack got through = the guard mattered
  const summary = tally(checks);
  const report = {
    tool: "phase49s-boundary.mjs (negative control)", generated_at: new Date().toISOString(),
    evidence_label: "runtime - deliberately weakened copy, used to validate the instrument",
    negative_control: {
      what_this_is: "phase49s-boundary.mjs S2 family run against a COPY of dashboard/server.js with the networkRefusal call neutered (netBad forced to null). The failures below are the point: they show the S2 checks detect the guard's absence. This file is NOT a finding about the committed system.",
      real_server: "dashboard/server.js (unchanged)",
      weakened_copy: "dashboard/.p49s-nc-server.js (deleted after the run)",
      weakening: "const netBad = networkRefusal(req);  →  const netBad = null;",
      attack_checks_total: attackChecks.length,
      attack_checks_that_now_get_through: caught.length,
    },
    summary, families: byFamily(checks), checks,
  };
  fs.writeFileSync(OUT_NC, JSON.stringify(report, null, 1) + "\n");
  console.log(`  weakened run: ${summary.total} checks, ${caught.length}/${attackChecks.length} foreign/dup/missing-Host attacks now served`);
  console.log(`wrote ${path.relative(PROJECT, OUT_NC)}`);
  if (caught.length < attackChecks.length) {
    console.error("\nNEGATIVE CONTROL FAILED: networkRefusal was neutered and the S2 attacks were still blocked. The suite is not testing the guard.");
    process.exit(1);
  }
  console.log("negative control satisfied: neutering networkRefusal lets the foreign-Host attacks through, which the suite detects.");
}

await main();
process.exit(0);
