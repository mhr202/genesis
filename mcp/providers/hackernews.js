// Hacker News search through Algolia's public API (https://hn.algolia.com/api). No key. Algolia's stated limit is
// 10,000 requests an hour per IP; Genesis paces itself to one request a second.
import { requestJson, paced, ProviderError } from "./http.js";

const BASE = "https://hn.algolia.com/api/v1/search";
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

export default {
  name: "hackernews",
  title: "Hacker News search",
  paid: false,
  env: [],
  host: "hn.algolia.com",
  answers: ["developers_ask", "existing_alternative"],
  sends: "one search phrase",
  returns: "how many Hacker News stories match it, and the top 5 by relevance with points, comments and date",
  cost_per_call_usd: 0,
  limits: "10,000 requests an hour per IP (Algolia); Genesis sends at most one a second",
  maxTerms: 1,
  fields: ["terms"],
  estimateCost: () => 0,
  async lookup(query, { fetch } = {}) {
    const term = query.terms[0];
    const url = `${BASE}?${new URLSearchParams({ query: term, tags: "story", hitsPerPage: "5" })}`;
    await paced("hackernews", 1000);
    const json = await requestJson("hackernews", url, { fetch, timeout: 10_000 });
    if (!Array.isArray(json?.hits) || n(json?.nbHits) === null) throw new ProviderError("hackernews", "returned a response without hits or nbHits", { kind: "malformed" });
    return {
      source_url: url,
      cost_usd: 0,
      values: {
        matching_stories: n(json.nbHits),
        top: json.hits.slice(0, 5).map((h) => ({
          title: String(h.title ?? "").slice(0, 160), points: n(h.points), comments: n(h.num_comments),
          date: String(h.created_at ?? "").slice(0, 10) || null, url: h.objectID ? `https://news.ycombinator.com/item?id=${encodeURIComponent(h.objectID)}` : null,
        })),
      },
    };
  },
  summarize: (v) => `${(v.matching_stories ?? 0).toLocaleString("en-US")} matching stories; top: ${v.top?.[0] ? `"${v.top[0].title}" (${v.top[0].points ?? 0} points, ${v.top[0].comments ?? 0} comments, ${v.top[0].date})` : "none"}`,
};
