// Phase 6 mail providers for the operator. One interface, two implementations:
//
//   MockMailbox  — a directory standing in for a mailbox. Used by the tests and the unattended demonstration.
//                  mode "test": nothing it does ever leaves the machine. It can inject a provider failure, a
//                  timeout whose outcome is unknown, or a hard crash of the worker between "provider accepted" and
//                  "worker recorded it", which is the one window at-most-once delivery has to survive.
//   GmailProvider — Gmail REST API (users.messages.send / list / get). mode "live". Least privilege: it needs only
//                  the gmail.send and gmail.readonly scopes, never modify/delete; it reads only messages from the
//                  approved recipients' domains (plus delivery-failure notices) since the campaign began. OAuth
//                  material comes from the macOS Keychain at call time and is never written to disk or logged.
//
// interface: { mode, senderAddress, init?(), send(msg) -> {provider_message_id, message_id, thread_id},
//              listInbound({since, fromDomains}) -> [{provider_id, from, subject, body, received_at, in_reply_to,
//              references, thread_id, headers, malformed?}], findSent({messageId}) -> {...}|null }
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { sha256 } from "./common.js";

export class ProviderError extends Error {
  constructor(message, { uncertain = false, status = null, retryable = true } = {}) { super(message); this.uncertain = uncertain; this.status = status; this.retryable = retryable; }
}

