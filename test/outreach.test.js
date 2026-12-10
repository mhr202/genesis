// Outreach ledger, outgoing review, inbound matching and scoreboard (mcp/outreach.js). No network, no mailbox:
// inbound fixtures are the real Gmail search shapes seen on 14 Nov 2026, with the addresses changed.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as O from "../mcp/outreach.js";

const SENDER = "founder@sender.test";
const POLICY = { ...O.DEFAULT_POLICY, sender: { name: "Pat Founder", address: SENDER }, postal_address: "1 Test Street, Testville, TS1 1AA" };
const SIG = "\n\nThanks,\nPat Founder\nfounder@sender.test\n1 Test Street, Testville, TS1 1AA";
const GOOD = {
  organization: "Alpha Commerce", to: "jane@alpha.test", website: "https://www.alpha.test", person_name: "Jane Smith",
  subject: "Your Hydrogen post", verified_on: "2026-11-14",
  facts: [{ fact: "Jane wrote Building Hydrogen Storefronts for Northwind (March 2026)", source_url: "https://www.alpha.test/blog/hydrogen" }],
  body: "Hi Jane,\n\nI came across your post on building Hydrogen storefronts for Northwind, and the part about custom product pages.\n\n"
    + "I'm Pat. I'm researching whether Shopify agencies would want a specialist partner for accessibility audits and fixes. Nothing to sell yet, just learning.\n\n"
    + "When a client asks about ADA, what usually happens next on your side?\n\nA one line reply would help a lot. And if you'd rather not, no worries." + SIG,
};
const MX = { "alpha.test": { ok: true }, "beta.test": { ok: true }, "gone.test": { ok: false, error: "no MX record" } };
const now = new Date("2026-11-14T12:00:00Z");
const review = (msg, extra = {}) => O.reviewOutgoing(msg, { policy: POLICY, mx: MX, now, ...extra });
const fails = (r) => r.checks.filter((c) => c.level === "fail").map((c) => c.id).sort();

function ledgerWith(...sends) {
  const l = O.emptyLedger(SENDER);
  for (const s of sends) O.recordSend(l, { batch: 1, sent_at: "2026-11-13T02:08:00Z", ...s });
  return l;
}

test("a well-formed email to a named person passes every blocking check", () => {
  const r = review(GOOD);
  assert.equal(r.pass, true, JSON.stringify(r.checks));
  assert.ok(r.words >= 50 && r.words <= 125);
});

test("role inboxes are blocked when the policy requires named recipients, and only warned otherwise", () => {
  const msg = { ...GOOD, to: "hello@alpha.test", person_name: null, body: GOOD.body.replace("Hi Jane", "Hi Alpha team") };
  assert.deepEqual(fails(review(msg)), ["named_recipient"]);
  const relaxed = O.reviewOutgoing(msg, { policy: { ...POLICY, require_named_recipient: false }, mx: MX, now });
  assert.equal(relaxed.pass, true);
  assert.ok(relaxed.checks.some((c) => c.id === "named_recipient" && c.level === "warn"));
});

test("the role inbox fallback needs a research reason, a confirmed mail server, and stays under the batch cap", () => {
  const policy = { ...POLICY, role_inbox: { allowed: true, max_share: 0.34 } };
  const role = { ...GOOD, to: "hello@alpha.test", contact_kind: "role inbox" };
  const named = (i) => ({ ...GOOD, to: `p${i}@beta.test` });
  const batchOf = (roles, nameds) => [...Array.from({ length: roles }, (_, i) => ({ ...role, to: `hello@alpha${i || ""}.test`, website: `https://alpha${i || ""}.test` })), ...Array.from({ length: nameds }, (_, i) => named(i))];
  const MX2 = { ...MX, "alpha1.test": { ok: true } };
  const r = (msg, batch, mx = MX2) => O.reviewOutgoing(msg, { policy, mx, now, batch });
  // 1 role in 3: allowed (cap floor(0.34 * 3) = 1)
  const ok = batchOf(1, 2);
  assert.equal(r(ok[0], ok).pass, true, JSON.stringify(r(ok[0], ok).checks));
  // research did not say the site lacks a named address
  assert.deepEqual(fails(r({ ...ok[0], contact_kind: "named person" }, ok)), ["role_fallback_reason"]);
  // mail server unconfirmed or missing
  assert.deepEqual(fails(r(ok[0], ok, { ...MX2, "alpha.test": { ok: null } })), ["role_mx_confirmed"]);
  // 2 roles in 3: over the cap
  const over = batchOf(2, 1);
  assert.ok(fails(r(over[0], over)).includes("role_cap"));
  // named emails are never touched by the cap
  assert.equal(r(over[2], over).pass, true);
});

