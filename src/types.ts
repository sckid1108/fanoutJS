export type ExportFormat = "html" | "json" | "csv" | "rss" | "markdown";

export type EngineCategory =
  | "general"
  | "news"
  | "science"
  | "it"
  | "packages"
  | "images"
  | "videos"
  | "maps"
  | "encyclopedia";

export type EngineKind = "open_api" | "scraper";

export type EnginePreset =
  | "agent"
  | "general"
  | "science"
  | "dev"
  | "news"
  | "images"
  | "media"
  | "packages"
  | "open_apis"
  | "all";

export type EngineId = BuiltinEngineId | (string & {});
export type BuiltinEngineId =
  // Zero-Key Open APIs & Feeds
  | "wikipedia"
  | "wikidata"
  | "duckduckgo"
  | "duckduckgo_extra"
  | "marginalia"
  | "mojeek"
  | "arxiv"
  | "pubmed"
  | "crossref"
  | "openalex"
  | "stackoverflow"
  | "stackexchange"
  | "reddit"
  | "hackernews"
  | "github"
  | "gitlab"
  | "openstreetmap"
  // Zero-Key Code & Packages
  | "pypi"
  | "npm"
  | "crates"
  | "docker_hub"
  | "mdn"
  | "archlinux"
  // Zero-Key General Web Scrapers
  | "google"
  | "bing"
  | "brave"
  | "startpage"
  | "qwant"
  | "yahoo"
  | "yandex"
  // Zero-Key News Scrapers / Feeds
  | "google_news"
  | "bing_news"
  | "yahoo_news"
  | "wikinews"
  // Zero-Key Images & Video Scrapers / Open APIs
  | "google_images"
  | "bing_images"
  | "qwant_images"
  | "unsplash"
  | "youtube_noapi"
  | "vimeo"
  | "peertube"
  | "mwmbl"
  | "wiby"
  | "openlibrary"
  | "wikivoyage"
  | "wikibooks"
  | "wikiquote"
  | "wikisource"
  | "wikispecies"
  | "wikiversity"
  | "wiktionary"
  | "internet_archive"
  | "europe_pmc"
  | "tavily_keyless"
  | "wikidata_images"
  | "wikicommons_images"
  | "nasa_images"
  | "inaturalist"
  | "artic"
  | "openverse"
  | "searxng"
  | "searxng_images"
  | "brave_api"
  | "brave_api_images"
  | "exa"
  | "tavily"
  | "pexels"
  | "pixabay";

export interface RawEngineHit {
  engine: EngineId;
  rank: number;
  url: string;
  title: string;
  snippet: string;
  publishedAt?: string;
  author?: string;
  thumbnailUrl?: string;
  mediaUrl?: string;
  category: EngineCategory;
  metadata?: Record<string, string | number | boolean>;
}

export interface FusedSearchHit {
  /** Derived from text evidence, not visual recognition. */
  confidence?: "strong" | "partial";
  url: string;
  canonicalUrl: string;
  title: string;
  snippet: string;
  rrfScore: number;
  bm25Score?: number;
  combinedScore: number;
  engines: Array<EngineId | "local_index">;
  engineRanks: Partial<Record<EngineId | "local_index", number>>;
  categories: EngineCategory[];
  publishedAt?: string;
  author?: string;
  thumbnailUrl?: string;
  mediaUrl?: string;
  compressedExcerpt?: string;
  fetchedMarkdown?: string;
  truncated?: boolean;
  /** Provenance of the excerpt text emitted for this hit (`G09`) */
  excerptSource?: "web_snippet" | "live_page" | "local_index" | "local_index_fallback";
  /** Live page deep-read outcome when `deepReadTopN > 0` attempted to fetch this hit (`G09`) */
  liveFetchStatus?: "ok" | "removed" | "unavailable";
  /** Diagnostic error string when `liveFetchStatus` is `"removed"` or `"unavailable"` (`G09`) */
  liveFetchError?: string;
  metadata?: Record<string, string | number | boolean>;
}

export interface TransportRequest {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: string;
  timeoutMs?: number;
  maxBytes?: number;
  /** Override default SSRF private-network blocking for this request when explicitly authorized */
  allowPrivateNetworks?: boolean;
  /** Optional per-hop validation hook invoked before following any HTTP 301/302/303/307/308 redirect */
  onRedirectHop?: (nextUrl: string, hopNumber: number) => Promise<void> | void;
  /** Optional external cancellation signal (e.g. MCP `notifications/cancelled`) */
  signal?: AbortSignal;
}

export interface TransportResponse {
  ok: boolean;
  status: number;
  statusText: string;
  finalUrl: string;
  contentType: string;
  headers: Record<string, string>;
  text: string;
  truncated: boolean;
  byteLength: number;
  elapsedMs: number;
}