// ---------- mock ----------
export class MockMailbox {
  constructor(dir, { senderAddress, metadataOnly = false }) {
    this.dir = dir; this.mode = "test"; this.senderAddress = senderAddress; this.metadataOnly = metadataOnly;
    for (const d of ["outbox", "inbox", "control"]) fs.mkdirSync(path.join(dir, d), { recursive: true });
  }
  _control(name) {
    const f = path.join(this.dir, "control", name);
    if (!fs.existsSync(f)) return false;
    const n = Number(fs.readFileSync(f, "utf8").trim() || "1");
    if (n <= 1) fs.rmSync(f, { force: true }); else fs.writeFileSync(f, String(n - 1));
    return true;
  }
  async send(m) {
    if (this._control("fail-next-send")) throw new ProviderError("mock provider: 503 service unavailable", { status: 503 });
    const id = "mock-" + sha256(`${m.messageId}|${m.to}`).slice(0, 16);
    const rec = { provider_message_id: id, message_id: m.messageId, thread_id: m.threadRef ?? `thr-${id.slice(5)}`, from: `${m.from.name} <${m.from.address}>`,
      to: m.to, subject: m.subject, body: m.body, in_reply_to: m.inReplyTo ?? null, sent_at: new Date().toISOString() };
    fs.writeFileSync(path.join(this.dir, "outbox", `${id}.json`), JSON.stringify(rec, null, 2));
    if (this._control("timeout-next-send")) throw new ProviderError("mock provider: timed out after the request was sent", { uncertain: true });
    if (this._control("crash-after-send")) process.kill(process.pid, "SIGKILL");
    return { provider_message_id: id, message_id: m.messageId, thread_id: rec.thread_id };
  }
  sent() { return fs.readdirSync(path.join(this.dir, "outbox")).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(this.dir, "outbox", f), "utf8"))); }
  async findSent({ messageId }) {
    const hit = this.sent().find((r) => r.message_id === messageId);
    return hit ? { provider_message_id: hit.provider_message_id, message_id: hit.message_id, thread_id: hit.thread_id } : null;
  }
  async listInbound({ since, fromDomains = [] }) {
    if (this._control("fail-next-poll")) throw new ProviderError("mock provider: inbox unavailable", { status: 503 });
    const out = [];
    for (const f of fs.readdirSync(path.join(this.dir, "inbox")).filter((x) => x.endsWith(".json")).sort()) {
      const raw = fs.readFileSync(path.join(this.dir, "inbox", f), "utf8");
      let m;
      try { m = JSON.parse(raw); } catch (e) {
        const from = raw.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/)?.[0] ?? null;
        if (from && inScope(from, fromDomains)) out.push({ provider_id: `mock-in-${f}`, from, malformed: true, error: `unparseable message: ${e.message}`, references: raw.match(/<genesis\.[a-f0-9]{24}@[^>]+>/)?.[0] ?? "" });
        continue;
      }
      if (!m || typeof m !== "object") continue;
      if (m.received_at && since && new Date(m.received_at) < since) continue;
      if (!inScope(String(m.from ?? ""), fromDomains)) continue;
      const item = { provider_id: m.provider_id ?? `mock-in-${f}`, ...m, headers: lower(m.headers) };
      if (this.metadataOnly) { delete item.body; item.metadata_only = true; }
      out.push(item);
    }
    return out;
  }
  deliver(name, message) { fs.writeFileSync(path.join(this.dir, "inbox", name), typeof message === "string" ? message : JSON.stringify(message, null, 2)); }
  arm(control, n = 1) { fs.writeFileSync(path.join(this.dir, "control", control), String(n)); }
}
const lower = (h) => Object.fromEntries(Object.entries(h ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
const addr = (s) => String(s).toLowerCase().match(/[^\s<>"]+@[^\s<>"]+/)?.[0] ?? "";
function inScope(from, domains) {
  const a = addr(from);
  if (/^(mailer-daemon|postmaster)@/.test(a)) return true;
  return domains.includes(a.split("@")[1]);
}

// ---------- Gmail ----------
// Scopes, narrowest first. The provider-level permission is what Google lets the token do; the application-level
// filter is what this code chooses to look at. They are different guarantees and are reported separately.
//   gmail.send      provider: can send as the account; cannot read anything.
//   gmail.metadata  provider: can read labels and HEADERS of every message in the mailbox; never bodies or
//                   attachments; the Gmail API also refuses free-text search (q=) under this scope.
//                   application: reads only the campaign's own threads (thread ids returned by our own sends), and
//                   for reconciliation the Message-ID header of the 20 newest Sent messages. Nothing else is fetched.
//   gmail.readonly  provider: can read EVERY message body in the mailbox. Only used if the founder chooses
//                   readMode "full" (automatic decline/interest classification); not the default.
export const GMAIL_SCOPES = Object.freeze({
  send: "https://www.googleapis.com/auth/gmail.send",
  metadata: "https://www.googleapis.com/auth/gmail.metadata",
  readonly: "https://www.googleapis.com/auth/gmail.readonly",
});
export const requiredScopes = (readMode) => [GMAIL_SCOPES.send, readMode === "full" ? GMAIL_SCOPES.readonly : GMAIL_SCOPES.metadata];

// A credential file readable only by the service identity that runs the worker (0600, owned by this process's uid).
export function fileCredentials(file) {
  return async () => {
    let st;
    try { st = fs.statSync(file); } catch { throw new ProviderError(`no credential file at ${file}: the founder has not connected the mailbox`, { retryable: false }); }
    if (!st.isFile()) throw new ProviderError(`${file} is not a regular file`, { retryable: false });
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new ProviderError(`${file} is owned by uid ${st.uid}, not by this worker (uid ${process.getuid()})`, { retryable: false });
    if ((st.mode & 0o077) !== 0) throw new ProviderError(`${file} is mode ${(st.mode & 0o777).toString(8)}; it must be 0600`, { retryable: false });
    try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { throw new ProviderError(`${file} is not valid JSON`, { retryable: false }); }
  };
}
// Credentials: one Keychain generic-password item (service "genesis-gmail-oauth", account = sender address) whose
// secret is JSON {client_id, client_secret, refresh_token}. Created by the founder (scripts/operator.js
// gmail-setup prints the exact command); never by an agent.
export function keychainCredentials(service, account) {
  return async () => {
    let out;
    try { out = execFileSync("/usr/bin/security", ["find-generic-password", "-s", service, "-a", account, "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }); }
    catch { throw new ProviderError(`no Keychain item ${service}/${account}: the founder has not installed Gmail credentials`, { retryable: false }); }
    try { return JSON.parse(out.trim()); } catch { throw new ProviderError("Keychain item is not valid JSON", { retryable: false }); }
  };
}
const b64url = (buf) => Buffer.from(buf).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
const encWord = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s).toString("base64")}?=`);
export function rfc822({ from, to, subject, body, messageId, inReplyTo }) {
  const h = [`From: ${encWord(from.name)} <${from.address}>`, `To: ${to}`, `Subject: ${encWord(subject)}`, `Message-ID: ${messageId}`,
    "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64"];
  if (inReplyTo) h.push(`In-Reply-To: ${inReplyTo}`, `References: ${inReplyTo}`);
  return h.join("\r\n") + "\r\n\r\n" + Buffer.from(body, "utf8").toString("base64").replace(/.{76}/g, "$&\r\n");
}
function textPart(payload) {
  if (!payload) return "";
  if (payload.mimeType === "text/plain" && payload.body?.data) return fromB64url(payload.body.data);
  for (const p of payload.parts ?? []) { const t = textPart(p); if (t) return t; }
  return "";
}

export class GmailProvider {
  constructor({ senderAddress, credentials, readMode = "metadata", fetchImpl = globalThis.fetch, apiBase = "https://gmail.googleapis.com", tokenUrl = "https://oauth2.googleapis.com/token", timeoutMs = 20_000 }) {
    if (!["metadata", "full"].includes(readMode)) throw new ProviderError(`unknown readMode ${readMode}`, { retryable: false });
    this.mode = "live"; this.expectedSender = senderAddress; this.senderAddress = null; this.readMode = readMode; this.grantedScopes = null;
    this.credentials = credentials; this.fetch = fetchImpl; this.api = apiBase; this.tokenUrl = tokenUrl; this.timeoutMs = timeoutMs; this._tok = null;
  }
  async _token() {
    if (this._tok && this._tok.exp > Date.now() + 60_000) return this._tok.value;
    const c = await this.credentials();
    const res = await this.fetch(this.tokenUrl, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: c.client_id, client_secret: c.client_secret, refresh_token: c.refresh_token, grant_type: "refresh_token" }) });
    if (!res.ok) throw new ProviderError(`OAuth token refresh failed: HTTP ${res.status}`, { status: res.status, retryable: res.status >= 500 });
    const j = await res.json();
    this._tok = { value: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3000) * 1000 };
    // Google returns the scopes actually granted to this token. They are checked, not assumed.
    this.grantedScopes = typeof j.scope === "string" ? j.scope.split(/\s+/).filter(Boolean).sort() : null;
    return this._tok.value;
  }
  async _call(method, p, body) {
    const tok = await this._token();
    const ctl = new AbortController(); const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    let res;
    try { res = await this.fetch(this.api + p, { method, signal: ctl.signal, headers: { authorization: `Bearer ${tok}`, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined }); }
    catch (e) { throw new ProviderError(`Gmail request failed: ${e.name === "AbortError" ? "timeout" : e.message}`, { uncertain: method === "POST" }); }
    finally { clearTimeout(timer); }
    if (!res.ok) throw new ProviderError(`Gmail ${method} ${p.split("?")[0]} -> HTTP ${res.status}`, { status: res.status, retryable: res.status >= 500 || res.status === 429 });
    return res.json();
  }
  async init() {
    await this._token();
    const need = requiredScopes(this.readMode);
    if (!this.grantedScopes) throw new ProviderError("Google did not report the granted scopes; refusing to run", { retryable: false });
    const missing = need.filter((x) => !this.grantedScopes.includes(x));
    const extra = this.grantedScopes.filter((x) => !need.includes(x));
    if (missing.length) throw new ProviderError(`mailbox permission missing: ${missing.join(", ")}`, { retryable: false });
    if (extra.length) throw new ProviderError(`mailbox permission is broader than this worker needs (${extra.join(", ")}); reconnect with only ${need.join(" + ")}`, { retryable: false });
    const p = await this._call("GET", "/gmail/v1/users/me/profile");
    this.senderAddress = p.emailAddress;
    if (this.expectedSender && p.emailAddress.toLowerCase() !== this.expectedSender.toLowerCase())
      throw new ProviderError(`connected mailbox is ${p.emailAddress}, expected ${this.expectedSender}`, { retryable: false });
    return p.emailAddress;
  }
  async send(m) {
    const raw = b64url(rfc822(m));
    const r = await this._call("POST", "/gmail/v1/users/me/messages/send", m.threadRef ? { raw, threadId: m.threadRef } : { raw });
    return { provider_message_id: r.id, message_id: m.messageId, thread_id: r.threadId };
  }
  async findSent({ messageId }) {
    if (this.readMode === "metadata") {
      // No search under gmail.metadata: read only the Message-ID header of the newest Sent messages.
      const r = await this._call("GET", "/gmail/v1/users/me/messages?labelIds=SENT&maxResults=20");
      for (const { id } of r.messages ?? []) {
        const m = await this._call("GET", `/gmail/v1/users/me/messages/${id}?format=metadata&metadataHeaders=Message-ID`);
        const mid = (m.payload?.headers ?? []).find((h) => String(h.name).toLowerCase() === "message-id")?.value;
        if (mid && mid.trim() === messageId) return { provider_message_id: m.id, message_id: messageId, thread_id: m.threadId };
      }
      return null;
    }
    const q = encodeURIComponent(`rfc822msgid:${messageId.replace(/[<>]/g, "")} in:sent`);
    const r = await this._call("GET", `/gmail/v1/users/me/messages?q=${q}&maxResults=1`);
    const id = r.messages?.[0]?.id;
    return id ? { provider_message_id: id, message_id: messageId, thread_id: r.messages[0].threadId } : null;
  }
  async listInbound({ since, fromDomains = [], threadRefs = [] }) {
    if (this.readMode === "metadata") return this._listThreadsMetadata({ since, threadRefs });
    if (!fromDomains.length) return [];
    const after = Math.floor(new Date(since).getTime() / 1000);
    const q = encodeURIComponent(`(${fromDomains.map((d) => `from:@${d}`).join(" OR ")} OR from:mailer-daemon OR from:postmaster) after:${after} -in:sent -in:chats`);
    const ids = []; let page = null;
    for (let i = 0; i < 4; i++) {
      const r = await this._call("GET", `/gmail/v1/users/me/messages?q=${q}&maxResults=50${page ? `&pageToken=${page}` : ""}`);
      ids.push(...(r.messages ?? [])); page = r.nextPageToken; if (!page) break;
    }
    const out = [];
    for (const { id } of ids) {
      let msg;
      try { msg = await this._call("GET", `/gmail/v1/users/me/messages/${id}?format=full`); }
      catch (e) { out.push({ provider_id: id, malformed: true, error: e.message, from: "" }); continue; }
      const hs = Object.fromEntries((msg.payload?.headers ?? []).map((h) => [String(h.name).toLowerCase(), h.value]));
      out.push({ provider_id: msg.id, thread_id: msg.threadId, from: hs.from ?? "", subject: hs.subject ?? "", body: textPart(msg.payload) || msg.snippet || "",
        received_at: msg.internalDate ? new Date(Number(msg.internalDate)).toISOString() : null, in_reply_to: hs["in-reply-to"] ?? "", references: hs.references ?? "",
        headers: { "auto-submitted": hs["auto-submitted"], "x-autoreply": hs["x-autoreply"] } });
    }
    return out;
  }
  // Metadata mode: look only inside the threads our own sends created. A reply that starts a brand-new thread is
  // not seen by the worker (the founder still sees it in the mailbox); that is the price of never listing the inbox.
  async _listThreadsMetadata({ since, threadRefs }) {
    const H = ["From", "Subject", "Date", "Message-ID", "In-Reply-To", "References", "Auto-Submitted", "X-Autoreply"].map((h) => `metadataHeaders=${h}`).join("&");
    const self = String(this.senderAddress ?? this.expectedSender ?? "").toLowerCase();
    const out = [];
    for (const tid of [...new Set(threadRefs)]) {
      let th;
      try { th = await this._call("GET", `/gmail/v1/users/me/threads/${encodeURIComponent(tid)}?format=metadata&${H}`); }
      catch (e) { if (e.status === 404) continue; throw e; }
      for (const msg of th.messages ?? []) {
        const labels = msg.labelIds ?? [];
        if (labels.includes("SENT") || labels.includes("DRAFT")) continue;
        const hs = Object.fromEntries((msg.payload?.headers ?? []).map((h) => [String(h.name).toLowerCase(), h.value]));
        if (addr(hs.from ?? "") === self) continue;
        const received = msg.internalDate ? new Date(Number(msg.internalDate)) : null;
        if (since && received && received < new Date(since)) continue;
        out.push({ provider_id: msg.id, thread_id: msg.threadId ?? tid, from: hs.from ?? "", subject: hs.subject ?? "", metadata_only: true,
          received_at: received ? received.toISOString() : null, in_reply_to: hs["in-reply-to"] ?? "", references: hs.references ?? "",
          headers: { "auto-submitted": hs["auto-submitted"], "x-autoreply": hs["x-autoreply"] } });
      }
    }
    return out;
  }
}