test("no postal address in the policy blocks everything, and a missing footer blocks the email", () => {
  assert.deepEqual(fails(O.reviewOutgoing(GOOD, { policy: { ...POLICY, postal_address: null }, mx: MX, now })), ["postal_address"]);
  assert.deepEqual(fails(review({ ...GOOD, body: GOOD.body.replace("\n1 Test Street, Testville, TS1 1AA", "") })), ["postal_address"]);
});

test("someone already emailed, another address at the same company, and suppressed addresses are all blocked", () => {
  const l = ledgerWith({ organization: "Alpha Commerce", to: "info@alpha.test", subject: "x", message_id: "m1", thread_id: "t1" });
  assert.ok(fails(review(GOOD, { ledger: l })).includes("company_not_contacted_before"));
  const l2 = ledgerWith({ organization: "Alpha Commerce", to: "jane@alpha.test", subject: "x", message_id: "m1", thread_id: "t1" });
  assert.ok(fails(review(GOOD, { ledger: l2 })).includes("not_contacted_before"));
  const l3 = O.emptyLedger(SENDER); l3.suppression.push({ address: "jane@alpha.test", reason: "hard bounce" });
  assert.ok(fails(review(GOOD, { ledger: l3 })).includes("not_suppressed"));
});

test("a domain with no mail server is blocked; a lookup that could not run is only a warning", () => {
  const gone = { ...GOOD, to: "jane@gone.test", website: "https://gone.test" };
  assert.ok(fails(review(gone)).includes("mx_record"));
  const unknown = O.reviewOutgoing(GOOD, { policy: POLICY, mx: { "alpha.test": { ok: null, error: "ETIMEOUT" } }, now });
  assert.equal(unknown.pass, true);
  assert.ok(unknown.checks.some((c) => c.id === "mx_record" && c.level === "warn"));
});

test("house style, honesty, tracking and opt-out are enforced", () => {
  assert.ok(fails(review({ ...GOOD, subject: "Hydrogen - a question" })).includes("no_dashes_subject"));
  assert.ok(fails(review({ ...GOOD, body: GOOD.body.replace("custom product pages", "custom-built product pages") })).includes("no_dashes_body"));
  assert.ok(fails(review({ ...GOOD, body: GOOD.body.replace("Nothing to sell yet", "We provide accessibility audits") })).includes("honest_claims"));
  assert.ok(fails(review({ ...GOOD, body: GOOD.body.replace("Nothing to sell yet", "See https://sender.test") })).includes("no_tracking"));
  assert.ok(fails(review({ ...GOOD, body: GOOD.body.replace(" And if you'd rather not, no worries.", "") })).includes("opt_out"));
  assert.ok(fails(review({ ...GOOD, subject: "Re: your Hydrogen post" })).includes("honest_subject"));
});

test("personal openings must rest on a sourced fact", () => {
  assert.ok(fails(review({ ...GOOD, facts: [] })).includes("grounded_fact"));
  assert.ok(fails(review({ ...GOOD, facts: [{ fact: "Wrote about Northwind" }] })).includes("fact_sources"));
  const unused = review({ ...GOOD, facts: [{ fact: "Won the Zephyrus Award", source_url: "https://alpha.test/news" }] });
  assert.ok(unused.checks.some((c) => c.id === "fact_used" && c.level === "warn"));
});

test("a mismatch between the address domain and the website is flagged (the Roswell bounce)", () => {
  const r = review({ ...GOOD, website: "https://roswell.example" });
  assert.ok(r.checks.some((c) => c.id === "domain_matches_site" && c.level === "warn"));
  assert.equal(O.registrable("www.shop.example.co.uk"), "example.co.uk");
});

