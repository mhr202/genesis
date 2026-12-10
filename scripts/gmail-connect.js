#!/usr/bin/env node
// Connect the sender's Gmail mailbox to the operator worker — founder-run, local, no secrets through chat.
//
//   sudo /usr/local/genesis/bin/genesis-gmail-connect ~/Downloads/client_secret_XXXX.json
//   (the root-owned wrapper runs this as the operator service user, feeding the client JSON on stdin)
//
// Flow: OAuth 2.0 for installed apps with PKCE and a loopback redirect (127.0.0.1, random port). It prints one URL;
// the founder opens it in their own browser, signs in as the sender, and approves exactly the scopes requested. The
// script then (1) verifies the scopes Google actually granted equal the minimum set, (2) verifies the connected
// account is the expected sender, and (3) writes {client_id, client_secret, refresh_token} to a 0600 file inside a
// 0700 directory owned by the identity running this script. It never prints a token. If any check fails, nothing is
// written.
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import crypto from "node:crypto";
import { requiredScopes } from "../mcp/mail.js";

const argv = process.argv.slice(2);
const flag = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const has = (n) => argv.includes(`--${n}`);
const say = (s) => process.stderr.write(s + "\n");
const fail = (s, code = 1) => { say(`gmail-connect: ${s}`); process.exit(code); };

const sender = flag("sender");
const out = flag("out");
const readMode = flag("read-mode", "metadata");
const AUTH = flag("auth-base", "https://accounts.google.com/o/oauth2/v2/auth");
const TOKEN = flag("token-url", "https://oauth2.googleapis.com/token");
const API = flag("api-base", "https://gmail.googleapis.com");
const timeoutMs = Number(flag("timeout-seconds", 600)) * 1000;
if (!sender || !out) fail("usage: gmail-connect --sender ADDRESS --out FILE [--client-json FILE|-] [--read-mode metadata|full]", 2);

// The credential directory must already exist, belong to this identity, and admit nobody else.
const dir = path.dirname(path.resolve(out));
let st; try { st = fs.statSync(dir); } catch { fail(`${dir} does not exist; the install script creates it (owned by the operator service user, mode 0700)`); }
if (typeof process.getuid === "function" && st.uid !== process.getuid()) fail(`${dir} is owned by uid ${st.uid}, not by this process (uid ${process.getuid()}); run through the genesis-gmail-connect wrapper`);
if ((st.mode & 0o077) !== 0) fail(`${dir} is mode ${(st.mode & 0o777).toString(8)}; it must be 0700`);

async function readClient() {
  const src = flag("client-json", "-");
  const raw = src === "-" ? await new Promise((r) => { let b = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (d) => { b += d; }); process.stdin.on("end", () => r(b)); }) : fs.readFileSync(src, "utf8");
  let j; try { j = JSON.parse(raw); } catch { fail("the OAuth client file is not valid JSON (download it from Google Cloud Console > Credentials)"); }
  const c = j.installed ?? j.web ?? j;
  if (!c.client_id || !c.client_secret) fail("the OAuth client file has no client_id/client_secret; create an OAuth client of type 'Desktop app'");
  return { client_id: c.client_id, client_secret: c.client_secret };
}

const b64url = (b) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const client = await readClient();
const scopes = requiredScopes(readMode);
const verifier = b64url(crypto.randomBytes(48));
const challenge = b64url(crypto.createHash("sha256").update(verifier).digest());
const state = b64url(crypto.randomBytes(24));

const result = await new Promise((resolve) => {
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    if (u.pathname !== "/oauth2/callback") { res.writeHead(404); return res.end(); }
    const reply = (code, text) => { res.writeHead(code, { "content-type": "text/plain; charset=utf-8" }); res.end(text); };
    if (u.searchParams.get("state") !== state) { reply(400, "State mismatch. Nothing was saved."); return; }
    if (u.searchParams.get("error")) { reply(400, `Google returned: ${u.searchParams.get("error")}. Nothing was saved.`); return finish({ error: `consent not granted (${u.searchParams.get("error")})` }); }
    const code = u.searchParams.get("code");
    if (!code) { reply(400, "No authorization code. Nothing was saved."); return; }
    try {
      const redirect_uri = `http://127.0.0.1:${server.address().port}/oauth2/callback`;
      const tr = await fetch(TOKEN, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ code, client_id: client.client_id, client_secret: client.client_secret, code_verifier: verifier, redirect_uri, grant_type: "authorization_code" }) });
      if (!tr.ok) throw new Error(`token exchange failed: HTTP ${tr.status}`);
      const tok = await tr.json();
      const granted = String(tok.scope ?? "").split(/\s+/).filter(Boolean).sort();
      const missing = scopes.filter((s) => !granted.includes(s)), extra = granted.filter((s) => !scopes.includes(s));
      if (missing.length) throw new Error(`Google did not grant: ${missing.join(", ")}. Tick every requested permission and run this again.`);
      if (extra.length) throw new Error(`Google granted MORE than requested (${extra.join(", ")}), usually from an older grant to this OAuth client. Remove the app at myaccount.google.com/permissions and run this again.`);
      if (!tok.refresh_token) throw new Error("Google returned no refresh token. Remove the app at myaccount.google.com/permissions and run this again.");
      const pr = await fetch(`${API}/gmail/v1/users/me/profile`, { headers: { authorization: `Bearer ${tok.access_token}` } });
      if (!pr.ok) throw new Error(`could not read the mailbox profile: HTTP ${pr.status}`);
      const account = (await pr.json()).emailAddress;
      if (String(account).toLowerCase() !== sender.toLowerCase()) throw new Error(`you signed in as ${account}, but the authorized sender is ${sender}. Nothing was saved; run again and choose ${sender}.`);
      const tmp = path.join(dir, `.gmail-oauth.${process.pid}.tmp`);
      fs.writeFileSync(tmp, JSON.stringify({ client_id: client.client_id, client_secret: client.client_secret, refresh_token: tok.refresh_token, account, scopes: granted, read_mode: readMode, connected_at: new Date().toISOString() }), { mode: 0o600, flag: "wx" });
      fs.renameSync(tmp, path.resolve(out));
      reply(200, `Connected ${account} with ${granted.length} permission(s). You can close this tab.`);
      finish({ account, granted });
    } catch (e) { reply(400, `${e.message}`); finish({ error: e.message }); }
  });
  const timer = setTimeout(() => finish({ error: "timed out waiting for the browser" }), timeoutMs);
  function finish(r) { clearTimeout(timer); server.closeAllConnections?.(); server.close(); resolve(r); }
  server.listen(0, "127.0.0.1", () => {
    const redirect_uri = `http://127.0.0.1:${server.address().port}/oauth2/callback`;
    const url = `${AUTH}?${new URLSearchParams({ client_id: client.client_id, redirect_uri, response_type: "code", scope: scopes.join(" "), access_type: "offline",
      prompt: "consent", include_granted_scopes: "false", login_hint: sender, state, code_challenge: challenge, code_challenge_method: "S256" })}`;
    say(`\nOpen this URL in your browser, sign in as ${sender}, and approve:\n  ${scopes.join("\n  ")}\n\n${url}\n\nWaiting (up to ${Math.round(timeoutMs / 60000)} min)...`);
    if (has("print-url-json")) process.stdout.write(JSON.stringify({ url }) + "\n");
  });
});
if (result.error) fail(result.error);
say(`Connected ${result.account}. Granted: ${result.granted.join(", ")}. Credential saved to ${path.resolve(out)} (mode 0600).`);