export interface FetchTransport {
  /** True only if the adapter validates every redirect before following it. */
  readonly supportsRedirectHooks?: boolean;
  readonly name: string;
  request(req: TransportRequest): Promise<TransportResponse>;
}

export interface DomParserProvider {
  parseHtml(html: string): Document;
  parseXml(xml: string): Document;
}

export interface EngineContext {
  transport: FetchTransport;
  dom: DomParserProvider;
  maxPerEngine: number;
  timeoutMs: number;
  language?: string;
  safeSearch?: boolean;
  allowPrivateNetworks?: boolean;
  allowedHosts?: ReadonlySet<string> | readonly string[];
  signal?: AbortSignal;
  /** Signals that a multi-request engine returned partial results while >=1 sub-request failed */
  reportPartialFailure?(detail: string): void;
}

export interface EngineDefinition {
  id: EngineId;
  label: string;
  kind: EngineKind;
  categories: EngineCategory[];
  weight: number;
  agentSafe: boolean;
  requiresKey: boolean;
  supportsSafeSearch: boolean;
  /**
   * Optional explicit discriminator (`version` or `cacheKey`) allowing distinct custom adapter
   * instances backed by the same catalog/implementation to deliberately share cache entries.
   * When omitted, each custom adapter instance is isolated in shared caches by default.
   */
  version?: string;
  cacheKey?: string;
  search(query: string, ctx: EngineContext): Promise<RawEngineHit[]>;
}

export interface EngineHealthSnapshot {
  id: EngineId;
  label: string;
  kind: EngineKind;
  agentSafe: boolean;
  supportsSafeSearch: boolean;
  healthy: boolean;
  cooldownUntil: number;
  consecutiveFailures: number;
  totalCalls: number;
  totalErrors: number;
  lastError?: string;
  avgLatencyMs: number;
}

export interface EngineRunOutcome {
  stopReason?: "satisfied" | "deadline" | "cancelled";
  engine: EngineId;
  ok: boolean;
  hitCount: number;
  elapsedMs: number;
  partialFailure?: boolean;
  skippedReason?: "circuit_open" | "disabled" | "stopped" | "safe_search_unsupported";
  error?: string;
}

export interface WebFetchOptions {
  timeoutMs?: number;
  maxBytes?: number;
  charThreshold?: number;
  includeLinks?: boolean;
  includeImages?: boolean;
  maxOutputTokens?: number;
  focusQuery?: string;
  forceFresh?: boolean;
  format?: ExportFormat;
  /** Allow fetching loopback / RFC 1918 LAN addresses when explicitly authorized (default: false) */
  allowPrivateNetworks?: boolean;
  /** Check and enforce origin `/robots.txt` RFC 9309 directives before fetching */
  respectRobotsTxt?: boolean;
  /** Product token matched against `User-agent:` rules in `robots.txt` (default: "fanoutjs") */
  robotsUserAgent?: string;
  signal?: AbortSignal;
}

export interface FetchedImage {
  url: string;
  alt?: string;
  width?: number;
  height?: number;
  source?: "meta" | "img" | "picture";
}

export interface FetchedDocument {
  url: string;
  finalUrl: string;
  title: string;
  byline: string | null;
  siteName: string | null;
  publishedTime: string | null;
  lang: string | null;
  excerpt: string;
  markdown: string;
  compressedMarkdown?: string;
  textContent: string;
  images?: FetchedImage[];
  contentType: string;
  extractionMethod:
    | "readability"
    | "semantic-fallback"
    | "json"
    | "rss-xml"
    | "xml"
    | "plain-text";
  truncated: boolean;
  byteLength: number;
  estimatedTokens: number;
  compressedTokens?: number;
  maxOutputTokens?: number;
  fromCache: boolean;
  fetchedAt: number;
  formattedOutput?: string;
}

export type FreshnessHint = "auto" | "live" | "current" | "evergreen";

export interface WebSearchOptions {
  /** Comma-separated string ("wikipedia,marginalia,brave") or array of EngineIds */
  engines?: EngineId[] | string;
  preset?: EnginePreset;
  /** Disable routed fallback when reproducing a static preset. Explicit engine lists are always static. */
  adaptive?: boolean;
  /** Optional trusted host check. Up to three run concurrently within the remaining discovery time. Observe the signal and enforce URL and byte limits. */
  verifyPreview?: (url: string, signal?: AbortSignal) => Promise<boolean>;
  categories?: EngineCategory[] | string;
  maxResults?: number;
  maxPerEngine?: number;
  timeoutMs?: number;
  /** Fetch and run Readability + Turndown + BM25 sentence compression on top N pages (webfetch pipeline) */
  deepReadTopN?: number;
  /** Target total token budget for compressed excerpts across deep-read or snippet results */
  maxOutputTokens?: number;
  /** Return full uncompressed excerpts instead of sentence-compressed excerpts */
  fullResults?: boolean;
  freshness?: FreshnessHint;
  forceFresh?: boolean;
  /** Enable/disable approximate paraphrase cache matching (default: false, isolated cache) */
  allowParaphraseCache?: boolean;
  format?: ExportFormat;
  language?: string;
  /** False requests unfiltered results. True limits searches to strict-capable providers. */
  safeSearch?: boolean;
  /** Allow private/loopback URLs in search hits or deep-reads when explicitly authorized (default: false) */
  allowPrivateNetworks?: boolean;
  /** Merge matching documents from `client.localIndex` into fused results before ranking */
  includeLocalIndex?: boolean;
  signal?: AbortSignal;
}