test("inbound: bounces, acknowledgements and human replies are matched, classified and recorded once", () => {
  const l = ledgerWith(
    { organization: "Alpha", to: "hello@alpha.test", subject: "a", message_id: "s1", thread_id: "t1" },
    { organization: "Beta", to: "partners@beta.test", subject: "b", message_id: "s2", thread_id: "t2" },
    { organization: "Gamma", to: "info@gamma.test", subject: "c", message_id: "s3", thread_id: "t3" },
    { organization: "Delta", to: "dee@delta.test", subject: "d", message_id: "s4", thread_id: "t4" });
  const gmail = { threads: [
    { id: "t1", messages: [{ id: "s1", threadId: "t1", sender: SENDER, subject: "a" },
      { id: "b1", threadId: "t1", sender: "mailer-daemon@googlemail.com", subject: "Delivery Status Notification (Failure)", snippet: "Address not found Your message wasn&#39;t delivered to hello@alpha.test", date: "2026-11-14T02:36:41Z" }] },
    { id: "x9", messages: [{ id: "b2", threadId: "x9", sender: "mailer-daemon@googlemail.com", subject: "Delivery Status Notification (Failure)", snippet: "Your message wasn&#39;t delivered to partners@beta.test because the address couldn&#39;t be found", date: "2026-11-14T02:39:07Z" }] },
    { id: "x8", messages: [{ id: "a1", threadId: "x8", sender: "info@gamma.test", subject: "[#13678918] New Gamma Support Ticket", snippet: "We&#39;ve received your message. This email confirms that we have successfully received your message", date: "2026-11-14T02:37:16Z" }] },
    { id: "t4", messages: [{ id: "h1", threadId: "t4", sender: "dee@delta.test", subject: "Re: d", snippet: "Thanks for reaching out! Happy to chat, we get ADA questions every month.", date: "2026-11-14T05:00:00Z" }] },
    { id: "zz", messages: [{ id: "u1", threadId: "zz", sender: "newsletter@unrelated.test", subject: "Weekly deals", snippet: "Big sale" }] }] };
  const ch = O.applyInbound(l, gmail, { now });
  assert.deepEqual(ch.map((c) => [c.organization, c.class, c.matched_by]), [
    ["Alpha", "bounce", "thread"], ["Beta", "bounce", "bounce names the address"], ["Gamma", "auto_reply", "same address"], ["Delta", "interested", "thread"]]);
  assert.deepEqual(ch.filter((c) => c.needs_founder).map((c) => c.organization), ["Delta"], "a polite opener must not hide a human reply");
  assert.deepEqual(l.suppression.map((s) => s.address).sort(), ["hello@alpha.test", "partners@beta.test"]);
  assert.ok(!JSON.stringify(l).includes("unrelated.test"), "unrelated mail is never stored");
  assert.equal(O.applyInbound(l, gmail, { now }).length, 0, "re-ingesting the same search output changes nothing");
  assert.deepEqual(Object.fromEntries(l.contacts.map((c) => [c.organization, O.contactStatus(c)])), { Alpha: "bounced", Beta: "bounced", Gamma: "auto_ack", Delta: "replied" });
});

test("follow-ups: one each, five business days on, never to bounced, replied or opted-out contacts", () => {
  const l = ledgerWith(
    { organization: "A", to: "a@a.test", subject: "a", message_id: "s1", thread_id: "t1", sent_at: "2026-11-13T02:08:00Z" },
    { organization: "B", to: "b@b.test", subject: "b", message_id: "s2", thread_id: "t2", sent_at: "2026-11-13T02:08:00Z" });
  l.contacts[1].events.push({ class: "bounce" });
  assert.deepEqual(O.followUpsDue(l, POLICY, new Date("2026-11-19T12:00:00Z")).map((d) => [d.to, d.due]), [["a@a.test", false]]);
  assert.deepEqual(O.followUpsDue(l, POLICY, new Date("2026-11-20T12:00:00Z")).map((d) => [d.to, d.due]), [["a@a.test", true]]);
  O.recordFollowUp(l, { to: "a@a.test", sent_at: "2026-11-20T14:00:00Z", message_id: "f1" });
  assert.equal(O.followUpsDue(l, POLICY, new Date("2026-11-21T12:00:00Z")).length, 0);
});

test("recordSend refuses duplicates and missing fields; the ledger writes atomically", () => {
  const l = ledgerWith({ organization: "A", to: "a@a.test", subject: "a", message_id: "s1", thread_id: "t1" });
  assert.equal(O.recordSend(l, { batch: 1, organization: "A", to: "a@a.test", subject: "a", sent_at: "x", message_id: "s1", thread_id: "t1" }).added, false);
  assert.throws(() => O.recordSend(l, { batch: 1, organization: "A", to: "A@a.test", subject: "a", sent_at: "x", message_id: "s9", thread_id: "t9" }), /already in the ledger/);
  assert.throws(() => O.recordSend(l, { batch: 1, organization: "A", to: "z@z.test" }), /required/);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "outreach-"));
  O.writeLedger(dir, l);
  assert.deepEqual(O.readLedger(dir), l);
  assert.deepEqual(fs.readdirSync(dir), ["ledger.json"]);
});

