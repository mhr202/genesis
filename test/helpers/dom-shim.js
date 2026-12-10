// Phase 4.9 §8: a dependency-free DOM for testing dashboard/mission.js.
//
// mission.js is a plain ES module with no exports: it reads the six element ids that mission.html declares and
// calls boot() at import time. The Phase 4.9 mandate asks for "lightweight tests compatible with the existing
// vanilla JavaScript architecture" and forbids introducing a frontend framework to test the UI. So rather than
// pull in a browser emulator, this file implements exactly the DOM surface mission.js actually touches — the
// inventory is 14 names: createElement, createTextNode, getElementById, append, replaceChildren, setAttribute,
// addEventListener, textContent, className, value, checked, focus, firstChild, matches — plus fetch,
// EventSource, location, history and window. Nothing else is stubbed, which is the point: if mission.js starts
// using a DOM API this file does not have, the test fails loudly instead of silently rendering nothing.
//
// The element tree is inspectable, so a test can assert on the text a founder would actually see.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// The one sentence /api/event serves for a row the timeline does not cover. Imported rather than copied so the
// default route cannot drift from what the server actually says. (mcp/missioncontrol.js is safe to import;
// mcp/actions.js is not — it connects an MCP stdio transport at module scope.)
import { EVENT_NOT_IN_TIMELINE } from "../../mcp/missioncontrol.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MISSION_JS = path.resolve(HERE, "..", "..", "dashboard", "mission.js");
export const FIXTURES = path.resolve(HERE, "..", "fixtures", "mission-api");

export const loadFixture = (name) => JSON.parse(fs.readFileSync(path.join(FIXTURES, `${name}.json`), "utf8"));
export const clone = (v) => JSON.parse(JSON.stringify(v));

class Nd {}

class Txt extends Nd {
  constructor(data) { super(); this.nodeType = 3; this.data = String(data); }
  get textContent() { return this.data; }
}

class Elem extends Nd {
  constructor(tag) {
    super();
    this.nodeType = 1;
    this.tagName = String(tag).toUpperCase();
    this.childNodes = [];
    this.attrs = Object.create(null);
    this.listeners = Object.create(null);
    this.className = "";
    this.id = "";
    this.value = "";
    this.checked = false;
    this.focused = false;
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get children() { return this.childNodes.filter((c) => c.nodeType === 1); }
  append(...kids) { for (const k of kids) this.childNodes.push(k instanceof Nd ? k : new Txt(k)); }
  replaceChildren(...kids) { this.childNodes = []; this.append(...kids); }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === "id") this.id = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  focus() { this.focused = true; }
  // "input, select, textarea" is the only selector mission.js passes.
  matches(sel) { return String(sel).split(",").map((s) => s.trim().toUpperCase()).includes(this.tagName); }
  set textContent(v) { this.childNodes = [new Txt(v)]; }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(""); }
  // Test-side helpers. Not DOM API; named so they cannot collide with one.
  _fire(type, ev = {}) {
    const e = { type, target: this, preventDefault() {}, ...ev };
    for (const fn of this.listeners[type] ?? []) fn(e);
    return e;
  }
}

function walk(node, out = []) {
  if (!node || node.nodeType !== 1) return out;
  out.push(node);
  for (const c of node.childNodes) walk(c, out);
  return out;
}

export const textOf = (node) => (node ? node.textContent : "");
export const all = (node) => walk(node);
export const byClass = (node, cls) => walk(node).filter((n) => n.className.split(/\s+/).includes(cls));
export const byTag = (node, tag) => walk(node).filter((n) => n.tagName === tag.toUpperCase());
export const byText = (node, re) => walk(node).filter((n) => re.test(n.textContent));
export const byAttr = (node, k, v) => walk(node).filter((n) => (v === undefined ? k in n.attrs : n.attrs[k] === v));
export const hasText = (node, re) => re.test(textOf(node));