export interface SearchRouting {
  primary: EngineId[];
  backup: EngineId[];
  attempted: EngineId[];
  successful: EngineId[];
}

export interface WebSearchResponse {
  /** Discovery snapshot for this query, including the original discovery on a cache hit. */
  routing?: SearchRouting;
  query: string;
  normalizedQuery: string;
  volatility: "live" | "current" | "evergreen";
  ttlSeconds: number;
  fromCache: boolean;
  cacheMatchType?: "exact" | "semantic";
  maxOutputTokens?: number;
  enginesUsed: EngineId[];
  engineOutcomes: EngineRunOutcome[];
  warnings?: string[];
  results: FusedSearchHit[];
  synthesizedContextMarkdown: string;
  estimatedRawTokens: number;
  estimatedCompressedTokens: number;
  tokenSavingsPct: number;
  elapsedMs: number;
  generatedAt: number;
  format: ExportFormat;
  formattedOutput: string;
}

export interface CacheEntry<T> {
  key: string;
  normalizedQuery: string;
  tokens: string[];
  value: T;
  createdAt: number;
  expiresAt: number;
  hits: number;
  /** Monotonic causal sequence stamp of the request that wrote this cache entry */
  writeSeq?: number;
}

export interface CacheStore {
  get<T>(key: string): Promise<CacheEntry<T> | null>;
  set<T>(entry: CacheEntry<T>): Promise<void>;
  listKeys(prefix?: string): Promise<string[]>;
  delete(key: string): Promise<void>;
  clear(): Promise<void>;
}

export interface FanoutSettings {
  adaptive?: boolean;
  /** Explicit engine restrictions apply to all routing modes. */
  allowedEngines?: EngineId[];
  defaultPreset: EnginePreset;
  engines: EngineId[];
  timeoutMs: number;
  maxResults: number;
  rrfK: number;
  consensusBonus: number;
  formats: ExportFormat[];
  reader: {
    timeoutMs: number;
    maxBytes: number;
    charThreshold: number;
    includeLinks: boolean;
    includeImages: boolean;
    blockPrivateNetworks?: boolean;
    respectRobotsTxt?: boolean;
    robotsUserAgent?: string;
  };
  ranker: {
    fetchTopPages: number;
    maxOutputTokens: number;
    bm25K1: number;
    bm25B: number;
    contextWindowSentences: number;
  };
  cache: {
    enabled: boolean;
    ttlLiveSeconds: number;
    ttlCurrentSeconds: number;
    ttlEvergreenSeconds: number;
  };
}

export interface WebMapOptions {
  maxLinks?: number;
  includeExternal?: boolean;
  includeSubdomains?: boolean;
  pathPrefix?: string;
  includeSitemap?: boolean;
  timeoutMs?: number;
  maxOutputTokens?: number;
  respectRobotsTxt?: boolean;
  robotsUserAgent?: string;
  allowPrivateNetworks?: boolean;
  format?: ExportFormat;
  signal?: AbortSignal;
}

export interface MappedSiteLink {
  url: string;
  canonicalUrl: string;
  anchorText: string;
  section?: string;
  source: "page" | "sitemap" | "both";
  external: boolean;
}

export interface WebMapResponse {
  warnings?: string[];
  seedUrl: string;
  finalUrl: string;
  title: string;
  totalDiscovered: number;
  links: MappedSiteLink[];
  sitemapsChecked: string[];
  /** Total unique sitemap HTTP attempts dispatched (bounded to at most 4) */
  sitemapAttempts?: number;
  elapsedMs: number;
  format: ExportFormat;
  formattedOutput: string;
}

export type CrawlStopReason =
  | "completed"
  | "max_pages"
  | "max_attempts"
  | "timeout"
  | "queue_limit";

