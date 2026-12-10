#!/usr/bin/env node
// Real-provider smoke test kit (Phase 6.1). Founder-owned addresses only; a prospect can never be a smoke recipient.
//
//   node scripts/operator-smoke.js prepare --to YOUR_OTHER_ADDRESS --confirm-founder-owned [--out-dir DIR]
//       writes an UNSIGNED one-message authorization + experiment spec. You sign it like any campaign.
//   node scripts/operator-smoke.js check --snapshot /var/db/genesis-operator/public/operator-snapshot.json --campaign SMOKE-...
//       grades the run from the worker's own published snapshot: PASS/FAIL per smoke requirement.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AUTH_SCHEMA, EXPERIMENT_SCHEMA, validateAuthorizationDoc, validateExperimentSpec } from "../mcp/operator.js";
import { GMAIL_SCOPES } from "../mcp/mail.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const flag = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const has = (n) => argv.includes(`--${n}`);
const SENDER = { name: process.env.GENESIS_SENDER_NAME || "Your Name", address: (process.env.GENESIS_SENDER_EMAIL || "you@example.com").toLowerCase() };
const E1 = path.join(ROOT, "company", "venture-lab", "phase6", "E1-discovery-001.proposal.json");

function prepare() {
  const to = String(flag("to", "")).trim().toLowerCase();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[a-z]{2,}$/i.test(to)) throw new Error("--to must be an email address you own and can reply from");
  if (!has("confirm-founder-owned")) throw new Error("add --confirm-founder-owned to state that you own and control this address");
  if (to === SENDER.address) throw new Error("the smoke recipient must differ from the sender: the worker ignores mail from itself, so a reply could not be detected");
  if (fs.existsSync(E1)) {
    const prospects = JSON.parse(fs.readFileSync(E1, "utf8")).audience.recipients.map((r) => r.address.toLowerCase());
    const domains = new Set(prospects.map((a) => a.split("@")[1]));
    if (prospects.includes(to) || domains.has(to.split("@")[1])) throw new Error(`${to} is (or shares a domain with) an E1 prospect; refusing`);
  }
  const now = new Date(), stamp = now.toISOString().slice(0, 16).replace(/[-:T]/g, "");
  const id = `SMOKE-${stamp}`, at = (h) => new Date(now.getTime() + h * 3_600_000).toISOString();
  const doc = {
    schema: AUTH_SCHEMA, authorization_id: `auth-${id}`, campaign_id: id, experiment_id: "SMOKE", issued_by: "founder", issued_at: now.toISOString(),
    expires_at: at(6), purpose: "Real-provider smoke test to a founder-owned address. Not a prospect. Not a campaign.",
    sender: { ...SENDER, provider: "gmail", read_mode: "metadata", allowed_scopes: [GMAIL_SCOPES.metadata, GMAIL_SCOPES.send] },
    audience: { description: "founder-owned test address only", recipients: [{ recipient_id: "founder-test", address: to, organization: "Founder test inbox", merge: { COMPANY: "Genesis" } }] },
    content: { mode: "exact_templates", templates: {
      initial: { subject: "Genesis smoke test", body: "This is a Genesis smoke test sent by the operator worker to an address the founder owns.\n\nPlease reply with any short message so the worker can detect the reply.\n\n" + SENDER.name },
      reply_draft: { subject: "Re: Genesis smoke test", body: "Smoke test draft. Never sent automatically." } } },
    limits: { max_unique_recipients: 1, max_messages_per_recipient: 1, max_total_messages: 1, max_sends_per_day: 1, min_seconds_between_sends: 0 },
    follow_ups: { permitted: false, schedule: [], final_wait_business_days: 1 },
    window: { not_before: now.toISOString(), not_after: at(6), send_hours: null },
    allowed_tools: ["send_initial", "check_replies", "draft_reply", "evaluate"], spending_limit_usd: 0,
    stop_conditions: { campaign: { stop_on_complaint: true }, recipient: { stop_on_any_reply: true, stop_on_any_inbound: true } },
    escalate_on: ["reply_needs_human", "uncertain_send", "dead_letter", "authorization_boundary", "scope_too_broad", "sender_mismatch"],
  };
  const spec = { schema: EXPERIMENT_SCHEMA, experiment_id: "SMOKE", campaign_id: id, responsible_agent: "ops", objective: "Prove send, provider confirmation, reply detection, restart, revocation and expiry against the real mailbox",
    time_horizon: { ends_at: at(6) }, budget: { max_external_actions: 1, max_worker_tasks: 60, max_spend_usd: 0 }, evidence_requirement: "Gmail message ids only",
    success_condition: { min_interested: 0 }, rejection_condition: { description: "any check fails" }, next_action: "founder signs the E1 campaign" };
  const probs = [...validateAuthorizationDoc(doc), ...validateExperimentSpec(spec)];
  if (probs.length) throw new Error(probs.join("; "));
  const dir = path.resolve(flag("out-dir", path.join(ROOT, "company", "venture-lab", "phase6", "smoke")));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${id}.proposal.json`), JSON.stringify(doc, null, 2));
  fs.writeFileSync(path.join(dir, `${id}.experiment.json`), JSON.stringify(spec, null, 2));
  console.log(JSON.stringify({ campaign_id: id, to, expires_at: doc.expires_at, proposal: path.join(dir, `${id}.proposal.json`), experiment: path.join(dir, `${id}.experiment.json`) }, null, 2));
}

function check() {
  const s = JSON.parse(fs.readFileSync(flag("snapshot"), "utf8"));
  const id = flag("campaign");
  const w = s.workflows.find((x) => x.campaign_id === id);
  const results = [];
  const ok = (name, cond, detail) => results.push({ name, pass: !!cond, detail });
  if (!w) { console.log(`FAIL  no workflow for ${id} in the snapshot`); process.exit(1); }
  const sendEv = w.transitions.find((t) => t.trigger_type === "first_action_dispatched")?.evidence ?? [];
  const gid = sendEv.find((e) => e.type === "provider_message")?.ref;
  ok("1 one authorized outgoing message, live", (w.sends_succeeded_by_mode.live ?? 0) === 1 && !w.sends_succeeded_by_mode.test, JSON.stringify(w.sends_succeeded_by_mode));
  ok("2 provider confirmation (a Gmail message id, not a mock id)", gid && !gid.startsWith("mock-"), `gmail id ${gid ?? "none"}; confirm it in Sent`);
  const live = w.inbound.filter((m) => m.mode === "live");
  ok("3 reply detected from the live mailbox", live.length >= 1, live.map((m) => `${m.class} via ${m.matched_by}`).join(", ") || "none");
  ok("4 waiting and resuming across a worker restart", (s.workers ?? []).length >= 2 && live.length >= 1, `${(s.workers ?? []).length} worker identities seen`);
  ok("5 duplicate prevention (still exactly one send after restart)", (w.sends_succeeded_by_mode.live ?? 0) === 1 && w.contacts[0]?.messages_sent === 1, `contact messages_sent=${w.contacts[0]?.messages_sent}`);
  ok("6 revocation pauses the campaign", w.state === "AUTHORIZATION_REQUIRED" && /revoked/.test(w.authorization.reason ?? ""), `${w.state}: ${w.authorization.reason ?? "authorization still valid"}`);
  ok("7 mailbox permission is send + metadata only", JSON.stringify((s.worker_status?.scopes ?? []).slice().sort()) === JSON.stringify([GMAIL_SCOPES.metadata, GMAIL_SCOPES.send].sort()), (s.worker_status?.scopes ?? []).join(" "));
  for (const r of results) console.log(`${r.pass ? "PASS" : "FAIL"}  ${r.name}  (${r.detail})`);
  console.log("Expiry is checked separately: sudo /usr/local/genesis/bin/genesis-op probe", id, "--at <a time after expires_at> must print code EXPIRED.");
  process.exit(results.every((r) => r.pass) ? 0 : 1);
}

try { if (argv[0] === "prepare") prepare(); else if (argv[0] === "check") check(); else { console.error("usage: operator-smoke <prepare|check>"); process.exit(2); } }
catch (e) { console.error(`operator-smoke: ${e.message}`); process.exit(1); }
