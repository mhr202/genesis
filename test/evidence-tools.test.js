// Phase 4.9 maintenance: the evidence drivers under docs/audits/evidence/tools/ are the only way a milestone's
// runtime claims can be re-derived, and one of them shipped unrunnable. phase45-demo.mjs as committed in
// 7b3de45 referenced REGISTRY_ROOT without declaring it, so it died with a ReferenceError before spawning the
// session it was supposed to drive, and nothing in the suite noticed — a `node --check` passes on it, because
// an undeclared reference is a runtime error, not a syntax error.
//
// These tests therefore do two different things. They parse every tool (cheap, catches typos in all eight),
// and they actually RUN the two headless drivers far enough to execute the spawn line, with a stub standing in
// for the `claude` binary so no model is invoked and no event is written. Reaching the spawn is the whole
// point: that is the line the Phase 4.5 defect sat on.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PROJECT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TOOLS = path.join(PROJECT, "docs", "audits", "evidence", "tools");

// A stub that outlives the driver's first stdin write and then exits, so the driver's own exit handler runs.
function stubClaude(dir) {
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin, { recursive: true });
  const f = path.join(bin, "claude");
  fs.writeFileSync(f, "#!/bin/sh\n# Phase 4.9 test stub: never contacts a model.\nsleep 0.5\nexit 0\n");
  fs.chmodSync(f, 0o755);
  return bin;
}

function runDriver(tool, args, dir) {
  const bin = stubClaude(dir);
  return spawnSync(process.execPath, [path.join(TOOLS, tool), ...args], {
    cwd: PROJECT,
    encoding: "utf8",
    timeout: 30_000,
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, QUIET_MS: "500", MAX_MIN: "1", MODEL: "stub" },
  });
}

describe("evidence tools — every driver and exporter parses", () => {
  const tools = fs.readdirSync(TOOLS).filter((f) => f.endsWith(".mjs")).sort();

  test("there are tools to check", () => {
    assert.ok(tools.length >= 8, `expected the eight recorded evidence tools, saw ${tools.length}`);
  });

  for (const t of tools) {
    test(`${t} parses`, () => {
      execFileSync(process.execPath, ["--check", path.join(TOOLS, t)], { stdio: "pipe" });
    });
  }
});

describe("evidence tools — the headless drivers reach their spawn", () => {
  // phase45-demo.mjs is the file the Phase 4.9 mandate named; phase48-demo.mjs is its descendant and carries
  // the same declaration, so both are pinned here and a future copy that drops it again fails this test.
  const drivers = [
    { tool: "phase45-demo.mjs", ok: ["A"], bad: [], usage: "usage: node phase45-demo.mjs" },
    { tool: "phase48-demo.mjs", ok: [], bad: null, usage: "usage: node phase48-demo.mjs" },
  ];

  for (const d of drivers) {
    test(`${d.tool} runs past the spawn without a ReferenceError`, (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p49-evtool-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const demo = path.join(dir, "demo");
      const r = runDriver(d.tool, [...d.ok, demo], dir);

      assert.equal(r.error, undefined, String(r.error));
      const all = `${r.stdout ?? ""}${r.stderr ?? ""}`;
      assert.ok(!/ReferenceError/.test(all), `driver raised a ReferenceError:\n${all}`);
      assert.equal(r.status, 0, `exit ${r.status} signal ${r.signal}\n${all}`);

      // The spawn line is the one that used to throw, and it is the line that logs the registry root.
      const logFile = path.join(demo, "driver.log");
      assert.ok(fs.existsSync(logFile), "driver.log was never written");
      const log = fs.readFileSync(logFile, "utf8");
      assert.match(log, /GENESIS_REGISTRY_ROOT /, "the spawn-line log entry is missing");
      assert.match(log, new RegExp(`GENESIS_REGISTRY_ROOT ${PROJECT.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
        "GENESIS_REGISTRY_ROOT must be the shared project root, as both drivers' comments state");
      assert.match(log, /claude exited/, "the driver never observed its child exit");

      // The run must not have touched the shared registry or agent tree.
      assert.ok(!/REGISTRY CHANGED BY THIS RUN/.test(log), `the stubbed run mutated the shared registry:\n${log}`);
      assert.match(log, /registry unchanged by this run/);
    });

    test(`${d.tool} still refuses a missing argument`, () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p49-evtool-usage-"));
      try {
        const r = runDriver(d.tool, d.bad ?? [], dir);
        assert.equal(r.status, 2, `expected the usage guard to exit 2, got ${r.status}`);
        assert.ok(`${r.stderr}`.includes(d.usage), `usage line missing from stderr: ${r.stderr}`);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});
