import {
  beginCacheWriteOrderTicket,
  CacheOrderDomain,
  deleteCacheEntryIfAtMostSeq,
  encodeCacheNamespaceToken,
  encodePageNamespacePrefix,
  getActiveOrderTrackingStats,
  type RequestOrderTicket,
  runInStoreArrivalOrder,
} from "./cache/order-tracker.js";
import {
  ChromeStorageCacheStore,
  cloneCachePayload,
  MemoryCacheStore,
  type ChromeStorageAreaLike,
  type ChromeStorageCacheOptions,
} from "./cache/stores.js";
import {
  classifyQueryVolatility,
  computeParaphraseSimilarity,
  extractQuerySignatureTokens,
  normalizeQueryKey,
} from "./cache/ttl-policy.js";
import {
  ALL_CATEGORIES,
  ALL_ENGINE_IDS,
  DEFAULT_SETTINGS,
  ENGINE_PRESETS,
  MAX_TIMEOUT_MS,
  parseCategoriesParam,
  parseEnginesParam,
  parseSettingsYaml,
  validateFanoutSettings,
} from "./config/settings.js";
import {
  DEFAULT_CRAWL_MAX_DEPTH,
  DEFAULT_CRAWL_MAX_PAGES,
  evaluateSiteScope,
  executeWebCrawl,
  executeWebMap,
  MAX_CRAWL_MAX_DEPTH,
  MAX_CRAWL_MAX_PAGES,
} from "./crawler/site-crawler.js";
import { executeCheckEngines } from "./diagnostics/engine-checker.js";
import { outdatedOffer, planSearch, runPlan, stalePageReason } from "./engines/routing.js";
import type { ProviderOptions } from "./engines/providers.js";
export type { Account, UsageStore, ProviderOptions } from "./engines/providers.js";
import { EngineRegistry } from "./engines/engine-registry.js";
import {
  assertNoMediaWikiApiError,
  assertValidLanguageOption,
  buildVerifiedWikimediaUrl,
  EngineBlockedError,
} from "./engines/open-api-engines.js";
import {
  exportFetchedDocument,
  exportSearchResponse,
  exportSearchResponseWithMetrics,
} from "./export/formatters.js";
import {
  canonicalizeResourceUrl,
  canonicalizeUrl,
  normalizeHttpUrl,
  unwrapSearchRedirectUrl,
} from "./fusion/canonical-url.js";
import { fuseResultsWithRrf } from "./fusion/rrf.js";
import { LocalDocumentIndex, type LocalDocumentIndexOptions } from "./index/local-index.js";
import { scoreTextsWithBm25, stemToken, tokenizeForBm25 } from "./ranker/bm25.js";
import {
  findUnclosedCodeFence,
  isClosingCodeFence,
  matchAtxHeading,
  matchOpeningCodeFence,
  splitIntoSentences,
  splitMarkdownIntoUnits,
} from "./ranker/chunker.js";
import {
  CHARS_PER_TOKEN,
  buildBudgetedSearchContext,
  compressDocumentForQuery,
  estimateTokens,
  sliceToCodePointBoundary,
  truncateTextToTokenBudget,
} from "./ranker/compressor.js";
import { IsomorphicDomParser } from "./reader/dom-parser.js";
import { extractReadableHtml } from "./reader/readability-extract.js";
import { htmlToCleanMarkdown } from "./reader/turndown-gfm.js";
import {
  executeWebFetch,
  raceReaderDeadline,
  resolveReaderWorker,
  getFetchedPageDependencyMeta,
  isPageCacheEntrySupersededInMemory,
  type SearchDeepReadDependency,
  type StoredCachedFetchedDocument,
  UnsupportedMediaTypeError,
} from "./reader/web-fetch.js";
import {
  evaluateRobotsTxt,
  normalizeRobotsPathEncoding,
  parseRobotsTxt,
  RobotsBlockedError,
  RobotsTxtPolicy,
} from "./security/robots-txt.js";
import {
  assertSafePublicHttpUrl,
  getPrivateOrReservedHostReason,
  isHostExplicitlyAllowlisted,
  isIpLiteralHostname,
  isPrivateOrReservedHost,
  normalizePublicHttpUrl,
  resolveAndValidateConnectAddress,
  SsrfBlockedError,
  verifySafePublicHttpUrl,
  type SsrfValidationOptions,
  type ValidatedConnectTarget,
} from "./security/ssrf-guard.js";
import { dispatchFanoutToolCall, FANOUT_LLM_TOOLS } from "./tools/llm-tools.js";
import { ExtensionBridgeTransport } from "./transport/extension-bridge.js";
import {
  extractCharsetFromContentType,
  NativeFetchTransport,
  type NativeFetchTransportOptions,
  type PinnedConnectAdapter,
  type PinnedConnectionRawResponse,
  type PinnedConnectionRequest,
} from "./transport/fetch-transport.js";
import type {
  CacheStore,
  CheckEnginesOptions,
  DomParserProvider,
  EngineCheckReport,
  EngineDefinition,
  EngineHealthSnapshot,
  EngineId,
  ExportFormat,
  FanoutSettings,
  FetchedDocument,
  FetchTransport,
  FusedSearchHit,
  IndexedLocalDocument,
  LocalIndexDocumentInput,
  LocalIndexSearchOptions,
  LocalIndexSearchResponse,
  WebCrawlOptions,
  WebCrawlResponse,
  WebFetchOptions,
  WebMapOptions,
  WebMapResponse,
  WebSearchOptions,
  WebSearchResponse,
  SearchRouting,
} from "./types.js";

function isSearchCacheMutationSuperseded(
  domain: CacheOrderDomain,
  scopePrefix: string,
  exactCacheKey: string,
  querySigTokens: string[],
  requestSeq: number
): boolean {
  if ((domain.latestKeySeq.get(exactCacheKey) ?? 0) > requestSeq) {
    return true;
  }
  const ops = domain.recentSearchOps.get(scopePrefix);
  if (!ops) return false;
  for (const op of ops) {
    if (op.seq <= requestSeq) continue;
    if (op.exactKey === exactCacheKey) return true;
    if (
      op.isEmpty &&
      querySigTokens.length > 0 &&
      op.tokens.length > 0 &&
      computeParaphraseSimilarity(querySigTokens, op.tokens) >= op.threshold
    ) {
      return true;
    }
  }
  return false;
}

export { FANOUT_VERSION } from "./version.js";
export { IndexCapacityError } from "./index/local-index.js";
import { assertBoundedInt, MAX_READER_BYTES } from "./config/settings.js";
import { HttpError } from "./errors.js";
export { FanoutError, HttpError, RedirectNotFollowedError } from "./errors.js";
function structuredRoutingCopy({primary, backup, attempted, successful}: SearchRouting): SearchRouting {
  return {primary: [...primary], backup: [...backup], attempted: [...attempted], successful: [...successful]};
}

function validateOptions(opts: WebSearchOptions | WebFetchOptions | WebCrawlOptions | WebMapOptions | undefined) {
  if (!opts) return;
  for (const field of ["safeSearch", "includeImages"]) {
    const value = (opts as Record<string, unknown>)[field];
    if (value !== undefined && typeof value !== "boolean") throw new TypeError(field + " must be a boolean");
  }
  for (const [key, min, max] of [
    ["timeoutMs", 1, MAX_TIMEOUT_MS], ["maxResults", 0, 500], ["maxPerEngine", 1, 500],
    ["deepReadTopN", 0, 50], ["maxOutputTokens", 1, 2_000_000],
    ["maxBytes", 1, MAX_READER_BYTES], ["charThreshold", 0, 1_000_000],
    // Preserve documented clamping of finite positive values at the crawler boundary.
    ["maxLinks", 1, Number.MAX_SAFE_INTEGER], ["maxPages", 1, Number.MAX_SAFE_INTEGER],
    ["maxDepth", 0, Number.MAX_SAFE_INTEGER], ["maxAttempts", 1, Number.MAX_SAFE_INTEGER],
    ["maxQueueSize", 1, Number.MAX_SAFE_INTEGER], ["concurrency", 1, Number.MAX_SAFE_INTEGER],
    ["maxDurationMs", 1, 2_147_483_647]
  ] as const) {
    const v = (opts as WebSearchOptions & WebFetchOptions & WebMapOptions & WebCrawlOptions)[key];
    if (v !== undefined) assertBoundedInt(v, key, min, max);
  }
}