export interface WebCrawlOptions {
  /** Maximum successfully extracted pages (default: 5, max: 50) */
  maxPages?: number;
  /** Maximum BFS link depth from seed page (default: 1, max: 5) */
  maxDepth?: number;
  /** Maximum total outbound HTTP page fetch attempts (default: maxPages * 2, max: 200) */
  maxAttempts?: number;
  /** Maximum discovered candidate URLs queued in frontier (default: min(250, maxPages * 8)) */
  maxQueueSize?: number;
  /** Overall crawl wall-clock deadline in milliseconds (default: max(timeoutMs * 2, 20000)) */
  maxDurationMs?: number;
  concurrency?: number;
  pathPrefix?: string;
  includeSubdomains?: boolean;
  focusQuery?: string;
  maxOutputTokens?: number;
  timeoutMs?: number;
  /** Enforce `/robots.txt` RFC 9309 rules during multi-page crawling (default: true) */
  respectRobotsTxt?: boolean;
  robotsUserAgent?: string;
  allowPrivateNetworks?: boolean;
  /** Automatically index complete crawled pages into `client.localIndex` (default: true) */
  autoIndex?: boolean;
  /** Allow automatic indexing of truncated (`maxBytes`-capped) pages when no complete copy exists (default: false) */
  allowPartialIndex?: boolean;
  /** Bypass cached leaf-page documents and refresh live from upstream (default: false) */
  forceFresh?: boolean;
  format?: ExportFormat;
  signal?: AbortSignal;
}

export interface CrawledPageSummary {
  url: string;
  canonicalUrl: string;
  depth: number;
  title: string;
  markdown: string;
  compressedExcerpt: string;
  estimatedTokens: number;
  bm25Score: number;
  truncated?: boolean;
}

export interface CrawledSiteSkip {
  url: string;
  depth: number;
  reason: string;
}

export interface WebCrawlResponse {
  seedUrl: string;
  focusQuery?: string;
  maxDepth: number;
  maxPages: number;
  maxAttempts: number;
  pageAttempts: number;
  redirectHops: number;
  robotsRequests: number;
  queuedLinksCount: number;
  pagesCrawled: number;
  pagesIndexed: number;
  truncatedPages: number;
  stopReason: CrawlStopReason;
  pages: CrawledPageSummary[];
  skipped: CrawledSiteSkip[];
  synthesizedContextMarkdown: string;
  estimatedRawTokens: number;
  estimatedCompressedTokens: number;
  tokenSavingsPct: number;
  elapsedMs: number;
  format: ExportFormat;
  formattedOutput: string;
}

export type EngineCheckStatus = "healthy" | "degraded" | "empty" | "blocked" | "error";

export interface CheckEnginesOptions {
  engines?: EngineId[] | string;
  preset?: EnginePreset;
  categories?: EngineCategory[] | string;
  canaryQuery?: string;
  timeoutMs?: number;
  concurrency?: number;
  resetCircuitBreakersFirst?: boolean;
  signal?: AbortSignal;
}

export interface EngineCheckEntry {
  engine: EngineId;
  label: string;
  kind: EngineKind;
  agentSafe: boolean;
  status: EngineCheckStatus;
  hitCount: number;
  elapsedMs: number;
  sampleUrl?: string;
  sampleTitle?: string;
  partialFailure?: boolean;
  error?: string;
}

export interface EngineCheckReport {
  checkedAt: number;
  canaryQuery: string;
  totalChecked: number;
  healthyCount: number;
  degradedCount: number;
  emptyCount: number;
  blockedCount: number;
  errorCount: number;
  elapsedMs: number;
  entries: EngineCheckEntry[];
  formattedTable: string;
}

export interface LocalIndexDocumentInput {
  id?: string;
  url?: string;
  title: string;
  markdown: string;
  siteName?: string;
  tags?: string[];
  indexedAt?: number;
  truncated?: boolean;
  /** Optional causal write sequence stamp from an ordered page fetch/crawl */
  writeSeq?: number;
}

export interface IndexedLocalDocument {
  id: string;
  url: string;
  canonicalUrl: string;
  title: string;
  siteName: string;
  markdown: string;
  excerpt: string;
  tags: string[];
  tokenCount: number;
  indexedAt: number;
  truncated?: boolean;
}

export interface LocalIndexSearchOptions {
  maxResults?: number;
  maxOutputTokens?: number;
  fullResults?: boolean;
  urlPrefix?: string;
  siteName?: string;
  tags?: string[];
  format?: ExportFormat;
}

export interface LocalIndexSearchHit {
  id: string;
  url: string;
  canonicalUrl: string;
  title: string;
  siteName: string;
  tags: string[];
  score: number;
  excerpt: string;
  compressedExcerpt: string;
  indexedAt: number;
}

export interface LocalIndexSearchResponse {
  query: string;
  totalIndexedDocuments: number;
  results: LocalIndexSearchHit[];
  synthesizedContextMarkdown: string;
  estimatedTokens: number;
  elapsedMs: number;
  format: ExportFormat;
  formattedOutput: string;
}

export interface SerializedLocalDocumentIndex {
  version: 1;
  savedAt: number;
  documents: IndexedLocalDocument[];
}
