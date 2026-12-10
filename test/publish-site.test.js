// The publication boundary without a board: deploy_site only stages a page under its SHA-256 digest, and
// publish_site (founder-gated in the chat) publishes exactly the bytes of the digest the founder approved, on this
// machine or, for a live venture with a Netlify token, on the internet. A fake Netlify stands in for the real one.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import { openStore } from "../mcp/store.js";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";

const page = (title) => `<!doctype html><html><head><title>${title}</title></head><body><h1>${title}</h1>${"<p>offer</p>".repeat(40)}</body></html>`;
const digestOf = (s) => crypto.createHash("sha256").update(s).digest("hex");
let n = 0; const key = (p) => `${p}-${process.pid}-${++n}-key`;

describe("publish_site publishes exactly the approved digest", () => {
  let t, company, srv, sprint, siteFile;
  before(async () => {
    t = tmpDb("genesis-publish-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-publish", NETLIFY_AUTH_TOKEN: "" } });
    sprint = (await srv.call("begin_sprint", { agent: "atlas", name: "Publish shop", run_mode: "simulated" })).data.sprint_id;
    siteFile = path.join(company, "ventures", sprint, "site", "index.html");
  });
  after(async () => { await srv.stop(); t.cleanup(); });

  test("deploy_site stages under the digest and publishes nothing", async () => {
    const html = page("Staged only");
    const r = await srv.call("deploy_site", { agent: "product", html, idempotency_key: key("stage") });
    assert.equal(r.ok, true, r.text);
    assert.equal(r.data.artifact_hash, digestOf(html));
    assert.match(r.data.next, /publish_site/);
    assert.ok(fs.existsSync(path.join(t.dir, "pending-site", `${digestOf(html)}.html`)));
    assert.equal(fs.existsSync(siteFile), false, "staging must not publish");
  });

  test("a matching digest publishes those exact bytes into the venture's site folder", async () => {
    const html = page("Approved page");
    const digest = (await srv.call("deploy_site", { agent: "product", html, idempotency_key: key("stage") })).data.artifact_hash;
    const r = await srv.call("publish_site", { agent: "atlas", digest, idempotency_key: key("pub") }, { as: "atlas" });
    assert.equal(r.ok, true, r.text);
    assert.equal(r.data.on_this_machine, `company/ventures/${sprint}/site/index.html`);
    assert.equal(r.data.on_the_internet, undefined);
    assert.equal(fs.readFileSync(siteFile, "utf8"), html);
  });

  test("bytes swapped after staging no longer match the digest, and nothing is published", async () => {
    const html = page("Before swap");
    const digest = (await srv.call("deploy_site", { agent: "product", html, idempotency_key: key("stage") })).data.artifact_hash;
    const before = fs.readFileSync(siteFile, "utf8");
    fs.writeFileSync(path.join(t.dir, "pending-site", `${digest}.html`), page("Swapped in later"));
    const r = await srv.call("publish_site", { agent: "atlas", digest, idempotency_key: key("pub") }, { as: "atlas" });
    assert.equal(r.ok, false); assert.match(r.text, /DIGEST_MISMATCH/);
    assert.equal(fs.readFileSync(siteFile, "utf8"), before, "the published page is unchanged");
  });

  test("a symlink planted under a digest name is not followed", async () => {
    const secret = path.join(t.dir, "secret.txt"); fs.writeFileSync(secret, "not a page");
    const digest = digestOf("not a page");
    fs.symlinkSync(secret, path.join(t.dir, "pending-site", `${digest}.html`));
    const r = await srv.call("publish_site", { agent: "atlas", digest, idempotency_key: key("pub") }, { as: "atlas" });
    assert.equal(r.ok, false); assert.match(r.text, /NOT_STAGED/);
  });

  test("an unknown digest is NOT_STAGED and a malformed one is rejected by the schema", async () => {
    const r = await srv.call("publish_site", { agent: "atlas", digest: "b".repeat(64), idempotency_key: key("pub") }, { as: "atlas" });
    assert.equal(r.ok, false); assert.match(r.text, /NOT_STAGED/);
    const bad = await srv.call("publish_site", { agent: "atlas", digest: "../../etc/passwd", idempotency_key: key("pub") }, { as: "atlas" });
    assert.equal(bad.ok, false);
  });

  test("public: true is refused for a venture that is not live, before anything is written", async () => {
    const html = page("Not live");
    const digest = (await srv.call("deploy_site", { agent: "product", html, idempotency_key: key("stage") })).data.artifact_hash;
    const before = fs.readFileSync(siteFile, "utf8");
    const r = await srv.call("publish_site", { agent: "atlas", digest, public: true, idempotency_key: key("pub") }, { as: "atlas" });
    assert.equal(r.ok, false); assert.match(r.text, /NOT_LIVE/);
    assert.equal(fs.readFileSync(siteFile, "utf8"), before);
  });
});

