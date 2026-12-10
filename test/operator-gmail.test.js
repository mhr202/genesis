// Contract tests for the Gmail provider and the local connect flow, against a local fake of Google's OAuth and Gmail
// APIs. No Google account, no network beyond 127.0.0.1, no real token.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { GmailProvider, ProviderError, rfc822, GMAIL_SCOPES, fileCredentials } from "../mcp/mail.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const b64 = (s) => Buffer.from(s).toString("base64").replace(/\+/g, "-").replace(/\//g, "_");
const META = `${GMAIL_SCOPES.send} ${GMAIL_SCOPES.metadata}`;
const FULL = `${GMAIL_SCOPES.send} ${GMAIL_SCOPES.readonly}`;

function fakeGoogle({ scope = META, account = "founder@test.example", hangOnSend = false } = {}) {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = ""; for await (const c of req) body += c;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
    const u = new URL(req.url, "http://x");
    const send = (code, j) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(j)); };
    if (u.pathname === "/auth") { // stands in for the consent screen: approve and redirect back with a code
      const to = new URL(u.searchParams.get("redirect_uri")); to.searchParams.set("code", "fake-code"); to.searchParams.set("state", u.searchParams.get("state"));
      res.writeHead(302, { location: to.toString() }); return res.end();
    }
    if (u.pathname === "/token") {
      const p = new URLSearchParams(body);
      if (p.get("grant_type") === "authorization_code") return send(200, { access_token: "fake-access", refresh_token: "fake-refresh", expires_in: 3600, scope });
      return send(200, { access_token: "fake-access", expires_in: 3600, scope });
    }
    if (req.headers.authorization !== "Bearer fake-access") return send(401, {});
    if (u.pathname === "/gmail/v1/users/me/profile") return send(200, { emailAddress: account });
    if (u.pathname === "/gmail/v1/users/me/messages/send") { if (hangOnSend) return; return send(200, { id: "gm-1", threadId: "th-1" }); }
    if (u.pathname === "/gmail/v1/users/me/threads/th-1") return send(200, { id: "th-1", messages: [
      { id: "m-ours", threadId: "th-1", labelIds: ["SENT"], internalDate: "1763305200000", payload: { headers: [{ name: "From", value: `Pat <${account}>` }] } },
      { id: "m-reply", threadId: "th-1", labelIds: ["INBOX"], internalDate: "1763391600000", payload: { headers: [{ name: "From", value: "Alpha <hello@alpha.test>" }, { name: "Subject", value: "Re: hi" }, { name: "In-Reply-To", value: "<genesis.abc@test.example>" }] } },
      { id: "m-ooo", threadId: "th-1", labelIds: ["INBOX"], internalDate: "1763391700000", payload: { headers: [{ name: "From", value: "Alpha <hello@alpha.test>" }, { name: "Subject", value: "Automatic reply: hi" }, { name: "Auto-Submitted", value: "auto-replied" }] } }] });
    if (u.pathname === "/gmail/v1/users/me/messages" && u.searchParams.get("labelIds") === "SENT") return send(200, { messages: [{ id: "s-1" }, { id: "s-2" }] });
    if (u.pathname === "/gmail/v1/users/me/messages/s-1") return send(200, { id: "s-1", threadId: "th-9", payload: { headers: [{ name: "Message-Id", value: "<genesis.known@test.example>" }] } });
    if (u.pathname === "/gmail/v1/users/me/messages/s-2") return send(200, { id: "s-2", threadId: "th-8", payload: { headers: [{ name: "Message-ID", value: "<other@test.example>" }] } });
    if (u.pathname === "/gmail/v1/users/me/messages" && u.searchParams.get("q")) {
      const q = u.searchParams.get("q");
      if (q.startsWith("rfc822msgid:")) return send(200, q.includes("genesis.known@") ? { messages: [{ id: "gm-9", threadId: "th-9" }] } : {});
      return send(200, { messages: [{ id: "in-1" }, { id: "in-2" }] });
    }
    if (u.pathname === "/gmail/v1/users/me/messages/in-1") return send(200, { id: "in-1", threadId: "th-1", internalDate: "1763305200000", payload: { mimeType: "multipart/alternative",
      headers: [{ name: "From", value: "Alpha <hello@alpha.test>" }, { name: "Subject", value: "Re: hi" }, { name: "In-Reply-To", value: "<genesis.abc@test.example>" }],
      parts: [{ mimeType: "text/html", body: { data: b64("<p>html</p>") } }, { mimeType: "text/plain", body: { data: b64("Sure, happy to chat.") } }] } });
    if (u.pathname === "/gmail/v1/users/me/messages/in-2") return send(500, {});
    send(404, {});
  });
  const close = () => { server.closeAllConnections(); server.close(); };
  return new Promise((r) => server.listen(0, "127.0.0.1", () => r({ close, seen, base: `http://127.0.0.1:${server.address().port}` })));
}
const creds = async () => ({ client_id: "cid", client_secret: "csecret", refresh_token: "rtok" });
const provider = (g, o = {}) => new GmailProvider({ senderAddress: "founder@test.example", credentials: creds, apiBase: g.base, tokenUrl: `${g.base}/token`, ...o });

