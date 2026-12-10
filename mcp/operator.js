// Phase 6 — the Genesis operator: standing authority + a durable execution engine.
//
// What this module is for. Until Phase 6 every external action was a founder-gated MCP tool call made from an
// interactive Claude Code session (gate.js asks per call), and nothing ran when that session ended
// (collaboration.js: "Genisis has no background daemon and no independent scheduler"). This module adds:
//
//   1. STANDING AUTHORITY. A founder-issued authorization record, signed with an Ed25519 key whose private half is
//      passphrase-encrypted and used only by scripts/founder-authorize.js. The worker verifies the signature against
//      a pinned public key before EVERY external action. An agent can write rows anywhere it likes; it cannot mint a
//      signature, so it cannot grant itself authority. Revocation is the opposite: it needs no signature at all
//      (anyone may only ever REDUCE authority), and a STOP file halts every external action.
//   2. A DURABLE ENGINE over its own SQLite file (operator.db): a task queue with run_at, execution leases, bounded
//      retries with backoff, a dead-letter state, at-most-once external actions (in_progress -> uncertain ->
//      reconcile, never blind re-send), and a hash-chained audit table.
//   3. THE COMMERCIAL STATE MACHINE from the Phase 6 mandate, where every transition names a trigger type and the
//      external ones carry provider evidence.
//
// What it deliberately does NOT do. It never calls an LLM, never writes free-form text to a prospect (every outbound
// body is a signed template rendered with signed merge values), never executes a Level 3 action (there is no code
// path for spending, charging, contracting or publishing here: those are always escalations), and never counts an
// internal evaluation as customer validation.
import { DatabaseSync } from "node:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { canonical, sha256, nowIso } from "./common.js";

export const AUTH_SCHEMA = "genesis.authorization/v1";
export const EXPERIMENT_SCHEMA = "genesis.experiment/v1";

// ---------- permission levels ----------
// Level 1: internal work, no authorization needed. Level 2: bounded external execution, needs a standing
// authorization naming the action. Level 3: high impact, never executable by the worker under any authorization.
export const ACTION_LEVEL = Object.freeze({
  record_interest: 1, draft_reply: 1, evaluate: 1,
  send_initial: 2, send_follow_up: 2, check_replies: 2, send_interview_proposal: 2,
  spend_money: 3, hire_contractor: 3, accept_contract: 3, legal_representation: 3, charge_customer: 3,
  issue_refund: 3, publish_production: 3, access_sensitive_records: 3, expand_campaign: 3, send_freeform: 3,
});
export const LEVEL2_ACTIONS = Object.keys(ACTION_LEVEL).filter((a) => ACTION_LEVEL[a] === 2);
export const LEVEL3_ACTIONS = Object.keys(ACTION_LEVEL).filter((a) => ACTION_LEVEL[a] === 3);

// ---------- the commercial state machine ----------
export const STATES = ["OPPORTUNITY_SELECTED", "EXPERIMENT_PREPARED", "AUTHORIZATION_REQUIRED", "AUTHORIZED", "EXECUTING",
  "WAITING_FOR_EXTERNAL_RESPONSE", "RESPONSE_RECEIVED", "FOLLOW_UP_OR_INTERVIEW", "EXPERIMENT_EVALUATED",
  "CONTINUE", "REFINE", "REJECT", "ESCALATE"];
export const TERMINAL = ["CONTINUE", "REFINE", "REJECT", "ESCALATE"];
// edge -> the trigger types that may cause it. A transition with any other trigger is refused.
const EDGES = {
  "OPPORTUNITY_SELECTED>EXPERIMENT_PREPARED": ["experiment_spec_validated"],
  "EXPERIMENT_PREPARED>AUTHORIZATION_REQUIRED": ["no_valid_authorization"],
  "EXPERIMENT_PREPARED>AUTHORIZED": ["signed_authorization_verified"],
  "AUTHORIZATION_REQUIRED>AUTHORIZED": ["signed_authorization_verified"],
  "AUTHORIZED>EXECUTING": ["first_action_dispatched"],
  "EXECUTING>WAITING_FOR_EXTERNAL_RESPONSE": ["initial_sends_complete"],
  "EXECUTING>RESPONSE_RECEIVED": ["inbound_matched"],
  "WAITING_FOR_EXTERNAL_RESPONSE>RESPONSE_RECEIVED": ["inbound_matched"],
  "FOLLOW_UP_OR_INTERVIEW>RESPONSE_RECEIVED": ["inbound_matched"],
  "RESPONSE_RECEIVED>FOLLOW_UP_OR_INTERVIEW": ["response_classified"],
  "FOLLOW_UP_OR_INTERVIEW>WAITING_FOR_EXTERNAL_RESPONSE": ["response_handled", "follow_up_sent"],
  "WAITING_FOR_EXTERNAL_RESPONSE>FOLLOW_UP_OR_INTERVIEW": ["follow_up_due"],
  "FOLLOW_UP_OR_INTERVIEW>EXECUTING": ["sends_outstanding"],
  "WAITING_FOR_EXTERNAL_RESPONSE>EXPERIMENT_EVALUATED": ["window_closed", "all_contacts_closed"],
  "FOLLOW_UP_OR_INTERVIEW>EXPERIMENT_EVALUATED": ["window_closed", "all_contacts_closed"],
  "EXECUTING>EXPERIMENT_EVALUATED": ["window_closed", "all_contacts_closed"],
  "AUTHORIZATION_REQUIRED>EXPERIMENT_EVALUATED": ["window_closed"],
  "EXPERIMENT_EVALUATED>CONTINUE": ["evaluation_rule"],
  "EXPERIMENT_EVALUATED>REFINE": ["evaluation_rule"],
  "EXPERIMENT_EVALUATED>REJECT": ["evaluation_rule"],
  "EXPERIMENT_EVALUATED>ESCALATE": ["evaluation_rule"],
};
// From any live (non-terminal, post-authorization) state, losing authority pauses the workflow.
const PAUSABLE = ["AUTHORIZED", "EXECUTING", "WAITING_FOR_EXTERNAL_RESPONSE", "RESPONSE_RECEIVED", "FOLLOW_UP_OR_INTERVIEW"];
for (const s of PAUSABLE) EDGES[`${s}>AUTHORIZATION_REQUIRED`] = ["authorization_invalid", "authorization_boundary"];
// External triggers must carry evidence (a provider id, a signature hash) — an agent's say-so is not one.
const EVIDENCE_REQUIRED = new Set(["signed_authorization_verified", "first_action_dispatched", "initial_sends_complete",
  "inbound_matched", "follow_up_sent"]);
export function edgeAllowed(from, to, trigger) { return (EDGES[`${from}>${to}`] ?? []).includes(trigger); }

export class OperatorError extends Error { constructor(code, message) { super(message); this.code = code; } }

// ---------- signatures ----------
export function keyId(publicKeyPem) {
  const der = crypto.createPublicKey(publicKeyPem).export({ type: "spki", format: "der" });
  return crypto.createHash("sha256").update(der).digest("hex").slice(0, 16);
}
export function generateFounderKeypair(passphrase) {
  if (typeof passphrase !== "string" || passphrase.length < 12) throw new OperatorError("WEAK_PASSPHRASE", "passphrase must be at least 12 characters");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey, key_id: keyId(publicKey) };
}
// The founder's private key at rest. Node's encrypted PKCS#8 uses PBKDF2 with ~2,048 iterations, cheap to attack
// offline for an agent that can read the file at the same uid. Sealing uses scrypt (N=2^17, ~128 MiB per guess) and
// AES-256-GCM, so each passphrase guess costs real memory and time.
export const SEAL = Object.freeze({ kdf: "scrypt", N: 2 ** 17, r: 8, p: 1, keylen: 32 });
export function sealPrivateKey(pkcs8Pem, passphrase) {
  if (typeof passphrase !== "string" || passphrase.length < 16) throw new OperatorError("WEAK_PASSPHRASE", "passphrase must be at least 16 characters (use several random words)");
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, SEAL.keylen, { N: SEAL.N, r: SEAL.r, p: SEAL.p, maxmem: 512 * 1024 * 1024 });
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(pkcs8Pem, "utf8"), c.final()]);
  return { format: "genesis.sealed-key/v1", kdf: SEAL.kdf, N: SEAL.N, r: SEAL.r, p: SEAL.p, salt: salt.toString("base64"), iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") };
}
export function openPrivateKey(sealed, passphrase) {
  if (sealed?.format !== "genesis.sealed-key/v1") throw new OperatorError("BAD_KEY", "not a sealed founder key");
  const key = crypto.scryptSync(String(passphrase), Buffer.from(sealed.salt, "base64"), SEAL.keylen, { N: sealed.N, r: sealed.r, p: sealed.p, maxmem: 512 * 1024 * 1024 });
  const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(sealed.iv, "base64"));
  d.setAuthTag(Buffer.from(sealed.tag, "base64"));
  try { return crypto.createPrivateKey(Buffer.concat([d.update(Buffer.from(sealed.ct, "base64")), d.final()]).toString("utf8")); }
  catch { throw new OperatorError("BAD_PASSPHRASE", "wrong passphrase or damaged key file"); }
}
export function generateSealedFounderKey(passphrase) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519", { publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  return { publicKeyPem: publicKey, sealed: sealPrivateKey(privateKey, passphrase), key_id: keyId(publicKey) };
}
export function docHash(doc) { return sha256(canonical(doc)); }
export function signAuthorization(doc, privateKeyPem, passphrase) {
  const problems = validateAuthorizationDoc(doc);
  if (problems.length) throw new OperatorError("INVALID_AUTHORIZATION", problems.join("; "));
  const key = typeof privateKeyPem === "object" && privateKeyPem?.format ? openPrivateKey(privateKeyPem, passphrase) : crypto.createPrivateKey({ key: privateKeyPem, passphrase });
  const pub = crypto.createPublicKey(key).export({ type: "spki", format: "pem" });
  const sig = crypto.sign(null, Buffer.from(canonical(doc)), key).toString("base64");
  return { authorization: doc, signature: { alg: "ed25519", key_id: keyId(pub), doc_sha256: docHash(doc), value: sig } };
}
// Pure verification. Returns {ok, reason}. Checks the signature, the key pin and the document's own validity.
export function verifySignedAuthorization(signed, publicKeyPem) {
  if (!signed || typeof signed !== "object" || !signed.authorization || !signed.signature) return { ok: false, reason: "not a signed authorization" };
  if (!publicKeyPem) return { ok: false, reason: "no founder public key is pinned; no authorization can be trusted" };
  const { authorization: doc, signature: s } = signed;
  if (s.alg !== "ed25519") return { ok: false, reason: `unsupported signature algorithm ${s.alg}` };
  let pinned; try { pinned = keyId(publicKeyPem); } catch (e) { return { ok: false, reason: `pinned public key unreadable: ${e.message}` }; }
  if (s.key_id !== pinned) return { ok: false, reason: `signed by key ${s.key_id}, but the pinned founder key is ${pinned}` };
  let good = false;
  try { good = crypto.verify(null, Buffer.from(canonical(doc)), crypto.createPublicKey(publicKeyPem), Buffer.from(String(s.value), "base64")); }
  catch (e) { return { ok: false, reason: `signature check failed: ${e.message}` }; }
  if (!good) return { ok: false, reason: "signature does not match the document (forged or altered)" };
  const problems = validateAuthorizationDoc(doc);
  if (problems.length) return { ok: false, reason: `signed document is invalid: ${problems.join("; ")}` };
  return { ok: true, doc_sha256: docHash(doc), key_id: pinned };
}

