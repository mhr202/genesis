// Data providers (ADR-018): optional measured numbers for research. No test here touches the network. Provider
// modules are tested with a fake fetch over recorded responses (test/fixtures/providers), and the action server is
// tested with test/helpers/fetch-fixtures.mjs, which replaces fetch in the server process and refuses any URL
// without a fixture.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { tmpDb } from "./helpers/tmp.js";
import { startServer } from "./helpers/mcp-client.js";
import * as P from "../mcp/providers/index.js";
import { ProviderError, resetPacing } from "../mcp/providers/http.js";
import { checkTerms, profileTexts } from "../mcp/providers/query-guard.js";
import * as DL from "../mcp/data-lookups.js";
import { collectCardData } from "../mcp/verdict-card.js";

process.env.GENESIS_PROVIDER_PACE = "0"; // no pacing or back-off waits in unit tests
const FIX = path.resolve("test/fixtures/providers");
const fixture = (f) => JSON.parse(fs.readFileSync(path.join(FIX, f), "utf8"));
const PRELOAD = pathToFileURL(path.resolve("test/helpers/fetch-fixtures.mjs")).href;
let n = 0; const key = (p = "k") => `${p}-${process.pid}-${++n}-key`;
const TODAY = (() => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`; })();
const IDEA = "a paid weekly newsletter for solo accountants";

// A fake fetch for unit tests: routes by URL substring, each a list of responses served in order.
function fakeFetch(routes) {
  const seen = [];
  const f = async (url, init = {}) => {
    seen.push({ url: String(url), method: init.method ?? "GET", auth: new Headers(init.headers).get("authorization") });
    const r = routes.find((x) => String(url).includes(x.match));
    if (!r) throw new TypeError("fetch failed: no route");
    const step = r.steps[Math.min(r.i = (r.i ?? -1) + 1, r.steps.length - 1)];
    if (step.delay) await new Promise((res, rej) => { const t = setTimeout(res, step.delay); init.signal?.addEventListener("abort", () => { clearTimeout(t); rej(init.signal.reason); }); });
    const text = step.raw ?? JSON.stringify(step.file ? fixture(step.file) : step.body ?? {});
    return new Response(text, { status: step.status ?? 200, headers: step.headers ?? {} });
  };
  f.seen = seen; return f;
}
const run = (name, query, routes, env) => { resetPacing(); const f = fakeFetch(routes); return { f, p: P.get(name).lookup(query, { fetch: f, env }) }; };
const KEYS = { DATAFORSEO_LOGIN: "dfs-login-TEST-7f3a", DATAFORSEO_PASSWORD: "dfs-pass-TEST-91bd" };

describe("providers read their recorded responses", () => {
  test("Hacker News: match count and the top stories", async () => {
    const { p } = run("hackernews", { terms: ["invoice"] }, [{ match: "hn.algolia.com", steps: [{ file: "hackernews-search.json" }] }]);
    const out = await p, fx = fixture("hackernews-search.json");
    assert.equal(out.values.matching_stories, fx.nbHits);
    assert.equal(out.values.top.length, 5);
    assert.match(out.values.top[0].url, /^https:\/\/news\.ycombinator\.com\/item\?id=\d+$/);
    assert.equal(out.cost_usd, 0);
    assert.match(out.source_url, /query=invoice/);
    assert.match(P.get("hackernews").summarize(out.values), /matching stories/);
  });
  test("GitHub: repositories with stars, open issues, last push, licence and archived", async () => {
    const { p, f } = run("github", { terms: ["invoice"] }, [{ match: "api.github.com", steps: [{ file: "github-search.json" }] }]);
    const out = await p, fx = fixture("github-search.json");
    assert.equal(out.values.matching_repositories, fx.total_count);
    assert.deepEqual(Object.keys(out.values.top[0]).sort(), ["archived", "last_push", "license", "name", "open_issues", "stars", "url"]);
    assert.equal(out.values.top[0].stars, fx.items[0].stargazers_count);
    assert.equal(out.values.top[0].last_push, fx.items[0].pushed_at.slice(0, 10));
    assert.match(f.seen[0].url, /q=invoice\+in%3Aname%2Cdescription/);
  });
  test("npm: search, then last month's downloads (bulk for plain names, one by one for scoped ones)", async () => {
    const { p, f } = run("npm", { terms: ["invoice"] }, [
      { match: "registry.npmjs.org/-/v1/search", steps: [{ file: "npm-search.json" }] },
      { match: "last-month/invoice,mjml-invoice,ec-sri-invoice-signer", steps: [{ file: "npm-downloads-bulk.json" }] },
      { match: "last-month/@accounter%2Fgreen-invoice-graphql", steps: [{ file: "npm-downloads-scoped-1.json" }] },
      { match: "last-month/@merchi%2Finvoice", steps: [{ file: "npm-downloads-scoped-2.json" }] },
    ]);
    const out = await p;
    assert.equal(f.seen.length, 4);
    assert.equal(out.values.top.find((x) => x.name === "mjml-invoice").monthly_downloads, fixture("npm-downloads-bulk.json")["mjml-invoice"].downloads);
    assert.equal(out.values.top.find((x) => x.name === "@accounter/green-invoice-graphql").monthly_downloads, fixture("npm-downloads-scoped-1.json").downloads);
    assert.match(P.get("npm").summarize(out.values), /most downloaded of the top 5: @accounter\/green-invoice-graphql/);
  });
  test("Stack Exchange: top questions, titles unescaped, quota left", async () => {
    const { p } = run("stackexchange", { terms: ["invoice"] }, [{ match: "api.stackexchange.com", steps: [{ file: "stackexchange-search.json" }] }]);
    const out = await p;
    assert.equal(out.values.top.length, 5);
    assert.ok(out.values.top.every((q) => !q.title.includes("&amp;")));
    assert.equal(out.values.quota_remaining, fixture("stackexchange-search.json").quota_remaining);
  });
  test("DataForSEO: volume, cost per click, competition and a 12-month trend per keyword, and the cost it reports", async () => {
    const { p, f } = run("dataforseo", { terms: ["buy laptop", "cheap laptops for sale", "purchase laptop"], country: "US" }, [{ match: "search_volume/live", steps: [{ file: "dataforseo-live.json" }] }], KEYS);
    const out = await p;
    assert.equal(out.cost_usd, 0.075, "the response's top-level cost");
    const k = out.values.keywords[0];
    assert.deepEqual([k.keyword, k.searches_per_month, k.cpc_usd, k.competition], ["buy laptop", 2900, 7.95, "HIGH"]);
    assert.equal(k.trend.length, 12); assert.ok(k.trend[0].month < k.trend[11].month, "oldest month first");
    assert.equal(f.seen[0].method, "POST");
    assert.equal(f.seen[0].auth, `Basic ${Buffer.from(`${KEYS.DATAFORSEO_LOGIN}:${KEYS.DATAFORSEO_PASSWORD}`).toString("base64")}`);
    assert.match(P.get("dataforseo").summarize(out.values), /"buy laptop": 2,900 searches a month, CPC \$7\.95, competition HIGH/);
  });
});

describe("providers fail clearly, retry at most once, and back off", () => {
  test("a malformed response names the provider", async () => {
    for (const [name, match] of [["hackernews", "hn.algolia"], ["github", "api.github"], ["stackexchange", "stackexchange"], ["npm", "registry.npmjs"]]) {
      const bad = run(name, { terms: ["invoice"] }, [{ match, steps: [{ raw: "<html>oops</html>" }] }]);
      await assert.rejects(bad.p, (e) => e instanceof ProviderError && e.kind === "malformed" && e.message.startsWith(`${name}: `));
      const empty = run(name, { terms: ["invoice"] }, [{ match, steps: [{ body: { unexpected: true } }] }]);
      await assert.rejects(empty.p, (e) => e.kind === "malformed" && e.message.startsWith(`${name}: `));
    }
    const d = run("dataforseo", { terms: ["x"] }, [{ match: "live", steps: [{ body: { status_code: 20000, tasks: [] } }] }], KEYS);
    await assert.rejects(d.p, (e) => e.kind === "malformed" && /^dataforseo: /.test(e.message));
  });
  test("a timeout names the provider; a paid call that timed out is not retried and its charge is unknown", async () => {
    process.env.GENESIS_PROVIDER_TIMEOUT_MS = "80";
    try {
      const free = run("hackernews", { terms: ["invoice"] }, [{ match: "hn.algolia", steps: [{ delay: 2000 }] }]);
      await assert.rejects(free.p, (e) => e.kind === "timeout" && /^hackernews: timed out after/.test(e.message));
      const paid = run("dataforseo", { terms: ["x"] }, [{ match: "live", steps: [{ delay: 2000 }] }], KEYS);
      await assert.rejects(paid.p, (e) => e.kind === "timeout" && e.chargeUnknown === true);
      assert.equal(paid.f.seen.length, 1, "no second paid request");
    } finally { delete process.env.GENESIS_PROVIDER_TIMEOUT_MS; }
  });
  test("a rate-limit refusal is retried once after the wait it asks for; a second refusal or a long wait fails", async () => {
    const soon = String(Math.ceil(Date.now() / 1000) + 2);
    const gh = run("github", { terms: ["invoice"] }, [{ match: "api.github", steps: [{ status: 403, headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": soon }, body: { message: "rate limit" } }, { file: "github-search.json" }] }]);
    assert.equal((await gh.p).values.top.length, 5); assert.equal(gh.f.seen.length, 2);
    const twice = run("hackernews", { terms: ["invoice"] }, [{ match: "hn.algolia", steps: [{ status: 503, body: {} }] }]);
    await assert.rejects(twice.p, (e) => e.kind === "server" && /^hackernews: /.test(e.message)); assert.equal(twice.f.seen.length, 2, "one retry at most");
    const later = run("github", { terms: ["invoice"] }, [{ match: "api.github", steps: [{ status: 429, headers: { "retry-after": "600" }, body: {} }] }]);
    await assert.rejects(later.p, /github: .*wait 600 seconds/); assert.equal(later.f.seen.length, 1, "a long wait is not waited for");
    const se = run("stackexchange", { terms: ["invoice"] }, [{ match: "stackexchange", steps: [{ status: 400, body: { error_id: 502, error_name: "throttle_violation", backoff: 3 } }, { file: "stackexchange-search.json" }] }]);
    assert.equal((await se.p).values.top.length, 5);
    const dfs = run("dataforseo", { terms: ["x"] }, [{ match: "live", steps: [{ body: { status_code: 40202, status_message: "rate limit", cost: 0 } }, { file: "dataforseo-live.json" }] }], KEYS);
    assert.equal((await dfs.p).cost_usd, 0.075, "a paid rate-limit refusal is not charged, so it is retried");
  });
  test("DataForSEO refusals say what to do", async () => {
    const funds = run("dataforseo", { terms: ["x"] }, [{ match: "live", steps: [{ body: { status_code: 40210, status_message: "Insufficient Funds.", cost: 0 } }] }], KEYS);
    await assert.rejects(funds.p, /dataforseo: says the account is out of funds/);
    const auth = run("dataforseo", { terms: ["x"] }, [{ match: "live", steps: [{ status: 401, body: {} }] }], KEYS);
    await assert.rejects(auth.p, /dataforseo: refused the credentials/);
    const none = run("dataforseo", { terms: ["x"] }, [], {});
    await assert.rejects(none.p, /dataforseo: has no login and password/);
  });
});

describe("the registry: off by default", () => {
  test("with nothing set, no provider is usable, and each says how to turn it on", () => {
    const st = P.status({});
    assert.ok(st.every((s) => !s.usable));
    assert.match(st.find((s) => s.name === "github").how_to_enable, /GENESIS_DATA_PROVIDERS=free/);
    assert.deepEqual(st.find((s) => s.name === "dataforseo").missing_env, ["DATAFORSEO_LOGIN", "DATAFORSEO_PASSWORD"]);
  });
  test("free turns the free ones on; keys turn DataForSEO on; off turns everything off; a list picks", () => {
    const on = (env) => P.status(env).filter((s) => s.usable).map((s) => s.name);
    assert.deepEqual(on({ GENESIS_DATA_PROVIDERS: "free" }), ["hackernews", "github", "npm", "stackexchange"]);
    assert.deepEqual(on({ ...KEYS }), ["dataforseo"]);
    assert.deepEqual(on({ ...KEYS, GENESIS_DATA_PROVIDERS: "off" }), []);
    assert.deepEqual(on({ ...KEYS, GENESIS_DATA_PROVIDERS: "github,npm" }), ["github", "npm"]);
  });
  test("every provider exports the same shape", () => {
    for (const p of P.PROVIDERS) {
      for (const k of ["name", "title", "host", "sends", "returns", "limits"]) assert.equal(typeof p[k], "string", `${p.name}.${k}`);
      assert.equal(typeof p.paid, "boolean"); assert.ok(Array.isArray(p.env) && Array.isArray(p.answers) && p.answers.length);
      for (const f of ["estimateCost", "lookup", "summarize"]) assert.equal(typeof p[f], "function", `${p.name}.${f}`);
      assert.equal(p.paid, p.cost_per_call_usd > 0); if (p.paid) assert.equal(typeof p.secrets, "function");
    }
  });
});

describe("only keywords leave the machine", () => {
  const ctx = { idea: IDEA, profileTexts: profileTexts({ fields: ["small accounting firms in Ohio"], reach: ["Nobody yet"], income_goal: "$2,000 a month" }) };
  test("keywords and short phrases pass", () => {
    assert.deepEqual(checkTerms(["solo accountant newsletter", "node.js invoice", "tax prep software"], ctx).errors, []);
  });
  test("the idea sentence, or a restatement of it, is refused", () => {
    assert.match(checkTerms([IDEA], ctx).errors.join(), /repeats the idea sentence/);
    assert.match(checkTerms(["paid weekly newsletter solo accountants"], ctx).errors.join(), /restates the idea sentence/);
    assert.match(checkTerms(["A paid weekly newsletter."], ctx).errors.join(), /sentence punctuation/);
  });
  test("the founder profile, addresses, ids, long input and too many terms are refused", () => {
    assert.match(checkTerms(["small accounting firms in Ohio"], ctx).errors.join(), /founder profile/);
    assert.match(checkTerms(["https://example.com/x"], ctx).errors.join(), /web address/);
    assert.match(checkTerms(["owner@example.test"], ctx).errors.join(), /email/);
    assert.match(checkTerms(["9f8e7d6c5b4a3f2e"], ctx).errors.join(), /id from the record/);
    assert.match(checkTerms(["one two three four five six seven"], ctx).errors.join(), /at most 6 words/);
    assert.match(checkTerms(Array.from({ length: 21 }, (_, i) => `term ${i}`), ctx).errors.join(), /at most 20 terms/);
  });
});

describe("goal math prefers measured search volume and says which it used", () => {
  const events = [{ kind: "system", payload: { message: "sprint started", idea: "x" } }];
  const candidate = { price: "$99 a month" }, profile = { income_goal: "$2,000 a month" };
  test("measured", () => {
    const d = collectCardData({ events, today: TODAY, candidate, profile, measured: { keyword: "solo accountant newsletter", searches_per_month: 2900, date: TODAY } });
    const g = d.lines.find((l) => l.kind === "goal");
    assert.equal(g.basis, "measured"); assert.match(g.text, /21 customers .* 2,900 searches\/mo for "solo accountant newsletter" \(measured/);
  });
  test("assumed", () => {
    const g = collectCardData({ events, today: TODAY, candidate, profile }).lines.find((l) => l.kind === "goal");
    assert.equal(g.basis, "assumed"); assert.match(g.text, /reachable buyers assumed, not measured/);
  });
});

// ── Through the action server ──────────────────────────────────────────────────────────────────────────────────
function setup(prefix, env = {}) {
  const t = tmpDb(prefix), company = path.join(t.dir, "company"); fs.mkdirSync(company);
  const routesFile = path.join(t.dir, "routes.json"), logFile = path.join(t.dir, "fetch.jsonl");
  let v = 0; const routes = (r) => fs.writeFileSync(routesFile, JSON.stringify({ version: ++v, routes: r }));
  routes([]);
  const srv = startServer({ stateDir: t.dir, companyDir: company, env: {
    GENESIS_PROJECT_DIR: t.dir, GENESIS_SESSION_ID: `chat-${prefix}`, NODE_OPTIONS: `--import=${PRELOAD}`, GENESIS_TEST_FETCH_ROUTES: routesFile, GENESIS_TEST_FETCH_LOG: logFile,
    GENESIS_PROVIDER_PACE: "0", GENESIS_DATA_PROVIDERS: "", DATAFORSEO_LOGIN: "", DATAFORSEO_PASSWORD: "", ...env } });
  const calls = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  const look = (provider, query, as = "research") => srv.call("data_lookup", { agent: as, provider, query, idempotency_key: key("dl") }, { as });
  const venture = async (extra = {}) => (await srv.call("begin_sprint", { agent: "atlas", name: `v${++n}`, idea: IDEA, operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0, ...extra })).data.sprint_id;
  const allow = (usd) => srv.call("configure_venture", { agent: "atlas", paid_data_allowance_usd: usd, idempotency_key: key("cv") });
  return { t, company, srv, routes, calls, look, venture, allow };
}
const DFS = (cost = 0.075) => ({ match: "search_volume/live", method: "POST", body: { ...fixture("dataforseo-live.json"), cost } });

describe("with no keys and nothing set, Genesis behaves as before", () => {
  let S; before(() => { S = setup("genesis-dp-none-"); }); after(async () => { await S.srv.stop(); S.t.cleanup(); });
  test("nothing is on, there is no paid question, lookups are refused, and nothing is sent", async () => {
    await S.venture();
    assert.equal((await S.srv.call("venture_status", {})).data.data_lookups, null);
    const l = await S.srv.call("list_data_providers", {});
    assert.deepEqual(l.data.on, []); assert.equal(l.data.paid_question, null);
    assert.match(l.data.summary, /No data providers are on, so research uses web search only/);
    for (const name of P.NAMES) { const r = await S.look(name, { terms: ["invoice"] }); assert.equal(r.ok, false); assert.match(r.text, /^PROVIDER_OFF: /); }
    assert.equal(S.calls().length, 0);
    const v = await S.srv.call("validation_pipeline", {}); assert.equal(v.data.next, "brief");
  });
});

describe("paid lookups: consent, allowance and the spend cap", () => {
  let S; before(() => { S = setup("genesis-dp-paid-", { ...KEYS, GENESIS_DATA_PROVIDERS: "free", GENESIS_PROVIDER_TIMEOUT_MS: "300" }); }); after(async () => { await S.srv.stop(); S.t.cleanup(); });
  test("only the research agent may look up", async () => {
    await S.venture(); S.routes([{ match: "hn.algolia.com", file: "hackernews-search.json" }]);
    for (const as of ["atlas", "critic", "strategy"]) { const r = await S.look("hackernews", { terms: ["invoice"] }, as); assert.equal(r.ok, false, as); assert.match(r.text, /UNAUTHORIZED|only research/, as); }
    assert.equal(S.calls().length, 0);
  });
  test("without the founder's answer a paid lookup is refused, and Atlas is given the question to ask", async () => {
    await S.venture(); S.routes([DFS()]);
    const r = await S.look("dataforseo", { terms: ["solo accountant newsletter"] });
    assert.match(r.text, /^NO_CONSENT: the founder has not been asked/);
    const q = (await S.srv.call("list_data_providers", {})).data.paid_question;
    assert.equal(q.header, "Paid data"); assert.deepEqual(q.options.map((o) => o.allowance_usd), [0, 1, 3, 5]);
    assert.match(q.record_with, /configure_venture/);
    await S.allow(0);
    assert.match((await S.look("dataforseo", { terms: ["solo accountant newsletter"] })).text, /^NO_CONSENT: the founder chose no paid data lookups/);
    assert.equal((await S.srv.call("list_data_providers", {})).data.paid_question, null, "asked once per venture");
    assert.equal(S.calls().length, 0);
  });
  test("the allowance raises a $0 cap, lookups within it run, and the one that would pass it mid-run is refused", async () => {
    await S.venture();
    const c = await S.allow(1);
    assert.equal(c.ok, true, c.text); assert.equal(c.data.cap_raised_to, 1); assert.equal(c.data.spend_cap_usd, 1); assert.equal(c.data.paid_data_allowance_usd, 1);
    S.routes([DFS(0.45)]);
    const a = await S.look("dataforseo", { terms: ["solo accountant newsletter"] });
    assert.equal(a.ok, true, a.text); assert.equal(a.data.cost_usd, 0.45); assert.equal(a.data.values.keywords[0].searches_per_month, 2900);
    const b = await S.look("dataforseo", { terms: ["accountant newsletter"] }); assert.equal(b.ok, true, b.text);
    const before = S.calls().length;
    const c3 = await S.look("dataforseo", { terms: ["bookkeeping newsletter"] });
    assert.match(c3.text, /^ALLOWANCE: paid lookups have used \$0\.90 of the \$1\.00 the founder allowed/);
    assert.equal(S.calls().length, before, "refused before anything was sent");
    const repeat = await S.look("dataforseo", { terms: ["solo accountant newsletter"] });
    assert.equal(repeat.ok, true); assert.equal(repeat.data.cached, true); assert.equal(repeat.data.cost_usd, 0); assert.equal(S.calls().length, before, "a repeat is not sent again");
    const st = await S.srv.call("venture_status", {});
    assert.equal(st.data.spent_usd, 0.9); assert.deepEqual([st.data.data_lookups.measured, st.data.data_lookups.refused, st.data.data_lookups.paid_used_usd], [3, 1, 0.9]);
    const sec = (await S.srv.call("list_data_lookups", {})).data.section;
    assert.match(sec, /^## Measured data/); assert.match(sec, /Paid lookups: \$0\.90 spent of the \$1\.00 allowance\./); assert.match(sec, /repeat, not charged/);
  });
  test("the venture's spend cap is checked too", async () => {
    await S.venture(); await S.allow(3);
    await S.srv.call("configure_venture", { agent: "atlas", spend_cap_usd: 0.05, idempotency_key: key("cv") });
    S.routes([DFS()]);
    const r = await S.look("dataforseo", { terms: ["tax newsletter"] });
    assert.match(r.text, /^SPEND_CAP: this venture has spent \$0\.00 of its \$0\.05 cap/);
  });
  test("a provider failure never stops the run: it is recorded, named, and the next lookup works", async () => {
    await S.venture(); await S.allow(1);
    S.routes([{ match: "hn.algolia.com", delay_ms: 3000 }, { match: "api.github.com", file: "github-search.json" }, { match: "api.stackexchange.com", raw: "<html>busy</html>" }, { match: "search_volume/live", delay_ms: 3000 }]);
    const slow = await S.look("hackernews", { terms: ["invoice"] });
    assert.equal(slow.ok, false); assert.match(slow.text, /^LOOKUP_FAILED: hackernews: timed out after/);
    const bad = await S.look("stackexchange", { terms: ["invoice"] });
    assert.match(bad.text, /^LOOKUP_FAILED: stackexchange: returned a response Genesis could not read/);
    const ok = await S.look("github", { terms: ["invoice"] }); assert.equal(ok.ok, true, ok.text);
    const sentBefore = S.calls().filter((c) => c.url.includes("search_volume")).length;
    const paidSlow = await S.look("dataforseo", { terms: ["invoice software"] });
    assert.equal(paidSlow.data.ok, false); assert.match(paidSlow.data.error, /dataforseo: timed out/);
    assert.equal(paidSlow.data.cost_usd, 0.09); assert.match(paidSlow.data.cost_basis, /charge is unknown/);
    assert.equal(S.calls().filter((c) => c.url.includes("search_volume")).length - sentBefore, 1, "a paid call that timed out is not retried");
    const lk = (await S.srv.call("list_data_lookups", {})).data;
    assert.deepEqual([lk.counts.measured, lk.counts.failed], [1, 3]);
    assert.match(lk.section, /Failed: Hacker News search, "invoice", on .*: hackernews: timed out/);
    assert.match(lk.section, /Failed: DataForSEO .*\(\$0\.09 counted against the allowance\)/);
    assert.equal((await S.srv.call("venture_status", {})).data.spent_usd, 0.09);
  }, { timeout: 60_000 });
  test("the idea sentence is never sent", async () => {
    await S.venture(); await S.allow(1); S.routes([DFS(), { match: "hn.algolia.com", file: "hackernews-search.json" }]);
    const before = S.calls().length;
    for (const [prov, q] of [["dataforseo", [IDEA]], ["hackernews", ["paid weekly newsletter solo accountants"]], ["dataforseo", ["ok keyword", `${IDEA}`]]]) {
      const r = await S.look(prov, { terms: q }); assert.match(r.text, /^QUERY_REFUSED: .*idea sentence/, prov);
    }
    assert.equal(S.calls().length, before);
  });
  test("a measured lookup is cited as the strongest source, built by the server from the lookup", async () => {
    await S.venture(); await S.allow(1); S.routes([DFS()]);
    const l = await S.look("dataforseo", { terms: ["buy laptop"] });
    const f = await S.srv.call("record_research", { agent: "research", question: "How many people search for this?", claim: "About 2,900 US searches a month for 'buy laptop'.",
      status: "supported", confidence: "high", temporal: "current", as_of: TODAY, measured: [l.data.event_id], idempotency_key: key("rr") });
    assert.equal(f.ok, true, f.text); assert.equal(f.data.measured_cited, 1); assert.equal(f.data.confidence, "high");
    const listed = (await S.srv.call("list_research", {})).data.findings[0];
    assert.deepEqual(listed.measured, [l.data.event_id]);
    const bogus = await S.srv.call("record_research", { agent: "research", question: "How many search?", claim: "a claim", status: "supported", confidence: "high", temporal: "current", as_of: TODAY, measured: ["00000000-dead"], idempotency_key: key("rr") });
    assert.match(bogus.text, /measured "00000000-dead" is not a successful data_lookup/);
    const forged = await S.srv.call("record_research", { agent: "research", question: "How many search?", claim: "a claim", status: "supported", confidence: "high", temporal: "current", as_of: TODAY,
      sources: [{ url: "https://example.com", retrieved_at: TODAY, tier: "measured" }], idempotency_key: key("rr") });
    assert.equal(forged.ok, false, "an agent cannot label a web page as measured");
  });
});

describe("discovery: paid lookups in the signal hunt only (screening stays free)", () => {
  let S; before(() => { S = setup("genesis-dp-disc-", { ...KEYS, GENESIS_DATA_PROVIDERS: "free" }); }); after(async () => { await S.srv.stop(); S.t.cleanup(); });
  const PROFILE = { commitment: "part_time", model: "commercial", business_types: ["software"], budget_usd: 2000, ambition: "side_income", income_goal: "$2,000 a month",
    risk: "low", customers: ["any"], country: "United States", fields: ["dental practice billing"], reach: ["Nobody yet"], skills: ["software"], wont_do: ["nothing"] };
  const FIT = { kind: "software", model: "commercial", customer: "businesses", startup_cost_usd: 100, hours_per_week: 10, revenue_path: "monthly subscription", involves: [], skills_required: ["software"] };
  test("allowed during the hunt with consent, refused once ideas are recorded, and a finalist's goal math uses the hunt's measurement", async () => {
    const disc = (await S.srv.call("begin_sprint", { agent: "atlas", name: "Find", idea: "Find me an idea", purpose: "discovery", operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 })).data.sprint_id;
    S.routes([DFS(), { match: "api.github.com", file: "github-search.json" }]);
    assert.match((await S.look("github", { terms: ["dental billing"] })).text, /^PROFILE_NOT_READY/);
    await S.srv.call("record_profile", { agent: "atlas", ...PROFILE, idempotency_key: key("rp") });
    assert.match((await S.look("dataforseo", { terms: ["dental billing"] })).text, /^NO_CONSENT/);
    assert.match((await S.look("dataforseo", { terms: ["dental practice billing"] })).text, /^QUERY_REFUSED: .*founder profile/);
    await S.allow(1);
    const hunt = await S.look("dataforseo", { terms: ["dental billing software"] }); assert.equal(hunt.ok, true, hunt.text);
    const sig = async (question) => (await S.srv.call("record_research", { agent: "research", question, claim: "Practices search for billing help every month.", status: "supported", confidence: "high", temporal: "current", as_of: TODAY, measured: [hunt.data.event_id], idempotency_key: key("rr") })).data.event_id;
    const s1 = await sig("Signal (spending): do practices pay for billing help?"), s2 = await sig("Signal (voice): do practices complain about billing?");
    const rc = await S.srv.call("record_candidates", { agent: "atlas", stage: "generated", candidates: [{ id: "c1", title: "Claim re-check for dental practices", buyer: "independent dental practice owners in the US",
      offer: "a monthly re-check of denied claims", price: "$99 a month", delivery: "agents re-check denied claims and send a report", signals: [s1, s2], ...FIT }], idempotency_key: key("rc") });
    assert.equal(rc.ok, true, rc.text);
    assert.match((await S.look("dataforseo", { terms: ["claim recheck"] })).text, /^PAID_REFUSED: .*screening stays free/);
    assert.equal((await S.look("github", { terms: ["dental claims"] })).ok, true, "the free providers still work at screening");
    await S.srv.call("begin_sprint", { agent: "atlas", name: "Finalist c1", idea: `Claim re-check for dental practices (from ${disc} c1)`, operating_mode: "validate", run_mode: "simulated", spend_cap_usd: 0 });
    assert.match((await S.look("dataforseo", { terms: ["claim recheck"] })).text, /^NO_CONSENT/, "a finalist is its own venture");
    const goal = (await S.srv.call("validation_pipeline", {})).data.founder_fit_and_goal.join(" ");
    assert.match(goal, /Goal math: 21 customers at \$99\/mo .* 6,600 searches\/mo for "cheap laptops for sale" \(measured/);
  });
});

describe("keys are never recorded", () => {
  let S; before(() => { S = setup("genesis-dp-keys-", { ...KEYS }); }); after(async () => { await S.srv.stop(); S.t.cleanup(); });
  test("no key value appears in an event, a file under company, the log, or a reply", async () => {
    const replies = [];
    await S.venture(); replies.push(await S.allow(5));
    S.routes([{ match: "search_volume/live", sequence: [
      { body: fixture("dataforseo-live.json") },
      { body: { status_code: 40501, status_message: "x", cost: 0 }, echo_auth: "status_message" },
      { body: { status_code: 20000, tasks: [{ status_code: 40501, status_message: "x", cost: 0.09 }], cost: 0.09 }, echo_auth: "status_message" },
      { status: 401, body: {} },
    ] }]);
    for (const t of ["alpha keyword", "beta keyword", "gamma keyword", "delta keyword"]) replies.push(await S.look("dataforseo", { terms: [t] }));
    replies.push(await S.srv.call("list_data_lookups", {}), await S.srv.call("venture_status", {}), await S.srv.call("list_data_providers", {}));
    assert.ok(S.calls().filter((c) => c.has_auth).length >= 4, "the provider did receive credentials");
    assert.match(replies[2].text, /\[redacted\]/, "the echoed credentials were scrubbed from the error");
    await S.srv.stop();
    const b64 = Buffer.from(`${KEYS.DATAFORSEO_LOGIN}:${KEYS.DATAFORSEO_PASSWORD}`).toString("base64");
    const needles = [KEYS.DATAFORSEO_LOGIN, KEYS.DATAFORSEO_PASSWORD, b64];
    const files = [];
    const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else files.push(p); } };
    walk(S.t.dir);
    assert.ok(files.some((f) => /genesis\.db$/.test(f)) && files.some((f) => /chain\.anchor\.json$/.test(f)), "the log and its anchor were scanned");
    for (const f of files) { const bytes = fs.readFileSync(f).toString("latin1"); for (const k of needles) assert.ok(!bytes.includes(k), `${path.relative(S.t.dir, f)} contains a key`); }
    for (const r of replies) for (const k of needles) assert.ok(!r.text.includes(k), "a reply contains a key");
    S.srv = { stop: async () => {} };
  });
});
