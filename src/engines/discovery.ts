import { FANOUT_USER_AGENT } from "../version.js";
import type { EngineCategory, EngineContext, EngineDefinition, EngineId, RawEngineHit, TransportRequest } from "../types.js";
import { assertNoMediaWikiApiError, EngineBlockedError, retryAfterMs, resolveWikimediaLanguageLabel } from "./open-api-engines.js";

type Item = Omit<RawEngineHit, "engine" | "category" | "rank">;
export type Lookup = (query: string, ctx: EngineContext, n: number) => Promise<Item[]>;
export const params = (obj: Record<string, string | number>) =>
  new URLSearchParams(Object.entries(obj).map(([k, v]) => [k, String(v)])).toString();
const plain = (s: string) => String(s ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const userAgent = FANOUT_USER_AGENT;

export function adapter(id: EngineId, category: EngineCategory, lookup: Lookup, safe = false, keyed = false): EngineDefinition {
  return {
    id, label: id.replaceAll("_", " "), kind: "open_api", categories: [category],
    weight: 1, agentSafe: true, requiresKey: keyed, supportsSafeSearch: safe,
    async search(q, ctx) {
      const items = await lookup(q, ctx, Math.max(1, Math.min(20, ctx.maxPerEngine)));
      const hits: RawEngineHit[] = [];
      for (const item of items) {
        const title = plain(item?.title);
        if (!title || typeof item.url !== "string" || (category === "images" && !item.mediaUrl && !item.thumbnailUrl)) continue;
        hits.push({ ...item, title, snippet: plain(item.snippet), engine: id, category, rank: hits.length + 1 });
      }
      if (items.length && !hits.length) throw new Error(id + " returned malformed results");
      return hits;
    }
  };
}

// Validate the envelope before accepting an empty response as authoritative.
export async function json(ctx: EngineContext, url: string, options: Partial<TransportRequest> = {}) {
  const res = await ctx.transport.request({
    timeoutMs: ctx.timeoutMs, maxBytes: 2_097_152, ...options, url,
    headers: { Accept: "application/json", "User-Agent": userAgent, ...options.headers }
  });
  if ([403, 429, 503].includes(res.status)) {
    throw new EngineBlockedError(new URL(url).hostname, res.status, "provider unavailable", retryAfterMs(res.headers));
  }
  if (!res.ok || res.truncated) throw new Error(res.truncated ? "Incomplete API response" : "HTTP " + res.status);
  let data;
  try { data = JSON.parse(res.text); } catch { throw new Error("Invalid API response"); }
  if (data?.error?.code === "cirrussearch-too-busy-error") {
    throw new EngineBlockedError("Wikimedia", 503, "Search service busy", 30_000);
  }
  if (!data || typeof data !== "object" || data.error || data.errors?.length) throw new Error("API service error");
  return data;
}

// External JSON is narrowed at each adapter's collection boundary.
export function rows(value: unknown): Record<string, any>[] {
  if (!Array.isArray(value) || value.some(r => !r || typeof r !== "object")) throw new Error("Missing API result collection");
  return value;
}

function wiki(id: "wikibooks" | "wikivoyage" | "wikispecies" | "wikiquote" | "wikisource" | "wikiversity" | "wiktionary") {
  return adapter(id, "encyclopedia", async (q, ctx, n) => {
    const host = id === "wikispecies" ? "species.wikimedia.org" : resolveWikimediaLanguageLabel(ctx.language) + "." + id + ".org";
    const data = await json(ctx, "https://" + host + "/w/api.php?" + params({
      action: "query", list: "search", srsearch: q, srlimit: n, format: "json", origin: "*"
    }));
    return rows(data.query?.search).map(r => ({
      title: r.title, snippet: r.snippet, url: "https://" + host + "/wiki/" + encodeURIComponent(r.title.replaceAll(" ", "_"))
    }));
  });
}

const wikidataImages: Lookup = async (q, ctx, n) => {
  const base = "https://www.wikidata.org/w/api.php?";
  const lang = resolveWikimediaLanguageLabel(ctx.language || (/\p{Script=Han}/u.test(q) ? "zh" : "en"));
  // A bare Hebrew noun may name a deity, a movie or a surname. Look up its definite form when ambiguous.
  const lookup = async (search: string) => json(ctx, base + params({ action: "wbsearchentities", search, language: lang, uselang: lang, format: "json", limit: 8, origin: "*" }));
  const data = await lookup(q);
  const entities = rows(data.search).filter(r => /^Q\d+$/.test(r.id) && (r.label?.toLowerCase() === q.toLowerCase() || r.match?.text?.toLowerCase() === q.toLowerCase()));
  if (lang === "he" && /^\p{Script=Hebrew}+$/u.test(q) && !q.startsWith("ה") &&
      entities.length > 1 && entities.some(e => e.label === q && /^(?:אל |אלת |סרט|סמל|שם משפחה)/u.test(e.description))) {
    const definite = "ה" + q;
    const candidate = rows((await lookup(definite)).search).find(e => /^Q\d+$/.test(e.id) && e.label === definite);
    if (candidate && !/^(?:אל |אלת |סרט|סמל|שם משפחה)/u.test(candidate.description)) entities.unshift({...candidate, label: q});
  }
  if (!entities.length) return [];
  // Use the highest ranked exact label. Other identical names can refer to unrelated subjects.
  // Prefer exact labels over astronomical aliases. Prefer an exact common name over unrelated games and titles.
  const entity = entities.find(e => e.match?.text?.toLowerCase() === q.toLowerCase() && /\bspecies\b/i.test(e.description))
    ?? entities.find(e => e.label?.toLowerCase() === q.toLowerCase()) ?? entities[0];
  const doc = await json(ctx, base + params({ action: "wbgetclaims", entity: entity.id, property: "P18", format: "json", origin: "*" }));
  if (!doc.claims) throw new Error("Missing Wikidata claims");
  return rows(doc.claims.P18 ?? []).filter(c => c.rank !== "deprecated").flatMap(c => {
    const name = c.mainsnak?.datavalue?.value;
    if (typeof name !== "string" || !/\.(jpe?g|png|webp|gif)$/i.test(name)) return [];
    const file = encodeURIComponent(name.replaceAll(" ", "_"));
    return [{
      title: entity.label?.toLowerCase() === q.toLowerCase() ? entity.label : q, snippet: entity.description, url: "https://commons.wikimedia.org/wiki/File:" + file,
      mediaUrl: "https://commons.wikimedia.org/wiki/Special:FilePath/" + file + "?width=960",
      thumbnailUrl: "https://commons.wikimedia.org/wiki/Special:FilePath/" + file + "?width=330", metadata: { entity: entity.id }
    }];
  }).slice(0, n);
};

const commons: Lookup = async (q, ctx, n) => {
  const data = await json(ctx, "https://commons.wikimedia.org/w/api.php?" + params({
    action: "query", generator: "search",
    gsrnamespace: 6, gsrsearch: q + " filetype:bitmap", gsrlimit: n, prop: "imageinfo", iiprop: "url|mime|extmetadata",
    iiextmetadatafilter: "Artist|LicenseShortName", iiurlwidth: 960, format: "json", formatversion: 2, origin: "*"
  }));
  assertNoMediaWikiApiError(data, "wikicommons_images");
  if (!data.query && data.batchcomplete) return [];
  return rows(data.query?.pages).sort((a, b) => a.index - b.index).flatMap(p => {
    const img = p.imageinfo?.[0];
    if (!img?.mime?.startsWith("image/")) return [];
    return [{
      title: p.title.replace(/^File:/, "").replace(/\.\w+$/, "").replaceAll("_", " "), snippet: "",
      url: img.descriptionurl, mediaUrl: img.url, thumbnailUrl: img.thumburl, author: plain(img.extmetadata?.Artist?.value),
      metadata: { license: plain(img.extmetadata?.LicenseShortName?.value) }
    }];
  });
};

export const DISCOVERY_ENGINES: EngineDefinition[] = [
  adapter("mwmbl", "general", async (q, ctx) => rows((await json(ctx, "https://api.mwmbl.org/api/v2/search/?" + params({ q }))).results)
    .map(r => ({ title: r.title, url: r.url, snippet: r.content }))),
  adapter("wiby", "general", async (q, ctx) => rows(await json(ctx, "https://wiby.me/json/?" + params({ q })))
    .map(r => ({ title: r.Title, url: r.URL, snippet: r.Snippet || r.Description }))),
  adapter("openlibrary", "encyclopedia", async (q, ctx, n) => rows((await json(ctx, "https://openlibrary.org/search.json?" +
    params({ q, limit: n, fields: "key,title,author_name,first_publish_year" }))).docs).map(r => ({
      url: "https://openlibrary.org" + r.key, title: r.title, snippet: [r.author_name?.join(", "), r.first_publish_year].filter(Boolean).join(" · ")
    }))),
  adapter("internet_archive", "general", async (q, ctx, n) => rows((await json(ctx, "https://archive.org/advancedsearch.php?" +
    params({ q: 'title:"' + q.replace(/["\\]/g, " ").trim() + '"', rows: n, output: "json", "fl[]": "identifier,title,description" }))).response?.docs).map(r => ({
      url: "https://archive.org/details/" + encodeURIComponent(r.identifier), title: r.title, snippet: String(r.description ?? "").slice(0, 500)
    }))),
  adapter("europe_pmc", "science", async (q, ctx, n) => rows((await json(ctx, "https://www.ebi.ac.uk/europepmc/webservices/rest/search?" +
    params({ query: q, format: "json", pageSize: n }))).resultList?.result).map(r => ({
      url: "https://europepmc.org/article/" + encodeURIComponent(r.source) + "/" + encodeURIComponent(r.id),
      title: r.title, snippet: r.journalTitle, author: r.authorString
    }))),
  wiki("wikibooks"), wiki("wikivoyage"), wiki("wikiquote"), wiki("wikisource"), wiki("wikispecies"), wiki("wikiversity"), wiki("wiktionary"),
  adapter("tavily_keyless", "general", async (q, ctx, n) => rows((await json(ctx, "https://api.tavily.com/search", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Tavily-Access-Mode": "keyless" },
    body: JSON.stringify({ query: q, search_depth: "basic", max_results: n })
  })).results).map(r => ({ title: r.title, url: r.url, snippet: r.content }))),
  adapter("wikidata_images", "images", wikidataImages),
  adapter("wikicommons_images", "images", commons),
  adapter("nasa_images", "images", async (q, ctx, n) => rows((await json(ctx, "https://images-api.nasa.gov/search?" +
    params({ q, media_type: "image", page_size: n }))).collection?.items).flatMap(r => {
      const d = r.data?.[0];
      const mediaUrl = r.links?.find((l: { href: string }) => /\.jpe?g$/i.test(l.href))?.href;
      const thumbnailUrl = r.links?.find((l: { href: string }) => /~(?:thumb|small)\.jpg/i.test(l.href))?.href;
      if (!d?.nasa_id || !mediaUrl) return [];
      return [{
        title: d.title, snippet: String(d.description ?? "").slice(0, 400), author: d.photographer || d.center,
        url: "https://images.nasa.gov/details/" + encodeURIComponent(d.nasa_id), mediaUrl, thumbnailUrl
      }];
    })),
  adapter("inaturalist", "images", async (q, ctx, n) => rows((await json(ctx, "https://api.inaturalist.org/v1/taxa?" +
    params({ q, per_page: n }))).results).flatMap(r => {
      const photo = r.default_photo;
      if (!photo?.medium_url || !photo.license_code) return [];
      return [{
        title: r.name?.toLowerCase() === q.toLowerCase() ? r.name : r.preferred_common_name || r.name, snippet: r.name, url: "https://www.inaturalist.org/taxa/" + r.id,
        mediaUrl: photo.medium_url, author: photo.attribution, metadata: { license: photo.license_code }
      }];
    })),
  adapter("openverse", "images", async (q, ctx, n) => rows((await json(ctx, "https://api.openverse.org/v1/images/?" +
    params({ q, page_size: n, mature: String(ctx.safeSearch === false),
      unstable__include_sensitive_results: String(ctx.safeSearch === false) }))).results)
    .filter(r => ctx.safeSearch === false || (!r.mature && !r.sensitivity?.length)).map(r => ({
      title: r.title, url: r.foreign_landing_url || r.url, mediaUrl: r.url, thumbnailUrl: r.thumbnail, snippet: r.source,
      author: r.creator, metadata: { license: String(r.license ?? "") }
    })), true),
  adapter("artic", "images", async (q, ctx, n) => rows((await json(ctx, "https://api.artic.edu/api/v1/artworks/search?" +
    params({ q, limit: n, fields: "id,title,image_id,artist_display,is_public_domain" }))).data)
    .filter(r => r.image_id && r.is_public_domain === true).map(r => ({
      title: [r.title, r.artist_display?.split("\n")[0]].filter(Boolean).join(" — "), url: "https://www.artic.edu/artworks/" + r.id, author: r.artist_display, snippet: "Art Institute of Chicago",
      mediaUrl: "https://www.artic.edu/iiif/2/" + encodeURIComponent(r.image_id) + "/full/843,/0/default.jpg",
      metadata: { publicDomain: true }
    }))),
];
