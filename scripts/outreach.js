#!/usr/bin/env node
// scripts/outreach.js — the outreach ledger from the command line. Nothing here sends mail.
//
//   npm run outreach -- status [--json]            Genesis against the bar, from the ledger
//   npm run outreach -- review <emails.json> [--prospects <p.json>] [--json]
//                                                  every check an email must pass before it is sent; exit 1 on any fail
//   npm run outreach -- record-sends <sent.json>   add provider-confirmed sends to the ledger
//   npm run outreach -- record-follow-ups <f.json> add provider-confirmed follow-ups
//   npm run outreach -- ingest <gmail.json> [--by <who>]
//                                                  apply Gmail search output (replies, bounces, acknowledgements)
//   npm run outreach -- auth                       re-check SPF, DKIM and DMARC for the sender's domain
//   npm run outreach -- due                        follow-ups that are eligible, and which are due now
//   npm run outreach -- queries                    the Gmail searches the reply watcher runs (contacts' domains and our subjects)
//   npm run outreach -- draft-follow-ups [--out f] one in-thread follow-up per eligible contact (default company/outreach/follow-ups.json)
//   npm run outreach -- review-follow-ups <f.json> every check a follow-up must pass; exit 1 on any fail
//
// The ledger lives in $GENESIS_COMPANY_DIR/outreach (default company/outreach).

import "../mcp/env.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as O from "../mcp/outreach.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(process.env.GENESIS_COMPANY_DIR || path.join(ROOT, "company"), "outreach");
const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => { const i = rest.indexOf(`--${name}`); return i < 0 ? null : rest[i + 1] ?? true; };
const positional = rest.filter((a, i) => !a.startsWith("--") && !(i > 0 && rest[i - 1].startsWith("--") && rest[i - 1] !== "--json"));
const readJson = (f) => JSON.parse(fs.readFileSync(f, "utf8"));
const die = (m) => { console.error(m); process.exit(2); };

function ledgerOrDie() {
  const l = O.readLedger(DIR);
  if (!l) die(`No ledger at ${path.join(DIR, "ledger.json")}.`);
  return l;
}

