// DataForSEO, Google Ads search volume, Live mode (paid).
//   POST https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live, Basic auth with the API login and
//   API password from app.dataforseo.com/api-access. One task per call, up to 1,000 keywords per task (Genesis sends
//   at most 20), each at most 80 characters and 10 words.
//   Price on 2026-12-12: $0.09 per Live task, whatever the number of keywords. The cost charged is read from the
//   response's `cost` field. Limit: 12 Live requests a minute per account; Genesis sends at most one every 5 seconds.
import { requestJson, paced, ProviderError } from "./http.js";

const URL_LIVE = "https://api.dataforseo.com/v3/keywords_data/google_ads/search_volume/live";
export const PRICE_PER_CALL_USD = 0.09;
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
// The United States code is confirmed in DataForSEO's location list; other countries go by English name.
const LOCATION_CODES = { US: 2840 };
const countryName = (iso) => { try { return new Intl.DisplayNames(["en"], { type: "region" }).of(iso); } catch { return null; } };

const credentials = (env) => ({ login: String(env.DATAFORSEO_LOGIN ?? ""), password: String(env.DATAFORSEO_PASSWORD ?? "") });

function refusal(code, message, cost) {
  const c = Number(code), msg = String(message ?? "").slice(0, 100);
  if (c === 40200 || c === 40210) return new ProviderError("dataforseo", "says the account is out of funds; add funds at app.dataforseo.com", { kind: "funds", costUsd: cost });
  if (c === 40202 || c === 40209) return new ProviderError("dataforseo", `refused: rate limit reached (code ${c})`, { kind: "rate_limited", waitS: 5, costUsd: cost });
  if (c === 40203) return new ProviderError("dataforseo", "refused: the daily cost limit set in your DataForSEO dashboard is reached", { kind: "funds", costUsd: cost });
  if (c === 40100 || c === 40101) return new ProviderError("dataforseo", "refused the credentials; check DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD in .env", { kind: "auth", costUsd: cost });
  return new ProviderError("dataforseo", `refused the request (code ${Number.isFinite(c) ? c : "unknown"}${msg ? `: ${msg}` : ""})`, { kind: "refused", costUsd: cost });
}

export default {
  name: "dataforseo",
  title: "DataForSEO Google Ads search volume",
  paid: true,
  env: ["DATAFORSEO_LOGIN", "DATAFORSEO_PASSWORD"],
  host: "api.dataforseo.com",
  answers: ["search_demand", "advertiser_spend"],
  sends: "1 to 20 keywords, a country and a language",
  returns: "for each keyword: average monthly Google searches, cost per click in USD, advertiser competition, and the last 12 months of searches",
  cost_per_call_usd: PRICE_PER_CALL_USD,
  limits: "12 Live requests a minute per account (DataForSEO); Genesis sends at most one every 5 seconds",
  maxTerms: 20,
  fields: ["terms", "country", "language"],
  estimateCost: () => PRICE_PER_CALL_USD,
  // Values to scrub from anything recorded: the login, the password, and the Basic-auth token made from them.
  secrets(env = process.env) {
    const { login, password } = credentials(env);
    return [login, password, login && password ? Buffer.from(`${login}:${password}`).toString("base64") : ""].filter((s) => s.length >= 4);
  },
  async lookup(query, { fetch, env = process.env } = {}) {
    const { login, password } = credentials(env);
    if (!login || !password) throw new ProviderError("dataforseo", "has no login and password in .env", { kind: "auth" });
    const iso = String(query.country ?? "US").toUpperCase(), language = String(query.language ?? "en").toLowerCase();
    const where = LOCATION_CODES[iso] ? { location_code: LOCATION_CODES[iso] } : countryName(iso) && countryName(iso) !== iso ? { location_name: countryName(iso) } : null;
    if (!where) throw new ProviderError("dataforseo", `does not know the country "${iso}"; use a two-letter ISO code such as US or GB`, { kind: "refused" });
    const body = JSON.stringify([{ keywords: query.terms, ...where, language_code: language, search_partners: false }]);
    await paced("dataforseo", 5000);
    const check = (json) => {
      const cost = n(json?.cost);
      if (json?.status_code !== undefined && n(json.status_code) !== 20000) return refusal(json.status_code, json.status_message, cost);
      const t = json?.tasks?.[0];
      if (t && n(t.status_code) !== 20000) return refusal(t.status_code, t.status_message, cost ?? n(t.cost));
      return null;
    };
    const json = await requestJson("dataforseo", URL_LIVE, {
      method: "POST", fetch, timeout: 20_000, paid: true, check, body,
      headers: { Authorization: `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`, "Content-Type": "application/json" },
    });
    const task = json?.tasks?.[0], cost = n(json?.cost) ?? n(task?.cost);
    if (!task || !Array.isArray(task.result) || cost === null) throw new ProviderError("dataforseo", "returned a response without a task result or a cost", { kind: "malformed", chargeUnknown: cost === null, costUsd: cost });
    return {
      source_url: URL_LIVE,
      cost_usd: cost,
      values: {
        country: iso, language,
        keywords: task.result.slice(0, 20).map((r) => ({
          keyword: String(r.keyword ?? "").slice(0, 80), searches_per_month: n(r.search_volume), cpc_usd: n(r.cpc),
          competition: r.competition ?? null, competition_index: n(r.competition_index),
          trend: (Array.isArray(r.monthly_searches) ? r.monthly_searches : []).slice(0, 12)
            .map((m) => ({ month: `${m.year}-${String(m.month).padStart(2, "0")}`, searches: n(m.search_volume) })).sort((a, b) => a.month.localeCompare(b.month)),
        })),
      },
    };
  },
  summarize: (v) => (v.keywords ?? []).slice(0, 3).map((k) => `"${k.keyword}": ${k.searches_per_month === null ? "no data" : `${k.searches_per_month.toLocaleString("en-US")} searches a month`}${k.cpc_usd !== null ? `, CPC $${k.cpc_usd.toFixed(2)}` : ""}${k.competition ? `, competition ${k.competition}` : ""}`).join("; ")
    + ((v.keywords ?? []).length > 3 ? `; and ${v.keywords.length - 3} more` : "") + ` (${v.country})`,
};
