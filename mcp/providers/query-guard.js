// What may leave the machine in a data lookup: keywords and short search phrases only. Never the idea sentence,
// the founder profile, file contents or anything from the store. Every check here runs before any request.
export const MAX_TERM_CHARS = 80;
export const MAX_TERM_WORDS = 6;
export const MAX_TERMS = 20;

const STOP = new Set("a an the and or for of to in on at by with from into my our your their is are be that this it its as per via who what which how why we you i me us them they".split(" "));
const words = (s) => String(s).toLowerCase().normalize("NFKC").split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const meaningful = (ws) => ws.filter((w) => w.length > 2 && !STOP.has(w));
// Longest run of consecutive words the two texts share.
function sharedRun(a, b) {
  let best = 0;
  for (let i = 0; i < a.length; i++) for (let j = 0; j < b.length; j++) {
    let k = 0; while (i + k < a.length && j + k < b.length && a[i + k] === b[j + k]) k++;
    if (k > best) best = k;
  }
  return best;
}

// One term: refusal reason, or null when it may be sent.
export function termRefusal(term, { idea = "", profileTexts = [] } = {}) {
  if (typeof term !== "string") return "each term must be text";
  const t = term.trim();
  if (!t) return "a term is empty";
  if (t.length > MAX_TERM_CHARS) return `"${t.slice(0, 30)}…" is longer than ${MAX_TERM_CHARS} characters; send short keywords`;
  if (/[\r\n\t]/.test(t)) return "a term contains a line break; send one short phrase per term";
  if (/@/.test(t)) return `"${t}" looks like an email address or handle; send keywords only`;
  if (/:\/\/|www\.|\.(com|org|net|io|dev|app|co)\b/i.test(t)) return `"${t}" looks like a web address; send keywords only`;
  if (/[\\/]/.test(t)) return `"${t}" looks like a file path; send keywords only`;
  if (/[.!?;:,"“”()[\]{}<>|=*$%^~`]/.test(t.replace(/(\p{L})\.(?=\p{L})/gu, "$1"))) return `"${t}" contains sentence punctuation; send keywords, not a sentence`;
  if (/\d{6,}/.test(t)) return `"${t}" contains a long number; send keywords only`;
  if (/\b[0-9a-f]{12,}\b/i.test(t) || /\b[0-9a-f]{8}-[0-9a-f]{4}-/i.test(t)) return `"${t}" looks like an id from the record; send keywords only`;
  const ws = words(t);
  const iw = words(idea), im = new Set(meaningful(iw)), tm = meaningful(ws);
  if (iw.length >= 3) {
    if (sharedRun(ws, iw) >= Math.min(5, iw.length))
      return `"${t}" repeats the idea sentence; send 1 to ${MAX_TERM_WORDS} keywords instead`;
    if (im.size >= 3 && tm.length >= 3 && tm.filter((w) => im.has(w)).length / im.size >= 0.75)
      return `"${t}" restates the idea sentence; send 1 to ${MAX_TERM_WORDS} keywords instead`;
  }
  for (const p of profileTexts) {
    const pw = words(p);
    if (pw.length >= 2 && pw.join(" ") === ws.join(" ")) return `"${t}" is an answer from the founder profile; the profile never leaves the machine`;
    if (pw.length >= 3 && sharedRun(ws, pw) >= 3) return `"${t}" repeats part of the founder profile; the profile never leaves the machine`;
  }
  if (ws.length > MAX_TERM_WORDS) return `"${t}" has ${ws.length} words; send at most ${MAX_TERM_WORDS} words per term`;
  return null;
}

// All terms of one lookup. Returns { terms (trimmed, de-duplicated), errors }.
export function checkTerms(terms, ctx = {}) {
  const errors = [];
  if (!Array.isArray(terms) || terms.length === 0) return { terms: [], errors: ["send at least one term"] };
  if (terms.length > MAX_TERMS) errors.push(`send at most ${MAX_TERMS} terms in one lookup`);
  const out = [];
  for (const term of terms) { const r = termRefusal(term, ctx); if (r) errors.push(r); else if (!out.includes(term.trim())) out.push(term.trim()); }
  return { terms: out, errors };
}

// The founder profile's free-text answers, which must never be sent.
export function profileTexts(profile) {
  if (!profile || typeof profile !== "object") return [];
  const list = [];
  for (const k of ["fields", "reach", "income_goal", "country", "skills_note", "wont_do_note"]) {
    const v = profile[k];
    for (const x of Array.isArray(v) ? v : [v]) if (typeof x === "string" && x.trim() && !/^nobody yet$/i.test(x.trim())) list.push(x);
  }
  return list;
}
