// The smoke kit must never target a prospect, and its checker must not pass a mock-only run.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { GMAIL_SCOPES } from "../mcp/mail.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const smoke = (...a) => spawnSync(process.execPath, ["--no-warnings", path.join(ROOT, "scripts", "operator-smoke.js"), ...a], { encoding: "utf8" });
const E1_FILE = path.join(ROOT, "company", "venture-lab", "phase6", "E1-discovery-001.proposal.json");
const E1 = fs.existsSync(E1_FILE);
// Read from the founder's own (untracked) package, so no prospect's address is written into the repository.
const prospects = () => JSON.parse(fs.readFileSync(E1_FILE, "utf8")).audience.recipients.map((r) => r.address.toLowerCase());

test("prepare refuses prospects, prospect domains, the sender itself, and unconfirmed ownership", { skip: !E1 && "E1 package not present" }, () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-smoke-"));
  const [first, second] = prospects();
  assert.match(smoke("prepare", "--to", first, "--confirm-founder-owned", "--out-dir", out).stderr, /E1 prospect/);
  assert.match(smoke("prepare", "--to", `someone@${second.split("@")[1]}`, "--confirm-founder-owned", "--out-dir", out).stderr, /E1 prospect/);
  const sender = (process.env.GENESIS_SENDER_EMAIL || "you@example.com").toLowerCase();
  assert.match(smoke("prepare", "--to", sender, "--confirm-founder-owned", "--out-dir", out).stderr, /must differ from the sender/);
  assert.match(smoke("prepare", "--to", "me@founder-owned.test", "--out-dir", out).stderr, /confirm-founder-owned/);
  const ok = smoke("prepare", "--to", "me@founder-owned.test", "--confirm-founder-owned", "--out-dir", out);
  assert.equal(ok.status, 0, ok.stderr);
  const r = JSON.parse(ok.stdout);
  const doc = JSON.parse(fs.readFileSync(r.proposal, "utf8"));
  assert.equal(doc.audience.recipients.length, 1); assert.equal(doc.limits.max_total_messages, 1); assert.equal(doc.follow_ups.permitted, false);
  assert.deepEqual(doc.sender.allowed_scopes.sort(), [GMAIL_SCOPES.metadata, GMAIL_SCOPES.send].sort());
});

test("check passes only a genuinely live run, and fails a mock rehearsal", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "genesis-smokecheck-"));
  const snap = (mode, gid, extra = {}) => ({ worker_status: { scopes: [GMAIL_SCOPES.send, GMAIL_SCOPES.metadata] }, workers: [{ worker: "a" }, { worker: "b" }],
    workflows: [{ campaign_id: "SMOKE-1", state: "AUTHORIZATION_REQUIRED", authorization: { valid: false, reason: "authorization auth-SMOKE-1 was revoked" },
      sends_succeeded_by_mode: { [mode]: 1 }, contacts: [{ messages_sent: 1 }], inbound: [{ mode, class: "reply_unread", matched_by: "provider_thread" }],
      transitions: [{ trigger_type: "first_action_dispatched", evidence: [{ type: "provider_message", ref: gid }] }], ...extra }] });
  const f = path.join(dir, "s.json");
  fs.writeFileSync(f, JSON.stringify(snap("live", "18c9a2f0b1d2e3f4")));
  const good = smoke("check", "--snapshot", f, "--campaign", "SMOKE-1");
  assert.equal(good.status, 0, good.stdout); assert.equal((good.stdout.match(/^PASS/gm) ?? []).length, 7);
  fs.writeFileSync(f, JSON.stringify(snap("test", "mock-abc")));
  const bad = smoke("check", "--snapshot", f, "--campaign", "SMOKE-1");
  assert.equal(bad.status, 1); assert.match(bad.stdout, /FAIL  1 one authorized outgoing message, live/); assert.match(bad.stdout, /FAIL  2 provider confirmation/);
});