test("scoreboard figures come from the ledger rows", () => {
  const l = ledgerWith(
    { organization: "A", to: "info@a.test", subject: "a", message_id: "s1", thread_id: "t1" },
    { organization: "B", to: "bob@b.test", subject: "b", message_id: "s2", thread_id: "t2" });
  l.contacts[0].events.push({ class: "bounce", at: "2026-11-13T02:09:00Z" });
  l.sender_auth = { checked_at: "2026-11-14T09:00:00Z", spf: true, dkim: false, dmarc: false };
  const s = O.scoreboard(l, { ...POLICY, postal_address: null }, now);
  const row = (m) => s.rows.find((r) => r.measure === m);
  assert.equal(s.totals.emailed, 2);
  assert.equal(s.totals.delivered, 1);
  assert.equal(row("Hard bounces").status, "short");
  assert.equal(row("Sender authentication").status, "short");
  assert.equal(row("Legal footer").status, "short");
  assert.equal(row("Inbox watched").status, "not_built");
  assert.equal(row("Human replies").status, "too_early");
  assert.equal(O.scoreboard(null).available, false);
});

test("reading grade ranks plain writing below dense writing", () => {
  assert.ok(O.readingGrade("We fix stores. It is quick. Ask us.") < O.readingGrade("Comprehensive accessibility remediation necessitates systematic organisational prioritisation."));
});

test("follow-up drafts reply in the right thread and pass review only when due, in thread and footed", () => {
  const l = ledgerWith(
    { organization: "Alpha", to: "hello@alpha.test", subject: "Your post", message_id: "s1", thread_id: "t1", sent_at: "2026-11-13T02:08:00Z" },
    { organization: "Gamma", to: "hi@gamma.test", subject: "B2B stores", message_id: "s2", thread_id: "t2", sent_at: "2026-11-13T02:08:00Z", person_name: "Gina Gold" },
    { organization: "Beta", to: "x@beta.test", subject: "c", message_id: "s3", thread_id: "t3", sent_at: "2026-11-13T02:08:00Z" });
  l.contacts[1].events.push({ class: "auto_reply", message_id: "k1", thread_id: "tk", subject: "[#13678918] New Gamma Support Ticket" });
  l.contacts[2].events.push({ class: "bounce" });
  const friday = new Date("2026-11-20T12:00:00Z");
  const d = O.draftFollowUps(l, POLICY, friday, { greetings: { "hello@alpha.test": "Hi Alpha team," } });
  assert.deepEqual(d.map((x) => [x.organization, x.reply_to_message_id, x.subject]), [["Alpha", "s1", "Re: Your post"], ["Gamma", "k1", "Re: [#13678918] New Gamma Support Ticket"]]);
  assert.ok(d[1].body.startsWith("Hi Gina,"));
  const r = (m, now = friday) => O.reviewFollowUp(m, { ledger: l, policy: POLICY, now, batch: d });
  for (const m of d) assert.equal(r(m).pass, true, JSON.stringify(r(m).checks));
  assert.deepEqual(fails(r(d[0], new Date("2026-11-18T12:00:00Z"))), ["not_due_yet"]);
  assert.deepEqual(fails(r({ ...d[0], reply_to_message_id: "elsewhere" })), ["same_thread"]);
  assert.ok(fails(r({ ...d[0], to: "x@beta.test" })).includes("contact_status"), "never follow up a bounce");
  assert.deepEqual(fails(O.reviewFollowUp(d[0], { ledger: l, policy: { ...POLICY, postal_address: null }, now: friday })), ["postal_address"]);
  l.contacts[0].follow_ups.push({ sent_at: "2026-11-20T13:00:00Z", message_id: "f1" });
  assert.ok(fails(r(d[0])).includes("follow_up_limit"), "one follow-up each");
});

test("watcher queries also search our subjects, so a reply from another domain is still found", () => {
  const l = ledgerWith({ organization: "Alpha", to: "hello@alpha.test", subject: "Your \"big\" post", message_id: "s1", thread_id: "t1" });
  const q = O.inboxQueries(l, new Date("2026-11-14T12:00:00Z"));
  assert.ok(q.some((s) => s.includes('subject:"Your big post"')), q.join("\n"));
  const ch = O.applyInbound(l, [{ id: "r1", threadId: "t1", sender: "ceo@parentco.test", subject: "Re: Your big post", snippet: "Happy to talk next week", date: "2026-11-14T10:00:00Z" },
    { id: "r2", threadId: "other", sender: "x@else.test", subject: "Re: Your big post", snippet: "unrelated", date: "2026-11-14T10:00:00Z" }], { now: new Date("2026-11-14T12:00:00Z") });
  assert.deepEqual(ch.map((c) => [c.organization, c.matched_by]), [["Alpha", "thread"]]);
});
