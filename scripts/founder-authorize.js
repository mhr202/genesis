#!/usr/bin/env node
// Founder authorization tool (Phase 6). The ONLY way standing authority comes into existence.
//
//   npm run authorize -- keygen --out-dir DIR        create the founder keypair (private key passphrase-encrypted)
//   npm run authorize -- sign PROPOSAL.json --key DIR/founder.key.json --out SIGNED.json
//   (production: run the root-owned copy, /usr/local/genesis/bin/genesis-authorize, never the dev tree)
//
// Why an agent cannot use this to grant itself authority: the private key is encrypted (AES-256, PKCS#8) with a
// passphrase only the founder knows and types at signing time. An agent at the same OS uid can read the encrypted
// key file but cannot decrypt it, so it cannot produce a signature the worker will accept. The worker pins the
// public key (config/founder-authority.pub.pem; root-owned in the /usr/local/genesis deployment).
//
// The passphrase is read from the terminal with echo off. GENESIS_FOUNDER_PASSPHRASE is honoured for automated tests
// with throwaway keys only, and the tool says so loudly; never put a real passphrase in an environment variable.
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { generateSealedFounderKey, signAuthorization, validateAuthorizationDoc, render, mergeFor, docHash } from "../mcp/operator.js";

const argv = process.argv.slice(2);
const flag = (n, d = null) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : d; };
const pos = argv.filter((a, i) => i > 0 && !a.startsWith("--") && !argv[i - 1]?.startsWith("--"));

function hidden(prompt) {
  if (process.env.GENESIS_FOUNDER_PASSPHRASE) {
    process.stderr.write("WARNING: passphrase taken from GENESIS_FOUNDER_PASSPHRASE — acceptable only for throwaway test keys.\n");
    return Promise.resolve(process.env.GENESIS_FOUNDER_PASSPHRASE);
  }
  if (!process.stdin.isTTY) throw new Error("a terminal is required to enter the passphrase");
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(prompt)) process.stderr.write(prompt); };
    rl.question(prompt, (a) => { rl.close(); process.stderr.write("\n"); resolve(a); });
  });
}
function ask(q) {
  if (process.env.GENESIS_FOUNDER_CONFIRM) return Promise.resolve(process.env.GENESIS_FOUNDER_CONFIRM);
  if (!process.stdin.isTTY) throw new Error("a terminal is required to confirm");
  return new Promise((resolve) => { const rl = readline.createInterface({ input: process.stdin, output: process.stderr }); rl.question(q, (a) => { rl.close(); resolve(a.trim()); }); });
}

async function keygen() {
  const dir = path.resolve(flag("out-dir") ?? ".");
  const keyFile = path.join(dir, "founder.key.json"), pubFile = path.join(dir, "founder.pub.pem");
  if (fs.existsSync(keyFile)) throw new Error(`${keyFile} exists; refusing to overwrite a founder key`);
  const p1 = await hidden("New founder passphrase (16+ characters; several random words is best): ");
  const p2 = await hidden("Repeat passphrase: ");
  if (p1 !== p2) throw new Error("passphrases differ");
  process.stderr.write("Sealing the key (scrypt, takes a second)...\n");
  const k = generateSealedFounderKey(p1);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(keyFile, JSON.stringify(k.sealed, null, 2), { mode: 0o600 });
  fs.writeFileSync(pubFile, k.publicKeyPem, { mode: 0o644 });
  console.log(`founder key ${k.key_id}\n  private (encrypted): ${keyFile}\n  public: ${pubFile}\nPin the public key where the worker reads it (config/founder-authority.pub.pem, or GENESIS_FOUNDER_PUBKEY).`);
}

async function sign() {
  const src = pos[0], keyFile = flag("key"), out = flag("out");
  if (!src || !keyFile || !out) throw new Error("usage: sign PROPOSAL.json --key founder.key.json --out SIGNED.json");
  const p = JSON.parse(fs.readFileSync(src, "utf8"));
  const doc = p.authorization ?? p;
  const problems = validateAuthorizationDoc(doc);
  if (problems.length) throw new Error(`proposal is invalid and cannot be signed: ${problems.join("; ")}`);
  // Show the founder what they are approving, in full, before asking for anything.
  const e = process.stderr;
  e.write(`\nYOU ARE GRANTING STANDING AUTHORITY\n  campaign:   ${doc.campaign_id} (${doc.authorization_id})\n  sender:     ${doc.sender.name} <${doc.sender.address}>\n`);
  e.write(`  window:     ${doc.window.not_before} -> ${doc.window.not_after} (expires ${doc.expires_at})\n  limits:     ${JSON.stringify(doc.limits)}\n  actions:    ${doc.allowed_tools.join(", ")}\n  spending:   $${doc.spending_limit_usd}\n`);
  e.write(`  follow-ups: ${doc.follow_ups?.permitted ? doc.follow_ups.schedule.map((s) => `${s.template}@+${s.after_business_days}bd`).join(", ") : "none"}\n  recipients (${doc.audience.recipients.length}):\n`);
  for (const r of doc.audience.recipients) e.write(`    - ${r.organization ?? ""} <${r.address}>\n`);
  // Every message that could be sent, exactly as each recipient would receive it (messages differ per recipient).
  const steps = ["initial", ...(doc.follow_ups?.permitted ? doc.follow_ups.schedule.map((s) => s.template) : [])];
  for (const r of doc.audience.recipients) for (const name of steps) {
    const m = render(doc.content.templates[name], mergeFor(doc, r, name === "initial" ? "send_initial" : "send_follow_up", new Date()));
    e.write(`\n  ${name === "initial" ? "initial email" : "follow-up (only if no response of any kind)"} to ${r.organization ?? ""} <${r.address}>:\n  Subject: ${m.subject}\n${m.body.split("\n").map((l) => "    " + l).join("\n")}\n`);
  }
  e.write(`\n  document sha256: ${docHash(doc)}\n`);
  const typed = await ask(`\nType the campaign id (${doc.campaign_id}) to approve, anything else to abort: `);
  if (typed !== doc.campaign_id) { e.write("aborted; nothing signed\n"); process.exitCode = 1; return; }
  const pass = await hidden("Founder passphrase: ");
  const raw = fs.readFileSync(keyFile, "utf8");
  const key = raw.trimStart().startsWith("{") ? JSON.parse(raw) : raw;
  const signed = signAuthorization(doc, key, pass);
  fs.writeFileSync(out, JSON.stringify(signed, null, 2));
  console.log(`signed ${doc.authorization_id} with key ${signed.signature.key_id} -> ${out}\nNext: npm run operator -- import ${out}`);
}

try {
  if (argv[0] === "keygen") await keygen();
  else if (argv[0] === "sign") await sign();
  else { console.error("usage: founder-authorize <keygen|sign>"); process.exitCode = 2; }
} catch (err) { console.error(`founder-authorize: ${err.message}`); process.exitCode = 1; }