export * from "./types.js";
export type {
  ChromeStorageAreaLike,
  ChromeStorageCacheOptions,
  LocalDocumentIndexOptions,
  NativeFetchTransportOptions,
  PinnedConnectAdapter,
  PinnedConnectionRawResponse,
  PinnedConnectionRequest,
  SsrfValidationOptions,
  ValidatedConnectTarget,
};
export {
  ALL_ENGINE_IDS,
  ALL_CATEGORIES,
  DEFAULT_SETTINGS,
  ENGINE_PRESETS,
  MAX_TIMEOUT_MS,
  parseEnginesParam,
  parseCategoriesParam,
  parseSettingsYaml,
  validateFanoutSettings,
  NativeFetchTransport,
  extractCharsetFromContentType,
  ExtensionBridgeTransport,
  assertNoMediaWikiApiError,
  assertValidLanguageOption,
  buildVerifiedWikimediaUrl,
  EngineBlockedError,
  IsomorphicDomParser,
  extractReadableHtml,
  htmlToCleanMarkdown,
  UnsupportedMediaTypeError,
  SsrfBlockedError,
  getPrivateOrReservedHostReason,
  isPrivateOrReservedHost,
  isHostExplicitlyAllowlisted,
  isIpLiteralHostname,
  assertSafePublicHttpUrl,
  resolveAndValidateConnectAddress,
  verifySafePublicHttpUrl,
  normalizePublicHttpUrl,
  RobotsBlockedError,
  normalizeRobotsPathEncoding,
  parseRobotsTxt,
  evaluateRobotsTxt,
  RobotsTxtPolicy,
  DEFAULT_CRAWL_MAX_PAGES,
  MAX_CRAWL_MAX_PAGES,
  DEFAULT_CRAWL_MAX_DEPTH,
  MAX_CRAWL_MAX_DEPTH,
  evaluateSiteScope,
  executeWebMap,
  executeWebCrawl,
  executeCheckEngines,
  LocalDocumentIndex,
  canonicalizeUrl,
  normalizeHttpUrl,
  unwrapSearchRedirectUrl,
  fuseResultsWithRrf,
  splitMarkdownIntoUnits,
  splitIntoSentences,
  matchOpeningCodeFence,
  isClosingCodeFence,
  matchAtxHeading,
  findUnclosedCodeFence,
  scoreTextsWithBm25,
  tokenizeForBm25,
  stemToken,
  CHARS_PER_TOKEN,
  sliceToCodePointBoundary,
  compressDocumentForQuery,
  buildBudgetedSearchContext,
  truncateTextToTokenBudget,
  estimateTokens,
  classifyQueryVolatility,
  computeParaphraseSimilarity,
  extractQuerySignatureTokens,
  normalizeQueryKey,
  MemoryCacheStore,
  ChromeStorageCacheStore,
  cloneCachePayload,
  deleteCacheEntryIfAtMostSeq,
  getActiveOrderTrackingStats,
  exportSearchResponse,
  exportFetchedDocument,
  EngineRegistry,
  FANOUT_LLM_TOOLS,
  dispatchFanoutToolCall,
};

export interface FanoutClientConfig {
  transport?: FetchTransport;
  dom?: DomParserProvider;
  cache?: CacheStore;
  /** Optional namespace isolating shared cache entries across distinct client deployments */
  cacheNamespace?: string;
  settings?: Omit<Partial<FanoutSettings>, "reader" | "ranker" | "cache"> & {
    reader?: Partial<FanoutSettings["reader"]>;
    ranker?: Partial<FanoutSettings["ranker"]>;
    cache?: Partial<FanoutSettings["cache"]>;
  };
  settingsYaml?: string;
  extraEngines?: EngineDefinition[];
  providers?: ProviderOptions;
  /** Share one registry across related clients to preserve provider cooldowns. */
  registry?: EngineRegistry;
  /** Trusted Node file URL for the packaged extract-worker.js when bundling the client. */
  readerWorkerUrl?: URL;
  robotsPolicy?: RobotsTxtPolicy;
  /** Paraphrase token Jaccard threshold for semantic cache hits (default: 0.8) */
  semanticCacheThreshold?: number;
  /** Explicit allowlist of private/LAN hostnames permitted when `blockPrivateNetworks` is true */
  allowedHosts?: readonly string[];
  /** Optional async DNS resolver hook to guard against DNS-rebinding to private/reserved IPs */
  dnsLookup?: (hostname: string) => Promise<string[]>;
  /** Optional pre-populated `LocalDocumentIndex` instance for offline/hybrid BM25 retrieval */
  localIndex?: LocalDocumentIndex;
  /** Automatically index every document retrieved via `webFetch()` or deep-read into `localIndex` */
  autoIndexFetchedPages?: boolean;
}

export interface SavingsMetrics {
  totalSearches: number;
  cacheHits: number;
  totalFetches: number;
  rawTokensProcessed: number;
  compressedTokensReturned: number;
  tokensSaved: number;
  savingsPct: number;
}

