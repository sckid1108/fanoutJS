import type { EngineDefinition, EngineId, RawEngineHit } from "../types.js";
import { adapter, json, params, rows, type Lookup } from "./discovery.js";
import { EngineBlockedError } from "./open-api-engines.js";

const ceilings = { brave: 1000, exa: 2500, tavily: 1000, pexels: 20000, pixabay: 1000 };
export type Account = keyof typeof ceilings;
export interface UsageStore {
  /** Atomically reserve one request before any provider I/O, or refuse. */
  reserve(account: Account, utcMonth: string, limit: number): boolean;
  used(account: Account, utcMonth: string): number;
  getImages?(key: string): RawEngineHit[] | undefined;
  putImages?(key: string, hits: RawEngineHit[]): void;
}
export interface ProviderOptions {
  accounts?: Partial<Record<Account, { key: string; monthlyLimit?: number }>>;
  usage?: UsageStore;
  /** A trusted, operator-configured instance with JSON enabled. No public instance auto-discovery. */
  searxng?: { endpoint: string; engines?: string[]; imageEngines?: string[] };
}

const month = () => new Date().toISOString().slice(0, 7);
const denyRedirect = () => { throw new Error("Provider redirects are disabled"); };

export function configureProviders(options: ProviderOptions = {}) {
  const definitions: EngineDefinition[] = [];
  const limits = new Map<Account, number>();
  const store = options.usage;
  const snapshots = () => Array.from(limits, ([provider, limit]) => ({
    provider, limit, month: month(), used: store!.used(provider, month())
  }));
  function keyed(id: EngineId, account: Account, image: boolean, safe: boolean, build: (key: string) => Lookup) {
    const config = options.accounts?.[account];
    if (!config) return;
    const limit = config.monthlyLimit ?? ceilings[account];
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > ceilings[account] || !store ||
      !config.key?.trim() || /[\r\n]/.test(config.key)) throw new Error("Invalid " + account + " credentials, quota or usage store");
    if (account === "pixabay" && (!store.getImages || !store.putImages)) throw new Error("Pixabay needs a 24-hour cache");
    limits.set(account, limit);
    const key = config.key.trim();
    const def = adapter(id, image ? "images" : "general", build(key), safe, true);
    const fetch = def.search;
    def.search = async (q, ctx) => {
      if (!ctx.transport.supportsRedirectHooks) throw new Error("Keyed searches require redirect enforcement");
      const cacheKey = JSON.stringify([q, ctx.maxPerEngine, ctx.safeSearch === false ? "off" : true]);
      if (account === "pixabay") {
        const saved = store.getImages!(cacheKey);
        if (saved) return saved;
      }
      if (ctx.signal?.aborted) throw new Error("Search cancelled");
      if (!store.reserve(account, month(), limit)) throw new Error(account + " monthly request limit reached");
      try {
        const hits = await fetch(q, ctx);
        // Never return an echoed credential or an upstream error body to a tool or cache.
        if (JSON.stringify(hits).includes(key)) throw new Error("Invalid provider response");
        if (account === "pixabay") store.putImages!(cacheKey, hits);
        return hits;
      } catch (err) {
        if (err instanceof EngineBlockedError) throw new EngineBlockedError(id, err.status, "provider unavailable", err.retryAfterMs);
        throw new Error(id + " request failed");
      }
    };
    definitions.push(def);
  }

  for (const image of [false, true]) {
    keyed(image ? "brave_api_images" : "brave_api", "brave", image, true, key => async (q, ctx, n) => {
      const data = await json(ctx, "https://api.search.brave.com/res/v1/" + (image ? "images" : "web") + "/search?" +
        params({ q, count: n, safesearch: ctx.safeSearch === false ? "off" : "strict", search_lang: ctx.language?.split("-")[0] || "en" }),
        { headers: { "X-Subscription-Token": key }, onRedirectHop: denyRedirect });
      return rows(image ? data.results : data.web?.results).map(r => ({
        title: r.title, url: r.url, snippet: r.description, mediaUrl: r.properties?.url, thumbnailUrl: r.thumbnail?.src
      }));
    });
  }
  keyed("exa", "exa", false, false, key => async (q, ctx, n) => rows((await json(ctx, "https://api.exa.ai/search", {
    method: "POST", headers: { "Content-Type": "application/json", "x-api-key": key }, onRedirectHop: denyRedirect,
    body: JSON.stringify({ query: q, type: "lite", numResults: Math.min(10, n) })
  })).results).map(r => ({ url: r.url, title: r.title, snippet: r.highlights?.join(" ") || r.text, author: r.author, publishedAt: r.publishedDate })));
  keyed("tavily", "tavily", false, false, key => async (q, ctx, n) => rows((await json(ctx, "https://api.tavily.com/search", {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + key }, onRedirectHop: denyRedirect,
    body: JSON.stringify({ query: q, search_depth: "basic", max_results: n })
  })).results).map(r => ({ url: r.url, title: r.title, snippet: r.content })));
  keyed("pexels", "pexels", true, false, key => async (q, ctx, n) => rows((await json(ctx,
    "https://api.pexels.com/v1/search?" + params({ query: q, per_page: n }),
    { headers: { Authorization: key }, onRedirectHop: denyRedirect })).photos).map(r => ({
      url: r.url, title: r.alt, author: r.photographer, snippet: "Photo by " + r.photographer + " on Pexels", mediaUrl: r.src?.large, thumbnailUrl: r.src?.medium
    })));
  keyed("pixabay", "pixabay", true, true, key => async (q, ctx, n) => rows((await json(ctx,
    "https://pixabay.com/api/?" + params({ key, q, per_page: Math.max(n, 3), safesearch: ctx.safeSearch === false ? "false" : "true" }),
    { onRedirectHop: denyRedirect })).hits).map(r => ({
      title: r.tags, url: r.pageURL, author: r.user, snippet: "Image by " + r.user + " on Pixabay", mediaUrl: r.webformatURL, thumbnailUrl: r.previewURL
    })));

  if (options.searxng) {
    const url = new URL(options.searxng.endpoint);
    if (url.username || url.password || url.search || url.hash || !["https:", "http:"].includes(url.protocol))
      throw new Error("Use a SearXNG search endpoint without credentials or query parameters");
    if (url.pathname === "/") url.pathname = "/search";
    for (const image of [false, true]) {
      const names = image ? options.searxng.imageEngines : options.searxng.engines;
      if (names?.some(s => !s.trim() || /[,\r\n]/.test(s))) throw new Error("Invalid SearXNG engine name");
      const engines = names?.join(",");
      definitions.push(adapter(image ? "searxng_images" : "searxng", image ? "images" : "general", async (q, ctx, n) => {
        // SearXNG supports query directives. Do not let untrusted prompts change the configured engines.
        if (/(^|\s)[!:][^\s]/.test(q)) throw new Error("SearXNG directives are disabled");
        const data = await json(ctx, url.href + "?" + params({
          q, format: "json", language: ctx.language || "auto",
          ...(ctx.safeSearch === false ? { safesearch: "0" } : {}),
          ...(engines ? { engines } : { categories: image ? "images" : "general" })
        }), { onRedirectHop: denyRedirect });
        if (data.unresponsive_engines?.length) ctx.reportPartialFailure?.("Some SearXNG engines did not respond");
        return rows(data.results).filter(r => !image || r.img_src).slice(0, n).map(r => ({
          title: r.title, url: r.url, snippet: r.content, mediaUrl: image ? r.img_src : undefined, thumbnailUrl: image ? r.thumbnail_src : undefined,
          metadata: { upstream: String(r.engine || "searxng") }
        }));
      }));
    }
  }
  return { definitions, snapshots };
}