test("init verifies the granted scopes and the account before anything else", async (t) => {
  const g = await fakeGoogle(); t.after(g.close);
  const p = provider(g);
  assert.equal(await p.init(), "founder@test.example");
  assert.deepEqual(p.grantedScopes, [GMAIL_SCOPES.metadata, GMAIL_SCOPES.send].sort());
});
test("a token with broader permission than needed is refused", async (t) => {
  const g = await fakeGoogle({ scope: `${META} https://mail.google.com/` }); t.after(g.close);
  await assert.rejects(provider(g).init(), /broader than this worker needs/);
});
test("readonly is refused in metadata mode, and required in full mode", async (t) => {
  const g = await fakeGoogle({ scope: FULL }); t.after(g.close);
  await assert.rejects(provider(g).init(), /missing: https:\/\/www.googleapis.com\/auth\/gmail.metadata/);
  assert.equal(await provider(g, { readMode: "full" }).init(), "founder@test.example");
});
test("the wrong mailbox is refused", async (t) => {
  const g = await fakeGoogle({ account: "someone.else@test.example" }); t.after(g.close);
  await assert.rejects(provider(g).init(), /connected mailbox is someone.else@test.example/);
});

test("send posts RFC 822 with our Message-ID and threading; the refresh token goes only to the token endpoint", async (t) => {
  const g = await fakeGoogle(); t.after(g.close);
  const p = provider(g); await p.init();
  const r = await p.send({ from: { name: "Pat Founder", address: "founder@test.example" }, to: "hello@alpha.test", subject: "Quick question",
    body: "Hi there,\nHow do you handle it?", messageId: "<genesis.abc@test.example>", inReplyTo: "<genesis.first@test.example>", threadRef: "th-1" });
  assert.deepEqual(r, { provider_message_id: "gm-1", message_id: "<genesis.abc@test.example>", thread_id: "th-1" });
  const sent = JSON.parse(g.seen.find((s) => s.url.endsWith("/messages/send")).body);
  const raw = Buffer.from(sent.raw.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
  assert.match(raw, /^From: Pat Founder <founder@test\.example>\r\nTo: hello@alpha\.test\r\nSubject: Quick question\r\nMessage-ID: <genesis\.abc@test\.example>/);
  assert.match(raw, /In-Reply-To: <genesis\.first@test\.example>/);
  assert.ok(!JSON.stringify(g.seen.filter((s) => !s.url.startsWith("/token"))).includes("rtok"));
});

test("metadata mode reads only the campaign's own threads: headers, no bodies, no search, no inbox listing", async (t) => {
  const g = await fakeGoogle(); t.after(g.close);
  const p = provider(g); await p.init();
  const items = await p.listInbound({ since: new Date("2025-01-01"), fromDomains: ["alpha.test"], threadRefs: ["th-1"] });
  assert.deepEqual(items.map((i) => i.provider_id), ["m-reply", "m-ooo"], "our own sent message is skipped");
  assert.ok(items.every((i) => i.metadata_only && i.body === undefined));
  assert.equal(items[1].headers["auto-submitted"], "auto-replied");
  const gmail = g.seen.filter((s) => s.url.startsWith("/gmail/"));
  assert.ok(gmail.every((s) => !s.url.includes("q=") && !s.url.includes("format=full")), "no search, no bodies");
  assert.ok(gmail.filter((s) => s.url.includes("/threads/")).every((s) => s.url.includes("format=metadata")));
  assert.equal(gmail.filter((s) => /\/messages\?/.test(s.url)).length, 0, "the inbox is never listed");
  assert.deepEqual(await p.listInbound({ since: new Date(), threadRefs: [] }), []);
});
test("metadata mode reconciles by reading only Message-ID headers of recent Sent mail", async (t) => {
  const g = await fakeGoogle(); t.after(g.close);
  const p = provider(g); await p.init();
  assert.equal((await p.findSent({ messageId: "<genesis.known@test.example>" })).provider_message_id, "s-1");
  assert.equal(await p.findSent({ messageId: "<genesis.unknown@test.example>" }), null);
  assert.ok(g.seen.filter((s) => s.url.includes("/messages/s-")).every((s) => s.url.endsWith("format=metadata&metadataHeaders=Message-ID")));
});

test("full mode (opt-in): domain-restricted search, text/plain only, failures surfaced as malformed", async (t) => {
  const g = await fakeGoogle({ scope: FULL }); t.after(g.close);
  const p = provider(g, { readMode: "full" }); await p.init();
  const items = await p.listInbound({ since: new Date("2026-11-16T15:00:00Z"), fromDomains: ["alpha.test", "beta.test"] });
  const list = g.seen.find((s) => s.url.startsWith("/gmail/v1/users/me/messages?"));
  assert.equal(new URL(list.url, "http://x").searchParams.get("q"), `(from:@alpha.test OR from:@beta.test OR from:mailer-daemon OR from:postmaster) after:${Date.parse("2026-11-16T15:00:00Z") / 1000} -in:sent -in:chats`);
  assert.equal(items[0].body, "Sure, happy to chat.");
  assert.equal(items[1].malformed, true);
  assert.equal((await p.findSent({ messageId: "<genesis.known@test.example>" })).provider_message_id, "gm-9");
});

test("a send whose response never arrives is uncertain, not failed", async (t) => {
  const g = await fakeGoogle({ hangOnSend: true }); t.after(g.close);
  const p = provider(g, { timeoutMs: 200 }); await p.init();
  await assert.rejects(p.send({ from: { name: "x", address: "founder@test.example" }, to: "a@b.test", subject: "s", body: "b", messageId: "<genesis.x@test.example>" }),
    (e) => e instanceof ProviderError && e.uncertain === true);
});
test("non-ASCII subjects are RFC 2047 encoded", () => {
  assert.match(rfc822({ from: { name: "Zoë", address: "a@b.test" }, to: "c@d.test", subject: "Café", body: "x", messageId: "<m@b.test>" }), /Subject: =\?UTF-8\?B\?/);
});

test("credential files must be 0600 and owned by the worker", async () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-cred-"));
  const f = path.join(d, "c.json");
  fs.writeFileSync(f, JSON.stringify({ client_id: "a", client_secret: "b", refresh_token: "c" }), { mode: 0o644 });
  await assert.rejects(fileCredentials(f)(), /must be 0600/);
  fs.chmodSync(f, 0o600);
  assert.equal((await fileCredentials(f)()).refresh_token, "c");
  await assert.rejects(fileCredentials(path.join(d, "missing.json"))(), /has not connected the mailbox/);
});

