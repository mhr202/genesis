#!/usr/bin/env node
// Independent check of recorded research findings: for every `source` evidence item, fetch the
// URL and test whether the recorded excerpt (or most of its words) actually appears in the page.
// Output is a table; nothing is written to the store.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "../mcp/store.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sprintId = process.argv[2];
const store = openStore(path.join(process.env.GENESIS_STATE_DIR || path.join(ROOT, ".genesis"), "genesis.db"), { readonly: true });
const findings = store.events({ kind: "action", limit: 100000 }).filter((e) => e.action === "record_research" && e.lifecycle === "succeeded" && (!sprintId || e.sprint_id === sprintId));
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9$%.]+/g, " ").trim();
const rows = [];
for (const f of findings) {
  const r = f.payload.request_echo;
  for (const s of r.source_details ?? []) {
    let status = "ERR", match = null, note = "";
    try {
      const res = await fetch(s.url, { redirect: "follow", signal: AbortSignal.timeout(20000), headers: { "User-Agent": "Mozilla/5.0 (Genisis source check)" } });
      status = String(res.status);
      const html = await res.text();
      const textBody = norm(html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " "));
      if (s.excerpt) {
        const words = norm(s.excerpt).split(" ").filter((w) => w.length > 3);
        const hit = words.filter((w) => textBody.includes(w)).length;
        match = words.length ? Math.round((100 * hit) / words.length) : null;
        if (textBody.includes(norm(s.excerpt))) note = "exact";
      }
    } catch (e) { note = e.name === "TimeoutError" ? "timeout" : e.message.slice(0, 40); }
    rows.push({ claim: r.claim.slice(0, 60), status: r.status, url: s.url.slice(0, 70), http: status, excerpt_words_found: match === null ? "-" : match + "%", note });
  }
}
console.log(`findings: ${findings.length}; sources checked: ${rows.length}`);
console.table(rows);
const weak = rows.filter((x) => x.http !== "200" || (x.excerpt_words_found !== "-" && parseInt(x.excerpt_words_found) < 60));
console.log(`sources needing attention (non-200 or <60% excerpt words found): ${weak.length}`);
store.close();
