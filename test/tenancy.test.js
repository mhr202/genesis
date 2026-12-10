// Multitenancy: several chats run different ideas against one store at the same time. Each chat's MCP server and
// hooks carry its session id; the store resolves `current_sprint` per session, each venture writes into its own
// folder, and the guard keeps a chat's agents inside that folder.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { openStore } from "../mcp/store.js";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";

describe("store: current_sprint is resolved per chat session", () => {
  test("two sessions keep separate ventures; an unbound session sees none of a claimed venture", () => {
    const t = tmpDb("genesis-ten-store-");
    try {
      const a = openStore(t.db).useSession("chat-A"), b = openStore(t.db).useSession("chat-B"), c = openStore(t.db).useSession("chat-C");
      a.setMeta("current_sprint", "sprint-2026-11-18-alpha");
      b.setMeta("current_sprint", "sprint-2026-11-18-beta");
      assert.equal(a.getMeta("current_sprint"), "sprint-2026-11-18-alpha");
      assert.equal(b.getMeta("current_sprint"), "sprint-2026-11-18-beta", "chat B's start must not move chat A's venture, or the reverse");
      assert.equal(c.getMeta("current_sprint"), null, "a new chat must not inherit another chat's venture");
      const plain = openStore(t.db);
      assert.equal(plain.getMeta("current_sprint"), "sprint-2026-11-18-beta", "without a session the store-wide value is the latest start");
      assert.deepEqual(Object.keys(plain.sprintSessions()).sort(), ["sprint-2026-11-18-alpha", "sprint-2026-11-18-beta"]);
      // A sprint no chat claimed (a script started it) is followed by an unbound chat, as before tenancy.
      plain.setMeta("current_sprint", "sprint-2026-11-18-scripted");
      assert.equal(c.getMeta("current_sprint"), "sprint-2026-11-18-scripted");
      for (const s of [a, b, c, plain]) s.close();
    } finally { t.cleanup(); }
  });

  test("projection({sprintId}) counts one venture only", () => {
    const t = tmpDb("genesis-ten-proj-");
    try {
      const s = openStore(t.db);
      s.append({ kind: "feed", sprint_id: "sprint-x", payload: { text: "x" } });
      s.append({ kind: "feed", sprint_id: "sprint-y", payload: { text: "y1" } });
      s.append({ kind: "feed", sprint_id: "sprint-y", payload: { text: "y2" } });
      assert.equal(s.projection().feed, 3);
      assert.equal(s.projection({ sprintId: "sprint-x" }).feed, 1);
      assert.equal(s.projection({ sprintId: "sprint-y" }).feed, 2);
      assert.equal(s.projection({ sprintId: "sprint-y" }).sprints["sprint-x"].events, 1, "the sprint list stays store-wide");
      s.close();
    } finally { t.cleanup(); }
  });
});

