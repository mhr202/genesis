// mcp/outreach.js — the outreach ledger, the outgoing review, inbound matching and the scoreboard.
//
// Why this exists. The first two E1 batches (55 emails) were sent by hand through the founder's Gmail connector,
// outside the signed operator worker. Their record lived in two Markdown send logs, nothing watched the inbox, and
// nothing checked an email before it went out. The Quality Bar Stats research (13 Nov 2026) measured Genesis
// against published benchmarks and found it short on sender authentication, bounces, address quality, the legal
// footer and reply speed. This module is the one place those facts are kept and those bars are applied:
//
//   ledger      company/outreach/ledger.json — every contact, every send, every inbound event, the suppression list
//   policy      company/outreach/policy.json — the house rules the review enforces (founder-editable)
//   review      reviewOutgoing(): every check an email must pass before anyone sends it
//   inbound     applyInbound(): match Gmail search output to contacts, classify it, record it once
//   scoreboard  scoreboard(): Genesis against the bar, every figure computed from ledger rows
//
// Nothing here sends mail. The ledger only ever records what a provider confirmed.

import fs from "node:fs";
import path from "node:path";
import dns from "node:dns/promises";
import { execFile } from "node:child_process";
import { classifyReply, addBusinessDays } from "./operator.js";

export const LEDGER_SCHEMA = "genesis.outreach-ledger/v1";
export const POLICY_SCHEMA = "genesis.outreach-policy/v1";

// ---------- the bar (from Quality Bar Stats, 13 Nov 2026; vendor figures are directional) ----------
export const BAR = Object.freeze({
  hard_bounce_avg: 0.0146, // Validity 2026 benchmark, average unknown-user rate
  hard_bounce_review: 0.05, // Amazon SES puts an account under review at 5%
  hard_bounce_pause: 0.10, // ... and may pause it at 10%
  reply_median_small: 0.027, // Woodpecker: median reply rate, campaigns of up to 50 prospects
  reply_good_small: 0.062, // Hunter: 21 to 50 recipient campaigns
  reply_first_day_share: 0.885, // Smartlead: share of replies that arrive within 24 hours
  role_invalid_share: 0.521, // BounceZero 2026 (a verification vendor): role addresses invalid in cold lists
  answer_within_minutes: 60, // HBR 2011 via secondary report: answering within an hour, about 7x more likely to qualify
  words: [50, 125], subject_words: [2, 4], grade_max: 9,
});

// ---------- small helpers ----------
const ROLE_LOCALS = new Set(["info", "hello", "hi", "hey", "contact", "contacto", "kontakt", "sales", "team", "office", "support",
  "enquiries", "enquiry", "inquiries", "inquiry", "newbusiness", "new.business", "business", "partners", "partnerships", "studio",
  "admin", "mail", "general", "projects", "humans", "howdy", "help", "service", "marketing", "growth", "work", "talk", "letstalk", "ask"]);