function distinctPublisherArticles(hits: FusedSearchHit[], limit: number): FusedSearchHit[] {
  const seen = new Map<string, string[]>();
  const results: FusedSearchHit[] = [];
  for (const hit of hits) {
    if (results.length >= limit) break;
    if (hit.engines.includes("local_index")) {
      results.push(hit);
      continue;
    }
    const url = new URL(hit.url);
    const slug = url.pathname.split("/").filter(Boolean).at(-1);
    if (slug && !url.search && /^[a-z0-9]+(?:-[a-z0-9]+){4,}$/i.test(slug)) {
      const host = url.hostname.replace(/^www\./, "");
      const title = hit.title.toLowerCase().replace(/[’']/g, "").replace(/\s+[-|–—]\s+.*$/, "").trim();
      const key = slug + "|" + title;
      const publishers = seen.get(key) ?? [];
      if (title.length >= 20 && publishers.some(h => h === host || h.endsWith("." + host) || host.endsWith("." + h))) continue;
      publishers.push(host);
      seen.set(key, publishers);
    }
    results.push(hit);
  }
  return results;
}

export class FanoutClient {
  public readonly transport: FetchTransport;
  public readonly dom: DomParserProvider;
  public readonly cache: CacheStore;
  public readonly registry: EngineRegistry;
  public readonly localIndex: LocalDocumentIndex;
  public readonly robotsPolicy: RobotsTxtPolicy;
  private readonly readerWorkerUrl?: URL;
  public settings: FanoutSettings;
  private readonly semanticCacheThreshold: number;
  private readonly cacheNamespace: string;
  private readonly allowedHosts?: readonly string[];
  private readonly dnsLookup?: (hostname: string) => Promise<string[]>;
  private readonly autoIndexFetchedPages: boolean;

  private stats: SavingsMetrics = {
    totalSearches: 0,
    cacheHits: 0,
    totalFetches: 0,
    rawTokensProcessed: 0,
    compressedTokensReturned: 0,
    tokensSaved: 0,
    savingsPct: 0,
  };

  constructor(config?: FanoutClientConfig) {
    if (config?.registry && (config.extraEngines || config.providers)) throw new Error("Configure adapters on the shared registry");
    this.registry = config?.registry ?? new EngineRegistry(config?.extraEngines, config?.providers);
    const allowedIds = new Set<string>(this.registry.listDefinitions().map((d) => d.id));

    const baseSettings = config?.settingsYaml
      ? parseSettingsYaml(config.settingsYaml, { allowedEngineIds: allowedIds })
      : DEFAULT_SETTINGS;

    const resolvedPreset = config?.settings?.defaultPreset ?? baseSettings.defaultPreset;
    if (!(resolvedPreset in ENGINE_PRESETS)) {
      throw new Error(`Unknown defaultPreset: "${String(resolvedPreset)}"`);
    }

    const resolvedEngines =
      config?.settings?.engines !== undefined
        ? parseEnginesParam(config.settings.engines, { strict: true, allowedIds })
        : config?.settings?.defaultPreset !== undefined
        ? [...ENGINE_PRESETS[resolvedPreset]]
        : [...baseSettings.engines];
    const resolvedFormats = [...(config?.settings?.formats ?? baseSettings.formats)];

    // Defensive copies ensure independent clients never share mutable settings arrays
    this.settings = validateFanoutSettings({
      ...baseSettings,
      ...config?.settings,
      defaultPreset: resolvedPreset,
      engines: resolvedEngines,
      allowedEngines: config?.settings?.engines !== undefined ? [...resolvedEngines] :
        baseSettings.allowedEngines ? [...baseSettings.allowedEngines] :
        config?.settings?.allowedEngines ? [...config.settings.allowedEngines] : undefined,
      formats: resolvedFormats,
      reader: { ...baseSettings.reader, ...config?.settings?.reader },
      ranker: { ...baseSettings.ranker, ...config?.settings?.ranker },
      cache: { ...baseSettings.cache, ...config?.settings?.cache },
    });

    this.allowedHosts = config?.allowedHosts ? [...config.allowedHosts] : undefined;
    this.dnsLookup = config?.dnsLookup;
    this.transport =
      config?.transport ??
      new NativeFetchTransport({
        blockPrivateNetworks: this.settings.reader.blockPrivateNetworks !== false,
        allowedHosts: this.allowedHosts,
        dnsLookup: this.dnsLookup,
      });
    this.dom = config?.dom ?? new IsomorphicDomParser();
    if (config?.readerWorkerUrl && config.readerWorkerUrl.protocol !== "file:") {
      throw new TypeError("readerWorkerUrl must be a trusted local file URL");
    }
    this.readerWorkerUrl = resolveReaderWorker(this.dom, config?.readerWorkerUrl && new URL(config.readerWorkerUrl.href));
    this.cache = config?.cache ?? new MemoryCacheStore();
    this.localIndex = config?.localIndex ?? new LocalDocumentIndex();
    this.robotsPolicy = config?.robotsPolicy ?? new RobotsTxtPolicy();
    this.semanticCacheThreshold = config?.semanticCacheThreshold ?? 0.8;
    this.cacheNamespace = (config?.cacheNamespace ?? "").trim();
    this.autoIndexFetchedPages = Boolean(config?.autoIndexFetchedPages);
  }

  /**
   * Async factory that automatically resolves `linkedom`'s `DOMParser` when running in Node.js/CLI,
   * while using native `window.DOMParser` in browsers and the unpacked Manifest V3 extension.
   */
  static async create(config?: FanoutClientConfig): Promise<FanoutClient> {
    const dom = config?.dom ?? (await IsomorphicDomParser.create());
    return new FanoutClient({ ...config, dom });
  }

  /** Bind a request-scoped transport while retaining the same trust boundary, counters and storage. */
  withTransport(transport: FetchTransport): FanoutClient {
    const scoped = new FanoutClient({
      registry: this.registry, robotsPolicy: this.robotsPolicy, readerWorkerUrl: this.readerWorkerUrl, transport, dom: this.dom, cache: this.cache, localIndex: this.localIndex,
      autoIndexFetchedPages: this.autoIndexFetchedPages, cacheNamespace: this.cacheNamespace,
      allowedHosts: this.allowedHosts, dnsLookup: this.dnsLookup, semanticCacheThreshold: this.semanticCacheThreshold
    });
    scoped.settings = { ...this.settings, engines: [...this.settings.engines], ranker: {...this.settings.ranker},
      reader: {...this.settings.reader}, cache: {...this.settings.cache}, formats: [...this.settings.formats],
      allowedEngines: this.settings.allowedEngines?.slice() };
    scoped.stats = this.stats;
    return scoped;
  }

  private getSsrfOptions(allowPrivateNetworks?: boolean): SsrfValidationOptions {
    const blockPrivate =
      allowPrivateNetworks === true
        ? false
        : this.settings.reader.blockPrivateNetworks !== false;
    return {
      blockPrivateNetworks: blockPrivate,
      allowedHosts: this.allowedHosts,
      dnsLookup: this.dnsLookup,
    };
  }

  /**
   * Full-Page Reader (`web_fetch`):
   * Passes the target URL through `DOMParser`, `@mozilla/readability`, and `turndown` (GFM)
   * to extract clean Markdown (or HTML/JSON/CSV/RSS), enforcing SSRF and optional `robots.txt` policies.
   */
  async webFetch(url: string, options?: WebFetchOptions): Promise<FetchedDocument> {
    validateOptions(options);
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Request aborted");
    }
    this.stats.totalFetches += 1;
    const doc = await executeWebFetch(
      url,
      {
        transport: this.transport,
        dom: this.dom,
        readerWorkerUrl: this.readerWorkerUrl,
        settings: this.settings,
        cache: this.cache,
        cacheNamespace: this.cacheNamespace || undefined,
        robotsPolicy: this.robotsPolicy,
        localIndex: this.localIndex,
        autoIndex: this.autoIndexFetchedPages,
        orderAnchor: this,
        ssrfOptions: this.getSsrfOptions(options?.allowPrivateNetworks),
      },
      options
    );
    const returnedTokens =
      doc.formattedOutput !== undefined
        ? estimateTokens(doc.formattedOutput)
        : doc.compressedTokens ?? doc.estimatedTokens;
    this.recordTokenStats(Math.max(doc.estimatedTokens, returnedTokens), returnedTokens);
    return doc;
  }

  /**
   * Site Mapper (`web_map`):
   * Discovers, canonicalizes, and deduplicates links from a seed page plus `/robots.txt` `Sitemap:` directives
   * and `/sitemap.xml`.
   */
  async webMap(url: string, options?: WebMapOptions): Promise<WebMapResponse> {
    validateOptions(options);
    return executeWebMap(
      url,
      {
        transport: this.transport,
        dom: this.dom,
        readerWorkerUrl: this.readerWorkerUrl,
        settings: this.settings,
        cache: this.cache,
        cacheNamespace: this.cacheNamespace || undefined,
        robotsPolicy: this.robotsPolicy,
        ssrfOptions: this.getSsrfOptions(options?.allowPrivateNetworks),
      },
      options
    );
  }

  /**
   * Bounded Site Crawler (`web_crawl`):
   * Performs a depth- and page-bounded BFS crawl, enforces SSRF and RFC 9309 `robots.txt` rules,
   * indexes crawled pages into `this.localIndex`, and ranks/compresses pages globally with Okapi BM25.
   */
  async webCrawl(url: string, options?: WebCrawlOptions): Promise<WebCrawlResponse> {
    validateOptions(options);
    const res = await executeWebCrawl(
      url,
      {
        transport: this.transport,
        dom: this.dom,
        readerWorkerUrl: this.readerWorkerUrl,
        settings: this.settings,
        cache: this.cache,
        cacheNamespace: this.cacheNamespace || undefined,
        robotsPolicy: this.robotsPolicy,
        localIndex: this.localIndex,
        orderAnchor: this,
        ssrfOptions: this.getSsrfOptions(options?.allowPrivateNetworks),
      },
      options
    );
    this.recordTokenStats(res.estimatedRawTokens, res.estimatedCompressedTokens);
    return res;
  }

  /**
   * Pre-Flight Engine Readiness Validator (`check_engines`):
   * Fires bounded-concurrency canary queries across selected zero-key engines and classifies
   * each into `"healthy"`, `"empty"`, `"blocked"`, or `"error"`.
   */
  async checkEngines(options?: CheckEnginesOptions): Promise<EngineCheckReport> {
    return executeCheckEngines(
      {
        registry: this.registry,
        settings: this.settings,
        transport: this.transport,
        dom: this.dom,
        ssrfOptions: this.getSsrfOptions(),
      },
      options
    );
  }

  /**
   * Indexes a document or note into `this.localIndex` for offline zero-network BM25 search.
   */
  indexDocument(doc: LocalIndexDocumentInput): IndexedLocalDocument {
    return this.localIndex.indexDocument(doc);
  }

  /**
   * Searches `this.localIndex` offline using field-weighted Okapi BM25 + query-focused sentence compression.
   */
  localSearch(query: string, options?: LocalIndexSearchOptions): LocalIndexSearchResponse {
    return this.localIndex.search(query, options);
  }

  /**
   * SearXNG + `firish/webfetch`-style Search -> Fetch -> Rank -> Compress pipeline.
   */
  async webSearch(query: string, options?: WebSearchOptions): Promise<WebSearchResponse> {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Search aborted");
    }
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      throw new Error("Search query must not be empty.");
    }

    const t0 = Date.now();
    validateOptions(options);
    assertValidLanguageOption(options?.language);
    const selected = this.registry.resolveEngines(this.settings, options);
    const plan = planSearch(trimmedQuery, this.settings, options, this.registry);
    const enginesToRun = plan ? [...plan.primary, ...plan.backup] : selected;
    this.stats.totalSearches += 1;

    const format: ExportFormat = options?.format ?? "markdown";
    const maxResults = options?.maxResults ?? this.settings.maxResults;
    const maxPerEngine = options?.maxPerEngine ?? Math.min(10, Math.max(plan || options?.verifyPreview ? 8 : 1, maxResults));
    const timeoutMs = options?.timeoutMs ?? this.settings.timeoutMs;
    const deepReadCount = plan?.image ? 0 :
      options?.deepReadTopN !== undefined
        ? options.deepReadTopN
        : this.settings.ranker.fetchTopPages;
    const totalTokenBudget =
      options?.maxOutputTokens ?? this.settings.ranker.maxOutputTokens;
    const fullResults = Boolean(options?.fullResults);
    const effectiveTokenBudget =
      options?.maxOutputTokens !== undefined || !fullResults
        ? totalTokenBudget
        : undefined;
    const langScope = (options?.language ?? "default").trim().toLowerCase();
    const safeScope =
      options?.safeSearch === undefined ? "default" : options.safeSearch ? "1" : "0";
    const ssrfOpts = this.getSsrfOptions(options?.allowPrivateNetworks);
    const effectiveAllowPrivate = ssrfOpts.blockPrivateNetworks === false;
    const includeLocalIndex = Boolean(options?.includeLocalIndex);

    const normalizedQuery = normalizeQueryKey(trimmedQuery);
    const querySigTokens = options?.allowParaphraseCache === true ? extractQuerySignatureTokens(trimmedQuery) : [];
    const { volatility, ttlSeconds } = classifyQueryVolatility(
      trimmedQuery,
      this.settings,
      options?.freshness ?? "auto"
    );

    const robotsScope = this.settings.reader.respectRobotsTxt
      ? `rob=${(this.settings.reader.robotsUserAgent ?? "fanoutjs").toLowerCase()}`
      : "rob=0";
    const readerScope =
      deepReadCount > 0
        ? `rct=${this.settings.reader.charThreshold}:rl=${
            this.settings.reader.includeLinks ? 1 : 0
          }:ri=${this.settings.reader.includeImages ? 2 : 0}:rb=${
            this.settings.reader.maxBytes
          }:${robotsScope}`
        : "rnone";
    const allowedHostsScope =
      this.allowedHosts && this.allowedHosts.length > 0
        ? [...this.allowedHosts].map((h) => h.toLowerCase()).sort().join(",")
        : "";
    const securityScope = `priv=${effectiveAllowPrivate ? 1 : 0}:ah=${allowedHostsScope}`;
    const localScope = includeLocalIndex
      ? `loc=${this.localIndex.cacheIdentity}`
      : "loc=0";

    const imageSearch = enginesToRun.some(id => this.registry.getDefinition(id)?.categories.includes("images"));
    const allowSimilar = options?.allowParaphraseCache === true;
    const sortedEngines = [...enginesToRun].sort();
    const engineDefsScope = sortedEngines
      .map((id) => this.registry.getEngineCacheSignature(id))
      .join(",");
    const fusionRankScope = `rrfk=${this.settings.rrfK}:cb=${this.settings.consensusBonus}:k1=${this.settings.ranker.bm25K1}:b=${this.settings.ranker.bm25B}:cw=${this.settings.ranker.contextWindowSentences}:ed=${engineDefsScope}`;

    const nsToken = encodeCacheNamespaceToken(this.cacheNamespace);
    const optionsScopeKey = [
      ...(nsToken ? [nsToken] : []),
      options?.verifyPreview ? "verified" : "standard",
      allowSimilar ? "v2r4-similar" : "v2r4-exact",
      sortedEngines.join(","),
      ...(plan ? ["adaptive-v2-live:"+plan.primary.join(",")] : []),
      ...(this.settings.allowedEngines && (options?.adaptive ?? this.settings.adaptive) ? ["fixed-list"] : []),
      `lang=${langScope}`,
      `safe=${safeScope}`,
      ...(imageSearch ? ["image-assets-v1"] : []),
      `max=${maxResults}`,
      `per=${maxPerEngine}`,
      `deep=${deepReadCount}`,
      readerScope,
      securityScope,
      localScope,
      fusionRankScope,
      `tok=${effectiveTokenBudget ?? "unbounded"}`,
      `full=${fullResults ? 1 : 0}`,
    ].join("|");

    const scopePrefix = `search:${optionsScopeKey}:`;
    const exactCacheKey = `${scopePrefix}${normalizedQuery}`;
    const maxAgeMs = ttlSeconds * 1000;
    const nsPrefix = encodePageNamespacePrefix(this.cacheNamespace);
    const pageExtractSettingsKey = `${nsPrefix}ct=${this.settings.reader.charThreshold}:links=${
      this.settings.reader.includeLinks ? 1 : 0
    }:imgs=${this.settings.reader.includeImages ? 2 : 0}`;

    type StoredSearchPayload = Omit<WebSearchResponse, "format" | "formattedOutput"> & {
      _deepReadDeps?: SearchDeepReadDependency[];
    };

    const assertSearchNotAborted = (): void => {
      if (options?.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error("Search aborted");
      }
    };

    const stripStoredSearchMeta = (
      raw: StoredSearchPayload
    ): Omit<WebSearchResponse, "format" | "formattedOutput"> => {
      const copy = { ...raw };
      delete copy._deepReadDeps;
      return copy;
    };

    const readerMaxAgeMs = this.settings.cache.ttlCurrentSeconds * 1000;

    const areSearchDeepReadDepsValid = async (
      raw: StoredSearchPayload,
      now: number
    ): Promise<boolean> => {
      const deps = raw._deepReadDeps;
      if (!Array.isArray(deps) || deps.length === 0) {
        return true;
      }
      if (!this.settings.cache.enabled || readerMaxAgeMs <= 0) {
        return deps.every((d) => !d.wasPageCached && !d.superseded);
      }
      for (const dep of deps) {
        // When page caching is active (`readerMaxAgeMs > 0`), any superseded or unpersisted
        // deep-read dependency (`wasPageCached === false`) is invalid and must never satisfy cache reads.
        if (dep.superseded || !dep.wasPageCached) {
          return false;
        }
        const pageHit = await this.cache.get<StoredCachedFetchedDocument>(
          dep.pageCacheKey
        );
        assertSearchNotAborted();
        if (
          !pageHit ||
          pageHit.expiresAt <= now ||
          now - pageHit.createdAt > readerMaxAgeMs
        ) {
          return false;
        }
        // Reject cached search summaries whenever the stored page version changed (writeSeq, timestamps, or raw digest)
        if ((pageHit.writeSeq ?? 0) !== dep.pageWriteSeq) {
          return false;
        }
        if (
          dep.pageCreatedAt !== undefined &&
          pageHit.createdAt !== dep.pageCreatedAt
        ) {
          return false;
        }
        if (
          dep.pageFetchedAt !== undefined &&
          pageHit.value?.fetchedAt !== dep.pageFetchedAt
        ) {
          return false;
        }
        const currentDigest = pageHit.value?._cacheOrigin?.rawDigest;
        if (
          dep.rawDigest !== undefined &&
          currentDigest !== undefined &&
          currentDigest !== dep.rawDigest
        ) {
          return false;
        }
      }
      return true;
    };

    let allocatedOrderTicket: RequestOrderTicket | undefined;
    let searchSettled = false;

    try {
      // Stage 1: Coordinate cache lookup + persistent write-ticket allocation in arrival order per store.
      // Cache hits return immediately without allocating a persistent write version (zero storage writes on reads).
      // Allocate inside the same `try / finally` that releases `allocatedOrderTicket` so cancellation during or right
      // after ticket allocation never leaves an orphaned `activeInFlight` ticket (G14).
      const prep = this.settings.cache.enabled
        ? await runInStoreArrivalOrder(this.cache, async () => {
            assertSearchNotAborted();
            let cachedMatch: {
              payload: Omit<WebSearchResponse, "format" | "formattedOutput">;
              matchType: "exact" | "semantic";
              hitAt: number;
            } | null = null;

            if (maxAgeMs > 0 && !options?.forceFresh) {
              try {
                const now = Date.now();
                const exactHit = await this.cache.get<StoredSearchPayload>(exactCacheKey);
                assertSearchNotAborted();
                if (
                  exactHit &&
                  exactHit.expiresAt > now &&
                  now - exactHit.createdAt <= maxAgeMs &&
                  (await areSearchDeepReadDepsValid(exactHit.value, now))
                ) {
                  cachedMatch = {
                    payload: stripStoredSearchMeta(cloneCachePayload(exactHit.value)),
                    matchType: "exact",
                    hitAt: now,
                  };
                } else if (allowSimilar) {
                  const candidateKeys = await this.cache.listKeys(scopePrefix);
                  assertSearchNotAborted();
                  let bestEntry: {
                    value: StoredSearchPayload;
                    sim: number;
                    createdAt: number;
                  } | null = null;
                  for (const key of candidateKeys) {
                    const entry = await this.cache.get<StoredSearchPayload>(key);
                    assertSearchNotAborted();
                    if (
                      !entry ||
                      entry.tokens.length === 0 ||
                      entry.expiresAt <= now ||
                      now - entry.createdAt > maxAgeMs
                    ) {
                      continue;
                    }
                    const sim = computeParaphraseSimilarity(querySigTokens, entry.tokens);
                    if (sim >= this.semanticCacheThreshold) {
                      if (!(await areSearchDeepReadDepsValid(entry.value, now))) {
                        continue;
                      }
                      if (
                        !bestEntry ||
                        sim > bestEntry.sim ||
                        (sim === bestEntry.sim && entry.createdAt > bestEntry.createdAt)
                      ) {
                        bestEntry = {
                          value: entry.value,
                          sim,
                          createdAt: entry.createdAt,
                        };
                      }
                    }
                  }
                  if (bestEntry) {
                    cachedMatch = {
                      payload: stripStoredSearchMeta(cloneCachePayload(bestEntry.value)),
                      matchType: "semantic",
                      hitAt: now,
                    };
                  }
                }
              } catch {
                // Keep caller cancellation strictly outside optional-storage error handlers (F10)
                assertSearchNotAborted();
              }
            }

            assertSearchNotAborted();

            if (cachedMatch) {
              return { cachedMatch, orderTicket: undefined as RequestOrderTicket | undefined };
            }

            const ticketPromise = beginCacheWriteOrderTicket(
              this.cache,
              Math.max(60_000, timeoutMs * 4)
            );
            void ticketPromise.then(
              (lateTicket) => {
                if (searchSettled) {
                  void lateTicket.finish();
                }
              },
              () => undefined
            );
            const ticket = await ticketPromise;
            if (searchSettled) {
              await ticket.finish();
            } else {
              allocatedOrderTicket = ticket;
            }
            assertSearchNotAborted();
            return { cachedMatch: null, orderTicket: ticket };
          })
        : { cachedMatch: null, orderTicket: undefined as RequestOrderTicket | undefined };

      assertSearchNotAborted();

      // Format retrieved cache hit outside recovery handler so formatter RangeErrors propagate without redundant network calls
      if (prep.cachedMatch) {
        assertSearchNotAborted();
        this.stats.cacheHits += 1;
        return this.finalizeSearchResponse(
          {
            ...prep.cachedMatch.payload,
            query: trimmedQuery,
            normalizedQuery,
            volatility,
            ttlSeconds: Math.min(ttlSeconds, prep.cachedMatch.payload.ttlSeconds),
            fromCache: true,
            cacheMatchType: prep.cachedMatch.matchType,
            elapsedMs: prep.cachedMatch.hitAt - t0,
          },
          format,
          false
        );
      }

      const orderTicket = prep.orderTicket;
      const requestSeq = orderTicket ? orderTicket.seq : 0;
      // Stage 2: Concurrent Multi-Engine Fan-Out + RRF Fusion
      const engineContext = {
        transport: this.transport,
        dom: this.dom,
        maxPerEngine,
        timeoutMs,
        language: options?.language ?? (plan && /\p{Script=Hebrew}/u.test(trimmedQuery) ? "he-IL"
          : plan && /[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(trimmedQuery) ? "ja-JP" : undefined),
        safeSearch: options?.safeSearch,
        allowPrivateNetworks: effectiveAllowPrivate,
        allowedHosts: this.allowedHosts,
        signal: options?.signal,
      };
      const {hits: rawHits, outcomes, warnings} = plan
        ? await runPlan(this.registry, plan, engineContext, maxResults)
        : await this.registry.fanOut(trimmedQuery, enginesToRun, engineContext);
      if (options?.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error("Search aborted");
      }

      const routing = {
        primary: [...(plan?.primary ?? selected)], backup: [...(plan?.backup ?? [])],
        attempted: outcomes.filter(o => !o.skippedReason || o.skippedReason === "stopped").map(o => o.engine),
        successful: outcomes.filter(o => o.ok).map(o => o.engine)
      };
      this.lastSearch = structuredRoutingCopy(routing);
      if (this.settings.allowedEngines && (options?.adaptive ?? this.settings.adaptive)) {
        warnings.push("Using the configured engine list. Adaptive routing is disabled for this search.");
      }
      const ranked = this.rankCandidates(rawHits, enginesToRun, plan, trimmedQuery, maxResults, includeLocalIndex, fullResults);
      const { pendingLocalExcerpts, fused } = ranked;
      let topResults = options?.verifyPreview
        ? await this.checkPreviews(fused, maxResults, options, t0 + timeoutMs)
        : ranked.topResults;
      if (topResults.length < ranked.topResults.length) warnings.push("Unavailable previews were omitted.");
      assertSearchNotAborted();

      let deepReadRawTokens = 0;
      let deepReadFailed = false;
      let deniedRead = false;
      let deepReadTruncated = false;
      let deepReadSuperseded = false;
      const deepReadDeps: SearchDeepReadDependency[] = [];

      const deepReadTargetSet = new Set<FusedSearchHit>();
      const stale = new Set<FusedSearchHit>();

      if (deepReadCount > 0 && topResults.length > 0 && !rawHits.every(h => plan && plan.score(h) < 1)) {
        const targets = topResults
          .filter((hit) => !hit.fetchedMarkdown && Boolean(normalizeHttpUrl(hit.url)))
          .slice(0, Math.min(deepReadCount, topResults.length));
        for (const t of targets) {
          deepReadTargetSet.add(t);
        }
        const perPageBudget = Math.max(
          60,
          Math.floor(totalTokenBudget / Math.max(1, targets.length))
        );

        const fetchSettled = await Promise.allSettled(
          targets.map(async (hit) => {
            assertSearchNotAborted();
            const normalizedHitUrl = normalizeHttpUrl(hit.url)!;
            try {
              const doc = await executeWebFetch(
                hit.url,
                {
                  transport: this.transport,
                  dom: this.dom,
                  readerWorkerUrl: this.readerWorkerUrl,
                  settings: this.settings,
                  cache: this.cache,
                  cacheNamespace: this.cacheNamespace || undefined,
                  robotsPolicy: this.robotsPolicy,
                  localIndex: this.localIndex,
                  autoIndex: this.autoIndexFetchedPages,
                  orderAnchor: this,
                  ssrfOptions: ssrfOpts,
                },
                {
                  timeoutMs: Math.min(timeoutMs, this.settings.reader.timeoutMs),
                  forceFresh: options?.forceFresh,
                  allowPrivateNetworks: effectiveAllowPrivate,
                  signal: options?.signal,
                }
              );
              assertSearchNotAborted();
              this.stats.totalFetches += 1;
              if (plan && !plan.image) {
                const reason = stalePageReason(hit.url, hit.title, trimmedQuery, doc);
                if (reason) {
                  warnings.push(reason + " omitted: " + hit.url);
                  stale.add(hit);
                  deepReadFailed = true;
                  return;
                }
              }
              if (doc.publishedTime && !hit.publishedAt) hit.publishedAt = doc.publishedTime;
              hit.fetchedMarkdown = doc.markdown;
              hit.truncated = doc.truncated;
              hit.excerptSource = "live_page";
              hit.liveFetchStatus = "ok";
              delete hit.liveFetchError;
              if (doc.truncated) {
                deepReadTruncated = true;
              }
              deepReadRawTokens += doc.estimatedTokens;
              const depMeta = getFetchedPageDependencyMeta(doc);
              const wasPageCached =
                depMeta?.wasPageCached ??
                (!doc.truncated && this.settings.cache.enabled && readerMaxAgeMs > 0);
              const wasSuperseded = Boolean(depMeta?.superseded);
              if (
                wasSuperseded ||
                (this.settings.cache.enabled &&
                  readerMaxAgeMs > 0 &&
                  !doc.truncated &&
                  !wasPageCached)
              ) {
                deepReadSuperseded = true;
              }
              deepReadDeps.push({
                requestedCanon: canonicalizeResourceUrl(normalizedHitUrl),
                finalCanon: canonicalizeResourceUrl(doc.finalUrl || normalizedHitUrl),
                normalizedRequestUrl: normalizedHitUrl,
                pageCacheKey:
                  depMeta?.pageCacheKey ??
                  `page:${pageExtractSettingsKey}:${normalizedHitUrl}`,
                pageWriteSeq: depMeta?.writeSeq ?? 0,
                pageCreatedAt: depMeta?.createdAt,
                pageFetchedAt: depMeta?.fetchedAt ?? doc.fetchedAt,
                rawDigest: depMeta?.rawDigest,
                wasPageCached,
                superseded: wasSuperseded,
              });

              if (fullResults) {
                hit.compressedExcerpt = doc.markdown;
              } else {
                hit.compressedExcerpt = compressDocumentForQuery(
                  doc.markdown,
                  trimmedQuery,
                  perPageBudget,
                  {
                    k1: this.settings.ranker.bm25K1,
                    b: this.settings.ranker.bm25B,
                    contextWindowSentences: this.settings.ranker.contextWindowSentences,
                  }
                );
              }
            } catch (fetchErr) {
              assertSearchNotAborted();
              const errMsg =
                fetchErr instanceof Error ? fetchErr.message : String(fetchErr);
              const isPolicyOrMediaRemoval =
                fetchErr instanceof UnsupportedMediaTypeError ||
                fetchErr instanceof SsrfBlockedError ||
                (fetchErr instanceof RobotsBlockedError && !fetchErr.temporaryOutage);
              const isHttpRemoval = fetchErr instanceof HttpError && [404, 410, 451].includes(fetchErr.status);

              if (plan && !plan.image && isHttpRemoval) stale.add(hit);
              if (isHttpRemoval || isPolicyOrMediaRemoval) {
                // Authoritative removal (`G09`): keep offline index intact, exclude withdrawn offline text
                // from the live result, record provenance, and surface an explicit retrieval warning.
                delete hit.compressedExcerpt;
                delete hit.fetchedMarkdown;
                hit.excerptSource = "web_snippet";
                hit.liveFetchStatus = "removed";
                hit.liveFetchError = errMsg;
                warnings.push(
                  pendingLocalExcerpts.has(hit)
                    ? `Live deep read failed for ${hit.url}: ${errMsg} (saved offline local_index copy excluded).`
                    : `Live deep read failed for ${hit.url}: ${errMsg}`
                );
                if (!isPolicyOrMediaRemoval) {
                  deepReadFailed = true;
                }
              } else {
                // Temporary outage (`503`, timeout, transient robots outage — `G09`):
                // label any offline fallback explicitly and emit a retrieval warning.
                hit.liveFetchStatus = "unavailable";
                hit.liveFetchError = errMsg;
                if (fetchErr instanceof HttpError && [401,403].includes(fetchErr.status) && !pendingLocalExcerpts.has(hit)) deniedRead = true;
                else deepReadFailed = true;
                const savedOffline = pendingLocalExcerpts.get(hit);
                if (savedOffline) {
                  hit.excerptSource = "local_index_fallback";
                  hit.compressedExcerpt = `[Offline saved copy — live fetch unavailable (${errMsg})] ${savedOffline}`;
                  warnings.push(
                    `Live deep read temporarily unavailable for ${hit.url}: ${errMsg}; using labeled offline local_index copy.`
                  );
                } else {
                  hit.excerptSource = "web_snippet";
                  if (fetchErr instanceof RobotsBlockedError) {
                    warnings.push(errMsg);
                  } else {
                    warnings.push(
                      `Live deep read temporarily unavailable for ${hit.url}: ${errMsg}`
                    );
                  }
                }
              }
            }
          })
        );
        // Never allow a mid-flight caller abort during deep reading to settle as a successful/cached search (R08 & F06)
        assertSearchNotAborted();
        for (const s of fetchSettled) {
          if (s.status === "rejected") {
            throw s.reason;
          }
        }
      }

      if (stale.size) {
        // Backfill from the scored pool without exceeding deepReadTopN or bypassing preview checks.
        const candidates = options?.verifyPreview ? topResults : fused;
        topResults = candidates.filter(hit => !stale.has(hit)).slice(0, maxResults);
      }

      if (plan && !plan.image && topResults.some(hit => hit.liveFetchStatus === "ok")) {
        // Keep outage diagnostics and offline copies, but lead with accessible evidence.
        const penalty = (hit: FusedSearchHit) => {
          if (hit.liveFetchStatus === "unavailable" || hit.liveFetchStatus === "removed") return 2;
          return outdatedOffer(trimmedQuery, hit.publishedAt) ? 1 : 0;
        };
        topResults.sort((a, b) => penalty(a) - penalty(b));
      }

      // Collapse alternate article paths only after live checks, so a dead alias
      // cannot hide a working one. Never backfill from unchecked preview URLs.
      if (plan && !plan.image) {
        const selected = new Set(topResults);
        const pool = options?.verifyPreview ? topResults :
          [...topResults, ...fused.filter(h => !stale.has(h) && !selected.has(h))];
        topResults = distinctPublisherArticles(pool, maxResults);
      }

      // Attach deferred local_index excerpts ONLY to merged hits that were NOT targeted for live deep reading (e.g. `deepReadTopN: 0`)
      for (const hit of topResults) {
        if (!deepReadTargetSet.has(hit) && !hit.compressedExcerpt) {
          const savedOffline = pendingLocalExcerpts.get(hit);
          if (savedOffline && !hit.snippet) {
            hit.compressedExcerpt = savedOffline;
            hit.excerptSource = "local_index";
          }
        }
      }

      const synthesizedContextMarkdown = buildBudgetedSearchContext(topResults, {
        maxOutputTokens: effectiveTokenBudget,
        fullResults,
      });

      const draftBase: Omit<WebSearchResponse, "format" | "formattedOutput"> = {
        query: trimmedQuery,
        normalizedQuery,
        volatility,
        ttlSeconds: deniedRead ? Math.min(ttlSeconds, 300) : ttlSeconds,
        fromCache: false,
        maxOutputTokens: effectiveTokenBudget,
        enginesUsed: plan ? enginesToRun.filter(id => outcomes.some(o=>o.engine===id)) : enginesToRun,
        routing,
        engineOutcomes: outcomes,
        warnings: warnings.length > 0 ? warnings : undefined,
        results: topResults,
        synthesizedContextMarkdown,
        estimatedRawTokens: deepReadRawTokens,
        estimatedCompressedTokens: 0,
        tokenSavingsPct: 0,
        elapsedMs: Date.now() - t0,
        generatedAt: Date.now(),
      };

      const unbudgetedMarkdownTokens = estimateTokens(
        exportSearchResponse({ ...draftBase, maxOutputTokens: undefined }, "markdown")
      );
      draftBase.estimatedRawTokens = Math.max(deepReadRawTokens, unbudgetedMarkdownTokens);

      // Require complete eligible outcomes and no degraded/failed provider before caching or deleting prior results (F06)
      const allEnginesReported = outcomes.length === draftBase.enginesUsed.length;
      const hasCompletePositiveOutcome = outcomes.some((o) => o.ok && !o.partialFailure);
      const hadTransientEngineFailure =
        !allEnginesReported ||
        outcomes.some(
          (o) =>
            (!o.ok && o.skippedReason !== "safe_search_unsupported" && o.stopReason !== "satisfied") ||
            Boolean(o.partialFailure)
        );
      if (
        this.settings.cache.enabled &&
        orderTicket &&
        !options?.verifyPreview &&
        !hadTransientEngineFailure &&
        !deepReadFailed &&
        !deepReadTruncated &&
        !deepReadSuperseded
      ) {
        const supersedeQuery = {
          kind: "search" as const,
          seq: requestSeq,
          scopePrefix,
          exactKey: exactCacheKey,
          tokens: querySigTokens,
        };

        const areAllDepsStillCurrentForWrite = async (
          candidate: StoredSearchPayload,
          now: number
        ): Promise<boolean> => {
          for (const dep of deepReadDeps) {
            if (
              dep.superseded ||
              isPageCacheEntrySupersededInMemory(
                orderTicket.domain,
                nsPrefix,
                dep.normalizedRequestUrl ?? dep.requestedCanon,
                dep.finalCanon,
                dep.pageCacheKey,
                dep.pageWriteSeq > 0 ? dep.pageWriteSeq : requestSeq
              )
            ) {
              return false;
            }
          }
          return areSearchDeepReadDepsValid(candidate, now);
        };

        await orderTicket.domain.runExclusive(async () => {
          if (
            orderTicket.isExpired() ||
            isSearchCacheMutationSuperseded(
              orderTicket.domain,
              scopePrefix,
              exactCacheKey,
              querySigTokens,
              requestSeq
            ) ||
            (await orderTicket.isPersistentlySuperseded(supersedeQuery))
          ) {
            return;
          }

          if (topResults.length > 0 && maxAgeMs > 0) {
            try {
              const now = Date.now();
              const payloadToStore: StoredSearchPayload = {
                ...cloneCachePayload(draftBase),
                ...(deepReadDeps.length > 0
                  ? { _deepReadDeps: cloneCachePayload(deepReadDeps) }
                  : {}),
              };
              // Never cache a search whose embedded deep-read page was refreshed or removed while search completed
              if (!(await areAllDepsStillCurrentForWrite(payloadToStore, now))) {
                return;
              }

              orderTicket.domain.recordSearchMutation(scopePrefix, {
                seq: requestSeq,
                exactKey: exactCacheKey,
                tokens: querySigTokens,
                isEmpty: false,
                threshold: this.semanticCacheThreshold,
              });
              await this.cache.set({
                key: exactCacheKey,
                normalizedQuery,
                tokens: querySigTokens,
                value: payloadToStore,
                createdAt: now,
                expiresAt: now + (deniedRead ? Math.min(maxAgeMs, 300_000) : maxAgeMs),
                hits: 0,
                writeSeq: requestSeq,
              });
              // Dekker post-write fence: atomically remove our entry only if its writeSeq <= requestSeq
              if (
                (await orderTicket.isPersistentlySuperseded(supersedeQuery)) ||
                !(await areAllDepsStillCurrentForWrite(payloadToStore, Date.now()))
              ) {
                await deleteCacheEntryIfAtMostSeq(this.cache, exactCacheKey, requestSeq);
              }
            } catch {
              // Optional cache persistence failure must never discard a computed search response
            }
          } else if (topResults.length === 0 && hasCompletePositiveOutcome) {
            // Successful empty refresh is authoritative across all workers sharing the persistent store:
            // record the invalidation in shared storage BEFORE deleting entries with `writeSeq <= requestSeq`.
            orderTicket.domain.recordSearchMutation(scopePrefix, {
              seq: requestSeq,
              exactKey: exactCacheKey,
              tokens: querySigTokens,
              isEmpty: true,
              threshold: this.semanticCacheThreshold,
            });
            await orderTicket.recordPersistentInvalidation({
              kind: "search",
              seq: requestSeq,
              scopePrefix,
              exactKey: exactCacheKey,
              tokens: querySigTokens,
              threshold: this.semanticCacheThreshold,
            });
            try {
              await deleteCacheEntryIfAtMostSeq(this.cache, exactCacheKey, requestSeq);
              const candidateKeys = allowSimilar ? await this.cache.listKeys(scopePrefix) : [];
              for (const key of candidateKeys) {
                if ((orderTicket.domain.latestKeySeq.get(key) ?? 0) > requestSeq) {
                  continue;
                }
                const entry = await this.cache.get<
                  Omit<WebSearchResponse, "format" | "formattedOutput">
                >(key);
                if (
                  entry &&
                  (entry.writeSeq ?? 0) <= requestSeq &&
                  entry.tokens.length > 0 &&
                  computeParaphraseSimilarity(querySigTokens, entry.tokens) >=
                    this.semanticCacheThreshold
                ) {
                  await deleteCacheEntryIfAtMostSeq(this.cache, key, requestSeq);
                }
              }
            } catch {
              // Optional cache cleanup failure must never discard a computed search response
            }
          }
        });
      }

      return this.finalizeSearchResponse(cloneCachePayload(draftBase), format, true);
    } finally {
      searchSettled = true;
      await allocatedOrderTicket?.finish();
    }
  }

  /**
   * Formats the output in the requested `format` and measures token counts & savings
   * directly against the `formattedOutput` string returned to the caller / LLM tool.
   */
  private rankCandidates(
    rawHits: import("./types.js").RawEngineHit[], enginesToRun: EngineId[],
    plan: ReturnType<typeof planSearch>, trimmedQuery: string, maxResults: number, includeLocalIndex: boolean, fullResults: boolean
  ) {
      const engineWeights: Partial<Record<EngineId, number>> = Object.create(null);
      for (const id of enginesToRun) {
        const def = this.registry.getDefinition(id);
        if (def) engineWeights[id] = def.weight;
      }

      const fused = fuseResultsWithRrf(rawHits, {
        k: this.settings.rrfK,
        consensusBonus: this.settings.consensusBonus,
        engineWeights,
        // Apply the output limit only after text scoring the bounded engine results.
      });

      const relevance = new Map<string,number>();
      if (plan) for (const hit of rawHits) {
        const key = hit.mediaUrl || hit.thumbnailUrl || canonicalizeUrl(hit.url);
        relevance.set(key, Math.max(relevance.get(key) ?? 0, plan.score(hit)));
      }

      const pendingLocalExcerpts = new WeakMap<FusedSearchHit, string>();

      for (const hit of fused) {
        hit.excerptSource = "web_snippet";
      }

      if (includeLocalIndex && this.localIndex.size > 0) {
        const localRes = this.localIndex.search(trimmedQuery, {
          maxResults: Math.max(1, maxResults),
          fullResults,
        });
        for (let idx = 0; idx < localRes.results.length; idx++) {
          const lh = localRes.results[idx];
          const localRrf = 1.15 / (this.settings.rrfK + idx + 1);
          const existing = fused.find((h) => canonicalizeResourceUrl(h.url) === lh.canonicalUrl);
          if (existing) {
            if (!existing.engines.includes("local_index")) {
              existing.engines.push("local_index");
            }
            existing.engineRanks.local_index = idx + 1;
            existing.rrfScore = Number(
              (existing.rrfScore + localRrf + this.settings.consensusBonus).toFixed(6)
            );
            // Defer offline excerpt attachment on hybrid web+local hits until live deep-read
            // outcome is known so withdrawn (404/410/451) pages never emit stale offline text (G09).
            if (lh.compressedExcerpt) {
              pendingLocalExcerpts.set(existing, lh.compressedExcerpt);
            }
          } else {
            const storedDoc = this.localIndex.getDocument(lh.id);
            fused.push({
              url: lh.url,
              canonicalUrl: lh.canonicalUrl,
              title: lh.title,
              snippet: lh.excerpt,
              rrfScore: Number(localRrf.toFixed(6)),
              bm25Score: lh.score,
              combinedScore: 0,
              engines: ["local_index"],
              engineRanks: { local_index: idx + 1 },
              categories: ["general"],
              compressedExcerpt: lh.compressedExcerpt,
              fetchedMarkdown: storedDoc?.markdown,
              excerptSource: "local_index",
            });
          }
        }
      }

      // Stage 3: Hybrid Snippet BM25 Boost + Optional Deep Full-Page Read & Sentence Compression
      const snippetTexts = fused.map((r) => `${r.title}. ${r.snippet}`);
      const bm25Scores = scoreTextsWithBm25(snippetTexts, trimmedQuery, {
        k1: this.settings.ranker.bm25K1,
        b: this.settings.ranker.bm25B,
      });
      const maxBm25 = Math.max(1, ...bm25Scores);

      for (let i = 0; i < fused.length; i++) {
        const normBm25 = bm25Scores[i] / maxBm25;
        fused[i].bm25Score = Number(bm25Scores[i].toFixed(4));
        const key = fused[i].mediaUrl || fused[i].thumbnailUrl || fused[i].canonicalUrl;
        const quality = relevance.get(key);
        if (quality !== undefined) fused[i].confidence = quality < 1 ? "partial" : "strong";
        const boost = (quality ?? 0) * 0.024;
        fused[i].combinedScore = Number((fused[i].rrfScore + normBm25 * 0.025 + boost).toFixed(6));
      }
      fused.sort((a, b) => b.combinedScore - a.combinedScore);
      const topResults = maxResults > 0 ? fused.slice(0, maxResults) : [];

      return { topResults, pendingLocalExcerpts, fused };
  }

  private async checkPreviews(
    candidates: FusedSearchHit[], max: number, options: WebSearchOptions, deadline: number
  ) {
    const valid: FusedSearchHit[] = [];
    const controller = new AbortController();
    const cancel = () => controller.abort(options.signal?.reason);
    options.signal?.addEventListener("abort", cancel, {once: true});
    const check = async (hit: FusedSearchHit) => {
      const url = hit.thumbnailUrl || hit.mediaUrl;
      if (!url || !hit.categories.includes("images")) return true;
      try {
        return await raceReaderDeadline(
          async () => options.verifyPreview!(url, controller.signal),
          deadline, Math.max(1, deadline - Date.now()), url, controller.signal
        );
      } catch {
        return false;
      }
    };
    try {
      const limit = Math.min(candidates.length, Math.max(12, max * 3));
      for (let start = 0; start < limit && valid.length < max; start += 3) {
        if (options.signal?.aborted) throw options.signal.reason ?? new Error("Search aborted");
        const batch = candidates.slice(start, Math.min(start + 3, limit));
        const checks = await Promise.all(batch.map(check));
        valid.push(...batch.filter((_, index) => checks[index]));
        if (Date.now() >= deadline) break;
      }
      return valid.slice(0, max);
    } finally {
      options.signal?.removeEventListener("abort", cancel);
      controller.abort();
    }
  }

  private finalizeSearchResponse(
    base: Omit<WebSearchResponse, "format" | "formattedOutput">,
    format: ExportFormat,
    recordStats: boolean
  ): WebSearchResponse {
    const finalized = exportSearchResponseWithMetrics(base, format);

    if (recordStats) {
      this.recordTokenStats(
        finalized.estimatedRawTokens,
        finalized.estimatedCompressedTokens
      );
    }

    return {
      ...base,
      estimatedRawTokens: finalized.estimatedRawTokens,
      estimatedCompressedTokens: finalized.estimatedCompressedTokens,
      tokenSavingsPct: finalized.tokenSavingsPct,
      format,
      formattedOutput: finalized.formattedOutput,
    };
  }

  private lastSearch?: SearchRouting;
  getStatus(): {
    readerWorkerAvailable: boolean;
    adaptive: boolean;
    lastSearch?: FanoutClient["lastSearch"];
    transport: string;
    defaultPreset: string;
    configuredEngines: EngineId[];
    supportedFormats: ExportFormat[];
    localIndexDocuments: number;
    enginesHealth: EngineHealthSnapshot[];
    providerUsage: ReturnType<EngineRegistry["getUsage"]>;
    savings: SavingsMetrics;
  } {
    return {
      readerWorkerAvailable: Boolean(this.readerWorkerUrl),
      adaptive: this.settings.adaptive !== false && !this.settings.allowedEngines,
      lastSearch: this.lastSearch ? structuredRoutingCopy(this.lastSearch) : undefined,
      transport: this.transport.name,
      defaultPreset: this.settings.defaultPreset,
      configuredEngines: [...this.settings.engines],
      supportedFormats: [...this.settings.formats],
      localIndexDocuments: this.localIndex.size,
      enginesHealth: this.registry.getHealthSnapshots(),
      providerUsage: this.registry.getUsage(),
      savings: this.getSavingsReport(),
    };
  }

  getSavingsReport(): SavingsMetrics {
    return { ...this.stats };
  }

  private recordTokenStats(rawTokens: number, compressedTokens: number): void {
    this.stats.rawTokensProcessed += rawTokens;
    this.stats.compressedTokensReturned += compressedTokens;
    this.stats.tokensSaved = Math.max(
      0,
      this.stats.rawTokensProcessed - this.stats.compressedTokensReturned
    );
    this.stats.savingsPct =
      this.stats.rawTokensProcessed > 0
        ? Math.round((this.stats.tokensSaved / this.stats.rawTokensProcessed) * 100)
        : 0;
  }
}