describe("two chats, two MCP servers, one store", () => {
  let t, company, A, B;
  before(async () => {
    t = tmpDb("genesis-ten-mcp-"); company = path.join(t.dir, "company"); fs.mkdirSync(company);
    A = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-A" } });
    await A.call("ping");
    B = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-B" } });
  });
  after(async () => { await A.stop(); await B.stop(); t.cleanup(); });

  test("each chat's events land in its own venture, with its own folder", async () => {
    const sa = await A.call("begin_sprint", { agent: "atlas", name: "Dog walking app", idea: "dogs" });
    const sb = await B.call("begin_sprint", { agent: "atlas", name: "Tax newsletter", idea: "tax" });
    assert.notEqual(sa.data.sprint_id, sb.data.sprint_id);
    assert.equal(sa.data.company_dir, `company/ventures/${sa.data.sprint_id}`);
    assert.ok(fs.existsSync(path.join(company, "ventures", sa.data.sprint_id)));
    assert.ok(fs.existsSync(path.join(company, "ventures", sb.data.sprint_id)));
    // Interleave: B started last, and A's next event must still be A's.
    const fa = await A.call("post_feed", { agent: "atlas", text: "A after B started" });
    const fb = await B.call("post_feed", { agent: "atlas", text: "B" });
    const db = openStore(t.db, { readonly: true });
    assert.equal(db.get(fa.data.event_id).sprint_id, sa.data.sprint_id);
    assert.equal(db.get(fb.data.event_id).sprint_id, sb.data.sprint_id);
    db.close();
    // Files a server writes go to that venture's folder.
    await A.call("draft_email", { agent: "growth", to: "a@example.com", subject: "Hello there", body: "Hi,\n\nShort note.\n\nThanks,\nA" });
    assert.ok(fs.existsSync(path.join(company, "ventures", sa.data.sprint_id, "outbox", "drafts")), "A's draft went to A's folder");
    assert.ok(!fs.existsSync(path.join(company, "ventures", sb.data.sprint_id, "outbox")), "and not to B's");
  });

  test("the same name from another chat is a new venture; resume and use_venture continue one", async () => {
    const a = await A.call("begin_sprint", { agent: "atlas", name: "Shared name" });
    const b = await B.call("begin_sprint", { agent: "atlas", name: "Shared name" });
    assert.equal(b.data.sprint_id, `${a.data.sprint_id}-2`, "a second chat must not silently join the first chat's venture");
    const r = await B.call("begin_sprint", { agent: "atlas", name: "Shared name", resume: true });
    assert.equal(r.data.sprint_id, `${a.data.sprint_id}-2`, "resume keeps this chat's own venture of that name");
    const u = await B.call("use_venture", { agent: "atlas", sprint_id: a.data.sprint_id });
    assert.equal(u.data.sprint_id, a.data.sprint_id);
    const l = await B.call("list_ventures");
    assert.equal(l.data.this_chat, a.data.sprint_id);
    assert.ok(l.data.ventures.find((v) => v.sprint_id === a.data.sprint_id).chats >= 2, "both chats are recorded on the venture");
    const bad = await B.call("use_venture", { agent: "atlas", sprint_id: "sprint-2099-01-01-nothing" });
    assert.match(JSON.stringify(bad), /NOT_FOUND/);
  });
});

describe("guard: a chat's agents write only inside its venture", () => {
  test("own folder allowed; another venture, the company root and any venture's site are refused", async () => {
    const t = tmpDb("genesis-ten-guard-"), company = path.join(t.dir, "company"); fs.mkdirSync(company);
    const A = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-A" } });
    await A.call("ping");
    const B = startServer({ stateDir: t.dir, companyDir: company, env: { GENESIS_SESSION_ID: "chat-B" } });
    try {
      const a = (await A.call("begin_sprint", { agent: "atlas", name: "Alpha" })).data.sprint_id;
      const b = (await B.call("begin_sprint", { agent: "atlas", name: "Beta" })).data.sprint_id;
      const guard = (session, file) => {
        const r = spawnSync("node", ["--no-warnings", path.resolve(".claude/hooks/guard.js")], {
          input: JSON.stringify({ hook_event_name: "PreToolUse", session_id: session, tool_name: "Write", tool_input: { file_path: file, content: "x" }, agent_type: "product", agent_id: "p1", cwd: t.dir }),
          env: { ...process.env, GENESIS_STATE_DIR: t.dir, GENESIS_COMPANY_DIR: company }, encoding: "utf8" });
        return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.permissionDecision : null;
      };
      assert.equal(guard("chat-A", path.join(company, "ventures", a, "plan.md")), null, "own venture folder is allowed");
      assert.equal(guard("chat-A", path.join(company, "ventures", b, "plan.md")), "deny", "another chat's venture is refused");
      assert.equal(guard("chat-A", path.join(company, "plan.md")), "deny", "a bound chat may not write the shared root");
      assert.equal(guard("chat-A", path.join(company, "ventures", a, "site", "index.html")), "deny", "publishing stays founder-gated");
      assert.equal(guard("chat-Z", path.join(company, "ventures", a, "plan.md")), "deny", "an unbound chat may not write into a venture");
    } finally { await A.stop(); await B.stop(); t.cleanup(); }
  });
});
