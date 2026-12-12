// Stack Exchange question search (GET /2.3/search/advanced), no key. Without a key the quota is 300 requests a day
// per IP. Genesis sends at most one request a second, obeys the `backoff` field, and treats error 502
// (throttle_violation) as a rate-limit refusal. Responses are always compressed; Node's fetch decompresses them.
import { requestJson, paced, holdUntil, ProviderError } from "./http.js";

const BASE = "https://api.stackexchange.com/2.3/search/advanced";
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const unescape = (s) => String(s ?? "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'");

export default {
  name: "stackexchange",
  title: "Stack Exchange question search",
  paid: false,
  env: [],
  host: "api.stackexchange.com",
  answers: ["developers_ask"],
  sends: "one search phrase and the site to search (stackoverflow unless another is named)",
  returns: "the top 5 matching questions with score, answers, views and date, and whether there are more",
  cost_per_call_usd: 0,
  limits: "300 requests a day per IP without a key (Stack Exchange); Genesis sends at most one a second and obeys backoff",
  maxTerms: 1,
  fields: ["terms", "site"],
  estimateCost: () => 0,
  async lookup(query, { fetch } = {}) {
    const term = query.terms[0], site = query.site ?? "stackoverflow";
    const url = `${BASE}?${new URLSearchParams({ order: "desc", sort: "relevance", q: term, site, pagesize: "5" })}`;
    await paced("stackexchange", 1000);
    const check = (json) => {
      if (n(json?.backoff)) holdUntil("stackexchange", Date.now() + n(json.backoff) * 1000);
      if (json?.error_id === 502 || json?.error_name === "throttle_violation") return new ProviderError("stackexchange", "refused: rate limit reached (throttle_violation)", { kind: "rate_limited", waitS: n(json.backoff) ?? 30 });
      if (json?.error_id) return new ProviderError("stackexchange", `refused the request (${String(json.error_name ?? json.error_id).slice(0, 60)})`, { kind: "refused" });
      return null;
    };
    const json = await requestJson("stackexchange", url, { fetch, timeout: 10_000, headers: { "Accept-Encoding": "gzip" }, check });
    if (!Array.isArray(json?.items)) throw new ProviderError("stackexchange", "returned a response without items", { kind: "malformed" });
    return {
      source_url: url,
      cost_usd: 0,
      values: {
        site,
        more_results: Boolean(json.has_more),
        quota_remaining: n(json.quota_remaining),
        top: json.items.slice(0, 5).map((q) => ({
          title: unescape(q.title).slice(0, 160), score: n(q.score), answers: n(q.answer_count), views: n(q.view_count), answered: Boolean(q.is_answered),
          date: n(q.creation_date) ? new Date(n(q.creation_date) * 1000).toISOString().slice(0, 10) : null,
          url: typeof q.link === "string" && q.link.startsWith("https://") ? q.link : null,
        })),
      },
    };
  },
  summarize: (v) => {
    const views = (v.top ?? []).reduce((t, q) => t + (q.views ?? 0), 0);
    return `${(v.top ?? []).length} top questions on ${v.site}${v.more_results ? " (more exist)" : ""} with ${views.toLocaleString("en-US")} views between them; top: ${v.top?.[0] ? `"${v.top[0].title}" (${v.top[0].answers ?? 0} answers, ${v.top[0].date})` : "none"}`;
  },
};