export const normAddr = (a) => String(a ?? "").trim().toLowerCase();
export const domainOf = (a) => normAddr(a).split("@")[1] ?? "";
export const isRoleAddress = (a) => ROLE_LOCALS.has(normAddr(a).split("@")[0]);
export const validAddress = (a) => /^[^\s@"<>(),;:]+@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(String(a ?? ""));
const MULTI_TLD = /\.(co|com|org|net|ac|gov)\.(uk|au|nz|za|jp|br|in)$|\.com\.(au|br|mx|sg)$/i;
export function registrable(host) {
  const h = String(host ?? "").toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
  const parts = h.split(".");
  return parts.slice(MULTI_TLD.test(h) ? -3 : -2).join(".");
}
const hostOf = (url) => { try { return new URL(url).hostname; } catch { return ""; } };
const wordsOf = (s) => (String(s).match(/[A-Za-zÀ-ÿ0-9'’&.]+/g) ?? []).filter((w) => /[A-Za-zÀ-ÿ0-9]/.test(w));
const DASHES = /[-‐-―]/;

// Split an email into the part a reader reads and the signature block (sign-off and below).
export function splitBody(body) {
  const lines = String(body).replace(/\r\n/g, "\n").split("\n");
  const i = lines.findIndex((l) => /^(thanks|thank you|cheers|best|best wishes|kind regards|regards|warm regards|all the best),?\s*$/i.test(l.trim()));
  return i < 0 ? { text: lines.join("\n"), signature: "" } : { text: lines.slice(0, i).join("\n"), signature: lines.slice(i).join("\n") };
}

// Flesch-Kincaid grade. A heuristic syllable count: good enough to rank drafts, not a precise measurement.
function syllables(word) {
  const w = word.toLowerCase().replace(/[^a-z]/g, "");
  if (!w) return 0;
  if (w.length <= 3) return 1;
  const m = w.replace(/(?:[^laeiouy]es|ed|[^laeiouy]e)$/, "").replace(/^y/, "").match(/[aeiouy]{1,2}/g);
  return Math.max(1, m ? m.length : 1);
}
export function readingGrade(text) {
  const words = wordsOf(text).filter((w) => !/^\d+$/.test(w));
  if (!words.length) return 0;
  const sentences = Math.max(1, (String(text).match(/[.!?]+(\s|$)/g) ?? []).length + (String(text).split(/\n\s*\n/).filter((p) => p.trim() && !/[.!?]\s*$/.test(p.trim())).length));
  const syl = words.reduce((n, w) => n + syllables(w), 0);
  return Math.round((0.39 * (words.length / sentences) + 11.8 * (syl / words.length) - 15.59) * 10) / 10;
}

// ---------- policy ----------
export const DEFAULT_POLICY = Object.freeze({
  schema: POLICY_SCHEMA,
  // Who outreach is sent as: set GENESIS_SENDER_NAME and GENESIS_SENDER_EMAIL in .env, or sender in policy.json.
  sender: { name: process.env.GENESIS_SENDER_NAME || "Your Name", address: process.env.GENESIS_SENDER_EMAIL || "you@example.com" },
  // Founder-supplied. While null, the review fails every email that the policy says must carry one.
  postal_address: null,
  require_postal_address: true,
  require_named_recipient: true,
  // Fallback when an agency publishes no named address. Off by default. When on, a role inbox passes only if research
  // marked the contact "role inbox" (no named address on the site), its mail server is confirmed, and role inboxes stay
  // at or under max_share of the batch.
  role_inbox: { allowed: false, max_share: 0.34 },
  words: { min: 50, max: 125 },
  subject_words: { max: 6 },
  grade_max: 9,
  no_dashes: true,
  fact_max_age_days: 21,
  follow_up: { business_days: 5, max_per_contact: 1 },
  watcher_stale_minutes: 90,
  opt_out_patterns: ["no worries", "rather not", "rather i didn'?t", "won'?t follow up", "just say", "no problem", "not your thing", "not something you want"],
  banned_claims: [
    "\\b(we|our team) (offer|provide|deliver|run|do) (wcag |ada |accessibility )?(audits?|remediation)\\b",
    "\\bour (accessibility )?(audits?|clients|customers)\\b",
    "\\bguarantee(d|s)?\\b", "\\b100% (compliant|compliance)\\b", "\\bcertif(ied|y) (you|your)\\b",
  ],
});
export function readPolicy(dir) {
  const f = path.join(dir, "policy.json");
  if (!fs.existsSync(f)) return { ...DEFAULT_POLICY };
  const p = JSON.parse(fs.readFileSync(f, "utf8"));
  if (p.schema !== POLICY_SCHEMA) throw new Error(`policy.json: schema must be ${POLICY_SCHEMA}`);
  return { ...DEFAULT_POLICY, ...p };
}

// ---------- ledger ----------
export function emptyLedger(sender) {
  return { schema: LEDGER_SCHEMA, sender, contacts: [], suppression: [], inbound_seen: [], sender_auth: null, watch: null };
}
export function readLedger(dir) {
  const f = path.join(dir, "ledger.json");
  if (!fs.existsSync(f)) return null;
  const l = JSON.parse(fs.readFileSync(f, "utf8"));
  if (l.schema !== LEDGER_SCHEMA) throw new Error(`ledger.json: schema must be ${LEDGER_SCHEMA}`);
  return l;
}
// Atomic: a reader (the dashboard) never sees a half-written file.
export function writeLedger(dir, ledger) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, "ledger.json"), tmp = `${f}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + "\n");
  fs.renameSync(tmp, f);
}

// Derived, never stored: a contact's status comes from its events, so it cannot drift from them.
const STATUS_RANK = { sent: 0, auto_ack: 1, replied: 2, declined: 3, opted_out: 4, bounced: 5 };
const CLASS_STATUS = { bounce: "bounced", auto_reply: "auto_ack", opt_out: "opted_out", legal_or_complaint: "opted_out",
  decline: "declined", interested: "replied", question: "replied", unclear: "replied", reply_unread: "replied" };
export function contactStatus(c) {
  let s = "sent";
  for (const e of c.events ?? []) { const t = CLASS_STATUS[e.class]; if (t && STATUS_RANK[t] > STATUS_RANK[s]) s = t; }
  return s;
}
export const isHumanResponse = (cls) => ["opt_out", "legal_or_complaint", "decline", "interested", "question", "unclear", "reply_unread"].includes(cls);

export function recordSend(ledger, s) {
  for (const k of ["batch", "organization", "to", "subject", "sent_at", "message_id", "thread_id"])
    if (s[k] == null || s[k] === "") throw new Error(`recordSend: ${k} is required`);
  const to = normAddr(s.to);
  if (ledger.contacts.some((c) => c.message_id === s.message_id)) return { added: false, reason: "message already recorded" };
  if (ledger.contacts.some((c) => normAddr(c.to) === to)) throw new Error(`recordSend: ${to} is already in the ledger; a follow-up is recorded with recordFollowUp`);
  ledger.contacts.push({ id: s.id ?? `b${s.batch}-${String(ledger.contacts.filter((c) => c.batch === s.batch).length + 1).padStart(2, "0")}`,
    batch: s.batch, organization: s.organization, to, kind: isRoleAddress(to) ? "role" : "named", person_name: s.person_name ?? null,
    website: s.website ?? null, subject: s.subject, sent_at: s.sent_at, message_id: s.message_id, thread_id: s.thread_id,
    follow_ups: [], events: [] });
  return { added: true };
}
export function recordFollowUp(ledger, { to, sent_at, message_id }) {
  const c = ledger.contacts.find((x) => normAddr(x.to) === normAddr(to));
  if (!c) throw new Error(`recordFollowUp: ${to} is not in the ledger`);
  if (c.follow_ups.some((f) => f.message_id === message_id)) return { added: false };
  c.follow_ups.push({ sent_at, message_id });
  return { added: true };
}

// ---------- inbound ----------
// Gmail search output (search_threads, any view) or a bare array of messages. Each message needs id, threadId,
// sender, subject, snippet, date. Messages that match no contact are ignored and never stored: the ledger holds
// replies to our outreach and nothing else from the founder's mailbox.
export function flattenMessages(input) {
  const arr = Array.isArray(input) ? input : input?.threads ? input.threads : input?.messages ? input.messages : [];
  const out = [];
  for (const t of arr) for (const m of t.messages ?? [t]) out.push(m);
  return out;
}
// Only phrases a person would not write by hand count. "Thanks for reaching out, happy to chat" is a human reply and
// must reach the founder, so a polite opener alone never makes a message an acknowledgement.
const AUTO_ACK = /we('| ha)ve (successfully )?received your (message|email|enquiry|inquiry|request)|this (email|message) (is to )?confirms?|(a |this is a )?confirmation (message|email) (just )?to let you know|support ticket|ticket (#|number|id)|\[#\d+\]|do not reply (directly )?to this|automatically generated|within the next \d+(\s*[-–]\s*\d+)? (hours|business days|working days)/i;
export function classifyInbound(m) {
  const from = normAddr(m.sender ?? m.from), subject = String(m.subject ?? ""), snippet = String(m.snippet ?? m.body ?? "").replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
  const base = classifyReply({ from, subject, body: snippet, headers: m.headers ?? {} });
  if (base.class === "bounce" || base.class === "auto_reply") return base;
  if (AUTO_ACK.test(`${subject}\n${snippet}`) && !["opt_out", "legal_or_complaint", "decline"].includes(base.class))
    return { class: "auto_reply", reason: "automatic acknowledgement (form or helpdesk)" };
  // A snippet is only the first ~200 characters, so a person's reply is never treated as fully read.
  return base.class === "malformed" ? { class: "unclear", reason: "no readable text" } : { ...base, reason: `${base.reason} (from the snippet only; read the full reply)` };
}
export function applyInbound(ledger, input, { now = new Date() } = {}) {
  const seen = new Set(ledger.inbound_seen), sender = normAddr(ledger.sender);
  const byThread = new Map(ledger.contacts.map((c) => [c.thread_id, c]));
  const ourIds = new Set(ledger.contacts.flatMap((c) => [c.message_id, ...c.follow_ups.map((f) => f.message_id)]));
  const changes = [];
  for (const m of flattenMessages(input)) {
    if (!m?.id || seen.has(m.id) || ourIds.has(m.id)) continue;
    const from = normAddr(m.sender ?? m.from);
    if (!from || from === sender) continue;
    const snippet = String(m.snippet ?? "").replace(/&#39;/g, "'");
    let c = byThread.get(m.threadId) ?? null, matched_by = c ? "thread" : null;
    if (!c && /mailer-daemon|postmaster@/.test(from)) {
      c = ledger.contacts.find((x) => snippet.toLowerCase().includes(normAddr(x.to))) ?? null; if (c) matched_by = "bounce names the address";
    }
    if (!c) { c = ledger.contacts.find((x) => normAddr(x.to) === from) ?? null; if (c) matched_by = "same address"; }
    if (!c) { c = ledger.contacts.find((x) => registrable(domainOf(x.to)) === registrable(domainOf(from))) ?? null; if (c) matched_by = "same company domain"; }
    if (!c) continue;
    const cls = classifyInbound(m);
    const before = contactStatus(c);
    c.events.push({ at: m.date ?? now.toISOString(), recorded_at: now.toISOString(), message_id: m.id, thread_id: m.threadId ?? null,
      from, subject: String(m.subject ?? "").slice(0, 200), class: cls.class, reason: cls.reason, matched_by });
    seen.add(m.id);
    if (cls.class === "bounce" || cls.class === "opt_out" || cls.class === "legal_or_complaint")
      if (!ledger.suppression.some((s) => s.address === normAddr(c.to)))
        ledger.suppression.push({ address: normAddr(c.to), reason: cls.class === "bounce" ? "hard bounce" : cls.class.replace(/_/g, " "), at: m.date ?? now.toISOString(), message_id: m.id });
    changes.push({ contact: c.id, organization: c.organization, to: c.to, class: cls.class, reason: cls.reason, matched_by,
      status_before: before, status_after: contactStatus(c), needs_founder: isHumanResponse(cls.class) });
  }
  ledger.inbound_seen = [...seen];
  return changes;
}

// Gmail searches for the reply watcher. Every query names our contacts' domains or delivery-failure senders, so a
// scan never pulls the founder's unrelated mail. The window covers the time since the last scan plus a day of margin.
export function inboxQueries(ledger, now = new Date(), { chunk = 25 } = {}) {
  const last = ledger.watch?.last_scan_at ? new Date(ledger.watch.last_scan_at) : null;
  const days = Math.min(14, Math.max(2, last ? Math.ceil((now - last) / 86_400_000) + 1 : 14));
  const domains = [...new Set(ledger.contacts.map((c) => registrable(domainOf(c.to))))].sort();
  const q = [`newer_than:${days}d (from:mailer-daemon OR from:postmaster)`];
  for (let i = 0; i < domains.length; i += chunk) q.push(`newer_than:${days}d -in:sent {${domains.slice(i, i + chunk).map((d) => `from:${d}`).join(" ")}}`);
  // Replies from an address on another domain (a personal account, a parent company) still carry our subject. Ingest
  // matches them by thread id and drops anything that is not in one of our threads.
  const subjects = [...new Set(ledger.contacts.map((c) => String(c.subject ?? "").replace(/["{}()]/g, " ").replace(/\s+/g, " ").trim()).filter(Boolean))].sort();
  for (let i = 0; i < subjects.length; i += chunk) q.push(`newer_than:${days}d -in:sent {${subjects.slice(i, i + chunk).map((s) => `subject:"${s}"`).join(" ")}}`);
  return q;
}

// ---------- follow-ups ----------
export function followUpsDue(ledger, policy = DEFAULT_POLICY, now = new Date()) {
  const fu = policy.follow_up ?? DEFAULT_POLICY.follow_up;
  return ledger.contacts.filter((c) => ["sent", "auto_ack"].includes(contactStatus(c)) && c.follow_ups.length < fu.max_per_contact)
    .map((c) => ({ ...c, due_at: addBusinessDays(new Date(c.sent_at), fu.business_days).toISOString() }))
    .map((c) => ({ id: c.id, organization: c.organization, to: c.to, thread_id: c.thread_id, status: contactStatus(c), due_at: c.due_at, due: new Date(c.due_at) <= now }));
}

// ---------- DNS (sender authentication and recipient MX) ----------
// Node's resolver (c-ares) misbehaves behind some home routers where the system resolver works. On the founder's
// network on 14 Nov 2026 it timed out on every query, and under load it answered "not found" for 23 domains that do
// have MX records. So any c-ares error, a negative answer included, is re-asked through dig, which uses the system's
// configuration. Only dig's empty answer counts as "no such record". Saying a live domain has no mail server would
// wrongly block an email, so the negative must be confirmed.
const resolver = new dns.Resolver({ timeout: 2500, tries: 1 });
// One dig attempt: {status, answers} from the response header and answer section, or null when no response came.
function digOnce(type, name) {
  return new Promise((resolve) => execFile("dig", ["+noall", "+comments", "+answer", "+time=3", "+tries=1", type, name], { timeout: 8000 }, (err, out) => {
    const s = String(out ?? ""), status = /status: (\w+)/.exec(s)?.[1] ?? null;
    if (err && !status) return resolve(null);
    const answers = s.split("\n").filter((l) => l && !l.startsWith(";")).map((l) => l.split(/\s+/)).filter((p) => p[3] === type).map((p) => p.slice(4).join(" "));
    resolve(status ? { status, answers } : null);
  }));
}
// The same router also answered an empty NOERROR for domains that answered fully a second earlier, so an empty
// answer is believed only after three consistent ones. Any attempt with records wins.
async function dig(type, name) {
  let negatives = 0;
  for (let i = 0; i < 3; i++) {
    const r = await digOnce(type, name);
    if (r?.answers.length) return r.answers;
    if (r && (r.status === "NXDOMAIN" || r.status === "NOERROR")) negatives++;
  }
  return negatives === 3 ? [] : null;
}
async function lookup(type, name) {
  try { return type === "TXT" ? (await resolver.resolveTxt(name)).map((r) => r.join("")) : (await resolver.resolveMx(name)).sort((a, b) => a.priority - b.priority).map((x) => x.exchange); }
  catch (e) {
    const d = await dig(type, name);
    if (d == null) throw Object.assign(new Error(`DNS lookup failed for ${name}: ${e.code}`), { code: e.code });
    return type === "TXT" ? d.map((l) => l.replace(/^"|"$/g, "").replace(/" "/g, "")) : d.map((l) => l.split(/\s+/)[1]?.replace(/\.$/, "")).filter(Boolean);
  }
}
const txt = async (name) => { try { return await lookup("TXT", name); } catch { return null; } };
export async function checkSenderAuth(domain, { selectors = ["google", "default", "selector1", "selector2", "k1"] } = {}) {
  const root = await txt(domain);
  if (root == null) return { domain, checked_at: new Date().toISOString(), error: "DNS unreachable: nothing was measured" };
  const spf = root.find((r) => /^v=spf1\b/i.test(r)) ?? null;
  const dmarc = ((await txt(`_dmarc.${domain}`)) ?? []).find((r) => /^v=DMARC1\b/i.test(r)) ?? null;
  let dkim = null;
  for (const s of selectors) { const r = ((await txt(`${s}._domainkey.${domain}`)) ?? []).find((x) => /v=DKIM1|p=/i.test(x)); if (r) { dkim = { selector: s }; break; } }
  return { domain, checked_at: new Date().toISOString(), spf: Boolean(spf), dkim: Boolean(dkim), dkim_selector: dkim?.selector ?? null,
    dkim_selectors_tried: selectors, dmarc: Boolean(dmarc), dmarc_policy: dmarc ? (/\bp=(\w+)/i.exec(dmarc)?.[1] ?? null) : null };
}
// ok:null means the lookup itself failed, which the review reports as unchecked rather than as a missing mail server.
export async function checkMx(domain) {
  try { const hosts = await lookup("MX", domain); return { domain, ok: hosts.length > 0, hosts, ...(hosts.length ? {} : { error: "no MX record" }) }; }
  catch (e) { return { domain, ok: null, hosts: [], error: e.code ?? e.message }; }
}

// ---------- the outgoing review ----------
// msg = {to, subject, body, organization?, website?, person_name?, facts?:[{fact, source_url}], verified_on?}
// ctx = {ledger, policy, mx?:{[domain]:{ok}}, batch?:[msg] (for in-batch duplicate checks), now?}
// Returns {pass, checks:[{id, level:"fail"|"warn"|"ok", detail}]}. A "fail" blocks sending; a "warn" is shown.
export function reviewOutgoing(msg, ctx = {}) {
  const policy = { ...DEFAULT_POLICY, ...(ctx.policy ?? {}) }, ledger = ctx.ledger ?? emptyLedger(policy.sender.address), now = ctx.now ?? new Date();
  const checks = [];
  const add = (id, level, detail) => checks.push({ id, level, detail });
  const to = normAddr(msg.to), dom = domainOf(to), { text, signature } = splitBody(msg.body ?? "");

  // recipient
  if (!validAddress(to)) add("address_syntax", "fail", `"${msg.to}" is not a valid address`);
  const prior = ledger.contacts.find((c) => normAddr(c.to) === to);
  if (prior) add("not_contacted_before", "fail", `${to} was emailed in batch ${prior.batch} on ${prior.sent_at.slice(0, 10)}`);
  const sameCo = !prior && ledger.contacts.find((c) => registrable(domainOf(c.to)) === registrable(dom));
  if (sameCo) add("company_not_contacted_before", "fail", `${sameCo.organization} (${sameCo.to}) was already emailed in batch ${sameCo.batch}`);
  const sup = ledger.suppression.find((s) => s.address === to);
  if (sup) add("not_suppressed", "fail", `${to} is suppressed: ${sup.reason}`);
  if ((ctx.batch ?? []).filter((m) => normAddr(m.to) === to).length > 1) add("unique_in_batch", "fail", `${to} appears more than once in this batch`);
  const mx = ctx.mx?.[dom];
  if (isRoleAddress(to)) {
    const fb = policy.role_inbox ?? {};
    if (!policy.require_named_recipient) add("named_recipient", "warn", `${to} is a role inbox; about half of role addresses in cold lists are invalid`);
    else if (!fb.allowed) add("named_recipient", "fail", `${to} is a role inbox; about half of role addresses in cold lists are invalid`);
    else {
      add("named_recipient", "warn", `${to} is a role inbox (allowed as a capped fallback)`);
      if (msg.contact_kind !== "role inbox") add("role_fallback_reason", "fail", "a role inbox is allowed only when research recorded that the site lists no named person's address (contact.kind \"role inbox\")");
      if (mx?.ok !== true) add("role_mx_confirmed", "fail", `a role inbox needs a confirmed mail server; MX for ${dom} is ${mx === undefined || mx.ok === null ? "unconfirmed" : "missing"}`);
      const b = ctx.batch ?? [], roles = b.filter((m) => isRoleAddress(m.to)).length, cap = Math.floor((fb.max_share ?? 0) * b.length);
      if (b.length && roles > cap) add("role_cap", "fail", `${roles} of ${b.length} emails in this batch go to role inboxes; the cap is ${cap} (${Math.round((fb.max_share ?? 0) * 100)}%)`);
    }
  }
  if (msg.website && registrable(hostOf(msg.website)) !== registrable(dom))
    add("domain_matches_site", "warn", `address domain ${dom} differs from the website ${hostOf(msg.website)}; this is what bounced for Roswell`);
  if (mx === undefined || mx.ok === null) add("mx_record", "warn", `MX for ${dom} could not be checked${mx?.error ? ` (${mx.error})` : ""}`);
  else if (!mx.ok) add("mx_record", "fail", `${dom} has no mail server (MX): ${mx.error ?? "none"}`);

  // subject
  const subj = String(msg.subject ?? ""), sw = wordsOf(subj).length;
  if (!subj.trim()) add("subject_present", "fail", "no subject");
  if (sw > policy.subject_words.max) add("subject_length", "warn", `${sw} words; 2 to 4 performed best`);
  if (policy.no_dashes && DASHES.test(subj)) add("no_dashes_subject", "fail", "subject contains a hyphen or dash (house style)");
  if (/^(re|fwd?):/i.test(subj.trim())) add("honest_subject", "fail", "a first email must not pretend to be a reply or forward");
  if ((ctx.batch ?? []).filter((m) => m.subject === subj).length > 1) add("unique_subject", "warn", "another email in this batch has the same subject");

  const { n, g } = contentChecks(msg, text, signature, policy, add, policy.words);

  // personalization must be grounded in a sourced, recent fact
  const facts = msg.facts ?? [];
  if (!facts.length) add("grounded_fact", "fail", "no sourced fact backs the personal opening");
  else {
    const unsourced = facts.filter((f) => !/^https?:\/\//.test(f.source_url ?? ""));
    if (unsourced.length) add("fact_sources", "fail", `${unsourced.length} fact(s) have no source URL`);
    const tokens = new Set(facts.flatMap((f) => (String(f.fact).match(/\b[A-Z][A-Za-zÀ-ÿ0-9&]{2,}\b/g) ?? [])).filter((t) => !/^(The|This|That|Their|They|Built|Blog|Post|Case|Study|Shopify|Plus|Magento|WooCommerce|BigCommerce|Adobe|Commerce|Lists|Offers|Agency|Team|With|From|And|For)$/.test(t)));
    if (tokens.size && ![...tokens].some((t) => text.includes(t))) add("fact_used", "warn", "the opening does not mention anything from the sourced facts");
    if (msg.verified_on) {
      const age = (now - new Date(msg.verified_on)) / 86_400_000;
      if (age > policy.fact_max_age_days) add("fact_fresh", "warn", `facts were verified ${Math.round(age)} days ago`);
    }
  }
  if (msg.person_name) {
    const first = String(msg.person_name).split(/\s+/)[0];
    if (!new RegExp(`^(hi|hello|hey|dear) ${first.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-zÀ-ÿ])`, "i").test(text.trim())) add("greeting_name", "warn", `addressed to ${msg.person_name} but the greeting does not use their name`);
  }
  const fails = checks.filter((c) => c.level === "fail");
  return { pass: fails.length === 0, fails: fails.length, warns: checks.filter((c) => c.level === "warn").length, words: n, grade: g, checks };
}
const normSpace = (s) => String(s ?? "").replace(/\s+/g, " ").trim().toLowerCase();

// Body, honesty and footer checks shared by first emails and follow-ups.
function contentChecks(msg, text, signature, policy, add, words) {
  const n = wordsOf(text).length;
  if (n < words.min || n > words.max) add("length", n > words.max + 25 ? "fail" : "warn", `${n} words (bar ${words.min} to ${words.max})`);
  const g = readingGrade(text);
  if (g > policy.grade_max) add("reading_level", "warn", `grade ${g} (aim for ${policy.grade_max} or below)`);
  if (policy.no_dashes && DASHES.test(text)) add("no_dashes_body", "fail", `body contains a hyphen or dash (house style): "${(text.match(/\S*[-‐-―]\S*/) ?? [""])[0]}"`);
  if (/https?:\/\/|www\.|<img|<a\s/i.test(msg.body ?? "")) add("no_tracking", "fail", "contains a link or image; cold emails are plain text with no tracking");
  if (!policy.opt_out_patterns.some((p) => new RegExp(p, "i").test(text))) add("opt_out", "fail", "no easy way to say no or opt out");
  for (const p of policy.banned_claims) { const m = new RegExp(p, "i").exec(text); if (m) add("honest_claims", "fail", `claim not supported by what exists today: "${m[0]}"`); }
  if ((text.match(/\?/g) ?? []).length !== 1) add("one_question", "warn", `${(text.match(/\?/g) ?? []).length} questions; one easy question gets more replies`);
  if (!signature.includes(policy.sender.name) || !signature.toLowerCase().includes(policy.sender.address)) add("signature", "fail", "signature must carry the sender's name and address");
  if (policy.require_postal_address) {
    if (!policy.postal_address) add("postal_address", "fail", "policy requires a postal address and none is set: the founder must add one to company/outreach/policy.json");
    else if (!normSpace(msg.body).includes(normSpace(policy.postal_address))) add("postal_address", "fail", "the postal address from policy.json is missing from the footer");
  }
  return { n, g };
}

// ---------- follow-ups: drafts and review ----------
// Touch 2 per e1-readiness/06-growth-first-touch.md: one new neutral question (interview Q1), no pitch, in the same thread.
export const FOLLOW_UP_WORDS = Object.freeze({ min: 25, max: 90 });
export const FOLLOW_UP_QUESTION = "when did accessibility last come up with a client, and what prompted it?";
const signatureOf = (policy) => `\n\nThanks,\n${policy.sender.name}\n${policy.sender.address}${policy.postal_address ? `\n${policy.postal_address}` : ""}`;
// A helpdesk acknowledgement with a ticket number ("[#13678918]") means the agency routes mail through tickets, so the
// follow-up goes inside that ticket's thread rather than opening a second ticket.
const ticketOf = (c) => c.events.find((e) => e.class === "auto_reply" && /\[#\d+\]/.test(e.subject ?? ""));
// greetings: {address: "Hi Dean,"} taken from the first email, so the follow-up greets the same way.
export function draftFollowUps(ledger, policy = DEFAULT_POLICY, now = new Date(), { greetings = {} } = {}) {
  return followUpsDue(ledger, policy, now).map((d) => {
    const c = ledger.contacts.find((x) => x.id === d.id), t = ticketOf(c);
    const greeting = greetings[normAddr(c.to)] ?? (c.person_name ? `Hi ${String(c.person_name).split(/\s+/)[0]},` : `Hi ${c.organization} team,`);
    const body = `${greeting}\n\nFollowing up once on my note from last week, in case it got buried.\n\nOne simple question this time: ${FOLLOW_UP_QUESTION}\n\n`
      + `Even a line or two would help my research a lot. If it's not something you want to get into, no worries, and I won't write again.` + signatureOf(policy);
    return { id: c.id, organization: c.organization, to: c.to, due_at: d.due_at, due: d.due,
      reply_to_message_id: t ? t.message_id : c.message_id, thread_id: t ? t.thread_id : c.thread_id,
      subject: `Re: ${t ? t.subject : c.subject}`, body, ...(t ? { note: "goes inside their helpdesk ticket thread" } : {}) };
  });
}
// msg = {to, body, reply_to_message_id}; ctx = {ledger, policy, now, batch}. Same {pass, checks} shape as reviewOutgoing.
export function reviewFollowUp(msg, ctx = {}) {
  const policy = { ...DEFAULT_POLICY, ...(ctx.policy ?? {}) }, ledger = ctx.ledger ?? emptyLedger(policy.sender.address), now = ctx.now ?? new Date();
  const checks = [], add = (id, level, detail) => checks.push({ id, level, detail });
  const to = normAddr(msg.to), c = ledger.contacts.find((x) => normAddr(x.to) === to), { text, signature } = splitBody(msg.body ?? "");
  if (!c) add("in_ledger", "fail", `${to} was never emailed, so there is nothing to follow up`);
  else {
    const st = contactStatus(c), fu = policy.follow_up ?? DEFAULT_POLICY.follow_up;
    if (!["sent", "auto_ack"].includes(st)) add("contact_status", "fail", `${c.organization} is "${st}": no follow-up after a bounce, reply, decline or opt-out`);
    if (c.follow_ups.length >= fu.max_per_contact) add("follow_up_limit", "fail", `already followed up ${c.follow_ups.length} time(s); the limit is ${fu.max_per_contact}`);
    const due = addBusinessDays(new Date(c.sent_at), fu.business_days);
    if (now < due) add("not_due_yet", "fail", `due ${due.toISOString().slice(0, 16).replace("T", " ")} UTC (${fu.business_days} business days after the first email)`);
    const own = [c.message_id, ...c.events.map((e) => e.message_id)];
    if (!own.includes(msg.reply_to_message_id)) add("same_thread", "fail", "a follow-up must reply inside the first email's thread (or the agency's ticket thread)");
    const t = ticketOf(c);
    if (t && msg.reply_to_message_id !== t.message_id) add("ticket_thread", "warn", `${c.organization} answered with ticket ${t.subject.match(/\[#\d+\]/)[0]}; reply inside that thread`);
    if (c.person_name && !text.toLowerCase().startsWith(`hi ${String(c.person_name).split(/\s+/)[0].toLowerCase()}`)) add("greeting_name", "warn", `first email went to ${c.person_name}`);
  }
  if (ledger.suppression.some((s) => s.address === to)) add("not_suppressed", "fail", `${to} is suppressed`);
  if ((ctx.batch ?? []).filter((m) => normAddr(m.to) === to).length > 1) add("unique_in_batch", "fail", `${to} appears more than once in this batch`);
  const { n, g } = contentChecks(msg, text, signature, policy, add, FOLLOW_UP_WORDS);
  const fails = checks.filter((x) => x.level === "fail");
  return { pass: fails.length === 0, fails: fails.length, warns: checks.filter((x) => x.level === "warn").length, words: n, grade: g, checks };
}

// ---------- the scoreboard ----------
const pct = (x) => `${(x * 100).toFixed(1)}%`;
export function scoreboard(ledger, policy = DEFAULT_POLICY, now = new Date()) {
  if (!ledger) return { available: false, note: "No outreach ledger yet (company/outreach/ledger.json)." };
  const C = ledger.contacts, sent = C.length;
  const st = Object.fromEntries(Object.keys(STATUS_RANK).map((k) => [k, 0]));
  for (const c of C) st[contactStatus(c)]++;
  const humans = C.filter((c) => (c.events ?? []).some((e) => isHumanResponse(e.class)));
  const delivered = sent - st.bounced, bounceRate = sent ? st.bounced / sent : 0;
  const role = C.filter((c) => c.kind === "role").length;
  const due = followUpsDue(ledger, policy, now);
  const auth = ledger.sender_auth, watch = ledger.watch;
  const watchAge = watch?.last_scan_at ? (now - new Date(watch.last_scan_at)) / 60_000 : null;
  const firstReplyMins = humans.map((c) => (new Date(c.events.find((e) => isHumanResponse(e.class)).at) - new Date(c.sent_at)) / 60_000);
  // E1's own rule (E1-discovery-001.experiment.json): success is 2 agencies agreeing to a conversation; zero human
  // replies after the first email, one follow-up and 5 business days of grace means REJECT this channel and message.
  const interested = C.filter((c) => (c.events ?? []).some((e) => e.class === "interested")).length;
  const fuSent = C.flatMap((c) => c.follow_ups.map((f) => f.sent_at)).sort().at(-1);
  const fuPlanned = due.map((d) => d.due_at).sort().at(-1);
  const decideAt = fuSent || fuPlanned ? addBusinessDays(new Date(fuSent ?? fuPlanned), policy.follow_up?.business_days ?? 5) : null;
  const rows = [
    { measure: "E1 goal", bar: "2 agencies agree to a 15 minute call; zero human replies after one follow-up and 5 business days means REJECT",
      value: `${interested} interested, ${humans.length} human replies; ${decideAt ? `decision ${decideAt.toISOString().slice(0, 10)}${fuSent ? "" : " if follow-ups go out when due"}` : "no decision date yet"}`,
      status: interested >= 2 ? "meets" : !decideAt || now < decideAt ? "too_early" : humans.length ? "close" : "short" },
    { measure: "Sender authentication", bar: "SPF, DKIM and DMARC (Google, Yahoo, Microsoft)",
      value: !auth ? "not checked" : auth.error ? `${auth.error} (${auth.checked_at.slice(0, 16).replace("T", " ")} UTC)`
        : `SPF ${auth.spf ? "yes" : "no"} · DKIM ${auth.dkim ? "yes" : "no"} · DMARC ${auth.dmarc ? auth.dmarc_policy ?? "yes" : "no"} (checked ${auth.checked_at.slice(0, 16).replace("T", " ")} UTC)`,
      status: !auth || auth.error ? "not_measured" : auth.spf && auth.dkim && auth.dmarc ? "meets" : "short" },
    { measure: "Hard bounces", bar: `average ${pct(BAR.hard_bounce_avg)}; an email service reviews an account at ${pct(BAR.hard_bounce_review)}`,
      value: `${st.bounced} of ${sent} (${pct(bounceRate)})`, status: !sent ? "not_measured" : bounceRate < BAR.hard_bounce_review ? (bounceRate <= BAR.hard_bounce_avg * 2 ? "meets" : "close") : "short" },
    { measure: "Address quality", bar: `named people; ${pct(BAR.role_invalid_share)} of role addresses in cold lists were invalid`,
      value: `${role} of ${sent} to role inboxes (${pct(sent ? role / sent : 0)})`, status: !sent ? "not_measured" : role / sent <= 0.2 ? "meets" : "short" },
    { measure: "Legal footer", bar: "a postal address and a working opt-out (CAN-SPAM)",
      value: policy.postal_address ? "postal address set in policy" : "no postal address set", status: policy.postal_address ? "meets" : "short" },
    { measure: "Human replies", bar: `median ${pct(BAR.reply_median_small)} for small campaigns; good ${pct(BAR.reply_good_small)}`,
      value: `${humans.length} of ${delivered} delivered (${pct(delivered ? humans.length / delivered : 0)}); ${st.auto_ack} automatic acknowledgements`,
      status: !delivered ? "not_measured" : humans.length / delivered >= BAR.reply_median_small ? "meets" : C.every((c) => now - new Date(c.sent_at) < 7 * 86_400_000) ? "too_early" : "short" },
    { measure: "Opt-outs and declines", bar: "honour every one; never contact again", value: `${st.opted_out} opted out, ${st.declined} declined; ${ledger.suppression.length} suppressed addresses`, status: "meets" },
    { measure: "Follow-ups", bar: "42% to 59% of replies come from follow-ups", value: `${C.reduce((n, c) => n + c.follow_ups.length, 0)} sent; ${due.filter((d) => d.due).length} due now, ${due.length} eligible`,
      status: due.some((d) => d.due) ? "due" : "planned" },
    { measure: "Inbox watched", bar: `answer a reply within ${BAR.answer_within_minutes} minutes`,
      value: watchAge == null ? "never scanned" : `last scan ${Math.round(watchAge)} min ago by ${watch.last_scan_by ?? "unknown"}${firstReplyMins.length ? `; first human reply after ${Math.round(Math.min(...firstReplyMins))} min` : ""}`,
      status: watchAge == null ? "not_built" : watchAge <= policy.watcher_stale_minutes ? "meets" : "short" },
  ];
  return { available: true, generated_at: now.toISOString(), sender: ledger.sender, totals: { emailed: sent, delivered, human_replies: humans.length, by_status: st },
    batches: [...new Set(C.map((c) => c.batch))].sort().map((b) => { const x = C.filter((c) => c.batch === b); return { batch: b, sent: x.length,
      bounced: x.filter((c) => contactStatus(c) === "bounced").length, replied: x.filter((c) => (c.events ?? []).some((e) => isHumanResponse(e.class))).length,
      first_sent_at: x.map((c) => c.sent_at).sort()[0] }; }),
    rows, needs_founder: humans.flatMap((c) => c.events.filter((e) => isHumanResponse(e.class)).map((e) => ({ organization: c.organization, to: c.to, class: e.class, reason: e.reason, at: e.at, thread_id: e.thread_id ?? c.thread_id }))),
    follow_ups: due, suppression: ledger.suppression, watch,
    contacts: C.map((c) => ({ id: c.id, batch: c.batch, organization: c.organization, to: c.to, kind: c.kind, subject: c.subject, sent_at: c.sent_at,
      status: contactStatus(c), last_event: (c.events ?? []).at(-1) ?? null, follow_ups: c.follow_ups.length })) };
}