// A controllable stand-in for the browser's EventSource.
class FakeES {
  constructor(url) {
    this.url = String(url);
    this.readyState = 0;
    this.listeners = Object.create(null);
    FakeES.instances.push(this);
  }
  addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); }
  emit(type, data) {
    const ev = { type, data: data === undefined ? undefined : (typeof data === "string" ? data : JSON.stringify(data)) };
    for (const fn of this.listeners[type] ?? []) fn(ev);
  }
  open() { this.readyState = 1; this.emit("open"); }
  drop() { this.readyState = 2; this.emit("error"); }
  reconnecting() { this.readyState = 0; this.emit("error"); }
}
FakeES.instances = [];

/**
 * Install the DOM, fetch and EventSource globals, then import a FRESH instance of mission.js (the cache-busting
 * query gives every test its own module instance, so module-level state cannot leak between tests).
 *
 * `routes` maps a pathname to either a value (served as 200 JSON) or a function(params, url) returning
 * { status, body } — which is how the auth-failure and empty-store tests are expressed.
 */
export async function mount({ routes = {}, hash = "", now = null } = {}) {
  const page = new Elem("body");
  const ids = {};
  for (const [tag, id] of [["div", "view"], ["nav", "tabs"], ["div", "meta"], ["span", "conn"],
    ["span", "connText"], ["select", "sprint"], ["div", "staleBanner"]]) {
    const n = new Elem(tag);
    n.setAttribute("id", id);
    ids[id] = n;
    page.append(n);
  }

  const calls = [];
  const doc = {
    createElement: (t) => new Elem(t),
    createTextNode: (d) => new Txt(d),
    getElementById: (id) => ids[id] ?? walk(page).find((n) => n.id === id) ?? null,
    listeners: Object.create(null),
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    _fire(type, ev = {}) { for (const fn of this.listeners[type] ?? []) fn({ type, preventDefault() {}, target: new Elem("div"), ...ev }); },
  };

  const win = {
    listeners: Object.create(null),
    addEventListener(type, fn) { (this.listeners[type] ??= []).push(fn); },
    _fire(type) { for (const fn of this.listeners[type] ?? []) fn({ type }); },
  };
  const loc = { hash: hash ? (hash.startsWith("#") ? hash : `#${hash}`) : "" };
  const hist = { pushState: (_s, _t, url) => { loc.hash = String(url).startsWith("#") ? String(url) : `#${String(url).split("#")[1] ?? ""}`; } };

  async function fakeFetch(url, init) {
    const u = new URL(String(url), "http://mission.test");
    const params = Object.fromEntries(u.searchParams);
    calls.push({ path: u.pathname, params, url: String(url), init });
    const r = routes[u.pathname];
    if (r === undefined) return { ok: false, status: 404, json: async () => ({ error: "NOT_FOUND", detail: `no route ${u.pathname}` }) };
    const out = typeof r === "function" ? await r(params, u) : { status: 200, body: r };
    const status = out.status ?? 200;
    return { ok: status >= 200 && status < 300, status, json: async () => (out.throwOnJson ? Promise.reject(new Error("bad json")) : out.body) };
  }

  const saved = {};
  const set = (k, v) => { saved[k] = { had: k in globalThis, was: globalThis[k] }; globalThis[k] = v; };
  set("document", doc);
  set("window", win);
  set("location", loc);
  set("history", hist);
  set("fetch", fakeFetch);
  set("EventSource", FakeES);
  set("Node", Nd);
  if (now != null) { saved.__now = { had: true, was: Date.now }; Date.now = () => now; }

  // mission.js schedules one module-level interval (the "as of" age ticker). Capture it during the import only,
  // so the test can clear it afterwards and the test process can still exit.
  FakeES.instances.length = 0;
  const intervals = [];
  const realSetInterval = globalThis.setInterval;
  globalThis.setInterval = (fn, ms, ...rest) => { const t = realSetInterval(fn, ms, ...rest); t.unref?.(); intervals.push(t); return t; };
  try {
    await import(`file://${MISSION_JS}?p49=${Math.random()}`);
  } finally {
    globalThis.setInterval = realSetInterval;
  }

  const harness = {
    page, ids, doc, win, loc, hist, calls,
    view: ids.view, tabs: ids.tabs, meta: ids.meta, conn: ids.conn, connText: ids.connText,
    sprint: ids.sprint, banner: ids.staleBanner,
    streams: FakeES.instances,
    stream: () => FakeES.instances.at(-1) ?? null,
    viewText: () => textOf(ids.view),
    // boot() is async and fires several awaits; settle the microtask queue and any 0 ms timers.
    settle: async (ms = 0) => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, ms)); },
    clickText: (re) => {
      const b = byTag(ids.view, "button").find((n) => re.test(n.textContent)) ?? byTag(page, "button").find((n) => re.test(n.textContent));
      if (!b) throw new Error(`no button matching ${re}`);
      b._fire("click");
      return b;
    },
    // mission.js answers a reconnect by re-reading the store (C7), so a test that drops the stream and ends can
    // leave a fetch continuation in flight. Letting it land before the globals are pulled out means a late
    // repaint fails loudly inside the test rather than as an unhandled rejection after it.
    cleanup: async () => {
      for (const t of intervals) clearInterval(t);
      for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
      for (const [k, v] of Object.entries(saved)) {
        if (k === "__now") { Date.now = v.was; continue; }
        if (v.had) globalThis[k] = v.was; else delete globalThis[k];
      }
    },
  };
  await harness.settle();
  return harness;
}

