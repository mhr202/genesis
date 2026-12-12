// npm: package search (registry.npmjs.org/-/v1/search) and last month's download counts (api.npmjs.org/downloads).
// No key. Bulk download queries take up to 128 unscoped packages; scoped ones are asked one at a time, as the npm
// docs require. No published rate limit; Genesis paces itself to two requests a second.
import { requestJson, paced, ProviderError } from "./http.js";

const SEARCH = "https://registry.npmjs.org/-/v1/search";
const DOWNLOADS = "https://api.npmjs.org/downloads/point/last-month/";
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
const NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;

export default {
  name: "npm",
  title: "npm package search and downloads",
  paid: false,
  env: [],
  host: "registry.npmjs.org, api.npmjs.org",
  answers: ["existing_alternative", "developers_ask"],
  sends: "one search phrase, then the names of the packages it found",
  returns: "how many packages match it, and the top 5 with last month's downloads and last publish date",
  cost_per_call_usd: 0,
  limits: "no published limit; Genesis sends at most two requests a second",
  maxTerms: 1,
  fields: ["terms"],
  estimateCost: () => 0,
  async lookup(query, { fetch } = {}) {
    const term = query.terms[0];
    const url = `${SEARCH}?${new URLSearchParams({ text: term, size: "5" })}`;
    await paced("npm", 500);
    const json = await requestJson("npm", url, { fetch, timeout: 10_000 });
    if (n(json?.total) === null || !Array.isArray(json?.objects)) throw new ProviderError("npm", "returned a search response without total or objects", { kind: "malformed" });
    const pkgs = json.objects.slice(0, 5).map((o) => o?.package).filter((p) => p && typeof p.name === "string" && NAME.test(p.name));
    const downloads = new Map();
    const plain = pkgs.filter((p) => !p.name.startsWith("@")).map((p) => p.name);
    if (plain.length) {
      await paced("npm", 500);
      const d = await requestJson("npm", DOWNLOADS + plain.join(","), { fetch, timeout: 10_000 });
      if (plain.length === 1 && n(d?.downloads) !== null) downloads.set(plain[0], n(d.downloads));
      else for (const name of plain) if (n(d?.[name]?.downloads) !== null) downloads.set(name, n(d[name].downloads));
    }
    for (const p of pkgs.filter((x) => x.name.startsWith("@"))) {
      await paced("npm", 500);
      const d = await requestJson("npm", DOWNLOADS + p.name.replace("/", "%2F"), { fetch, timeout: 10_000 });
      if (n(d?.downloads) !== null) downloads.set(p.name, n(d.downloads));
    }
    return {
      source_url: url,
      cost_usd: 0,
      values: {
        matching_packages: n(json.total),
        top: pkgs.map((p) => ({ name: p.name, description: String(p.description ?? "").slice(0, 140), monthly_downloads: downloads.get(p.name) ?? null,
          last_publish: String(p.date ?? "").slice(0, 10) || null, url: `https://www.npmjs.com/package/${p.name}` })),
      },
    };
  },
  summarize: (v) => {
    const best = [...(v.top ?? [])].sort((a, b) => (b.monthly_downloads ?? -1) - (a.monthly_downloads ?? -1))[0];
    return `${(v.matching_packages ?? 0).toLocaleString("en-US")} matching packages; most downloaded of the top 5: ${best ? `${best.name} (${(best.monthly_downloads ?? 0).toLocaleString("en-US")} downloads last month)` : "none"}`;
  },
};