async function main() {
  const policy = O.readPolicy(DIR);
  switch (cmd) {
    case "status": {
      const s = O.scoreboard(O.readLedger(DIR), policy);
      if (flag("json")) return console.log(JSON.stringify(s, null, 2));
      if (!s.available) return console.log(s.note);
      console.log(`Outreach from ${s.sender}: ${s.totals.emailed} emailed, ${s.totals.delivered} delivered, ${s.totals.human_replies} human replies\n`);
      for (const r of s.rows) console.log(`${r.status.toUpperCase().padEnd(13)} ${r.measure.padEnd(24)} ${r.value}\n${"".padEnd(38)}bar: ${r.bar}`);
      if (s.needs_founder.length) { console.log("\nNEEDS YOU:"); for (const n of s.needs_founder) console.log(`  ${n.organization} <${n.to}> ${n.class}: ${n.reason}`); }
      return;
    }
    case "review": {
      const file = positional[0] ?? die("review needs an emails.json");
      const emails = readJson(file);
      const prospects = flag("prospects") ? readJson(flag("prospects")) : [];
      const byOrg = new Map(prospects.map((p) => [p.organization, p]));
      const batch = emails.map((e) => { const p = byOrg.get(e.organization) ?? {};
        return { ...e, website: e.website ?? p.website, person_name: e.person_name ?? p.contact?.person_name, contact_kind: e.contact_kind ?? p.contact?.kind, facts: e.facts ?? p.facts, verified_on: e.verified_on ?? p.verified_on }; });
      const domains = [...new Set(batch.map((e) => O.domainOf(e.to)))];
      // A few at a time: fifty parallel queries is what made a home router answer "not found" for live domains.
      const mx = {};
      for (let i = 0; i < domains.length; i += 4) Object.assign(mx, Object.fromEntries(await Promise.all(domains.slice(i, i + 4).map(async (d) => [d, await O.checkMx(d)]))));
      const ledger = O.readLedger(DIR) ?? O.emptyLedger(policy.sender.address);
      const results = batch.map((e) => ({ organization: e.organization, to: e.to, subject: e.subject, ...O.reviewOutgoing(e, { ledger, policy, mx, batch }) }));
      if (flag("json")) console.log(JSON.stringify(results, null, 2));
      else {
        for (const r of results) {
          console.log(`${r.pass ? "PASS" : "FAIL"} ${r.organization} <${r.to}> · ${r.words} words · grade ${r.grade}`);
          for (const c of r.checks) console.log(`     ${c.level === "fail" ? "x" : "!"} ${c.id}: ${c.detail}`);
        }
        const failed = results.filter((r) => !r.pass);
        console.log(`\n${results.length - failed.length} of ${results.length} pass; ${failed.length} blocked.`);
        const common = Object.entries(results.flatMap((r) => r.checks.filter((c) => c.level === "fail").map((c) => c.id)).reduce((m, k) => ((m[k] = (m[k] ?? 0) + 1), m), {}));
        if (common.length) console.log(`Blocking checks: ${common.map(([k, n]) => `${k} (${n})`).join(", ")}`);
      }
      process.exitCode = results.every((r) => r.pass) ? 0 : 1;
      return;
    }
    case "record-sends": {
      const l = O.readLedger(DIR) ?? O.emptyLedger(policy.sender.address);
      const added = readJson(positional[0] ?? die("record-sends needs a file")).map((s) => O.recordSend(l, s)).filter((r) => r.added).length;
      O.writeLedger(DIR, l);
      return console.log(`${added} send(s) recorded; ledger has ${l.contacts.length} contacts.`);
    }
    case "record-follow-ups": {
      const l = ledgerOrDie();
      const added = readJson(positional[0] ?? die("record-follow-ups needs a file")).map((f) => O.recordFollowUp(l, f)).filter((r) => r.added).length;
      O.writeLedger(DIR, l);
      return console.log(`${added} follow-up(s) recorded.`);
    }
    case "ingest": {
      const l = ledgerOrDie();
      const changes = O.applyInbound(l, readJson(positional[0] ?? die("ingest needs a Gmail search output file")));
      l.watch = { last_scan_at: new Date().toISOString(), last_scan_by: typeof flag("by") === "string" ? flag("by") : "manual", last_changes: changes.length };
      O.writeLedger(DIR, l);
      console.log(JSON.stringify({ new_events: changes.length, needs_founder: changes.filter((c) => c.needs_founder), other: changes.filter((c) => !c.needs_founder) }, null, 2));
      return;
    }
    case "auth": {
      const l = ledgerOrDie();
      l.sender_auth = await O.checkSenderAuth(O.domainOf(l.sender));
      O.writeLedger(DIR, l);
      return console.log(JSON.stringify(l.sender_auth, null, 2));
    }
    case "queries": {
      return console.log(JSON.stringify(O.inboxQueries(ledgerOrDie()), null, 2));
    }
    case "draft-follow-ups": {
      // Greet the way the first email did: read the first line of every first-email file we have.
      const greetings = {};
      for (const f of [path.join(ROOT, "company/venture-lab/phase6/E1-batch2-emails.json"), path.join(DIR, "batch3-emails.json")])
        if (fs.existsSync(f)) for (const e of readJson(f)) { const g = String(e.body ?? "").split("\n")[0].trim(); if (/^(hi|hello|hey|dear)\b.*,$/i.test(g)) greetings[O.normAddr(e.to)] = g; }
      const drafts = O.draftFollowUps(ledgerOrDie(), policy, new Date(), { greetings });
      const out = typeof flag("out") === "string" ? flag("out") : path.join(DIR, "follow-ups.json");
      fs.writeFileSync(out, JSON.stringify(drafts, null, 2) + "\n");
      return console.log(`${drafts.length} follow-up draft(s) written to ${out}; ${drafts.filter((d) => d.due).length} due now. Nothing was sent.`);
    }
    case "review-follow-ups": {
      const msgs = readJson(positional[0] ?? die("review-follow-ups needs a drafts file"));
      const ledger = ledgerOrDie();
      const results = msgs.map((m) => ({ organization: m.organization, to: m.to, ...O.reviewFollowUp(m, { ledger, policy, batch: msgs }) }));
      if (flag("json")) console.log(JSON.stringify(results, null, 2));
      else {
        for (const r of results) { console.log(`${r.pass ? "PASS" : "FAIL"} ${r.organization} <${r.to}> · ${r.words} words`); for (const c of r.checks) console.log(`     ${c.level === "fail" ? "x" : "!"} ${c.id}: ${c.detail}`); }
        const common = Object.entries(results.flatMap((r) => r.checks.filter((c) => c.level === "fail").map((c) => c.id)).reduce((m, k) => ((m[k] = (m[k] ?? 0) + 1), m), {}));
        console.log(`\n${results.filter((r) => r.pass).length} of ${results.length} pass.${common.length ? ` Blocking checks: ${common.map(([k, n]) => `${k} (${n})`).join(", ")}` : ""}`);
      }
      process.exitCode = results.every((r) => r.pass) ? 0 : 1;
      return;
    }
    case "due": {
      const d = O.followUpsDue(ledgerOrDie(), policy);
      for (const x of d) console.log(`${x.due ? "DUE " : "wait"} ${x.due_at.slice(0, 10)} ${x.organization} <${x.to}> (${x.status})`);
      return console.log(`\n${d.filter((x) => x.due).length} due now, ${d.length} eligible.`);
    }
    default:
      console.log(fs.readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).slice(0, 18).map((l) => l.slice(3)).join("\n"));
      process.exitCode = cmd ? 2 : 0;
  }
}
main().catch((e) => { console.error(e.message); process.exit(2); });