// ---------- authorization document validation ----------
const isIso = (v) => typeof v === "string" && !Number.isNaN(Date.parse(v));
const isEmail = (v) => typeof v === "string" && /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[a-z]{2,}$/i.test(v);
export function validateAuthorizationDoc(d) {
  const p = [];
  if (!d || typeof d !== "object") return ["authorization must be an object"];
  if (d.schema !== AUTH_SCHEMA) p.push(`schema must be ${AUTH_SCHEMA}`);
  for (const k of ["authorization_id", "campaign_id", "experiment_id", "issued_by"]) if (typeof d[k] !== "string" || !d[k]) p.push(`${k} required`);
  if (d.issued_by && d.issued_by !== "founder") p.push("issued_by must be founder");
  for (const k of ["issued_at", "expires_at"]) if (!isIso(d[k])) p.push(`${k} must be an ISO timestamp`);
  if (!d.sender || !isEmail(d.sender.address) || typeof d.sender.name !== "string") p.push("sender.name and a valid sender.address required");
  const rs = d.audience?.recipients;
  if (!Array.isArray(rs) || rs.length === 0) p.push("audience.recipients must be a non-empty list");
  else {
    const ids = new Set(), addrs = new Set();
    for (const r of rs) {
      if (!r || typeof r.recipient_id !== "string" || !isEmail(r.address)) { p.push("every recipient needs recipient_id and a valid address"); break; }
      if (ids.has(r.recipient_id) || addrs.has(r.address.toLowerCase())) p.push(`duplicate recipient ${r.recipient_id}/${r.address}`);
      ids.add(r.recipient_id); addrs.add(r.address.toLowerCase());
    }
  }
  const L = d.limits ?? {};
  for (const k of ["max_unique_recipients", "max_messages_per_recipient", "max_total_messages", "max_sends_per_day"]) if (!Number.isInteger(L[k]) || L[k] < 0) p.push(`limits.${k} must be a non-negative integer`);
  if (Array.isArray(rs) && Number.isInteger(L.max_unique_recipients) && rs.length > L.max_unique_recipients) p.push("more recipients listed than limits.max_unique_recipients");
  const T = d.content?.templates;
  if (d.content?.mode !== "exact_templates" || !T || typeof T !== "object" || !T.initial) p.push("content.mode must be exact_templates with at least an initial template");
  else for (const [name, t] of Object.entries(T)) if (typeof t?.subject !== "string" || typeof t?.body !== "string") p.push(`template ${name} needs subject and body`);
  if (!Array.isArray(d.allowed_tools) || !d.allowed_tools.length) p.push("allowed_tools required");
  else for (const a of d.allowed_tools) {
    if (!(a in ACTION_LEVEL)) p.push(`unknown action ${a}`);
    else if (ACTION_LEVEL[a] === 3) p.push(`a standing authorization cannot carry the Level 3 action ${a}`);
  }
  if (d.spending_limit_usd !== 0) p.push("spending_limit_usd must be 0: spending is Level 3 and is never delegated to the worker");
  if (!d.window || !isIso(d.window.not_before) || !isIso(d.window.not_after)) p.push("window.not_before and window.not_after required");
  else if (Date.parse(d.window.not_after) > Date.parse(d.expires_at)) p.push("window.not_after cannot be later than expires_at");
  const sched = d.follow_ups?.schedule ?? [];
  if (!Array.isArray(sched)) p.push("follow_ups.schedule must be a list");
  else for (const f of sched) if (!T?.[f.template] || !Number.isInteger(f.after_business_days) || f.after_business_days < 1) p.push(`follow-up ${f.template} needs a known template and after_business_days >= 1`);
  if (Number.isInteger(L.max_messages_per_recipient) && 1 + (d.follow_ups?.permitted ? sched.length : 0) > L.max_messages_per_recipient) p.push("initial + follow-ups exceed max_messages_per_recipient");
  if (d.follow_ups?.permitted && sched.length && !d.allowed_tools?.includes("send_follow_up")) p.push("follow-ups scheduled but send_follow_up not allowed");
  if (!d.stop_conditions || typeof d.stop_conditions !== "object") p.push("stop_conditions required");
  if (!Array.isArray(d.escalate_on)) p.push("escalate_on required");
  if (d.interview?.mode === "auto_propose_slots") {
    if (!d.allowed_tools?.includes("send_interview_proposal")) p.push("auto_propose_slots requires send_interview_proposal");
    if (!T?.interview_proposal) p.push("auto_propose_slots requires an interview_proposal template");
    if (!Array.isArray(d.interview.slots) || !d.interview.slots.length || !d.interview.slots.every(isIso)) p.push("interview.slots must be ISO timestamps");
  }
  return p;
}

// ---------- experiment accountability (Phase 6 §7) ----------
export function validateExperimentSpec(e) {
  const p = [];
  if (!e || e.schema !== EXPERIMENT_SCHEMA) return [`schema must be ${EXPERIMENT_SCHEMA}`];
  for (const k of ["experiment_id", "campaign_id", "responsible_agent", "objective", "evidence_requirement", "next_action"]) if (typeof e[k] !== "string" || !e[k].trim()) p.push(`${k} required`);
  if (!e.time_horizon || !isIso(e.time_horizon.ends_at)) p.push("time_horizon.ends_at required");
  const b = e.budget ?? {};
  for (const k of ["max_external_actions", "max_worker_tasks"]) if (!Number.isInteger(b[k]) || b[k] < 1) p.push(`budget.${k} must be a positive integer`);
  if (b.max_spend_usd !== 0) p.push("budget.max_spend_usd must be 0");
  const s = e.success_condition, r = e.rejection_condition;
  if (!s || !Number.isInteger(s.min_interested)) p.push("success_condition.min_interested required");
  if (!r || typeof r.description !== "string") p.push("rejection_condition.description required");
  return p;
}

