#!/usr/bin/env node
// Export every event as JSONL (chain fields included) for grep-ability and archival.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "../mcp/store.js";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = process.argv[2] || path.join(ROOT, ".genesis", "events.export.jsonl");
const store = openStore(path.join(process.env.GENESIS_STATE_DIR || path.join(ROOT, ".genesis"), "genesis.db"), { readonly: true });
console.log(`${store.exportJsonl(out)} events → ${path.relative(ROOT, out)}`);
