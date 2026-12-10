// Shared constants and pure helpers used by the store, the MCP server, and the hooks.
// No I/O here, so hooks can import it even when the store is unavailable.
import crypto from "node:crypto";

export const SCHEMA_VERSION = 1;
export const KINDS = ["action", "gate", "feed", "ledger", "lifecycle", "decision", "verification", "system"];
export const MODES = ["simulated", "test", "live"];
export const LIFECYCLES = ["planned", "attempted", "succeeded", "failed"];
export const VERIFICATIONS = ["unverified", "verified", "disputed"];
export const ATTRIBUTIONS = ["hook", "claimed", "system", "legacy"];
export const GATE_LEVELS = ["auto", "gated", "prohibited"];
export const GATE_DECISIONS = ["allow", "ask", "deny"];
export const LEVEL_TO_DECISION = { auto: "allow", gated: "ask", prohibited: "deny" };
// Agent types governed by ADR-002 layer 2 (no code execution, writes only under company/).
export const BUSINESS_AGENTS = ["strategy", "product", "growth", "finance", "ops", "research"];

export const nowIso = () => new Date().toISOString();
export const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

// Deterministic JSON. The value is first round-tripped through JSON so that Dates, Maps,
// class instances and `undefined` collapse exactly as they would when stored; then object keys
// are sorted recursively. Hooks and the server therefore agree byte-for-byte.
export function canonical(value) {
  const v = value === undefined ? null : JSON.parse(JSON.stringify(value));
  return sortedJson(v);
}
function sortedJson(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return "[" + v.map(sortedJson).join(",") + "]";
  return "{" + Object.keys(v).sort().map((k) => JSON.stringify(k) + ":" + sortedJson(v[k])).join(",") + "}";
}

// The id that joins a gate decision (written by the hook) to the action it governed
// (written by the server). Both sides see the same tool name and arguments.
export function correlationId(action, args) {
  const { agent, idempotency_key, ...rest } = args || {};
  if (typeof idempotency_key === "string" && idempotency_key.length) return `idem:${idempotency_key}`;
  return "arg:" + sha256(action + "\n" + canonical(rest)).slice(0, 24);
}

// Binds a gate record to the exact arguments it governed. Computed by the hook over the raw tool_input
// and by the server over the schema-parsed arguments, so the normalisation must erase what zod adds:
// undefined/null values and empty arrays (the only defaults the role-restricted record_* schemas apply).
export function argsFingerprint(args) {
  const { agent, idempotency_key, ...rest } = args || {};
  const kept = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined && v !== null && !(Array.isArray(v) && v.length === 0)));
  return "args:" + sha256(canonical(kept)).slice(0, 24);
}

export function summarizeArgs(args = {}, max = 60) {
  const { agent, idempotency_key, ...rest } = args || {};
  return Object.entries(rest)
    .map(([k, v]) => `${k}=${String(v).slice(0, max).replace(/\n/g, " ")}`)
    .join(", ");
}

const SENSITIVE_KEY = /key|secret|token|password|passwd|card|cvc|cvv|ssn|iban|authorization|bearer/i;
// Redaction for stored request payloads: secrets become hashes, long strings are truncated,
// total size is capped. The log is append-only and exportable; it must never hold a secret.
export function redact(value, { maxString = 500, maxTotal = 20_000 } = {}) {
  const walk = (v, key) => {
    if (typeof v === "string") {
      if (key && SENSITIVE_KEY.test(key) && v.length) return `sha256:${sha256(v).slice(0, 16)}`;
      return v.length > maxString ? `${v.slice(0, 200)}…[${v.length} chars]` : v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, key));
    if (v && typeof v === "object") { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = walk(x, k); return o; }
    return v;
  };
  let out = walk(value === undefined ? null : JSON.parse(JSON.stringify(value)), null);
  if (JSON.stringify(out).length > maxTotal) out = { _truncated: true, keys: Object.keys(out ?? {}) };
  return out;
}