describe("publish_site on the internet (live venture, fake Netlify)", () => {
  let t, company, srv, fake, calls = [];
  const FAKE = 4980 + Math.floor(Math.random() * 15);
  before(async () => {
    t = tmpDb("genesis-publish-live-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    fake = http.createServer((req, res) => {
      const body = []; req.on("data", (c) => body.push(c)); req.on("end", () => {
        calls.push({ method: req.method, url: req.url, auth: req.headers.authorization });
        res.setHeader("Content-Type", "application/json");
        if (req.method === "POST" && req.url === "/api/v1/sites") return res.end(JSON.stringify({ id: "site-1", ssl_url: "https://pub-shop.netlify.app" }));
        if (req.method === "POST" && req.url === "/api/v1/sites/site-1/deploys") { const sha = JSON.parse(Buffer.concat(body).toString()).files["/index.html"]; return res.end(JSON.stringify({ id: "dep-1", required: [sha], ssl_url: "https://pub-shop.netlify.app" })); }
        if (req.method === "PUT" && req.url === "/api/v1/deploys/dep-1/files/index.html") return res.end("{}");
        res.statusCode = 404; res.end("{}");
      });
    });
    await new Promise((r) => fake.listen(FAKE, "127.0.0.1", r));
    srv = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-live", NETLIFY_AUTH_TOKEN: "nfp_fake_token", NETLIFY_API_BASE: `http://127.0.0.1:${FAKE}` } });
    await srv.call("begin_sprint", { agent: "atlas", name: "Live shop", run_mode: "live" });
  });
  after(async () => { fake?.close(); await srv.stop(); t.cleanup(); });

  test("a live venture's approved page goes to Netlify, and the token never comes back or reaches the log", async () => {
    const html = page("Live page");
    const digest = (await srv.call("deploy_site", { agent: "product", html, idempotency_key: key("stage") })).data.artifact_hash;
    const r = await srv.call("publish_site", { agent: "atlas", digest, public: true, idempotency_key: key("pub") }, { as: "atlas" });
    assert.equal(r.ok, true, r.text);
    assert.equal(r.data.on_the_internet, "https://pub-shop.netlify.app");
    assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), ["POST /api/v1/sites", "POST /api/v1/sites/site-1/deploys", "PUT /api/v1/deploys/dep-1/files/index.html"]);
    assert.ok(calls.every((c) => c.auth === "Bearer nfp_fake_token"));
    assert.ok(!r.text.includes("nfp_fake_token"));
    const rows = JSON.stringify(openStore(path.join(t.dir, "genesis.db")).events({ limit: 10_000 }));
    assert.ok(!rows.includes("nfp_fake_token"), "the token is never recorded");
  });
});

describe("publish_site is founder-gated and needs a decision (gate hook)", () => {
  let t;
  before(() => { t = tmpDb("genesis-publish-gate-"); });
  after(() => t.cleanup());
  const gate = (tool_name, extra = {}) => {
    const r = spawnSync("node", ["--no-warnings", path.resolve(".claude/hooks/gate.js")], { encoding: "utf8",
      input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: "S-gate", tool_name, tool_input: { digest: "a".repeat(64), idempotency_key: "gate-test-1" }, ...extra }),
      env: { ...process.env, GENESIS_STATE_DIR: t.dir, GENESIS_COMPANY_DIR: path.join(t.dir, "company"), GENESIS_SESSION_ID: "" } });
    return JSON.parse(r.stdout || "{}").hookSpecificOutput ?? {};
  };

  test("with no venture it asks the founder; with a venture but no decision it is blocked", () => {
    assert.equal(gate("mcp__genesis-actions__publish_site").permissionDecision, "ask");
    const s = openStore(path.join(t.dir, "genesis.db")); s.setMeta("current_sprint", "sprint-x"); s.close();
    const d = gate("mcp__genesis-actions__publish_site");
    assert.equal(d.permissionDecision, "deny"); assert.match(d.permissionDecisionReason, /no recorded decision/);
  });

  test("the plugin's prefixed tool name gets the same decision, and only Atlas may call it", () => {
    const d = gate("mcp__plugin_genesis_genesis-actions__publish_site");
    assert.equal(d.permissionDecision, "deny"); assert.match(d.permissionDecisionReason, /no recorded decision/);
    const s = openStore(path.join(t.dir, "genesis.db")); s.setMeta("current_sprint", null); s.close();
    const byProduct = gate("mcp__plugin_genesis_genesis-actions__publish_site", { agent_type: "genesis:product" });
    assert.equal(byProduct.permissionDecision, "deny"); assert.match(byProduct.permissionDecisionReason, /only atlas may call publish_site/);
  });
});