// ---- the founder's local connect flow, end to end against the fake ----
async function connect(g, { dirMode = 0o700, sender = "founder@test.example" } = {}) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-connect-")); fs.chmodSync(d, dirMode);
  const out = path.join(d, "gmail-oauth.json");
  const child = spawn(process.execPath, ["--no-warnings", path.join(ROOT, "scripts", "gmail-connect.js"), "--sender", sender, "--out", out,
    "--auth-base", `${g.base}/auth`, "--token-url", `${g.base}/token`, "--api-base", g.base, "--timeout-seconds", "20", "--print-url-json"], { stdio: ["pipe", "pipe", "pipe"] });
  child.stdin.end(JSON.stringify({ installed: { client_id: "cid", client_secret: "csecret" } }));
  let stdout = "", stderr = "";
  child.stderr.on("data", (x) => { stderr += x; });
  const urlLine = new Promise((r) => child.stdout.on("data", (x) => { stdout += x; const m = stdout.match(/\{"url":"[^"]+"\}/); if (m) r(JSON.parse(m[0]).url); }));
  const done = new Promise((r) => child.on("exit", (code) => r(code)));
  const first = await Promise.race([urlLine, done.then(() => null)]);
  let page = null;
  if (first) { const res = await fetch(first); page = await res.text(); } // the "browser": consent redirects to the loopback
  return { code: await done, out, stderr, stdout, page, dir: d };
}
test("connect flow: PKCE + loopback, exact scopes, correct account -> 0600 credential; tokens never printed", async (t) => {
  const g = await fakeGoogle(); t.after(g.close);
  const r = await connect(g);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(fs.statSync(r.out).mode & 0o777, 0o600);
  const c = JSON.parse(fs.readFileSync(r.out, "utf8"));
  assert.equal(c.refresh_token, "fake-refresh"); assert.equal(c.account, "founder@test.example"); assert.equal(c.read_mode, "metadata");
  assert.ok(!(r.stderr + r.stdout + r.page).includes("fake-refresh") && !(r.stderr + r.stdout + r.page).includes("fake-access"));
  const auth = new URL(g.seen.find((s) => s.url.startsWith("/auth")).url, "http://x").searchParams;
  assert.equal(auth.get("scope"), `${GMAIL_SCOPES.send} ${GMAIL_SCOPES.metadata}`);
  assert.equal(auth.get("code_challenge_method"), "S256"); assert.ok(auth.get("redirect_uri").startsWith("http://127.0.0.1:"));
  assert.match(new URLSearchParams(g.seen.find((s) => s.url === "/token").body).get("code_verifier"), /^[A-Za-z0-9_-]{43,}$/);
});
test("connect flow refuses broader scopes, the wrong account, and an unprotected directory; nothing is saved", async (t) => {
  const g1 = await fakeGoogle({ scope: `${META} https://www.googleapis.com/auth/gmail.modify` }); t.after(g1.close);
  let r = await connect(g1); assert.equal(r.code, 1); assert.match(r.stderr, /MORE than requested/); assert.equal(fs.existsSync(r.out), false);
  const g2 = await fakeGoogle({ account: "personal@test.example" }); t.after(g2.close);
  r = await connect(g2); assert.equal(r.code, 1); assert.match(r.stderr, /signed in as personal@test.example/); assert.equal(fs.existsSync(r.out), false);
  r = await connect(g2, { dirMode: 0o755 }); assert.equal(r.code, 1); assert.match(r.stderr, /must be 0700/);
});
