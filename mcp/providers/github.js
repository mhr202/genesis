// GitHub repository search (GET /search/repositories), no token. GitHub allows 10 search requests a minute without
// a token, so Genesis paces itself to one every 6 seconds and honours retry-after / x-ratelimit-reset.
// "last_push" is the repository's pushed_at: the last push to any branch, not necessarily the last commit.
import { requestJson, paced, ProviderError } from "./http.js";

const BASE = "https://api.github.com/search/repositories";
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

export default {
  name: "github",
  title: "GitHub repository search",
  paid: false,
  env: [],
  host: "api.github.com",
  answers: ["existing_alternative", "developers_ask"],
  sends: "one search phrase",
  returns: "how many public repositories match it, and the 5 with the most stars, with open issues, last push date, licence and whether archived",
  cost_per_call_usd: 0,
  limits: "10 search requests a minute without a token (GitHub); Genesis sends at most one every 6 seconds",
  maxTerms: 1,
  fields: ["terms"],
  estimateCost: () => 0,
  async lookup(query, { fetch } = {}) {
    const term = query.terms[0];
    const url = `${BASE}?${new URLSearchParams({ q: `${term} in:name,description`, sort: "stars", order: "desc", per_page: "5" })}`;
    await paced("github", 6000);
    const json = await requestJson("github", url, { fetch, timeout: 10_000, headers: { Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10" } });
    if (n(json?.total_count) === null || !Array.isArray(json?.items)) throw new ProviderError("github", "returned a response without total_count or items", { kind: "malformed" });
    return {
      source_url: url,
      cost_usd: 0,
      values: {
        matching_repositories: n(json.total_count),
        top: json.items.slice(0, 5).map((r) => ({
          name: String(r.full_name ?? "").slice(0, 120), stars: n(r.stargazers_count), open_issues: n(r.open_issues_count),
          last_push: String(r.pushed_at ?? "").slice(0, 10) || null, archived: Boolean(r.archived), license: r.license?.spdx_id ?? null,
          url: typeof r.html_url === "string" && r.html_url.startsWith("https://github.com/") ? r.html_url : null,
        })),
      },
    };
  },
  summarize: (v) => `${(v.matching_repositories ?? 0).toLocaleString("en-US")} matching repositories; most starred: ${v.top?.[0] ? `${v.top[0].name} (${(v.top[0].stars ?? 0).toLocaleString("en-US")} stars, last push ${v.top[0].last_push}${v.top[0].archived ? ", archived" : ""})` : "none"}`,
};