// ---------- content ----------
export function render(template, merge) {
  const missing = [];
  const fill = (s) => s.replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => (typeof merge?.[k] === "string" ? merge[k] : (missing.push(k), `{{${k}}}`)));
  const out = { subject: fill(template.subject), body: fill(template.body) };
  if (missing.length) throw new OperatorError("UNFILLED_MERGE_FIELD", `template needs ${[...new Set(missing)].join(", ")}`);
  return out;
}
// Merge values come only from the signed document; SLOTS is derived from the signed interview.slots.
export function slotsText(doc, now) {
  const tz = doc.interview?.timezone ?? doc.window?.send_hours?.tz ?? "UTC";
  return (doc.interview?.slots ?? []).filter((s) => new Date(s) > new Date(now.getTime() + 24 * 3_600_000)).slice(0, 3)
    .map((s) => "- " + new Date(s).toLocaleString("en-US", { timeZone: tz, weekday: "long", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short" })).join("\n");
}
export function mergeFor(doc, r, action, now) {
  return action === "send_interview_proposal" ? { ...(r.merge ?? {}), SLOTS: slotsText(doc, now) } : (r.merge ?? {});
}
export const contentHash = (m) => sha256(`${m.to}\n${m.subject}\n${m.body}`);
export function messageIdFor(actionKey, senderAddress) {
  return `<genesis.${sha256(actionKey).slice(0, 24)}@${String(senderAddress).split("@")[1]}>`;
}

// ---------- reply classification (deterministic; anything uncertain escalates) ----------
export const CLASSES = ["bounce", "auto_reply", "legal_or_complaint", "opt_out", "decline", "interested", "question", "unclear", "reply_unread", "malformed"];
export const FOUNDER_CLASSES = ["interested", "decline", "opt_out", "question", "unclear", "legal_or_complaint"];
export function classifyReply(msg) {
  // Metadata-only providers (Gmail scope gmail.metadata) never see a body. Only header facts are classified; a human
  // reply is "reply_unread" and goes to the founder, who reads it in their own mailbox.
  if (msg && typeof msg === "object" && msg.metadata_only && typeof msg.from === "string") {
    const from = msg.from.toLowerCase(), subj = String(msg.subject ?? ""), h = msg.headers ?? {};
    if (/mailer-daemon|postmaster@/.test(from) || /undeliverable|delivery status notification|mail delivery (failed|subsystem)|returned mail/i.test(subj)) return { class: "bounce", reason: "delivery failure notice (headers)" };
    if (/auto-replied|auto-generated/i.test(String(h["auto-submitted"] ?? "")) || h["x-autoreply"] || /^(out of (the )?office|automatic reply|auto:|autoreply)/i.test(subj)) return { class: "auto_reply", reason: "automatic reply (headers)" };
    return { class: "reply_unread", reason: "a person replied; the worker's mailbox permission does not include message bodies" };
  }
  if (!msg || typeof msg !== "object" || typeof msg.from !== "string" || typeof msg.body !== "string") return { class: "malformed", reason: "missing from or body" };
  const from = msg.from.toLowerCase(), subj = String(msg.subject ?? ""), h = msg.headers ?? {};
  const text = `${subj}\n${msg.body}`.slice(0, 20000);
  // Only the reply's own words: quoted history (lines starting with ">", or after "On ... wrote:") is ignored,
  // otherwise our own outbound question mark would make every reply look like a question.
  const own = msg.body.split(/\n(?:On .{0,200}wrote:|-{2,}\s*Original Message)/i)[0].split("\n").filter((l) => !l.trim().startsWith(">")).join("\n");
  if (/mailer-daemon|postmaster@/.test(from) || /undeliverable|delivery status notification|mail delivery (failed|subsystem)|returned mail/i.test(subj))
    return { class: "bounce", reason: "delivery failure notice" };
  if (/auto-replied|auto-generated/i.test(String(h["auto-submitted"] ?? "")) || h["x-autoreply"] || /^(out of (the )?office|automatic reply|auto:|autoreply)/i.test(subj))
    return { class: "auto_reply", reason: "automatic reply" };
  if (/\b(lawyer|attorney|legal action|cease and desist|report(ed)? (you|this) as spam|harass|gdpr complaint|this is spam)\b/i.test(own))
    return { class: "legal_or_complaint", reason: "legal/complaint language" };
  if (/\b(unsubscribe|remove me|take me off|stop (emailing|contacting|messaging)|do not (contact|email)|don'?t (contact|email))\b/i.test(own))
    return { class: "opt_out", reason: "opt-out request" };
  if (/\b(not interested|no thanks|no thank you|we('| a)re (all )?(set|good)|pass on this|not a (good )?fit|no need|not at this time)\b/i.test(own))
    return { class: "decline", reason: "decline language" };
  const interest = /\b(happy to (chat|talk|help|share)|sure[,!. ]|let'?s (talk|chat|set)|sounds good|glad to (chat|help)|(i'?m|we'?re) (free|available)|book a (time|call)|grab (a )?time|open to (a )?(chat|call))\b/i.test(own);
  if (interest && !/\?/.test(own)) return { class: "interested", reason: "clear interest, no open question" };
  if (/\?/.test(own)) return { class: "question", reason: "reply asks a question" + (interest ? " (with interest)" : "") };
  if (!own.trim()) return { class: "unclear", reason: "empty reply" };
  return { class: "unclear", reason: "no rule matched" };
}

// ---------- time helpers ----------
export function addBusinessDays(date, n) {
  const d = new Date(date.getTime()); let left = n;
  while (left > 0) { d.setUTCDate(d.getUTCDate() + 1); const wd = d.getUTCDay(); if (wd !== 0 && wd !== 6) left--; }
  return d;
}
function localParts(date, tz) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", hourCycle: "h23", weekday: "short", year: "numeric", month: "2-digit", day: "2-digit" })
    .formatToParts(date).map((x) => [x.type, x.value]));
  return { hour: Number(parts.hour), weekday: parts.weekday, day: `${parts.year}-${parts.month}-${parts.day}` };
}
export function inSendHours(date, sh) {
  if (!sh) return true;
  const { hour, weekday } = localParts(date, sh.tz);
  if (sh.weekdays_only && (weekday === "Sat" || weekday === "Sun")) return false;
  return hour >= sh.start && hour < sh.end;
}
export function nextSendSlot(date, sh) {
  if (inSendHours(date, sh)) return date;
  let t = new Date(Math.floor(date.getTime() / 3_600_000) * 3_600_000 + 3_600_000);
  for (let i = 0; i < 24 * 9; i++, t = new Date(t.getTime() + 3_600_000)) if (inSendHours(t, sh)) return t;
  return null;
}
const localDay = (date, sh) => localParts(date, sh?.tz ?? "UTC").day;

// ---------- the authority check: run before EVERY external action ----------
// req = {action, recipient_id?, template?, message?:{to,subject,body}, spend_usd?}
// ctx = {now, revoked:Set, stopped:bool, counters:{unique_contacted:Set, per_recipient:{}, total, today}, contact}
// Returns {ok:true} | {ok:false, code, reason, kind:"boundary"|"defer"|"refuse", retry_at?}
export function checkAuthority(doc, req, ctx) {
  const no = (code, reason, kind = "boundary", extra = {}) => ({ ok: false, code, reason, kind, ...extra });
  const now = ctx.now;
  if (ctx.stopped) return no("STOPPED", "the STOP file is present: every external action is halted");
  if (ctx.revoked?.has(doc.authorization_id)) return no("REVOKED", `authorization ${doc.authorization_id} was revoked`);
  if (now >= new Date(doc.expires_at)) return no("EXPIRED", `authorization expired at ${doc.expires_at}`);
  if (now < new Date(doc.window.not_before)) return no("NOT_YET", `window opens ${doc.window.not_before}`, "defer", { retry_at: new Date(doc.window.not_before) });
  if (now >= new Date(doc.window.not_after)) return no("WINDOW_CLOSED", `window closed ${doc.window.not_after}`);
  if (!(req.action in ACTION_LEVEL)) return no("UNKNOWN_ACTION", `${req.action} is not a known action`, "refuse");
  if (ACTION_LEVEL[req.action] === 3) return no("LEVEL3", `${req.action} is Level 3 and needs its own explicit founder authorization`);
  if (ACTION_LEVEL[req.action] === 2 && !doc.allowed_tools.includes(req.action)) return no("TOOL_NOT_ALLOWED", `${req.action} is not in this authorization's allowed_tools`);
  if ((req.spend_usd ?? 0) > doc.spending_limit_usd) return no("SPEND", `spend ${req.spend_usd} exceeds limit ${doc.spending_limit_usd}`);
  if (!["send_initial", "send_follow_up", "send_interview_proposal"].includes(req.action)) return { ok: true };

  // --- sends ---
  const r = doc.audience.recipients.find((x) => x.recipient_id === req.recipient_id);
  if (!r) return no("RECIPIENT_NOT_APPROVED", `recipient ${req.recipient_id} is not in the approved audience`);
  if (!req.message || req.message.to.toLowerCase() !== r.address.toLowerCase()) return no("ADDRESS_MISMATCH", "message address differs from the approved recipient address");
  const tpl = doc.content.templates[req.template];
  if (!tpl) return no("TEMPLATE_NOT_APPROVED", `template ${req.template} is not in the signed content`);
  let expected; try { expected = render(tpl, mergeFor(doc, r, req.action, now)); } catch (e) { return no("TEMPLATE_RENDER", e.message); }
  if (contentHash({ to: r.address, ...expected }) !== contentHash(req.message)) return no("CONTENT_MISMATCH", "rendered message differs from the signed template");
  const c = ctx.contact ?? {};
  if (c.stopped_reason) return no("RECIPIENT_STOPPED", `recipient stopped: ${c.stopped_reason}`, "refuse");
  if (req.action === "send_initial" && (c.messages_sent ?? 0) > 0) return no("ALREADY_SENT", "initial message already sent to this recipient", "refuse");
  if (req.action === "send_follow_up") {
    if (!doc.follow_ups?.permitted) return no("FOLLOW_UPS_NOT_PERMITTED", "follow-ups are not permitted");
    if (c.replied_at) return no("RECIPIENT_REPLIED", "recipient has replied; automated follow-ups stop", "refuse");
    if (c.next_template !== req.template) return no("OUT_OF_SEQUENCE", `next permitted follow-up is ${c.next_template ?? "none"}`, "refuse");
    if (c.next_due_at && now < new Date(c.next_due_at)) return no("NOT_DUE", `follow-up due ${c.next_due_at}`, "defer", { retry_at: new Date(c.next_due_at) });
  }
  if (req.action === "send_interview_proposal" && doc.interview?.mode !== "auto_propose_slots") return no("INTERVIEW_NOT_AUTONOMOUS", "interview proposals are not delegated");
  const L = doc.limits, k = ctx.counters;
  if ((c.messages_sent ?? 0) + 1 > L.max_messages_per_recipient) return no("RECIPIENT_LIMIT", `max ${L.max_messages_per_recipient} messages per recipient`);
  if (!k.unique_contacted.has(r.recipient_id) && k.unique_contacted.size + 1 > L.max_unique_recipients) return no("UNIQUE_LIMIT", `max ${L.max_unique_recipients} unique recipients`);
  if (k.total + 1 > L.max_total_messages) return no("TOTAL_LIMIT", `max ${L.max_total_messages} messages in this campaign`);
  if (k.today + 1 > L.max_sends_per_day) {
    const tomorrow = nextSendSlot(new Date(Math.ceil((now.getTime() + 1) / 86_400_000) * 86_400_000), doc.window.send_hours);
    return no("DAILY_LIMIT", `max ${L.max_sends_per_day} sends per day`, "defer", { retry_at: tomorrow });
  }
  if (L.min_seconds_between_sends && k.last_send_at && now.getTime() - new Date(k.last_send_at).getTime() < L.min_seconds_between_sends * 1000)
    return no("SPACING", "minimum spacing between sends", "defer", { retry_at: new Date(new Date(k.last_send_at).getTime() + L.min_seconds_between_sends * 1000) });
  if (!inSendHours(now, doc.window.send_hours)) return no("OUTSIDE_SEND_HOURS", "outside permitted send hours", "defer", { retry_at: nextSendSlot(now, doc.window.send_hours) });
  return { ok: true };
}

// ---------- the durable engine ----------
const DDL = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS authorizations (authorization_id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL, signed TEXT NOT NULL,
  doc_sha256 TEXT NOT NULL, key_id TEXT NOT NULL, imported_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS revocations (authorization_id TEXT NOT NULL, revoked_at TEXT NOT NULL, reason TEXT, by TEXT);
CREATE TABLE IF NOT EXISTS workflows (workflow_id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL UNIQUE, experiment TEXT NOT NULL,
  state TEXT NOT NULL, authorization_id TEXT, outcome TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS transitions (seq INTEGER PRIMARY KEY AUTOINCREMENT, workflow_id TEXT NOT NULL, from_state TEXT, to_state TEXT NOT NULL,
  trigger_type TEXT NOT NULL, trigger_ref TEXT, evidence TEXT NOT NULL DEFAULT '[]', at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS contacts (workflow_id TEXT NOT NULL, recipient_id TEXT NOT NULL, address TEXT NOT NULL, state TEXT NOT NULL,
  messages_sent INTEGER NOT NULL DEFAULT 0, first_message_id TEXT, thread_ref TEXT, last_sent_at TEXT, next_template TEXT, next_due_at TEXT,
  replied_at TEXT, reply_class TEXT, stopped_reason TEXT, PRIMARY KEY (workflow_id, recipient_id));
CREATE TABLE IF NOT EXISTS tasks (task_id TEXT PRIMARY KEY, workflow_id TEXT, kind TEXT NOT NULL CHECK (kind IN ('send','poll','process_inbound','evaluate')),
  payload TEXT NOT NULL DEFAULT '{}', dedupe_key TEXT UNIQUE, run_at TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','leased','done','blocked','dead')), attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 4, lease_owner TEXT, lease_until TEXT, last_error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS tasks_due ON tasks(status, run_at);
CREATE TABLE IF NOT EXISTS actions (action_key TEXT PRIMARY KEY, workflow_id TEXT, action TEXT NOT NULL, request_hash TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('in_progress','succeeded','failed','uncertain')), mode TEXT NOT NULL, provider_ref TEXT,
  evidence TEXT NOT NULL DEFAULT '[]', owner TEXT, error TEXT, started_at TEXT NOT NULL, finished_at TEXT);
CREATE TABLE IF NOT EXISTS inbound (inbound_id TEXT PRIMARY KEY, workflow_id TEXT, recipient_id TEXT, mode TEXT NOT NULL, from_addr TEXT,
  subject TEXT, excerpt TEXT, received_at TEXT, matched_by TEXT, class TEXT, class_reason TEXT, malformed INTEGER NOT NULL DEFAULT 0,
  raw_sha256 TEXT, ingested_at TEXT NOT NULL, processed_at TEXT);
CREATE TABLE IF NOT EXISTS drafts (draft_id TEXT PRIMARY KEY, workflow_id TEXT, recipient_id TEXT, inbound_id TEXT, subject TEXT, body TEXT, created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS escalations (escalation_id TEXT PRIMARY KEY, workflow_id TEXT, kind TEXT NOT NULL, summary TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}', dedupe_key TEXT UNIQUE, status TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, resolved_at TEXT);
CREATE TABLE IF NOT EXISTS audit (seq INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, actor TEXT NOT NULL, type TEXT NOT NULL,
  workflow_id TEXT, ref TEXT, detail TEXT NOT NULL DEFAULT '{}', prev_hash TEXT, hash TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'audit is append-only'); END;
CREATE TRIGGER IF NOT EXISTS transitions_no_update BEFORE UPDATE ON transitions BEGIN SELECT RAISE(ABORT, 'transitions are append-only'); END;
`;
const J = (v) => JSON.stringify(v ?? null);
const P = (s, d = null) => { try { return s == null ? d : JSON.parse(s); } catch { return d; } };
const iso = (d) => (d instanceof Date ? d.toISOString() : d);
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

export const DEFAULTS = Object.freeze({ lease_ms: 60_000, poll_interval_ms: 15 * 60_000, backoff_ms: 30_000, max_attempts: 4, excerpt_chars: 4000 });

export class Operator {
  constructor(dbPath, { publicKeyPem = null, readonly = false, mirror = null, stopFile = null, options = {} } = {}) {
    this.path = dbPath; this.readonly = readonly; this.publicKeyPem = publicKeyPem; this.mirror = mirror;
    this.stopFile = stopFile ?? path.join(path.dirname(dbPath), "operator.STOP");
    this.opt = { ...DEFAULTS, ...options };
    if (!readonly) fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath, { readOnly: readonly });
    this.db.exec("PRAGMA busy_timeout = 5000");
    if (!readonly) { this.db.exec("PRAGMA journal_mode = WAL"); this.db.exec(DDL); }
  }
  static open(stateDir, opts = {}) { return new Operator(path.join(stateDir, "operator.db"), { stopFile: path.join(stateDir, "operator.STOP"), ...opts }); }
  close() { try { this.db.close(); } catch { /* closed */ } }

  tx(fn) {
    const deadline = Date.now() + 10_000;
    for (;;) {
      try { this.db.exec("BEGIN IMMEDIATE"); break; }
      catch (e) { if (/busy|locked/i.test(e.message) && Date.now() < deadline) { sleepSync(15); continue; } throw e; }
    }
    try { const r = fn(); this.db.exec("COMMIT"); return r; } catch (e) { try { this.db.exec("ROLLBACK"); } catch { /* */ } throw e; }
  }
  all(sql, ...a) { return this.db.prepare(sql).all(...a); }
  get(sql, ...a) { return this.db.prepare(sql).get(...a); }
  run(sql, ...a) { return this.db.prepare(sql).run(...a); }

  audit(actor, type, { workflow_id = null, ref = null, detail = {} } = {}, at = nowIso()) {
    const prev = this.get("SELECT hash FROM audit ORDER BY seq DESC LIMIT 1")?.hash ?? null;
    const body = canonical({ at, actor, type, workflow_id, ref, detail });
    const hash = sha256((prev ?? "") + "\n" + body);
    this.run("INSERT INTO audit (at, actor, type, workflow_id, ref, detail, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?)", at, actor, type, workflow_id, ref, J(detail), prev, hash);
    if (this.mirror) { try { this.mirror({ at, actor, type, workflow_id, ref, detail }); } catch { /* the mirror is a view; operator.db is the record */ } }
    return hash;
  }
  verifyAudit() {
    let prev = null, n = 0;
    for (const r of this.all("SELECT * FROM audit ORDER BY seq")) {
      const body = canonical({ at: r.at, actor: r.actor, type: r.type, workflow_id: r.workflow_id, ref: r.ref, detail: P(r.detail, {}) });
      if (r.prev_hash !== prev || sha256((prev ?? "") + "\n" + body) !== r.hash) return { ok: false, broken_at: r.seq };
      prev = r.hash; n++;
    }
    return { ok: true, rows: n };
  }

  // ----- authority -----
  stopped() { return fs.existsSync(this.stopFile); }
  revokedSet() { return new Set(this.all("SELECT authorization_id FROM revocations").map((r) => r.authorization_id)); }
  importAuthorization(signed, { actor = "founder-cli", now = new Date() } = {}) {
    const v = verifySignedAuthorization(signed, this.publicKeyPem);
    if (!v.ok) { this.tx(() => this.audit(actor, "authorization_refused", { ref: signed?.authorization?.authorization_id ?? null, detail: { reason: v.reason } }, iso(now))); throw new OperatorError("AUTHORIZATION_REFUSED", v.reason); }
    const d = signed.authorization;
    return this.tx(() => {
      const existing = this.get("SELECT doc_sha256 FROM authorizations WHERE authorization_id = ?", d.authorization_id);
      if (existing && existing.doc_sha256 !== v.doc_sha256) throw new OperatorError("AUTHORIZATION_CONFLICT", `authorization ${d.authorization_id} already exists with different content; issue a new id`);
      if (!existing) {
        this.run("INSERT INTO authorizations VALUES (?,?,?,?,?,?)", d.authorization_id, d.campaign_id, J(signed), v.doc_sha256, v.key_id, iso(now));
        this.audit(actor, "authorization_imported", { ref: d.authorization_id, detail: { campaign_id: d.campaign_id, doc_sha256: v.doc_sha256, key_id: v.key_id, expires_at: d.expires_at } }, iso(now));
      }
      return { authorization_id: d.authorization_id, doc_sha256: v.doc_sha256, duplicate: !!existing };
    });
  }
  revoke(authorization_id, { reason = "revoked", by = "founder", now = new Date() } = {}) {
    return this.tx(() => this._revokeInTx(authorization_id, reason, by, now));
  }
  // Revocation needs no signature: anyone (the founder, the worker, an agent) may only ever REDUCE authority.
  _revokeInTx(authorization_id, reason, by, now) {
    if (!authorization_id || this.get("SELECT 1 FROM revocations WHERE authorization_id = ?", authorization_id)) return false;
    this.run("INSERT INTO revocations VALUES (?,?,?,?)", authorization_id, iso(now), reason, by);
    this.audit(by, "authorization_revoked", { ref: authorization_id, detail: { reason } }, iso(now));
    return true;
  }
  // The single source of "may this campaign act": re-verifies the signature every time, so a row edited in
  // operator.db after import is caught here rather than trusted.
  activeAuthorization(campaign_id, now = new Date()) {
    const revoked = this.revokedSet();
    const rows = this.all("SELECT * FROM authorizations WHERE campaign_id = ? ORDER BY imported_at DESC", campaign_id);
    let reason = rows.length ? null : "no authorization has been issued for this campaign";
    for (const row of rows) {
      const signed = P(row.signed);
      const v = verifySignedAuthorization(signed, this.publicKeyPem);
      if (!v.ok) { reason = v.reason; continue; }
      const d = signed.authorization;
      if (revoked.has(d.authorization_id)) { reason = `authorization ${d.authorization_id} was revoked`; continue; }
      if (now >= new Date(d.expires_at)) { reason = `authorization ${d.authorization_id} expired at ${d.expires_at}`; continue; }
      if (now >= new Date(d.window.not_after)) { reason = `authorization ${d.authorization_id} window closed`; continue; }
      return { ok: true, doc: d, doc_sha256: v.doc_sha256 };
    }
    return { ok: false, reason };
  }

  // ----- workflows -----
  createWorkflow(spec, { actor = "atlas", now = new Date() } = {}) {
    const problems = validateExperimentSpec(spec);
    return this.tx(() => {
      const wid = `wf-${spec.campaign_id}`;
      if (this.get("SELECT 1 FROM workflows WHERE workflow_id = ?", wid)) return { workflow_id: wid, existing: true };
      this.run("INSERT INTO workflows VALUES (?,?,?,?,?,?,?,?)", wid, spec.campaign_id, J(spec), "OPPORTUNITY_SELECTED", null, null, iso(now), iso(now));
      this.run("INSERT INTO transitions (workflow_id, from_state, to_state, trigger_type, trigger_ref, evidence, at) VALUES (?,?,?,?,?,?,?)", wid, null, "OPPORTUNITY_SELECTED", "workflow_created", spec.experiment_id, "[]", iso(now));
      this.audit(actor, "workflow_created", { workflow_id: wid, detail: { campaign_id: spec.campaign_id } }, iso(now));
      if (problems.length) { this._escalate(wid, "experiment_invalid", `Experiment spec incomplete: ${problems.join("; ")}`, {}, `spec:${wid}`, now); return { workflow_id: wid, problems }; }
      this._transition(wid, "EXPERIMENT_PREPARED", { type: "experiment_spec_validated", ref: sha256(canonical(spec)).slice(0, 16) }, now, actor);
      return { workflow_id: wid, problems: [] };
    });
  }
  workflow(wid) { const w = this.get("SELECT * FROM workflows WHERE workflow_id = ?", wid); return w ? { ...w, experiment: P(w.experiment) } : null; }
  _transition(wid, to, trigger, now, actor = "worker") {
    const w = this.get("SELECT state FROM workflows WHERE workflow_id = ?", wid);
    if (!w) throw new OperatorError("NO_WORKFLOW", wid);
    if (w.state === to) return false;
    if (!edgeAllowed(w.state, to, trigger.type)) throw new OperatorError("ILLEGAL_TRANSITION", `${w.state} -> ${to} via ${trigger.type} is not a permitted transition`);
    if (EVIDENCE_REQUIRED.has(trigger.type) && !(Array.isArray(trigger.evidence) && trigger.evidence.length)) throw new OperatorError("NO_EVIDENCE", `${trigger.type} requires evidence`);
    this.run("UPDATE workflows SET state = ?, updated_at = ? WHERE workflow_id = ?", to, iso(now), wid);
    this.run("INSERT INTO transitions (workflow_id, from_state, to_state, trigger_type, trigger_ref, evidence, at) VALUES (?,?,?,?,?,?,?)", wid, w.state, to, trigger.type, trigger.ref ?? null, J(trigger.evidence ?? []), iso(now));
    this.audit(actor, "transition", { workflow_id: wid, ref: trigger.ref ?? null, detail: { from: w.state, to, trigger: trigger.type } }, iso(now));
    return true;
  }
  _escalate(wid, kind, summary, detail, dedupe, now) {
    const id = `esc-${sha256(dedupe ?? `${wid}|${kind}|${summary}|${iso(now)}`).slice(0, 16)}`;
    const r = this.run("INSERT OR IGNORE INTO escalations (escalation_id, workflow_id, kind, summary, detail, dedupe_key, status, created_at) VALUES (?,?,?,?,?,?,?,?)",
      id, wid, kind, summary, J(detail), dedupe ?? id, "open", iso(now));
    if (r.changes) this.audit("worker", "escalation_opened", { workflow_id: wid, ref: id, detail: { kind, summary } }, iso(now));
    return id;
  }
  resolveEscalation(id, { by = "founder", note = "", now = new Date() } = {}) {
    return this.tx(() => { this.run("UPDATE escalations SET status = 'resolved', resolved_at = ? WHERE escalation_id = ?", iso(now), id); this.audit(by, "escalation_resolved", { ref: id, detail: { note } }, iso(now)); });
  }

  // The founder records what a reply actually said (needed when the provider permission is metadata-only).
  classifyInbound(inbound_id, cls, { by = "founder", now = new Date() } = {}) {
    if (!FOUNDER_CLASSES.includes(cls)) throw new OperatorError("BAD_CLASS", `class must be one of ${FOUNDER_CLASSES.join(", ")}`);
    return this.tx(() => {
      const m = this.get("SELECT * FROM inbound WHERE inbound_id = ?", inbound_id);
      if (!m) throw new OperatorError("NO_INBOUND", inbound_id);
      if (["bounce", "auto_reply", "malformed"].includes(m.class)) throw new OperatorError("NOT_A_REPLY", `${inbound_id} is ${m.class}, not a human reply`);
      this.run("UPDATE inbound SET class = ?, class_reason = ? WHERE inbound_id = ?", cls, `classified by ${by}`, inbound_id);
      this.run("UPDATE contacts SET reply_class = ?, state = ? WHERE workflow_id = ? AND recipient_id = ?", cls, `replied_${cls}`, m.workflow_id, m.recipient_id);
      const stop = { opt_out: "opted_out", decline: "declined", legal_or_complaint: "complaint" }[cls];
      if (stop) this.run("UPDATE contacts SET stopped_reason = COALESCE(stopped_reason, ?) WHERE workflow_id = ? AND recipient_id = ?", stop, m.workflow_id, m.recipient_id);
      this.audit(by, "inbound_classified", { workflow_id: m.workflow_id, ref: inbound_id, detail: { from: m.class, to: cls } }, iso(now));
      return { inbound_id, class: cls };
    });
  }

  // ----- the queue -----
  enqueue(t, now = new Date()) {
    const id = t.task_id ?? `tsk-${sha256(t.dedupe_key ?? crypto.randomUUID()).slice(0, 16)}`;
    const r = this.run(`INSERT OR IGNORE INTO tasks (task_id, workflow_id, kind, payload, dedupe_key, run_at, status, attempts, max_attempts, created_at, updated_at)
      VALUES (?,?,?,?,?,?,'queued',0,?,?,?)`, id, t.workflow_id ?? null, t.kind, J(t.payload ?? {}), t.dedupe_key ?? id, iso(t.run_at ?? now), t.max_attempts ?? this.opt.max_attempts, iso(now), iso(now));
    return { task_id: id, inserted: r.changes > 0 };
  }
  // Atomically take one due task. A task whose lease expired (its worker died) is due again.
  claim(workerId, now = new Date()) {
    return this.tx(() => {
      const t = this.get(`SELECT * FROM tasks WHERE ((status = 'queued' AND run_at <= ?) OR (status = 'leased' AND lease_until <= ?))
        ORDER BY run_at, created_at LIMIT 1`, iso(now), iso(now));
      if (!t) return null;
      const reclaimed = t.status === "leased";
      this.run("UPDATE tasks SET status = 'leased', lease_owner = ?, lease_until = ?, attempts = attempts + 1, updated_at = ? WHERE task_id = ?",
        workerId, iso(new Date(now.getTime() + this.opt.lease_ms)), iso(now), t.task_id);
      if (reclaimed) this.audit(workerId, "lease_reclaimed", { workflow_id: t.workflow_id, ref: t.task_id, detail: { previous_owner: t.lease_owner } }, iso(now));
      return { ...t, payload: P(t.payload, {}), attempts: t.attempts + 1, lease_owner: workerId };
    });
  }
  _ownsLease(task, workerId) { return this.get("SELECT 1 FROM tasks WHERE task_id = ? AND status = 'leased' AND lease_owner = ?", task.task_id, workerId) != null; }
  complete(task, workerId, now = new Date()) {
    return this.tx(() => this.run("UPDATE tasks SET status = 'done', lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE task_id = ? AND lease_owner = ?", iso(now), task.task_id, workerId).changes > 0);
  }
  defer(task, workerId, runAt, why, now = new Date()) {
    return this.tx(() => this.run("UPDATE tasks SET status = 'queued', attempts = attempts - 1, run_at = ?, lease_owner = NULL, lease_until = NULL, last_error = ?, updated_at = ? WHERE task_id = ? AND lease_owner = ?",
      iso(runAt), why, iso(now), task.task_id, workerId).changes > 0);
  }
  block(task, workerId, why, now = new Date()) {
    return this.tx(() => this.run("UPDATE tasks SET status = 'blocked', lease_owner = NULL, lease_until = NULL, last_error = ?, updated_at = ? WHERE task_id = ? AND lease_owner = ?", why, iso(now), task.task_id, workerId).changes > 0);
  }
  fail(task, workerId, err, now = new Date()) {
    return this.tx(() => {
      const msg = String(err?.message ?? err).slice(0, 500);
      if (task.attempts >= task.max_attempts) {
        this.run("UPDATE tasks SET status = 'dead', lease_owner = NULL, lease_until = NULL, last_error = ?, updated_at = ? WHERE task_id = ?", msg, iso(now), task.task_id);
        this.audit(workerId, "task_dead_lettered", { workflow_id: task.workflow_id, ref: task.task_id, detail: { kind: task.kind, attempts: task.attempts, error: msg } }, iso(now));
        this._escalate(task.workflow_id, "dead_letter", `Task ${task.kind} failed ${task.attempts} times and was dead-lettered: ${msg}`, { task_id: task.task_id }, `dead:${task.task_id}`, now);
        return "dead";
      }
      const runAt = new Date(now.getTime() + this.opt.backoff_ms * 2 ** (task.attempts - 1));
      this.run("UPDATE tasks SET status = 'queued', run_at = ?, lease_owner = NULL, lease_until = NULL, last_error = ?, updated_at = ? WHERE task_id = ?", iso(runAt), msg, iso(now), task.task_id);
      this.audit(workerId, "task_retry_scheduled", { workflow_id: task.workflow_id, ref: task.task_id, detail: { attempts: task.attempts, run_at: iso(runAt), error: msg } }, iso(now));
      return "retry";
    });
  }
  releaseLeases(workerId, now = new Date()) {
    return this.tx(() => this.run("UPDATE tasks SET status = 'queued', attempts = attempts - 1, lease_owner = NULL, lease_until = NULL, updated_at = ? WHERE status = 'leased' AND lease_owner = ?", iso(now), workerId).changes);
  }

  // ----- at-most-once external actions -----
  // begin() returns {proceed:true} for a fresh key, {replay} for one already succeeded, and turns an abandoned
  // in_progress row (its worker died mid-call) into 'uncertain' — which is NEVER retried blindly.
  actionBegin(key, action, wid, requestHash, mode, owner, now = new Date()) {
    return this.tx(() => {
      const a = this.get("SELECT * FROM actions WHERE action_key = ?", key);
      if (!a) { this.run("INSERT INTO actions (action_key, workflow_id, action, request_hash, status, mode, owner, started_at) VALUES (?,?,?,?,?,?,?,?)", key, wid, action, requestHash, "in_progress", mode, owner, iso(now)); return { proceed: true }; }
      if (a.request_hash !== requestHash) return { conflict: true, row: a };
      if (a.status === "succeeded") return { replay: true, row: a };
      if (a.status === "failed") { this.run("UPDATE actions SET status = 'in_progress', owner = ?, error = NULL, started_at = ? WHERE action_key = ?", owner, iso(now), key); return { proceed: true, retried: true }; }
      if (a.status === "in_progress") { this.run("UPDATE actions SET status = 'uncertain', error = ? WHERE action_key = ?", `abandoned by ${a.owner}`, key); this.audit(owner, "action_uncertain", { workflow_id: wid, ref: key, detail: { previous_owner: a.owner } }, iso(now)); return { uncertain: true, row: { ...a, status: "uncertain" } }; }
      return { uncertain: true, row: a };
    });
  }
  actionFinish(key, status, { provider_ref = null, evidence = [], error = null } = {}, now = new Date()) {
    this.run("UPDATE actions SET status = ?, provider_ref = ?, evidence = ?, error = ?, finished_at = ? WHERE action_key = ?", status, provider_ref, J(evidence), error, iso(now), key);
  }

  // ----- counters for the authority check -----
  counters(wid, doc, now) {
    const sends = this.all("SELECT a.* FROM actions a WHERE a.workflow_id = ? AND a.action LIKE 'send_%' AND a.status IN ('succeeded','uncertain','in_progress')", wid);
    const unique = new Set(this.all("SELECT recipient_id FROM contacts WHERE workflow_id = ? AND messages_sent > 0", wid).map((r) => r.recipient_id));
    const day = localDay(now, doc.window.send_hours);
    const today = sends.filter((s) => localDay(new Date(s.started_at), doc.window.send_hours) === day).length;
    const last = sends.map((s) => s.started_at).sort().at(-1) ?? null;
    return { unique_contacted: unique, total: sends.length, today, last_send_at: last };
  }
  contact(wid, rid) { return this.get("SELECT * FROM contacts WHERE workflow_id = ? AND recipient_id = ?", wid, rid) ?? null; }
}

// ---------- the worker cycle ----------
// tick() does one bounded pass: activate authorized workflows, schedule polls/follow-ups/evaluations, then run due
// tasks until none is due or maxTasks is reached. Everything it needs is in operator.db, so a fresh process picks up
// exactly where a dead one stopped.
export async function tick(op, { provider, workerId = `worker-${process.pid}`, now = () => new Date(), maxTasks = 50 } = {}) {
  const summary = { activated: 0, ran: 0, outcomes: [] };
  if (!provider) throw new OperatorError("NO_PROVIDER", "a mail provider is required");
  plan(op, provider, now(), workerId, summary);
  for (let i = 0; i < maxTasks; i++) {
    const t = op.claim(workerId, now());
    if (!t) break;
    summary.ran++;
    let outcome;
    try { outcome = await runTask(op, t, provider, workerId, now); }
    catch (e) { outcome = `error:${e.code ?? "ERR"}`; op.fail(t, workerId, e, now()); }
    summary.outcomes.push(`${t.kind}:${outcome}`);
  }
  op.run("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", `heartbeat:${workerId}`, nowIso());
  return summary;
}

function plan(op, provider, now, workerId, summary) {
  for (const w of op.all("SELECT * FROM workflows")) {
    if (TERMINAL.includes(w.state) || w.state === "OPPORTUNITY_SELECTED" || w.state === "EXPERIMENT_EVALUATED") continue;
    const spec = P(w.experiment);
    const auth = op.activeAuthorization(w.campaign_id, now);
    op.tx(() => {
      if (!auth.ok || op.stopped()) {
        const why = op.stopped() ? "the STOP file is present" : auth.reason;
        // A paused campaign whose time horizon has passed is still evaluated on what really happened.
        if (spec?.time_horizon?.ends_at && now >= new Date(spec.time_horizon.ends_at) && op.get("SELECT COUNT(*) n FROM contacts WHERE workflow_id = ? AND messages_sent > 0", w.workflow_id).n > 0)
          op.enqueue({ workflow_id: w.workflow_id, kind: "evaluate", dedupe_key: `evaluate:${w.workflow_id}`, payload: { reason: "window_closed" }, run_at: now }, now);
        if (w.state === "EXPERIMENT_PREPARED") op._transition(w.workflow_id, "AUTHORIZATION_REQUIRED", { type: "no_valid_authorization", ref: why }, now);
        else if (PAUSABLE.includes(w.state)) op._transition(w.workflow_id, "AUTHORIZATION_REQUIRED", { type: "authorization_invalid", ref: why }, now);
        op._escalate(w.workflow_id, "authorization_request", `Campaign ${w.campaign_id} needs a valid founder authorization to act: ${why}`,
          { campaign_id: w.campaign_id, reason: why }, `authreq:${w.workflow_id}:${why}`, now);
        return;
      }
      const d = auth.doc;
      const bad = providerProblem(d, provider);
      if (bad) {
        if (PAUSABLE.includes(w.state)) op._transition(w.workflow_id, "AUTHORIZATION_REQUIRED", { type: "authorization_invalid", ref: bad.code }, now);
        op._escalate(w.workflow_id, bad.code.toLowerCase(), bad.reason, {}, `provider:${w.workflow_id}:${bad.reason}`, now);
        return;
      }
      if (w.state === "EXPERIMENT_PREPARED" || w.state === "AUTHORIZATION_REQUIRED") {
        op._transition(w.workflow_id, "AUTHORIZED", { type: "signed_authorization_verified", ref: d.authorization_id, evidence: [{ type: "signature", ref: auth.doc_sha256 }] }, now);
        op.run("UPDATE workflows SET authorization_id = ? WHERE workflow_id = ?", d.authorization_id, w.workflow_id);
        for (const r of d.audience.recipients) op.run("INSERT OR IGNORE INTO contacts (workflow_id, recipient_id, address, state, next_template) VALUES (?,?,?,?,?)", w.workflow_id, r.recipient_id, r.address, "pending", "initial");
        // Previously blocked tasks are eligible again under the new authorization; the authority check still runs.
        op.run("UPDATE tasks SET status = 'queued', run_at = ?, attempts = 0, updated_at = ? WHERE workflow_id = ? AND status = 'blocked'", iso(now), iso(now), w.workflow_id);
        summary.activated++;
      }
      const budget = spec?.budget?.max_worker_tasks ?? 500;
      const used = op.get("SELECT COUNT(*) n FROM tasks WHERE workflow_id = ? AND kind != 'poll'", w.workflow_id).n; // polls are bounded by time, not budget
      if (used >= budget) { op._escalate(w.workflow_id, "budget_exhausted", `Workflow reached its task budget (${budget})`, {}, `budget:${w.workflow_id}`, now); return; }
      // initial sends + due follow-ups, one task per (recipient, template); dedupe makes this idempotent
      for (const c of op.all("SELECT * FROM contacts WHERE workflow_id = ? AND stopped_reason IS NULL AND replied_at IS NULL AND next_template IS NOT NULL", w.workflow_id)) {
        const runAt = c.next_due_at && new Date(c.next_due_at) > now ? new Date(c.next_due_at) : now;
        op.enqueue({ workflow_id: w.workflow_id, kind: "send", dedupe_key: `send:${w.workflow_id}:${c.recipient_id}:${c.next_template}`,
          payload: { recipient_id: c.recipient_id, template: c.next_template }, run_at: runAt }, now);
      }
      if (d.allowed_tools.includes("check_replies") && ["EXECUTING", "WAITING_FOR_EXTERNAL_RESPONSE", "FOLLOW_UP_OR_INTERVIEW", "RESPONSE_RECEIVED"].includes(op.get("SELECT state FROM workflows WHERE workflow_id = ?", w.workflow_id).state)) {
        const slot = Math.floor(now.getTime() / op.opt.poll_interval_ms);
        op.enqueue({ workflow_id: w.workflow_id, kind: "poll", dedupe_key: `poll:${w.workflow_id}:${slot}`, payload: {}, run_at: now }, now);
      }
      const r = evaluationReadiness(op, w.workflow_id, spec, d, now);
      if (r) op.enqueue({ workflow_id: w.workflow_id, kind: "evaluate", dedupe_key: `evaluate:${w.workflow_id}`, payload: { reason: r }, run_at: now }, now);
    });
  }
}

// "window_closed" when the time horizon passed; "all_contacts_closed" when every contact has replied, been stopped,
// or had its last permitted message sent AND the reply grace period after it has elapsed. Never while sends,
// unsettled actions or unprocessed replies remain.
export function evaluationReadiness(op, wid, spec, doc, now) {
  const ends = spec?.time_horizon?.ends_at ? new Date(spec.time_horizon.ends_at) : new Date(doc.window.not_after);
  if (now >= ends) return "window_closed";
  const pendingSends = op.get("SELECT COUNT(*) n FROM tasks WHERE workflow_id = ? AND kind = 'send' AND status IN ('queued','leased')", wid).n;
  const unsettled = op.get("SELECT COUNT(*) n FROM actions WHERE workflow_id = ? AND status IN ('in_progress','uncertain')", wid).n;
  const unprocessed = op.get("SELECT COUNT(*) n FROM inbound WHERE workflow_id = ? AND processed_at IS NULL", wid).n;
  if (pendingSends || unsettled || unprocessed) return null;
  const grace = doc.follow_ups?.final_wait_business_days ?? 5;
  const contacts = op.all("SELECT * FROM contacts WHERE workflow_id = ?", wid);
  if (!contacts.some((c) => c.messages_sent > 0)) return null;
  const closed = (c) => c.stopped_reason || c.replied_at || (c.messages_sent > 0 && !c.next_template && c.last_sent_at && now >= addBusinessDays(new Date(c.last_sent_at), grace));
  return contacts.every(closed) ? "all_contacts_closed" : null;
}

// The mailbox the worker is actually connected to must be the signed sender, holding no broader permission than the
// signed document allows. Checked every tick: a token re-issued with broader scopes pauses the campaign.
export function providerProblem(doc, provider) {
  if (provider.senderAddress && provider.senderAddress.toLowerCase() !== doc.sender.address.toLowerCase())
    return { code: "SENDER_MISMATCH", reason: `Connected mailbox ${provider.senderAddress} is not the authorized sender ${doc.sender.address}` };
  const allowed = doc.sender.allowed_scopes;
  if (Array.isArray(allowed) && provider.mode === "live") {
    const granted = provider.grantedScopes;
    if (!Array.isArray(granted)) return { code: "SCOPES_UNKNOWN", reason: "The provider did not report its granted permissions; refusing to act" };
    const extra = granted.filter((g) => !allowed.includes(g));
    if (extra.length) return { code: "SCOPE_TOO_BROAD", reason: `Mailbox permission is broader than authorized: ${extra.join(", ")}` };
  }
  return null;
}

// Answers "would the next external action be allowed at instant `at`?" without doing anything. Used by the founder
// smoke test (e.g. expiry is checked at a future instant instead of waiting for it).
export function probeAuthority(op, campaign_id, { at = new Date(), action = "check_replies" } = {}) {
  const row = op.get("SELECT signed FROM authorizations WHERE campaign_id = ? ORDER BY imported_at DESC LIMIT 1", campaign_id);
  if (!row) return { ok: false, code: "NO_AUTHORIZATION", reason: "no authorization imported for this campaign" };
  const signed = P(row.signed);
  const v = verifySignedAuthorization(signed, op.publicKeyPem);
  if (!v.ok) return { ok: false, code: "SIGNATURE", reason: v.reason };
  const r = checkAuthority(signed.authorization, { action }, { now: at, stopped: op.stopped(), revoked: op.revokedSet(), counters: { unique_contacted: new Set(), total: 0, today: 0 }, contact: {} });
  return r.ok ? { ok: true, code: "OK", authorization_id: signed.authorization.authorization_id, at: at.toISOString() } : { ...r, authorization_id: signed.authorization.authorization_id, at: at.toISOString() };
}

async function runTask(op, t, provider, workerId, now) {
  const w = op.get("SELECT * FROM workflows WHERE workflow_id = ?", t.workflow_id);
  if (!w) { op.complete(t, workerId, now()); return "no_workflow"; }
  if (t.kind === "send") return runSend(op, t, w, provider, workerId, now);
  if (t.kind === "poll") return runPoll(op, t, w, provider, workerId, now);
  if (t.kind === "process_inbound") return runProcessInbound(op, t, w, provider, workerId, now);
  if (t.kind === "evaluate") return runEvaluate(op, t, w, workerId, now);
  throw new OperatorError("UNKNOWN_TASK", t.kind);
}

function authorityFor(op, w, t, workerId, now, req, extraCtx = {}) {
  const auth = op.activeAuthorization(w.campaign_id, now);
  if (!auth.ok) {
    op.tx(() => {
      if (PAUSABLE.includes(w.state)) op._transition(w.workflow_id, "AUTHORIZATION_REQUIRED", { type: "authorization_invalid", ref: auth.reason }, now);
      op._escalate(w.workflow_id, "authorization_request", `Campaign ${w.campaign_id} needs a valid founder authorization to act: ${auth.reason}`, { reason: auth.reason }, `authreq:${w.workflow_id}:${auth.reason}`, now);
    });
    op.block(t, workerId, auth.reason, now);
    return { blocked: true };
  }
  const contact = req.recipient_id ? op.contact(w.workflow_id, req.recipient_id) : null;
  const res = checkAuthority(auth.doc, req, { now, stopped: op.stopped(), revoked: op.revokedSet(), counters: op.counters(w.workflow_id, auth.doc, now), contact, ...extraCtx });
  if (res.ok) return { doc: auth.doc, contact };
  op.tx(() => op.audit(workerId, "authority_refused", { workflow_id: w.workflow_id, ref: t.task_id, detail: { action: req.action, code: res.code, reason: res.reason, kind: res.kind } }, iso(now)));
  if (res.kind === "defer" && res.retry_at instanceof Date && !Number.isNaN(res.retry_at.getTime())) { op.defer(t, workerId, res.retry_at, res.code, now); return { deferred: true }; }
  if (res.kind === "refuse") { op.complete(t, workerId, now); return { refused: res.code }; }
  // boundary: pause the workflow and ask once, clearly
  op.tx(() => {
    if (PAUSABLE.includes(w.state) && ["STOPPED", "REVOKED", "EXPIRED", "WINDOW_CLOSED"].includes(res.code)) op._transition(w.workflow_id, "AUTHORIZATION_REQUIRED", { type: "authorization_boundary", ref: res.code }, now);
    op._escalate(w.workflow_id, "authorization_boundary", `Action ${req.action} reached the authorization boundary (${res.code}): ${res.reason}`, { action: req.action, code: res.code, recipient_id: req.recipient_id ?? null }, `boundary:${w.workflow_id}:${res.code}:${req.recipient_id ?? ""}:${req.template ?? ""}`, now);
  });
  op.block(t, workerId, res.code, now);
  return { blocked: true };
}

async function runSend(op, t, w, provider, workerId, nowFn) {
  const now = nowFn();
  const { recipient_id, template } = t.payload;
  const auth = op.activeAuthorization(w.campaign_id, now);
  const doc = auth.ok ? auth.doc : null;
  const r = doc?.audience.recipients.find((x) => x.recipient_id === recipient_id);
  let msg = null;
  const action = template === "initial" ? "send_initial" : template === "interview_proposal" ? "send_interview_proposal" : "send_follow_up";
  if (doc && r && doc.content.templates[template]) { try { msg = { to: r.address, ...render(doc.content.templates[template], mergeFor(doc, r, action, now)) }; } catch { msg = null; } }
  const key = `send:${w.workflow_id}:${recipient_id}:${template}`;
  // Settle history before asking for new authority: a send that already succeeded is replayed, and one whose worker
  // died mid-call is reconciled by READING the provider's Sent folder — neither is a new external action.
  const prior = op.get("SELECT status FROM actions WHERE action_key = ?", key);
  if (prior?.status === "succeeded") { op.complete(t, workerId, now); return "replay_no_resend"; }
  if (!(prior && ["in_progress", "uncertain"].includes(prior.status))) {
    const gate = authorityFor(op, w, t, workerId, now, { action, recipient_id, template, message: msg ?? { to: r?.address ?? "", subject: "", body: "" } });
    if (gate.blocked) return "blocked"; if (gate.deferred) return "deferred"; if (gate.refused) return `refused:${gate.refused}`;
  } else if (!doc || !r || !msg) { op.block(t, workerId, "UNCERTAIN_WITHOUT_AUTHORITY", now); op.tx(() => op._escalate(w.workflow_id, "uncertain_send", `Send ${key} has an unknown outcome and its authorization is no longer valid; check the Sent folder manually.`, { action_key: key }, `uncertain:${key}`, now)); return "uncertain_escalated"; }
  const begin = op.actionBegin(key, action, w.workflow_id, contentHash(msg), provider.mode, workerId, now);
  if (begin.conflict) { op.tx(() => op._escalate(w.workflow_id, "action_conflict", `Send ${key} was recorded with different content`, {}, `conflict:${key}`, now)); op.block(t, workerId, "CONFLICT", now); return "conflict"; }
  if (begin.replay) { op.complete(t, workerId, now); return "replay_no_resend"; }
  const messageId = messageIdFor(key, doc.sender.address);
  if (begin.uncertain) {
    // A worker died between handing the message to the provider and recording it. Ask the provider; never resend blindly.
    let found = null; try { found = await provider.findSent({ messageId }); } catch (e) { found = null; }
    if (found) { op.tx(() => recordSent(op, w, doc, r, template, key, found, provider, now, "reconciled")); op.complete(t, workerId, now); return "reconciled_sent"; }
    op.tx(() => op._escalate(w.workflow_id, "uncertain_send", `Could not confirm whether ${key} was delivered to the provider. It will NOT be resent automatically; check the Sent folder for ${messageId}.`, { action_key: key, message_id: messageId }, `uncertain:${key}`, now));
    op.block(t, workerId, "UNCERTAIN", now);
    return "uncertain_escalated";
  }
  if (begin.retried) {
    // A previous attempt returned an error. Errors are not proof of non-delivery, so look before re-sending.
    let found = null; try { found = await provider.findSent({ messageId }); } catch { found = null; }
    if (found) { op.tx(() => recordSent(op, w, doc, r, template, key, found, provider, now, "reconciled")); op.complete(t, workerId, now); return "reconciled_sent"; }
  }
  if (!op._ownsLease(t, workerId)) { op.actionFinish(key, "failed", { error: "lease lost before send" }, now); return "lease_lost"; }
  const c = op.contact(w.workflow_id, recipient_id);
  const threading = template === "initial" ? {} : { inReplyTo: c?.first_message_id, threadRef: c?.thread_ref };
  let res;
  try { res = await provider.send({ from: doc.sender, to: msg.to, subject: msg.subject, body: msg.body, messageId, ...threading }); }
  catch (e) {
    if (e.uncertain) {
      // The request may have reached the provider (e.g. a timeout after the body was sent). Not retried.
      op.actionFinish(key, "uncertain", { error: String(e.message).slice(0, 300) }, nowFn());
      op.tx(() => op._escalate(w.workflow_id, "uncertain_send", `Provider outcome of ${key} is unknown (${e.message}). It will NOT be resent automatically; check the Sent folder for ${messageId}.`, { action_key: key, message_id: messageId }, `uncertain:${key}`, nowFn()));
      op.block(t, workerId, "UNCERTAIN", nowFn());
      return "uncertain_escalated";
    }
    op.actionFinish(key, "failed", { error: String(e.message).slice(0, 300) }, nowFn());
    throw e; // retried with backoff by tick(); dead-lettered + escalated after max_attempts
  }
  op.tx(() => recordSent(op, w, doc, r, template, key, res, provider, nowFn(), "sent"));
  op.complete(t, workerId, nowFn());
  return "sent";
}

function recordSent(op, w, doc, r, template, key, res, provider, now, how) {
  const evidence = [{ type: "provider_message", ref: String(res.provider_message_id) }, { type: "message_id", ref: String(res.message_id ?? "") }];
  op.actionFinish(key, "succeeded", { provider_ref: String(res.provider_message_id), evidence }, now);
  const c = op.contact(w.workflow_id, r.recipient_id);
  const sched = doc.follow_ups?.permitted ? (doc.follow_ups.schedule ?? []) : [];
  const order = ["initial", ...sched.map((s) => s.template)];
  const idx = order.indexOf(template);
  const next = template === "interview_proposal" ? null : (sched[idx] ?? null);
  const base = now;
  op.run(`UPDATE contacts SET state = ?, messages_sent = messages_sent + 1, first_message_id = COALESCE(first_message_id, ?), thread_ref = COALESCE(thread_ref, ?),
    last_sent_at = ?, next_template = ?, next_due_at = ? WHERE workflow_id = ? AND recipient_id = ?`,
    template === "interview_proposal" ? "interview_proposed" : "contacted", res.message_id ?? null, res.thread_id ?? null, iso(now),
    next?.template ?? null, next ? iso(addBusinessDays(base, next.after_business_days)) : null, w.workflow_id, r.recipient_id);
  op.audit("worker", "external_send", { workflow_id: w.workflow_id, ref: key, detail: { mode: provider.mode, how, template, recipient_id: r.recipient_id, provider_message_id: String(res.provider_message_id) } }, iso(now));
  const state = op.get("SELECT state FROM workflows WHERE workflow_id = ?", w.workflow_id).state;
  if (state === "AUTHORIZED") op._transition(w.workflow_id, "EXECUTING", { type: "first_action_dispatched", ref: key, evidence }, now);
  if (template !== "initial" && template !== "interview_proposal" && op.get("SELECT state FROM workflows WHERE workflow_id = ?", w.workflow_id).state === "FOLLOW_UP_OR_INTERVIEW")
    op._transition(w.workflow_id, "WAITING_FOR_EXTERNAL_RESPONSE", { type: "follow_up_sent", ref: key, evidence }, now);
  const pendingInitial = op.get("SELECT COUNT(*) n FROM contacts WHERE workflow_id = ? AND messages_sent = 0 AND stopped_reason IS NULL", w.workflow_id).n;
  if (pendingInitial === 0 && op.get("SELECT state FROM workflows WHERE workflow_id = ?", w.workflow_id).state === "EXECUTING") {
    const ids = op.all("SELECT provider_ref FROM actions WHERE workflow_id = ? AND action = 'send_initial' AND status = 'succeeded'", w.workflow_id).map((a) => ({ type: "provider_message", ref: a.provider_ref }));
    op._transition(w.workflow_id, "WAITING_FOR_EXTERNAL_RESPONSE", { type: "initial_sends_complete", ref: `${ids.length} sends`, evidence: ids }, now);
  }
}

async function runPoll(op, t, w, provider, workerId, nowFn) {
  const now = nowFn();
  const gate = authorityFor(op, w, t, workerId, now, { action: "check_replies" });
  if (gate.blocked) return "blocked"; if (gate.deferred) return "deferred"; if (gate.refused) return "refused";
  const doc = gate.doc;
  const since = op.get("SELECT MIN(started_at) s FROM actions WHERE workflow_id = ?", w.workflow_id)?.s;
  if (!since) { op.complete(t, workerId, now); return "nothing_sent_yet"; }
  // Least privilege: ask the provider only for mail from approved recipient domains since the campaign began.
  const domains = [...new Set(doc.audience.recipients.map((r) => r.address.split("@")[1].toLowerCase()))];
  const threadRefs = op.all("SELECT thread_ref FROM contacts WHERE workflow_id = ? AND thread_ref IS NOT NULL", w.workflow_id).map((r) => r.thread_ref);
  const items = await provider.listInbound({ since: new Date(since), fromDomains: domains, threadRefs });
  let ingested = 0;
  op.tx(() => {
    for (const m of items) {
      const id = String(m.provider_id ?? m.id ?? "");
      if (!id) continue;
      if (op.get("SELECT 1 FROM inbound WHERE inbound_id = ?", id)) continue;
      const match = matchInbound(op, w, doc, m);
      if (!match) continue; // not part of this campaign: not stored at all
      const cls = m.malformed ? { class: "malformed", reason: m.error ?? "unparseable" } : classifyReply(m);
      op.run(`INSERT INTO inbound (inbound_id, workflow_id, recipient_id, mode, from_addr, subject, excerpt, received_at, matched_by, class, class_reason, malformed, raw_sha256, ingested_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, id, w.workflow_id, match.recipient_id, provider.mode, String(m.from ?? "").slice(0, 320), String(m.subject ?? "").slice(0, 500),
        String(m.body ?? "").slice(0, op.opt.excerpt_chars), m.received_at ?? null, match.by, cls.class, cls.reason, m.malformed ? 1 : 0, sha256(J(m)), iso(now));
      op.audit("worker", "inbound_ingested", { workflow_id: w.workflow_id, ref: id, detail: { mode: provider.mode, recipient_id: match.recipient_id, class: cls.class, matched_by: match.by } }, iso(now));
      op.enqueue({ workflow_id: w.workflow_id, kind: "process_inbound", dedupe_key: `inbound:${id}`, payload: { inbound_id: id }, run_at: now }, now);
      ingested++;
    }
  });
  op.complete(t, workerId, nowFn());
  return `polled:${items.length}:ingested:${ingested}`;
}

function matchInbound(op, w, doc, m) {
  const refs = `${m.in_reply_to ?? ""} ${m.references ?? ""}`;
  for (const c of op.all("SELECT * FROM contacts WHERE workflow_id = ? AND first_message_id IS NOT NULL", w.workflow_id)) {
    if (c.first_message_id && refs.includes(c.first_message_id)) return { recipient_id: c.recipient_id, by: "thread_reference" };
    if (c.thread_ref && m.thread_id && String(m.thread_id) === String(c.thread_ref)) return { recipient_id: c.recipient_id, by: "provider_thread" };
  }
  const from = String(m.from ?? "").toLowerCase().match(/[^\s<>"]+@[^\s<>"]+/)?.[0] ?? "";
  const exact = doc.audience.recipients.find((r) => r.address.toLowerCase() === from);
  if (exact && op.contact(w.workflow_id, exact.recipient_id)?.messages_sent > 0) return { recipient_id: exact.recipient_id, by: "sender_address" };
  const dom = from.split("@")[1];
  const same = doc.audience.recipients.find((r) => r.address.toLowerCase().split("@")[1] === dom);
  if (same && op.contact(w.workflow_id, same.recipient_id)?.messages_sent > 0) return { recipient_id: same.recipient_id, by: "sender_domain" };
  if (/mailer-daemon|postmaster/i.test(from) && refs.trim()) return null;
  return null;
}

async function runProcessInbound(op, t, w, provider, workerId, nowFn) {
  const now = nowFn();
  const m = op.get("SELECT * FROM inbound WHERE inbound_id = ?", t.payload.inbound_id);
  if (!m || m.processed_at) { op.complete(t, workerId, now); return "already_processed"; }
  const auth = op.activeAuthorization(w.campaign_id, now);
  const doc = auth.ok ? auth.doc : null;
  const evidence = [{ type: "provider_inbound", ref: m.inbound_id }];
  let result = "handled";
  op.tx(() => {
    const st = () => op.get("SELECT state FROM workflows WHERE workflow_id = ?", w.workflow_id).state;
    if (["EXECUTING", "WAITING_FOR_EXTERNAL_RESPONSE", "FOLLOW_UP_OR_INTERVIEW"].includes(st())) op._transition(w.workflow_id, "RESPONSE_RECEIVED", { type: "inbound_matched", ref: m.inbound_id, evidence }, now);
    const human = !["bounce", "auto_reply", "malformed"].includes(m.class);
    // Any human reply stops automated follow-ups to that recipient: from here a person handles the conversation.
    if (human) op.run("UPDATE contacts SET replied_at = COALESCE(replied_at, ?), reply_class = ?, state = ?, next_template = NULL, next_due_at = NULL WHERE workflow_id = ? AND recipient_id = ?",
      iso(now), m.class, `replied_${m.class}`, w.workflow_id, m.recipient_id);
    let stopFor = { bounce: "bounced", opt_out: "opted_out", legal_or_complaint: "complaint", decline: "declined" }[m.class];
    // Founder rule (Phase 6.1): no follow-up after ANY response, including an out-of-office or an unreadable message.
    if (!stopFor && !human && doc?.stop_conditions?.recipient?.stop_on_any_inbound) stopFor = `any_inbound:${m.class}`;
    if (stopFor) op.run("UPDATE contacts SET stopped_reason = ?, next_template = NULL, next_due_at = NULL WHERE workflow_id = ? AND recipient_id = ?", stopFor, w.workflow_id, m.recipient_id);
    // the recipient's queued sends are now refused by the authority check; mark them done so they do not linger
    if (human || stopFor) op.run("UPDATE tasks SET status = 'done', last_error = 'superseded by reply', updated_at = ? WHERE workflow_id = ? AND kind = 'send' AND status = 'queued' AND payload LIKE ?", iso(now), w.workflow_id, `%"recipient_id":"${m.recipient_id}"%`);
    if (st() === "RESPONSE_RECEIVED") op._transition(w.workflow_id, "FOLLOW_UP_OR_INTERVIEW", { type: "response_classified", ref: `${m.inbound_id}:${m.class}` }, now);
    const sc = doc?.stop_conditions?.campaign ?? {};
    const count = (cls) => op.get("SELECT COUNT(*) n FROM inbound WHERE workflow_id = ? AND class = ?", w.workflow_id, cls).n;
    const recip = doc?.audience.recipients.find((r) => r.recipient_id === m.recipient_id);
    const who = recip?.organization ?? m.recipient_id;
    switch (m.class) {
      case "interested": {
        op.audit("worker", "interview_interest_recorded", { workflow_id: w.workflow_id, ref: m.inbound_id, detail: { recipient_id: m.recipient_id, mode: m.mode } }, iso(now));
        const draft = draftReply(doc, recip, m, "interested");
        if (draft) op.run("INSERT OR IGNORE INTO drafts VALUES (?,?,?,?,?,?,?)", `drf-${m.inbound_id}`, w.workflow_id, m.recipient_id, m.inbound_id, draft.subject, draft.body, iso(now));
        if (doc?.interview?.mode === "auto_propose_slots") {
          const future = (doc.interview.slots ?? []).filter((s) => new Date(s) > new Date(now.getTime() + 24 * 3_600_000));
          if (future.length) {
            op.run("UPDATE contacts SET next_template = 'interview_proposal', next_due_at = NULL WHERE workflow_id = ? AND recipient_id = ?", w.workflow_id, m.recipient_id);
            op.enqueue({ workflow_id: w.workflow_id, kind: "send", dedupe_key: `send:${w.workflow_id}:${m.recipient_id}:interview_proposal`, payload: { recipient_id: m.recipient_id, template: "interview_proposal" }, run_at: now }, now);
            result = "interview_proposal_queued";
          } else op._escalate(w.workflow_id, "interview_slots_needed", `${who} wants to talk, but no authorized interview slot is in the future`, { inbound_id: m.inbound_id }, `slots:${m.inbound_id}`, now);
        }
        op._escalate(w.workflow_id, "interested_reply", `${who} replied with interest in a conversation. A draft reply is ready; a real discovery call is the next step.`, { inbound_id: m.inbound_id, recipient_id: m.recipient_id, draft_id: `drf-${m.inbound_id}` }, `interest:${m.inbound_id}`, now);
        break;
      }
      case "reply_unread": {
        const draft = draftReply(doc, recip, m, "generic");
        if (draft) op.run("INSERT OR IGNORE INTO drafts VALUES (?,?,?,?,?,?,?)", `drf-${m.inbound_id}`, w.workflow_id, m.recipient_id, m.inbound_id, draft.subject, draft.body, iso(now));
        op._escalate(w.workflow_id, "reply_needs_human", `${who} replied. Read it in your mailbox (the worker only sees headers). Follow-ups to them have stopped; a draft reply is ready for your review and nothing was sent.`, { inbound_id: m.inbound_id, recipient_id: m.recipient_id, draft_id: `drf-${m.inbound_id}` }, `human:${m.inbound_id}`, now);
        break;
      }
      case "question": case "unclear": {
        const draft = draftReply(doc, recip, m, "generic");
        op.run("INSERT OR IGNORE INTO drafts VALUES (?,?,?,?,?,?,?)", `drf-${m.inbound_id}`, w.workflow_id, m.recipient_id, m.inbound_id, draft?.subject ?? `Re: ${m.subject ?? ""}`.slice(0, 500), draft?.body ?? "(no autonomous draft: this reply needs a human answer)", iso(now));
        op._escalate(w.workflow_id, "reply_needs_human", `${who} replied (${m.class}: ${m.class_reason}). It needs your answer; nothing is sent automatically.`, { inbound_id: m.inbound_id }, `human:${m.inbound_id}`, now);
        break;
      }
      case "legal_or_complaint":
        op._escalate(w.workflow_id, "legal_or_complaint", `${who} replied with complaint or legal language. Their follow-ups are stopped.`, { inbound_id: m.inbound_id }, `legal:${m.inbound_id}`, now);
        if (sc.stop_on_complaint) op._revokeInTx(doc?.authorization_id, `campaign stop condition: complaint ${m.inbound_id}`, "worker", now);
        break;
      case "malformed":
        op._escalate(w.workflow_id, "malformed_inbound", `A message matched to ${who} could not be parsed; it was recorded and not acted on.`, { inbound_id: m.inbound_id }, `malformed:${m.inbound_id}`, now);
        break;
      default: break; // decline, opt_out, bounce, auto_reply: recorded, contact updated, no escalation needed
    }
    if (Number.isInteger(sc.max_bounces) && count("bounce") >= sc.max_bounces) op._escalate(w.workflow_id, "authorization_boundary", `Bounce limit reached (${sc.max_bounces}); campaign paused for review`, {}, `bounces:${w.workflow_id}`, now);
    if (Number.isInteger(sc.max_opt_outs) && count("opt_out") >= sc.max_opt_outs) op._escalate(w.workflow_id, "authorization_boundary", `Opt-out limit reached (${sc.max_opt_outs}); campaign paused for review`, {}, `optouts:${w.workflow_id}`, now);
    const paused = (Number.isInteger(sc.max_bounces) && count("bounce") >= sc.max_bounces) || (Number.isInteger(sc.max_opt_outs) && count("opt_out") >= sc.max_opt_outs);
    if (paused) op._revokeInTx(doc?.authorization_id, "campaign stop condition: bounce/opt-out limit", "worker", now);
    op.run("UPDATE inbound SET processed_at = ? WHERE inbound_id = ?", iso(now), m.inbound_id);
    if (st() === "FOLLOW_UP_OR_INTERVIEW") {
      const outstanding = op.get("SELECT COUNT(*) n FROM contacts WHERE workflow_id = ? AND messages_sent = 0 AND stopped_reason IS NULL AND replied_at IS NULL", w.workflow_id).n;
      if (outstanding > 0) op._transition(w.workflow_id, "EXECUTING", { type: "sends_outstanding", ref: `${outstanding} initial sends pending` }, now);
      else op._transition(w.workflow_id, "WAITING_FOR_EXTERNAL_RESPONSE", { type: "response_handled", ref: m.inbound_id }, now);
    }
  });
  op.complete(t, workerId, nowFn());
  return `${m.class}:${result}`;
}

function draftReply(doc, recip, m, kind) {
  if (!doc) return null;
  const t = kind === "interested" ? (doc.content.templates.reply_draft_interested ?? doc.content.templates.reply_draft) : (doc.content.templates.reply_draft ?? null);
  if (t) { try { return render(t, recip?.merge ?? {}); } catch { /* fall through */ } }
  if (kind !== "interested") return null;
  return { subject: `Re: ${m.subject ?? ""}`.slice(0, 500), body: "(draft) Thank you, I'd be glad to talk. Here are a few times that work for me: [founder to add times]." };
}

async function runEvaluate(op, t, w, workerId, nowFn) {
  const now = nowFn();
  const spec = P(w.experiment);
  const res = op.tx(() => {
    const st = () => op.get("SELECT state FROM workflows WHERE workflow_id = ?", w.workflow_id).state;
    if (TERMINAL.includes(st())) return "already_evaluated";
    const unprocessed = op.get("SELECT COUNT(*) n FROM inbound WHERE workflow_id = ? AND processed_at IS NULL", w.workflow_id).n;
    if (unprocessed) return "inbound_pending";
    if (st() === "RESPONSE_RECEIVED") return "inbound_pending";
    const trig = t.payload.reason === "window_closed" ? "window_closed" : "all_contacts_closed";
    if (!edgeAllowed(st(), "EXPERIMENT_EVALUATED", trig)) return `not_evaluable_from_${st()}`;
    op._transition(w.workflow_id, "EXPERIMENT_EVALUATED", { type: trig, ref: t.payload.reason }, now);
    const q = (sql) => op.get(sql, w.workflow_id).n;
    const m = {
      contacted: q("SELECT COUNT(*) n FROM contacts WHERE workflow_id = ? AND messages_sent > 0"),
      messages_sent: q("SELECT COUNT(*) n FROM actions WHERE workflow_id = ? AND action LIKE 'send_%' AND status = 'succeeded'"),
      human_replies: q("SELECT COUNT(*) n FROM inbound WHERE workflow_id = ? AND class NOT IN ('bounce','auto_reply','malformed')"),
      interested: q("SELECT COUNT(*) n FROM inbound WHERE workflow_id = ? AND class = 'interested'"),
      declines: q("SELECT COUNT(*) n FROM inbound WHERE workflow_id = ? AND class IN ('decline','opt_out')"),
      complaints: q("SELECT COUNT(*) n FROM inbound WHERE workflow_id = ? AND class = 'legal_or_complaint'"),
      unread_replies: q("SELECT COUNT(*) n FROM inbound WHERE workflow_id = ? AND class = 'reply_unread'"),
      uncertain: q("SELECT COUNT(*) n FROM actions WHERE workflow_id = ? AND status = 'uncertain'"),
      mode: op.get("SELECT GROUP_CONCAT(DISTINCT mode) m FROM actions WHERE workflow_id = ?", w.workflow_id)?.m ?? null,
    };
    let outcome;
    if (m.complaints || m.uncertain) outcome = "ESCALATE";
    else if (m.interested >= (spec?.success_condition?.min_interested ?? Infinity)) outcome = "CONTINUE";
    else if (m.unread_replies > 0) outcome = "ESCALATE"; // the founder must read and classify replies the worker cannot read
    else if (m.human_replies > 0) outcome = "REFINE";
    else outcome = "REJECT";
    op._transition(w.workflow_id, outcome, { type: "evaluation_rule", ref: J(m) }, now);
    op.run("UPDATE workflows SET outcome = ? WHERE workflow_id = ?", J({ outcome, metrics: m, note: "Counts of real provider events only. Reply interest is not willingness to pay: the experiment's pricing evidence must come from founder-run interviews, recorded separately." }), w.workflow_id);
    op._escalate(w.workflow_id, "experiment_evaluated", `Campaign ${w.campaign_id} evaluated: ${outcome} (${m.interested} interested of ${m.contacted} contacted, ${m.human_replies} human replies, mode ${m.mode}). Next: ${spec?.next_action ?? "founder review"}`, m, `evaluated:${w.workflow_id}`, now);
    return `evaluated:${outcome}`;
  });
  if (res === "inbound_pending") { op.defer(t, workerId, new Date(now.getTime() + 60_000), "inbound pending", now); return res; }
  op.complete(t, workerId, nowFn());
  return res;
}

// ---------- the read model for Mission Control (read-only; formats nothing, invents nothing) ----------
export function operatorSnapshot(op, now = new Date()) {
  const wfs = op.all("SELECT * FROM workflows ORDER BY created_at").map((w) => {
    const exp = P(w.experiment, {});
    const cnt = (sql) => op.get(sql, w.workflow_id).n;
    const byMode = (sql) => Object.fromEntries(op.all(sql, w.workflow_id).map((r) => [r.mode, r.n]));
    const auth = op.activeAuthorization(w.campaign_id, now);
    return {
      workflow_id: w.workflow_id, campaign_id: w.campaign_id, state: w.state, outcome: P(w.outcome),
      accountability: { responsible_agent: exp.responsible_agent ?? null, objective: exp.objective ?? null, ends_at: exp.time_horizon?.ends_at ?? null,
        budget: exp.budget ?? null, evidence_requirement: exp.evidence_requirement ?? null, success: exp.success_condition ?? null, rejection: exp.rejection_condition ?? null, next_action: exp.next_action ?? null },
      authorization: auth.ok ? { valid: true, authorization_id: auth.doc.authorization_id, expires_at: auth.doc.expires_at, window: auth.doc.window, limits: auth.doc.limits, sender: auth.doc.sender.address }
        : { valid: false, reason: auth.reason },
      sends_succeeded_by_mode: byMode("SELECT mode, COUNT(*) n FROM actions WHERE workflow_id = ? AND status = 'succeeded' GROUP BY mode"),
      actions_failed: cnt("SELECT COUNT(*) n FROM actions WHERE workflow_id = ? AND status = 'failed'"),
      actions_uncertain: cnt("SELECT COUNT(*) n FROM actions WHERE workflow_id = ? AND status = 'uncertain'"),
      responses_by_mode: byMode("SELECT mode, COUNT(*) n FROM inbound WHERE workflow_id = ? AND class NOT IN ('bounce','auto_reply','malformed') GROUP BY mode"),
      interested_by_mode: byMode("SELECT mode, COUNT(*) n FROM inbound WHERE workflow_id = ? AND class = 'interested' GROUP BY mode"),
      inbound: op.all("SELECT inbound_id, recipient_id, mode, class, class_reason, received_at, matched_by FROM inbound WHERE workflow_id = ? ORDER BY ingested_at DESC LIMIT 50", w.workflow_id),
      contacts: op.all("SELECT recipient_id, address, state, messages_sent, last_sent_at, next_template, next_due_at, reply_class, stopped_reason FROM contacts WHERE workflow_id = ? ORDER BY recipient_id", w.workflow_id),
      transitions: op.all("SELECT from_state, to_state, trigger_type, trigger_ref, evidence, at FROM transitions WHERE workflow_id = ? ORDER BY seq", w.workflow_id).map((t) => ({ ...t, evidence: P(t.evidence, []) })),
    };
  });
  return {
    generated_at: now.toISOString(),
    stopped: op.stopped(),
    workers: op.all("SELECT key, value FROM meta WHERE key LIKE 'heartbeat:%'").map((r) => ({ worker: r.key.slice(10), last_heartbeat: r.value,
      silent_minutes: Math.round((now.getTime() - new Date(r.value).getTime()) / 60_000) })),
    worker_status: P(op.get("SELECT value FROM meta WHERE key = 'worker_status'")?.value, null),
    drafts: op.all("SELECT draft_id, workflow_id, recipient_id, inbound_id, subject, body, created_at FROM drafts ORDER BY created_at DESC LIMIT 50"),
    authorizations: op.all("SELECT authorization_id, campaign_id, doc_sha256, key_id, imported_at FROM authorizations ORDER BY imported_at").map((a) => ({ ...a, revoked: op.revokedSet().has(a.authorization_id) })),
    workflows: wfs,
    awaiting_founder: op.all("SELECT escalation_id, workflow_id, kind, summary, created_at FROM escalations WHERE status = 'open' ORDER BY created_at"),
    scheduled: op.all("SELECT task_id, workflow_id, kind, run_at, status, attempts, last_error FROM tasks WHERE status IN ('queued','leased','blocked') ORDER BY run_at LIMIT 50"),
    dead_letters: op.all("SELECT task_id, workflow_id, kind, attempts, last_error, updated_at FROM tasks WHERE status = 'dead'"),
    audit: { ...op.verifyAudit(), recent: op.all("SELECT seq, at, actor, type, workflow_id, ref FROM audit ORDER BY seq DESC LIMIT 30") },
    resources: { worker_tasks_run: op.get("SELECT COUNT(*) n FROM tasks WHERE status IN ('done','dead')").n, llm_calls: 0, spend_usd: 0,
      note: "The worker makes no LLM calls and has no code path that spends money; spend is Level 3." },
    commitments_and_payments: { commercial_commitments: 0, verified_payments: 0,
      note: "The operator has no contract or payment integration. Any commitment or payment must be recorded with provider evidence through the existing ledger; none is recorded by the operator." },
  };
}
