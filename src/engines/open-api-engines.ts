import { FANOUT_USER_AGENT } from "../version.js";
import { FanoutError } from "../errors.js";
import { sliceToCodePointBoundary } from "../ranker/compressor.js";
import type {
  EngineContext,
  EngineDefinition,
  FetchTransport,
  RawEngineHit,
  TransportResponse,
} from "../types.js";

function assertArrayCollection<T>(
  collection: unknown,
  engineName: string,
  fieldLabel: string
): T[] {
  if (!Array.isArray(collection)) {
    throw new Error(
      `Invalid ${engineName} API response envelope: expected array at ${fieldLabel}.`
    );
  }
  return collection as T[];
}

function stripHtmlTags(html: string): string {
  return html
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim();
}

function reconstructOpenAlexAbstract(
  inverted?: Record<string, number[]> | null
): string {
  if (!inverted || typeof inverted !== "object") return "";
  const pairs: Array<[number, string]> = [];
  for (const [word, positions] of Object.entries(inverted)) {
    if (Array.isArray(positions)) {
      for (const pos of positions) {
        pairs.push([pos, word]);
      }
    }
  }
  if (pairs.length === 0) return "";
  pairs.sort((a, b) => a[0] - b[0]);
  return pairs
    .slice(0, 85)
    .map(([, w]) => w)
    .join(" ");
}