// The seven collection endpoints plus the three detail endpoints, served from the captured fixtures. A test
// overrides only the route it is about.
export function defaultRoutes(over = {}) {
  const threads = loadFixture("threads");
  const base = {
    "/api/sprints": loadFixture("sprints"),
    "/api/overview": loadFixture("overview"),
    "/api/directory": loadFixture("directory"),
    "/api/threads": (p) => ({ status: 200, body: p.thread ? loadFixture("thread") : threads }),
    "/api/timeline": loadFixture("timeline"),
    "/api/artifacts": loadFixture("artifacts"),
    "/api/attention": loadFixture("attention"),
    "/api/message": loadFixture("message"),
    "/api/artifact": loadFixture("artifact"),
    // Phase 4.9 D-H5: the eleventh route, which resolves one cited event id. An id that is a timeline entry's own
    // id answers the covered shape; any other well-formed id answers the uncovered shape — the row plus the
    // server's note — which is the realistic case for the refs in the timeline fixture, since all 19 of its event
    // UUIDs are gate rows the timeline does not cover. A malformed id is a 400, as dashboard/server.js's ID_RE
    // makes it. A test that needs a different answer overrides this route.
    "/api/event": (p) => {
      const id = String(p.id ?? "");
      if (!/^[A-Za-z0-9][A-Za-z0-9:._@-]{0,120}$/.test(id)) return { status: 400, body: { error: "BAD_REQUEST", detail: "invalid id" } };
      const hit = loadFixture("timeline").entries.find((e) => e.event_id === id);
      if (hit) return { status: 200, body: { sprint: p.sprint ?? null, event_id: id, seq: hit.seq, covered_by_timeline: true,
        entry: hit, event: { id, seq: hit.seq, kind: "lifecycle", ts: hit.ts, payload: { event: hit.event } }, note: null } };
      return { status: 200, body: { sprint: p.sprint ?? null, event_id: id, seq: 4242, covered_by_timeline: false, entry: null,
        event: { id, seq: 4242, kind: "gate", action: "deploy_site", ts: "2026-11-02T09:15:00.000Z", payload: { level: "founder", decision: "allow" } },
        note: EVENT_NOT_IN_TIMELINE } };
    },
  };
  return { ...base, ...over };
}