export class EngineBlockedError extends FanoutError {
  public readonly status: number;
  public readonly retryAfterMs?: number;
  constructor(engine: string, status: number, detail: string, retryAfterMs?: number) {
    super(`Engine ${engine} throttled/blocked (${status}): ${detail}`);
    this.name = "EngineBlockedError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
}

export function retryAfterMs(headers: TransportResponse["headers"]): number | undefined {
  const value = (headers["retry-after"] ?? headers["Retry-After"])?.trim();
  if (!value) return;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isSafeInteger(ms) && ms >= 0 ? ms : undefined;
}

interface MediaWikiEnvelope {
  error?: {
    code?: string;
    info?: string;
    "*"?: string;
  };
  errors?: Array<{
    code?: string;
    text?: string;
    html?: string;
    key?: string;
  }>;
}

/**
 * MediaWiki `api.php` endpoints return HTTP 200 even when an API failure or lag throttle occurs,
 * placing failure details inside `data.error` or `data.errors`.
 */
export function assertNoMediaWikiApiError(data: unknown, engineName: string): void {
  if (!data || typeof data !== "object") return;
  const env = data as MediaWikiEnvelope;

  let code: string | undefined;
  let info: string | undefined;

  if (env.error && typeof env.error === "object") {
    code = typeof env.error.code === "string" ? env.error.code : "unknown_error";
    info =
      typeof env.error.info === "string"
        ? env.error.info
        : typeof env.error["*"] === "string"
        ? env.error["*"]
        : undefined;
  } else if (typeof env.error === "string" && env.error) {
    code = env.error;
  } else if (Array.isArray(env.errors) && env.errors.length > 0) {
    const first = env.errors[0];
    code = typeof first?.code === "string" ? first.code : "unknown_error";
    info =
      typeof first?.text === "string"
        ? first.text
        : typeof first?.html === "string"
        ? stripHtmlTags(first.html)
        : typeof first?.key === "string"
        ? first.key
        : undefined;
  }

  if (!code) return;

  const normalizedCode = code.trim().toLowerCase();
  const detail = info ? `${code}: ${info}` : code;
  if (normalizedCode === "maxlag" || normalizedCode === "ratelimited") {
    throw new EngineBlockedError(engineName, 429, `MediaWiki API ${detail}`);
  }
  throw new Error(`MediaWiki API error (${engineName}) ${detail}`);
}

const VALID_LANGUAGE_TAG_RE = /^[a-zA-Z]{2,12}(?:[-_][a-zA-Z0-9]{1,8})*$/;
const VALID_SUBDOMAIN_LABEL_RE = /^[a-z]{2,12}$/;

export function assertValidLanguageOption(rawLanguage?: string): void {
  if (rawLanguage === undefined) return;
  const trimmed = rawLanguage.trim();
  if (!trimmed) return;
  if (!VALID_LANGUAGE_TAG_RE.test(trimmed)) {
    throw new Error(`Invalid language tag "${rawLanguage}". Expected a valid BCP-47 language code.`);
  }
}

/**
 * Validates a caller-supplied language tag and extracts a safe single-label Wikimedia subdomain.
 */
export function resolveWikimediaLanguageLabel(rawLanguage?: string): string {
  if (rawLanguage === undefined) return "en";
  const trimmed = rawLanguage.trim();
  if (!trimmed) return "en";
  if (!VALID_LANGUAGE_TAG_RE.test(trimmed)) {
    throw new Error(`Invalid language tag "${rawLanguage}" for Wikimedia request.`);
  }
  const primary = trimmed.split(/[-_]/)[0]?.toLowerCase() ?? "";
  if (!VALID_SUBDOMAIN_LABEL_RE.test(primary)) {
    throw new Error(`Invalid language subdomain "${primary}" derived from "${rawLanguage}".`);
  }
  return primary;
}

/**
 * Builds and verifies a Wikimedia URL, guaranteeing the parsed hostname belongs strictly
 * to `<lang>.<rootDomain>` with HTTPS and no credentials or custom port.
 */
export function buildVerifiedWikimediaUrl(
  langLabel: string,
  rootDomain: "wikipedia.org" | "wikinews.org",
  pathAndQuery: string
): string {
  if (!VALID_SUBDOMAIN_LABEL_RE.test(langLabel)) {
    throw new Error(`Invalid Wikimedia language subdomain "${langLabel}".`);
  }
  const expectedHost = `${langLabel}.${rootDomain}`;
  const path = pathAndQuery.startsWith("/") ? pathAndQuery : `/${pathAndQuery}`;
  const parsed = new URL(`https://${expectedHost}${path}`);
  if (
    parsed.protocol !== "https:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    parsed.port !== "" ||
    parsed.hostname !== expectedHost ||
    !parsed.hostname.endsWith(`.${rootDomain}`) ||
    parsed.hostname.split(".").length !== 3
  ) {
    throw new Error(
      `Constructed Wikimedia URL hostname "${parsed.hostname}" did not match expected "${expectedHost}".`
    );
  }
  return parsed.href;
}

interface StackExchangeEnvelope {
  backoff?: number;
  error_id?: number;
  error_name?: string;
  error_message?: string;
}

export const RAW_TRANSPORT_SYMBOL = Symbol.for("@argon/fanout-js/raw-transport");

function unwrapTransport(transport: FetchTransport): FetchTransport {
  const maybeWrapped = transport as FetchTransport & {
    [RAW_TRANSPORT_SYMBOL]?: FetchTransport;
  };
  return maybeWrapped[RAW_TRANSPORT_SYMBOL] ?? transport;
}

const STACK_EXCHANGE_COOLDOWNS = new WeakMap<FetchTransport, Map<string, number>>();

function getStackExchangeMethodCooldowns(transport: FetchTransport): Map<string, number> {
  const key = unwrapTransport(transport);
  let map = STACK_EXCHANGE_COOLDOWNS.get(key);
  if (!map) {
    map = new Map<string, number>();
    STACK_EXCHANGE_COOLDOWNS.set(key, map);
  }
  return map;
}

export function clearStackExchangeMethodCooldowns(transport: FetchTransport): void {
  STACK_EXCHANGE_COOLDOWNS.delete(unwrapTransport(transport));
}

function normalizeStackExchangeMethodKey(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  return parsed.pathname.replace(/^\/\d+(?:\.\d+)?/, "") || parsed.pathname;
}

async function fetchStackExchangeJson<T>(
  url: string,
  ctx: EngineContext,
  engineName: "stackoverflow" | "stackexchange"
): Promise<T & StackExchangeEnvelope> {
  const methodKey = normalizeStackExchangeMethodKey(url);
  const cooldowns = getStackExchangeMethodCooldowns(ctx.transport);
  const now = Date.now();
  const activeUntil = cooldowns.get(methodKey) ?? 0;
  if (activeUntil > now) {
    const remainingMs = activeUntil - now;
    throw new EngineBlockedError(
      engineName,
      429,
      `Stack Exchange backoff active for ${methodKey} (${Math.ceil(remainingMs / 1000)}s remaining)`,
      remainingMs
    );
  }

  const data = await fetchJson<T & StackExchangeEnvelope>(url, ctx, undefined, engineName);

  if (typeof data.backoff === "number" && Number.isFinite(data.backoff) && data.backoff > 0) {
    const backoffUntil = Date.now() + data.backoff * 1000;
    cooldowns.set(methodKey, Math.max(cooldowns.get(methodKey) ?? 0, backoffUntil));
  }

  if (typeof data.error_id === "number" || typeof data.error_message === "string") {
    const detail = `${data.error_name ?? "error"} (${data.error_id ?? "unknown"}): ${
      data.error_message ?? "Stack Exchange API error"
    }`;
    if (data.error_id === 502) {
      throw new EngineBlockedError(engineName, 429, detail);
    }
    throw new Error(`Stack Exchange API error (${engineName}): ${detail}`);
  }

  return data;
}

export function assertProviderHttpResponseOk(
  engineName: string,
  res: TransportResponse,
  ctx?: Pick<EngineContext, "reportPartialFailure">
): void {
  if (res.status === 429 || res.status === 403 || res.status === 503) {
    throw new EngineBlockedError(
      engineName,
      res.status,
      res.statusText || `HTTP ${res.status}`,
      retryAfterMs(res.headers)
    );
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} from ${engineName}`);
  }
  if (res.truncated) {
    ctx?.reportPartialFailure?.(
      `${engineName} response was truncated at ${res.byteLength} bytes.`
    );
  }
}

export async function fetchProviderJson<T>(
  url: string,
  ctx: EngineContext,
  headers?: Record<string, string>,
  engineName = "api"
): Promise<T> {
  const res = await ctx.transport.request({
    url,
    timeoutMs: ctx.timeoutMs,
    headers: {
      Accept: "application/json",
      "User-Agent": FANOUT_USER_AGENT,
      ...headers,
    },
  });
  assertProviderHttpResponseOk(engineName, res, ctx);
  return JSON.parse(res.text) as T;
}

const fetchJson = fetchProviderJson;

export const OPEN_API_ENGINES: EngineDefinition[] = [
  {
    id: "wikipedia",
    label: "Wikipedia (Wikimedia API)",
    kind: "open_api",
    categories: ["encyclopedia", "general"],
    weight: 1.15,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const lang = resolveWikimediaLanguageLabel(ctx.language);
      const url = buildVerifiedWikimediaUrl(
        lang,
        "wikipedia.org",
        `/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
          query
        )}&srlimit=${ctx.maxPerEngine}&utf8=1&format=json&origin=*`
      );
      const data = await fetchJson<
        MediaWikiEnvelope & {
          query?: {
            search?: Array<{ title: string; snippet: string; timestamp?: string; pageid: number }>;
          };
        }
      >(url, ctx, undefined, "wikipedia");
      assertNoMediaWikiApiError(data, "wikipedia");
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("Invalid wikipedia API response envelope: expected JSON object.");
      }
      const items = assertArrayCollection<{
        title: string;
        snippet: string;
        timestamp?: string;
        pageid: number;
      }>(data.query?.search, "wikipedia", "query.search");
      return items.map((it, idx): RawEngineHit => ({
        engine: "wikipedia",
        rank: idx + 1,
        url: buildVerifiedWikimediaUrl(
          lang,
          "wikipedia.org",
          `/wiki/${encodeURIComponent(it.title.replace(/ /g, "_"))}`
        ),
        title: `${it.title} — Wikipedia`,
        snippet: stripHtmlTags(it.snippet),
        publishedAt: it.timestamp,
        category: "encyclopedia",
      }));
    },
  },
  {
    id: "wikidata",
    label: "Wikidata Entities API",
    kind: "open_api",
    categories: ["encyclopedia", "general"],
    weight: 0.95,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const lang = resolveWikimediaLanguageLabel(ctx.language);
      const url = `https://www.wikidata.org/w/api.php?action=wbsearchentities&search=${encodeURIComponent(
        query
      )}&language=${encodeURIComponent(lang)}&limit=${Math.min(ctx.maxPerEngine, 8)}&format=json&origin=*`;
      const data = await fetchJson<
        MediaWikiEnvelope & {
          search?: Array<{
            id: string;
            label?: string;
            description?: string;
            concepturi?: string;
            url?: string;
          }>;
        }
      >(url, ctx, undefined, "wikidata");
      assertNoMediaWikiApiError(data, "wikidata");
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("Invalid wikidata API response envelope: expected JSON object.");
      }
      const items = assertArrayCollection<{
        id: string;
        label?: string;
        description?: string;
        concepturi?: string;
        url?: string;
      }>(data.search, "wikidata", "search");
      return items.map((it, idx): RawEngineHit => ({
        engine: "wikidata",
        rank: idx + 1,
        url: it.concepturi || `https://www.wikidata.org/wiki/${it.id}`,
        title: `${it.label || it.id} (${it.id}) — Wikidata`,
        snippet: it.description || `Structured Wikidata entity ${it.id}`,
        category: "encyclopedia",
      }));
    },
  },
  {
    id: "duckduckgo",
    label: "DuckDuckGo Instant Answers",
    kind: "open_api",
    categories: ["general"],
    weight: 1.1,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: true,
    async search(query, ctx) {
      const kp =
        ctx.safeSearch === true ? "&kp=1" : ctx.safeSearch === false ? "&kp=-2" : "";
      const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(
        query
      )}&format=json&no_html=1&skip_disambig=1${kp}`;
      const data = await fetchJson<{
        Heading?: string;
        AbstractText?: string;
        AbstractURL?: string;
        AbstractSource?: string;
        Answer?: string;
        Results?: Array<{ FirstURL?: string; Text?: string }>;
        RelatedTopics?: Array<{
          FirstURL?: string;
          Text?: string;
          Topics?: Array<{ FirstURL?: string; Text?: string }>;
        }>;
      }>(url, ctx, undefined, "duckduckgo");

      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("Invalid duckduckgo API response envelope: expected JSON object.");
      }
      if (data.Results !== undefined && !Array.isArray(data.Results)) {
        throw new Error("Invalid duckduckgo API response envelope: Results must be an array.");
      }
      if (data.RelatedTopics !== undefined && !Array.isArray(data.RelatedTopics)) {
        throw new Error(
          "Invalid duckduckgo API response envelope: RelatedTopics must be an array."
        );
      }
      if (
        !("AbstractURL" in data) &&
        !("AbstractText" in data) &&
        !("Answer" in data) &&
        !("Results" in data) &&
        !("RelatedTopics" in data) &&
        !("Heading" in data)
      ) {
        throw new Error("Invalid duckduckgo API response envelope: missing Instant Answer fields.");
      }

      const hits: RawEngineHit[] = [];
      if (data.AbstractURL && (data.AbstractText || data.Answer)) {
        hits.push({
          engine: "duckduckgo",
          rank: hits.length + 1,
          url: data.AbstractURL,
          title: data.Heading || data.AbstractSource || data.AbstractURL,
          snippet: data.Answer
            ? `${data.Answer} — ${data.AbstractText || ""}`.trim()
            : data.AbstractText || "",
          category: "general",
        });
      }
      for (const r of data.Results ?? []) {
        if (r.FirstURL && r.Text && hits.length < ctx.maxPerEngine) {
          hits.push({
            engine: "duckduckgo",
            rank: hits.length + 1,
            url: r.FirstURL,
            title: r.Text.split(" - ")[0] || sliceToCodePointBoundary(r.Text, 80),
            snippet: r.Text,
            category: "general",
          });
        }
      }
      for (const t of data.RelatedTopics ?? []) {
        if (hits.length >= ctx.maxPerEngine) break;
        if (t.FirstURL && t.Text) {
          const leadTitle = t.Text.split(" - ")[0];
          hits.push({
            engine: "duckduckgo",
            rank: hits.length + 1,
            url: t.FirstURL,
            title: (leadTitle ? sliceToCodePointBoundary(leadTitle, 90) : "") || t.FirstURL,
            snippet: t.Text,
            category: "general",
          });
        } else if (Array.isArray(t.Topics)) {
          for (const sub of t.Topics) {
            if (hits.length >= ctx.maxPerEngine) break;
            if (sub.FirstURL && sub.Text) {
              const subTitle = sub.Text.split(" - ")[0];
              hits.push({
                engine: "duckduckgo",
                rank: hits.length + 1,
                url: sub.FirstURL,
                title: (subTitle ? sliceToCodePointBoundary(subTitle, 90) : "") || sub.FirstURL,
                snippet: sub.Text,
                category: "general",
              });
            }
          }
        }
      }
      return hits;
    },
  },
  {
    id: "marginalia",
    label: "Marginalia Independent Web Index",
    kind: "open_api",
    categories: ["general"],
    weight: 1.05,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: true,
    async search(query, ctx) {
      const count = Math.min(ctx.maxPerEngine, 20);
      const nsfwParam =
        ctx.safeSearch === true ? "&nsfw=1" : ctx.safeSearch === false ? "&nsfw=0" : "";
      const v2Url = `https://api2.marginalia-search.com/search?query=${encodeURIComponent(
        query
      )}&count=${count}${nsfwParam}`;
      let results: Array<{ url?: string; title?: string; description?: string }> = [];
      try {
        const data = await fetchJson<{
          results?: Array<{ url?: string; title?: string; description?: string }>;
        }>(v2Url, ctx, { "API-Key": "public" }, "marginalia");
        results = assertArrayCollection(data?.results, "marginalia", "results");
      } catch (err) {
        // Legacy v1 API lacks the `nsfw` parameter; do not silently bypass safeSearch: true
        if (ctx.safeSearch === true) throw err;
        const legacyUrl = `https://api.marginalia.nu/public/search/${encodeURIComponent(
          query
        )}?count=${count}`;
        const legacyData = await fetchJson<{
          results?: Array<{ url?: string; title?: string; description?: string }>;
        }>(legacyUrl, ctx, undefined, "marginalia");
        results = assertArrayCollection(legacyData?.results, "marginalia", "results");
      }
      return results
        .filter((r): r is { url: string; title?: string; description?: string } => Boolean(r.url))
        .map((r, idx): RawEngineHit => ({
          engine: "marginalia",
          rank: idx + 1,
          url: r.url,
          title: r.title?.trim() || r.url,
          snippet: (r.description ?? "").replace(/\s+/g, " ").trim(),
          category: "general",
        }));
    },
  },
  {
    id: "arxiv",
    label: "arXiv Preprints API",
    kind: "open_api",
    categories: ["science"],
    weight: 1.1,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://export.arxiv.org/api/query?search_query=all:${encodeURIComponent(
        query
      )}&start=0&max_results=${ctx.maxPerEngine}`;
      const res = await ctx.transport.request({ url, timeoutMs: ctx.timeoutMs });
      if (res.status === 429 || res.status === 403 || res.status === 503) {
        throw new EngineBlockedError("arxiv", res.status, res.statusText, retryAfterMs(res.headers));
      }
      if (!res.ok) throw new Error(`arXiv HTTP ${res.status}`);
      if (res.truncated) {
        ctx.reportPartialFailure?.(
          `arxiv XML response was truncated at ${res.byteLength} bytes.`
        );
      }
      const doc = ctx.dom.parseXml(res.text);
      const entries = Array.from(doc.querySelectorAll("entry"));
      return entries
        .map((entry, idx): RawEngineHit | null => {
          const idUrl = entry.querySelector("id")?.textContent?.trim();
          if (!idUrl) return null;
          const title = (entry.querySelector("title")?.textContent ?? "")
            .replace(/\s+/g, " ")
            .trim();
          const summary = (entry.querySelector("summary")?.textContent ?? "")
            .replace(/\s+/g, " ")
            .trim();
          const published = entry.querySelector("published")?.textContent?.trim();
          const authors = Array.from(entry.querySelectorAll("author > name"))
            .map((n) => n.textContent?.trim())
            .filter(Boolean)
            .slice(0, 3)
            .join(", ");
          return {
            engine: "arxiv",
            rank: idx + 1,
            url: idUrl,
            title: title || idUrl,
            snippet: sliceToCodePointBoundary(summary, 400),
            publishedAt: published,
            author: authors || undefined,
            category: "science",
          };
        })
        .filter((x): x is RawEngineHit => x !== null);
    },
  },
  {
    id: "pubmed",
    label: "PubMed (NCBI E-utilities)",
    kind: "open_api",
    categories: ["science"],
    weight: 1.05,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const searchUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=pubmed&retmode=json&retmax=${Math.min(
        ctx.maxPerEngine,
        10
      )}&term=${encodeURIComponent(query)}`;
      const searchData = await fetchJson<{ esearchresult?: { idlist?: string[] } }>(
        searchUrl,
        ctx,
        undefined,
        "pubmed"
      );
      const ids = assertArrayCollection<string>(
        searchData?.esearchresult?.idlist,
        "pubmed",
        "esearchresult.idlist"
      );
      if (ids.length === 0) return [];

      const summaryUrl = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=pubmed&retmode=json&id=${ids.join(
        ","
      )}`;
      const summaryData = await fetchJson<{
        result?: Record<
          string,
          {
            uid?: string;
            title?: string;
            source?: string;
            pubdate?: string;
            authors?: Array<{ name?: string }>;
          }
        >;
      }>(summaryUrl, ctx, undefined, "pubmed");
      if (
        !summaryData ||
        typeof summaryData !== "object" ||
        !summaryData.result ||
        typeof summaryData.result !== "object" ||
        Array.isArray(summaryData.result)
      ) {
        throw new Error("Invalid pubmed esummary response envelope: expected result object.");
      }

      const hits: RawEngineHit[] = [];
      for (const id of ids) {
        const rec = summaryData.result?.[id];
        if (!rec || !rec.title) continue;
        const authors = (rec.authors ?? [])
          .map((a) => a.name)
          .filter(Boolean)
          .slice(0, 3)
          .join(", ");
        hits.push({
          engine: "pubmed",
          rank: hits.length + 1,
          url: `https://pubmed.ncbi.nlm.nih.gov/${id}/`,
          title: stripHtmlTags(rec.title),
          snippet: [rec.source, rec.pubdate, authors].filter(Boolean).join(" · "),
          publishedAt: rec.pubdate,
          author: authors || undefined,
          category: "science",
        });
      }
      return hits;
    },
  },
  {
    id: "crossref",
    label: "Crossref Scholarly Works API",
    kind: "open_api",
    categories: ["science"],
    weight: 1.0,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://api.crossref.org/works?query=${encodeURIComponent(
        query
      )}&rows=${Math.min(ctx.maxPerEngine, 10)}`;
      const data = await fetchJson<{
        message?: {
          items?: Array<{
            URL?: string;
            DOI?: string;
            title?: string[];
            abstract?: string;
            "container-title"?: string[];
            author?: Array<{ given?: string; family?: string }>;
          }>;
        };
      }>(url, ctx, undefined, "crossref");
      const crossrefItems = assertArrayCollection<{
        URL?: string;
        DOI?: string;
        title?: string[];
        abstract?: string;
        "container-title"?: string[];
        author?: Array<{ given?: string; family?: string }>;
      }>(data?.message?.items, "crossref", "message.items");
      return crossrefItems
        .map((it, idx): RawEngineHit | null => {
          const itemUrl = it.URL || (it.DOI ? `https://doi.org/${it.DOI}` : "");
          if (!itemUrl) return null;
          const title = it.title?.[0] || itemUrl;
          const authors = (it.author ?? [])
            .slice(0, 3)
            .map((a) => [a.given, a.family].filter(Boolean).join(" "))
            .join(", ");
          const abstractText = it.abstract
            ? sliceToCodePointBoundary(stripHtmlTags(it.abstract), 360)
            : "";
          const journal = it["container-title"]?.[0] ?? "";
          return {
            engine: "crossref",
            rank: idx + 1,
            url: itemUrl,
            title,
            snippet: abstractText || [journal, authors, it.DOI].filter(Boolean).join(" · "),
            author: authors || undefined,
            category: "science",
          };
        })
        .filter((x): x is RawEngineHit => x !== null);
    },
  },
  {
    id: "openalex",
    label: "OpenAlex Scholarly Graph API",
    kind: "open_api",
    categories: ["science"],
    weight: 1.05,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://api.openalex.org/works?search=${encodeURIComponent(
        query
      )}&per-page=${Math.min(ctx.maxPerEngine, 10)}`;
      const data = await fetchJson<{
        results?: Array<{
          id?: string;
          doi?: string;
          display_name?: string;
          publication_date?: string;
          cited_by_count?: number;
          primary_location?: { landing_page_url?: string };
          abstract_inverted_index?: Record<string, number[]> | null;
        }>;
      }>(url, ctx, undefined, "openalex");
      const works = assertArrayCollection<{
        id?: string;
        doi?: string;
        display_name?: string;
        publication_date?: string;
        cited_by_count?: number;
        primary_location?: { landing_page_url?: string };
        abstract_inverted_index?: Record<string, number[]> | null;
      }>(data?.results, "openalex", "results");
      return works
        .map((w, idx): RawEngineHit | null => {
          const targetUrl = w.primary_location?.landing_page_url || w.doi || w.id;
          if (!targetUrl) return null;
          const abs = reconstructOpenAlexAbstract(w.abstract_inverted_index);
          return {
            engine: "openalex",
            rank: idx + 1,
            url: targetUrl,
            title: w.display_name || targetUrl,
            snippet:
              abs ||
              `OpenAlex scholarly work${
                w.cited_by_count !== undefined ? ` · Cited by ${w.cited_by_count}` : ""
              }`,
            publishedAt: w.publication_date,
            category: "science",
          };
        })
        .filter((x): x is RawEngineHit => x !== null);
    },
  },
  {
    id: "stackoverflow",
    label: "StackOverflow Public API",
    kind: "open_api",
    categories: ["it"],
    weight: 1.15,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(
        query
      )}&pagesize=${Math.min(ctx.maxPerEngine, 10)}&site=stackoverflow`;
      const data = await fetchStackExchangeJson<{
        items?: Array<{
          link?: string;
          title?: string;
          score?: number;
          answer_count?: number;
          is_answered?: boolean;
          tags?: string[];
          creation_date?: number;
        }>;
      }>(url, ctx, "stackoverflow");
      const soItems = assertArrayCollection<{
        link?: string;
        title?: string;
        score?: number;
        answer_count?: number;
        is_answered?: boolean;
        tags?: string[];
        creation_date?: number;
      }>(data?.items, "stackoverflow", "items");
      return soItems
        .filter((i): i is NonNullable<typeof i> & { link: string } => Boolean(i.link))
        .map((it, idx): RawEngineHit => ({
          engine: "stackoverflow",
          rank: idx + 1,
          url: it.link,
          title: stripHtmlTags(it.title || it.link),
          snippet: `${it.is_answered ? "Answered" : "Question"} · Score ${it.score ?? 0} · ${
            it.answer_count ?? 0
          } answers · Tags: ${(it.tags ?? []).join(", ")}`,
          publishedAt: it.creation_date
            ? new Date(it.creation_date * 1000).toISOString()
            : undefined,
          category: "it",
        }));
    },
  },
  {
    id: "stackexchange",
    label: "StackExchange Network API",
    kind: "open_api",
    categories: ["it", "science"],
    weight: 1.0,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const sites = ["superuser", "serverfault", "unix"];
      const perSite = Math.max(3, Math.ceil(ctx.maxPerEngine / sites.length));
      const settled = await Promise.allSettled(
        sites.map((site) =>
          fetchStackExchangeJson<{
            items?: Array<{
              link?: string;
              title?: string;
              score?: number;
              answer_count?: number;
              tags?: string[];
            }>;
          }>(
            `https://api.stackexchange.com/2.3/search/advanced?order=desc&sort=relevance&q=${encodeURIComponent(
              query
            )}&pagesize=${perSite}&site=${site}`,
            ctx,
            "stackexchange"
          )
        )
      );

      const merged: RawEngineHit[] = [];
      const errors: unknown[] = [];
      let fulfilledCount = 0;

      for (const s of settled) {
        if (s.status !== "fulfilled") {
          errors.push(s.reason);
          continue;
        }
        if (!s.value || typeof s.value !== "object" || !Array.isArray(s.value.items)) {
          errors.push(
            new Error("Invalid stackexchange API response envelope: expected array at items.")
          );
          continue;
        }
        fulfilledCount += 1;
        for (const it of s.value.items) {
          if (!it.link) continue;
          merged.push({
            engine: "stackexchange",
            rank: merged.length + 1,
            url: it.link,
            title: stripHtmlTags(it.title || it.link),
            snippet: `Score ${it.score ?? 0} · ${it.answer_count ?? 0} answers · ${(
              it.tags ?? []
            ).join(", ")}`,
            category: "it",
          });
        }
      }

      // Keep partial success if >=1 site succeeded, signaling partialFailure so cache won't freeze incomplete data
      if (fulfilledCount === 0 && errors.length > 0) {
        const blocked = errors.find((e) => e instanceof EngineBlockedError);
        throw blocked ?? (errors[0] instanceof Error ? errors[0] : new Error(String(errors[0])));
      }
      if (errors.length > 0) {
        const firstErr = errors[0] instanceof Error ? errors[0].message : String(errors[0]);
        ctx.reportPartialFailure?.(
          `${errors.length} of ${sites.length} StackExchange sites failed (${firstErr})`
        );
      }

      return merged.slice(0, ctx.maxPerEngine);
    },
  },
  {
    id: "reddit",
    label: "Reddit Public JSON Feed",
    kind: "open_api",
    categories: ["general", "news", "it"],
    weight: 1.0,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: true,
    async search(query, ctx) {
      const over18Param =
        ctx.safeSearch === false ? "&include_over_18=on" : "&include_over_18=off";
      const url = `https://www.reddit.com/search.json?q=${encodeURIComponent(
        query
      )}&sort=relevance&limit=${Math.min(ctx.maxPerEngine, 12)}&raw_json=1${over18Param}`;
      const data = await fetchJson<{
        data?: {
          children?: Array<{
            data?: {
              permalink?: string;
              url?: string;
              title?: string;
              selftext?: string;
              subreddit_name_prefixed?: string;
              score?: number;
              num_comments?: number;
              created_utc?: number;
              over_18?: boolean;
            };
          }>;
        };
      }>(url, ctx, undefined, "reddit");
      const children = assertArrayCollection<{
        data?: {
          permalink?: string;
          url?: string;
          title?: string;
          selftext?: string;
          subreddit_name_prefixed?: string;
          score?: number;
          num_comments?: number;
          created_utc?: number;
          over_18?: boolean;
        };
      }>(data?.data?.children, "reddit", "data.children");
      return children
        .map((c, idx): RawEngineHit | null => {
          const d = c.data;
          if (!d || (!d.permalink && !d.url)) return null;
          if (ctx.safeSearch !== false && d.over_18) return null;
          const postUrl = d.permalink ? `https://www.reddit.com${d.permalink}` : d.url!;
          const body = sliceToCodePointBoundary(
            (d.selftext ?? "").replace(/\s+/g, " ").trim(),
            300
          );
          const meta = `${d.subreddit_name_prefixed ?? "r/reddit"} · ${d.score ?? 0} pts · ${
            d.num_comments ?? 0
          } comments`;
          return {
            engine: "reddit",
            rank: idx + 1,
            url: postUrl,
            title: d.title || postUrl,
            snippet: body ? `${meta} — ${body}` : meta,
            publishedAt: d.created_utc
              ? new Date(d.created_utc * 1000).toISOString()
              : undefined,
            category: "general",
          };
        })
        .filter((x): x is RawEngineHit => x !== null)
        .map((hit, i) => ({ ...hit, rank: i + 1 }));
    },
  },
  {
    id: "hackernews",
    label: "Hacker News (Algolia Open API)",
    kind: "open_api",
    categories: ["it", "news"],
    weight: 1.05,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(
        query
      )}&hitsPerPage=${Math.min(ctx.maxPerEngine, 12)}`;
      const data = await fetchJson<{
        hits?: Array<{
          objectID: string;
          title?: string;
          story_title?: string;
          url?: string;
          story_text?: string;
          comment_text?: string;
          points?: number;
          num_comments?: number;
          author?: string;
          created_at?: string;
        }>;
      }>(url, ctx, undefined, "hackernews");
      const hnHits = assertArrayCollection<{
        objectID: string;
        title?: string;
        story_title?: string;
        url?: string;
        story_text?: string;
        comment_text?: string;
        points?: number;
        num_comments?: number;
        author?: string;
        created_at?: string;
      }>(data?.hits, "hackernews", "hits");
      return hnHits.map((h, idx): RawEngineHit => {
        const hnDiscussUrl = `https://news.ycombinator.com/item?id=${h.objectID}`;
        const targetUrl = h.url || hnDiscussUrl;
        const text = sliceToCodePointBoundary(
          stripHtmlTags(h.story_text || h.comment_text || ""),
          280
        );
        const meta = `HN ${h.points ?? 0} pts · ${h.num_comments ?? 0} comments (${hnDiscussUrl})`;
        return {
          engine: "hackernews",
          rank: idx + 1,
          url: targetUrl,
          title: h.title || h.story_title || hnDiscussUrl,
          snippet: text ? `${meta} — ${text}` : meta,
          publishedAt: h.created_at,
          author: h.author,
          category: "it",
        };
      });
    },
  },
  {
    id: "github",
    label: "GitHub Public Repositories API",
    kind: "open_api",
    categories: ["it", "packages"],
    weight: 1.1,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(
        query
      )}&per_page=${Math.min(ctx.maxPerEngine, 10)}`;
      const data = await fetchJson<{
        incomplete_results?: boolean;
        items?: Array<{
          html_url: string;
          full_name: string;
          description?: string | null;
          stargazers_count?: number;
          language?: string | null;
          updated_at?: string;
        }>;
      }>(url, ctx, { Accept: "application/vnd.github+json" }, "github");
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("Invalid github API response envelope: expected JSON object.");
      }
      const ghItems = assertArrayCollection<{
        html_url: string;
        full_name: string;
        description?: string | null;
        stargazers_count?: number;
        language?: string | null;
        updated_at?: string;
      }>(data.items, "github", "items");
      if (data.incomplete_results === true) {
        ctx.reportPartialFailure?.(
          "GitHub search API returned incomplete_results: true (upstream query time limit exceeded)."
        );
      }
      return ghItems.map((repo, idx): RawEngineHit => ({
        engine: "github",
        rank: idx + 1,
        url: repo.html_url,
        title: `${repo.full_name} — GitHub`,
        snippet: [
          repo.description,
          repo.language ? `Lang: ${repo.language}` : null,
          repo.stargazers_count !== undefined ? `★ ${repo.stargazers_count}` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        publishedAt: repo.updated_at,
        category: "it",
      }));
    },
  },
  {
    id: "gitlab",
    label: "GitLab Public Projects API",
    kind: "open_api",
    categories: ["it", "packages"],
    weight: 0.95,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://gitlab.com/api/v4/projects?search=${encodeURIComponent(
        query
      )}&order_by=star_count&sort=desc&per_page=${Math.min(ctx.maxPerEngine, 10)}`;
      const items = await fetchJson<
        Array<{
          web_url: string;
          path_with_namespace: string;
          description?: string | null;
          star_count?: number;
          last_activity_at?: string;
        }>
      >(url, ctx, undefined, "gitlab");
      const gitlabItems = assertArrayCollection<{
        web_url: string;
        path_with_namespace: string;
        description?: string | null;
        star_count?: number;
        last_activity_at?: string;
      }>(items, "gitlab", "root");
      return gitlabItems.map((proj, idx): RawEngineHit => ({
        engine: "gitlab",
        rank: idx + 1,
        url: proj.web_url,
        title: `${proj.path_with_namespace} — GitLab`,
        snippet: [
          proj.description,
          proj.star_count !== undefined ? `★ ${proj.star_count}` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        publishedAt: proj.last_activity_at,
        category: "it",
      }));
    },
  },
  {
    id: "openstreetmap",
    label: "OpenStreetMap Nominatim API",
    kind: "open_api",
    categories: ["maps"],
    weight: 0.9,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(
        query
      )}&format=jsonv2&limit=${Math.min(ctx.maxPerEngine, 8)}`;
      const items = await fetchJson<
        Array<{
          place_id: number;
          osm_type?: string;
          osm_id?: number;
          display_name: string;
          lat: string;
          lon: string;
          category?: string;
          type?: string;
        }>
      >(url, ctx, undefined, "openstreetmap");
      const osmItems = assertArrayCollection<{
        place_id: number;
        osm_type?: string;
        osm_id?: number;
        display_name: string;
        lat: string;
        lon: string;
        category?: string;
        type?: string;
      }>(items, "openstreetmap", "root");
      return osmItems.map((p, idx): RawEngineHit => {
        const osmPath = p.osm_type && p.osm_id ? `${p.osm_type}/${p.osm_id}` : "";
        return {
          engine: "openstreetmap",
          rank: idx + 1,
          url: osmPath
            ? `https://www.openstreetmap.org/${osmPath}`
            : `https://www.openstreetmap.org/?mlat=${p.lat}&mlon=${p.lon}#map=14/${p.lat}/${p.lon}`,
          title: p.display_name,
          snippet: `${p.category ?? "place"}/${p.type ?? "location"} · Lat ${p.lat}, Lon ${p.lon}`,
          category: "maps",
        };
      });
    },
  },
  {
    id: "wikinews",
    label: "Wikinews Open API",
    kind: "open_api",
    categories: ["news"],
    weight: 0.95,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const lang = resolveWikimediaLanguageLabel(ctx.language);
      const url = buildVerifiedWikimediaUrl(
        lang,
        "wikinews.org",
        `/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(
          query
        )}&srlimit=${Math.min(ctx.maxPerEngine, 10)}&format=json&origin=*`
      );
      const data = await fetchJson<
        MediaWikiEnvelope & {
          query?: { search?: Array<{ title: string; snippet: string; timestamp?: string }> };
        }
      >(url, ctx, undefined, "wikinews");
      assertNoMediaWikiApiError(data, "wikinews");
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("Invalid wikinews API response envelope: expected JSON object.");
      }
      const newsItems = assertArrayCollection<{
        title: string;
        snippet: string;
        timestamp?: string;
      }>(data.query?.search, "wikinews", "query.search");
      return newsItems.map((it, idx): RawEngineHit => ({
        engine: "wikinews",
        rank: idx + 1,
        url: buildVerifiedWikimediaUrl(
          lang,
          "wikinews.org",
          `/wiki/${encodeURIComponent(it.title.replace(/ /g, "_"))}`
        ),
        title: `${it.title} — Wikinews`,
        snippet: stripHtmlTags(it.snippet),
        publishedAt: it.timestamp,
        category: "news",
      }));
    },
  },
  {
    id: "peertube",
    label: "PeerTube (SepiaSearch Open API)",
    kind: "open_api",
    categories: ["videos"],
    weight: 0.95,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: true,
    async search(query, ctx) {
      const nsfwParam =
        ctx.safeSearch === true ? "&nsfw=false" : ctx.safeSearch === false ? "&nsfw=both" : "";
      const url = `https://sepiasearch.org/api/v1/search/videos?search=${encodeURIComponent(
        query
      )}&count=${Math.min(ctx.maxPerEngine, 10)}${nsfwParam}`;
      const data = await fetchJson<{
        data?: Array<{
          url: string;
          name: string;
          description?: string | null;
          publishedAt?: string;
          thumbnailUrl?: string;
          nsfw?: boolean;
          account?: { displayName?: string };
        }>;
      }>(url, ctx, undefined, "peertube");
      const videos = assertArrayCollection<{
        url: string;
        name: string;
        description?: string | null;
        publishedAt?: string;
        thumbnailUrl?: string;
        nsfw?: boolean;
        account?: { displayName?: string };
      }>(data?.data, "peertube", "data");
      return videos
        .filter((v) => !(ctx.safeSearch === true && v.nsfw === true))
        .map((v, idx): RawEngineHit => ({
          engine: "peertube",
          rank: idx + 1,
          url: v.url,
          title: v.name,
          snippet:
            sliceToCodePointBoundary(
              (v.description ?? "").replace(/\s+/g, " ").trim(),
              260
            ) || "PeerTube video",
          publishedAt: v.publishedAt,
          author: v.account?.displayName,
          thumbnailUrl: v.thumbnailUrl,
          category: "videos",
        }));
    },
  },
];
