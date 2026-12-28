# `fanoutJS` (`@argon/fanout-js` v2.0.0) — LLM Coding Agent Integration Specification

> **Audience**: Autonomous LLM coding agents integrating `@argon/fanout-js` into TypeScript/JavaScript applications, tool-calling loops, browser extensions, WebView2/TinyJS desktop apps, or MCP environments.
> **Package Root**: `lib/fanoutJS` (`@argon/fanout-js@2.0.0`, ESM `"type": "module"`).
> **Architecture Comparison (`fanoutJS` vs. SearXNG vs. RustXNG)**: See [`COMPARISON.md`](../COMPARISON.md).

---

## Revision 4 integration checks

Adaptive web searches can return fewer links after title matching and publisher deduplication. Use `response.routing` for concurrent calls. Surface `warnings` and `confidence: "partial"` when evidence is weak. A map can return an empty list with a complexity warning. Validate settings before dispatch. Numeric limits must be finite integers and a conflicting engine allowlist fails early. Handle `IndexCapacityError` during new writes and keep the durable copy on any restore failure. Large HTML documents use a worker when configured in Node. See [revision 4 deployment](MIGRATION.md#revision-4).

Pin `v2.0.0+rev.4`. For answers that require live sources, request a positive `deepReadTopN` and use `forceFresh: true` when cached content is unsuitable. A result promoted after a removal can lack a read status.

| Evidence | How to use it |
|---|---|
| `liveFetchStatus: "ok"` | Check the extracted passage for relevance and age before citing it. |
| No live status | Treat a provider snippet as a lead. Fetch the page if the answer relies on it. |
| `"unavailable"` or `"removed"` | Report the access issue. Label any offline fallback explicitly. |
| Provider error or block | Inspect `engineOutcomes`. Allow the registry to enforce cooldowns and use other permitted sources. |

## 1. Runtime & Entry-Point Decision Matrix

Select the initialization pattern matching your target execution environment:

| Target Runtime | Import Specifier | Client Instantiation | CORS / Network Behavior |
|---|---|---|---|
| **Node.js / Bun / Deno / CLI** | `@argon/fanout-js` | `await FanoutClient.create(config)` | The Node factory loads the bundled DOM runtime. Node uses a connection-pinned transport. |
| **Unpacked MV3 Extension Page** | `@argon/fanout-js` | `new FanoutClient()` | Native DOM and fetch. Opaque redirects raise `RedirectNotFollowedError`. |
| **TinyJS and WebView2** | Backend bundle | `client.withTransport(t)` | Use an injected DOM parser and enforce redirects in the backend. |
| **Standard Browser SPA (no ext)** | `@argon/fanout-js` | `new FanoutClient(config)` | Subject to browser CORS: pass `preset: "open_apis"` (or CORS-enabled engines) and `deepReadTopN: 0`. |
| **OpenAI / WebLLM Tool Loop** | `@argon/fanout-js` | `FANOUT_LLM_TOOLS` + `dispatchFanoutToolCall(client, name, args)` | Validates `snake_case` tool args strictly and returns pre-budgeted string output. |
| **MCP Host (Claude / Cursor / AGY)** | CLI: `dist/cli/fanout-mcp.js` (or `@argon/fanout-js/mcp`) | `node dist/cli/fanout-mcp.js [--config settings.yml]` | `stdio` JSON-RPC 2.0 server supporting both newline-delimited JSON and `Content-Length` framing. |

---

## 2. Hard Invariants & Anti-Hallucination Rules (MUST FOLLOW)

1. **Use `await FanoutClient.create()` in Node/CLI**:
   - `new FanoutClient()` is synchronous and expects `globalThis.DOMParser` unless `config.dom` is explicitly provided. In Node.js/Bun/Deno, ALWAYS call `await FanoutClient.create(config)` so `IsomorphicDomParser.create()` loads the bundled parser.
2. **Never Import `@argon/fanout-js/mcp` in Browser Bundles**:
   - `@argon/fanout-js` (`dist/public.js`) selects the reader and transport for its runtime. `@argon/fanout-js/mcp` (`dist/cli/fanout-mcp.js`) imports `node:fs` and `node:process` and is strictly for Node CLI / `stdio` MCP processes. When bundling `@argon/fanout-js` for browsers/WebView2 with `esbuild`, pass `--platform=browser --format=esm`.
3. **Strict Engine & YAML Validation (No Silent Fallbacks)**:
   - All 60 default engines require **zero API keys** (`requiresKey: false`).
   - Passing an unknown or empty `engines` override (e.g. `engines: "ddg"` or `engines: "braveapi"` or `engines: []`) throws an `Error` immediately before any network call. Use exact `EngineId` literals from Section 5 (`"duckduckgo"`, `"duckduckgo_extra"`, `"brave"`, etc.).
4. **SSRF Guard Is Enabled by Default (`blockPrivateNetworks: true`) with Runtime-Specific Guarantees**:
   - Outbound requests and HTTP `301/302/303/307/308` redirect hops to `localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16` (cloud IMDS), `100.64.0.0/10` (CGNAT), `[::1]`, `[::ffff:127.0.0.1]`, `fe80::/10`, `fc00::/7`, single-label intranet hosts, and `.local`/`.internal` domains throw `SsrfBlockedError` and are stripped from search results.
   - **Node.js**: Default `NativeFetchTransport` resolves DNS at connection time, validates every A/AAAA record, and pins the outbound socket to the validated IP (preventing DNS rebinding while preserving TLS SNI & X.509 hostname verification).
   - **Browser / MV3 Extension**: Always uses `fetch(..., { redirect: "manual" })` and rejects uninspectable `opaqueredirect` responses before any redirect target is contacted.
   - **Page-cache hits**: Always revalidate the cached `finalUrl` against the caller's active SSRF and `robots.txt` rules outside the storage error handler.
   - To deliberately fetch an authorized LAN/localhost service, pass `allowPrivateNetworks: true` on the call OR configure `allowedHosts: ["my-host.local"]` on `FanoutClientConfig`.
5. **`robots.txt` Default Difference & RFC 9309 Fail-Closed Outage Rule**:
   - `webFetch()` and `webMap()` default to `respectRobotsTxt: false` (unless `settings.reader.respectRobotsTxt === true` or per-call `{ respectRobotsTxt: true }`).
   - `webCrawl()` defaults to `respectRobotsTxt: true` and `autoIndex: true`.
   - When `respectRobotsTxt` is enabled: `404` missing `robots.txt` allows access, whereas network timeouts, `408`, `429`, and `5xx` fail closed temporarily (`RobotsBlockedError`) without caching the outage. Literal Unicode (`/café`, `/文書`) and percent-encoded paths match identically.
6. **SDK `camelCase` vs Tool `snake_case`**:
   - TypeScript SDK methods (`client.webSearch`, `client.webFetch`, `client.webMap`, `client.webCrawl`, `client.localSearch`, `client.checkEngines`) accept **`camelCase`** option objects (`maxOutputTokens`, `focusQuery`, `deepReadTopN`, `forceFresh`, `fullResults`, `includeLocalIndex`, `pathPrefix`, `respectRobotsTxt`).
   - `dispatchFanoutToolCall(client, toolName, args, { signal })` and `fanout-mcp` accept **`snake_case`** JSON tool arguments (`max_output_tokens`, `focus_query`, `force_fresh`, `full_results`, `include_local_index`, `path_prefix`, `respect_robots_txt`). Passing the wrong type to `dispatchFanoutToolCall` throws `TypeError` before making any network request.
7. **Structural Token Ceilings & UTF-16 Surrogate Safety**:
   - `maxOutputTokens` (`CHARS_PER_TOKEN = 3.8` UTF-16 code units per estimated token—a deterministic character heuristic distinct from model-specific BPE tokenizers) is enforced on complete Unicode scalar boundaries *before* serializing `markdown`, `json`, `html`, `csv`, or `rss`. Whenever `focusQuery` or `maxOutputTokens` is supplied to `webFetch`, the effective budget is carried into all 5 output formats. Never slice `res.formattedOutput` with `.slice()` afterward.

---

See [migration and transport rules](./MIGRATION.md) for v2. The MCP server loads configuration only when explicitly requested with `--config`.

## 3. Public TypeScript SDK Contract (`@argon/fanout-js`)

### 3.1 Client Construction

```ts
import {
  FanoutClient,
  LocalDocumentIndex,
  MemoryCacheStore,
  ChromeStorageCacheStore,
  NativeFetchTransport,
  FANOUT_VERSION,
  type FanoutClientConfig,
} from "@argon/fanout-js";

const config: FanoutClientConfig = {
  settings: { reader: { respectRobotsTxt: true } },
  cache: new MemoryCacheStore(300, 32 * 1024 * 1024),
  localIndex: new LocalDocumentIndex({ maxDocuments: 1000, maxBytes: 32 * 1024 * 1024 })
};
const client = await FanoutClient.create(config);
```

### 3.2 Core Methods on `FanoutClient`

#### A. `client.webSearch(query: string, options?: WebSearchOptions): Promise<WebSearchResponse>`
Multi-engine zero-key fan-out -> redirect unwrapping -> weighted RRF + consensus boost -> optional `LocalDocumentIndex` merge -> optional top-N full-page Readability/Turndown fetch -> Unicode/CJK Okapi BM25 compression.

```ts
const res = await client.webSearch("Raft leader election split vote", {
  engines: undefined,            // EngineId[] | comma-separated string; omit to use preset/settings
  preset: "agent",               // "agent" | "open_apis" | "general" | "dev" | "science" | "packages" | "news" | "images" | "media" | "all"
  categories: undefined,         // EngineCategory[] | comma-separated string (strict intersection)
  maxResults: 10,                // 0 returns empty results
  maxPerEngine: 10,
  timeoutMs: 6500,
  deepReadTopN: 3,               // 0 skips reads. A positive N attempts up to N pages.
  maxOutputTokens: 1600,         // hard token ceiling on formattedOutput & synthesizedContextMarkdown
  fullResults: false,            // true = uncompressed excerpts
  freshness: "auto",             // "auto" | "live" (15m) | "current" (6h) | "evergreen" (7d)
  forceFresh: false,             // bypass cache read; empty refresh invalidates prior cached hits
  allowParaphraseCache: false,   // default, opt in explicitly for approximate reuse
  format: "markdown",            // "markdown" | "json" | "html" | "csv" | "rss"
  language: undefined,           // BCP-47 tag e.g. "en", "fr", "ja-JP" (strictly validated)
  safeSearch: undefined,         // true skips engines where supportsSafeSearch === false (adds res.warnings)
  allowPrivateNetworks: false,
  includeLocalIndex: false,      // true fuses matching hits from client.localIndex (revision-scoped in cache)
});

// Primary fields to consume:
// res.formattedOutput             -> string (ready for LLM prompt or file export in requested `format`)
// res.synthesizedContextMarkdown  -> string (`[1] Title (url)\nexcerpt` blocks within maxOutputTokens)
// res.results                     -> FusedSearchHit[] ({ url, canonicalUrl, title, snippet, compressedExcerpt, combinedScore, engines, truncated, excerptSource, liveFetchStatus, liveFetchError })
//                                    Note: on hybrid (`includeLocalIndex: true`) + live deep-read hits, HTTP 404/410/451 sets `liveFetchStatus: "removed"` and excludes stale offline excerpts; HTTP 503/timeout sets `liveFetchStatus: "unavailable"` and `excerptSource: "local_index_fallback"`.
// res.engineOutcomes              -> EngineRunOutcome[] ({ engine, ok, hitCount, partialFailure, skippedReason, error })
// res.warnings                    -> string[] | undefined
// res.tokenSavingsPct             -> number
```

#### B. `client.webFetch(url: string, options?: WebFetchOptions): Promise<FetchedDocument>`
Full-page reader supporting HTML, XHTML, JSON (`application/json` & `application/*+json`), RSS 2.0, Atom (with inherited `xml:base` & `rel="alternate"`), RDF, generic XML, and plain text. Rejects binary media (`application/pdf`, images, archives) with `UnsupportedMediaTypeError`.

```ts
const doc = await client.webFetch("https://developer.mozilla.org/en-US/docs/Web/API/DOMParser", {
  focusQuery: "parseFromString error handling", // triggers BM25 passage selection when maxOutputTokens is set
  maxOutputTokens: 600,
  timeoutMs: 7000,
  maxBytes: 2_097_152,
  charThreshold: 140,
  includeLinks: true,
  includeImages: true,          // default for HTML, set false to omit images
  forceFresh: false,
  respectRobotsTxt: false,
  robotsUserAgent: "fanoutjs",
  allowPrivateNetworks: false,
  format: "markdown",
});

// Primary fields to consume:
// doc.formattedOutput     -> string | undefined (populated whenever format or maxOutputTokens is used)
// doc.compressedMarkdown  -> string | undefined (query-compressed Markdown when maxOutputTokens is set)
// doc.images              -> up to 24 HTML image references when available
// doc.markdown            -> string (full clean GFM Markdown)
// doc.extractionMethod    -> "readability" | "semantic-fallback" | "json" | "rss-xml" | "xml" | "plain-text"
// doc.truncated           -> boolean (true if response hit maxBytes)
```

#### C. `client.webMap(url: string, options?: WebMapOptions): Promise<WebMapResponse>`
Discovers, canonicalizes, and deduplicates site links from the seed page's DOM (`<a href>` with enclosing `<nav>` / section heading context) plus `/robots.txt` `Sitemap:` URLs and `/sitemap.xml` (`<urlset>` and `<sitemapindex>`).

```ts
const map = await client.webMap("https://docs.example.org/guide", {
  pathPrefix: "/guide",          // segment-aware: matches "/guide" and "/guide/auth", NOT "/guide-old"
  maxLinks: 100,                 // clamped to [1, 500]
  includeExternal: false,
  includeSubdomains: false,
  includeSitemap: true,
  maxOutputTokens: 800,
  respectRobotsTxt: false,
  allowPrivateNetworks: false,
  format: "markdown",
});
// map.links -> MappedSiteLink[] ({ url, canonicalUrl, anchorText, section, source: "page"|"sitemap"|"both", external })
// map.formattedOutput -> string
```

#### D. `client.webCrawl(url: string, options?: WebCrawlOptions): Promise<WebCrawlResponse>`
Bounded-concurrency BFS crawler that discovers links from raw DOM *before* Readability strips `<nav>` sidebars, enforces SSRF + `robots.txt` (`respectRobotsTxt: true` default, including per-origin `Crawl-delay` pacing bounded by `AbortSignal` and `maxDurationMs`), auto-indexes crawled pages into `client.localIndex` (`autoIndex: true` default), and ranks/compresses all crawled pages globally against `focusQuery` via Okapi BM25.

```ts
const crawl = await client.webCrawl("https://docs.example.org/guide", {
  maxPages: 5,                   // clamped to [1, 50]
  maxDepth: 1,                   // clamped to [0, 5], default 1 (shared across SDK & tool schema)
  maxAttempts: 10,               // hard cap on page HTTP requests, default maxPages * 2 (clamped [1, 200])
  maxQueueSize: 40,              // hard cap on pending frontier URLs waiting in queue, default min(250, maxPages * 8)
  maxDurationMs: 20000,          // overall crawl wall-clock deadline in ms
  concurrency: 2,                // clamped to [1, 6]
  pathPrefix: "/guide",          // enforced on seed, subdomains, sitemaps, AND every redirect hop
  includeSubdomains: false,
  focusQuery: "token refresh retry policy",
  maxOutputTokens: 1600,
  respectRobotsTxt: true,        // DEFAULT IS TRUE on webCrawl
  autoIndex: true,               // DEFAULT IS TRUE on webCrawl (skips truncated pages unless allowPartialIndex: true)
  allowPartialIndex: false,
  forceFresh: false,             // reuses leaf-depth page cache when false; forces live fetches when true
  allowPrivateNetworks: false,
  format: "markdown",
});
// crawl.stopReason      -> "completed" | "max_pages" | "max_attempts" | "timeout" | "queue_limit"
// crawl.pageAttempts    -> number; crawl.redirectHops -> number; crawl.robotsRequests -> number; crawl.truncatedPages -> number
// crawl.pages           -> CrawledPageSummary[] (deduplicated by canonical finalUrl; sorted by bm25Score desc when focusQuery is set)
// crawl.skipped         -> CrawledSiteSkip[] ({ url, depth, reason })
```

#### E. `client.indexDocument(...)`, `client.localSearch(...)`, and `client.localIndex`
Offline zero-network full-text inverted index ("Mini-Tantivy") with field weights (`title: 2.5`, `tags: 1.5`, `siteName: 1.2`, `markdown: 1.0`) and Unicode/CJK bigram support. Re-indexing an existing `id` or `canonicalUrl` cleanly replaces its prior postings.

```ts
const indexed = client.indexDocument({
  id: "auth-spec-v2",            // optional; defaults to canonicalUrl or local://<slug>
  url: "https://docs.example.org/auth", // optional
  title: "Auth Token Refresh Spec",
  markdown: "# Refresh Flow\nAccess tokens rotate every 15 minutes using single-use refresh tokens.",
  siteName: "Engineering Docs",
  tags: ["auth", "security"],
});

const localRes = client.localSearch("single-use refresh tokens", {
  maxResults: 5,
  maxOutputTokens: 600,
  fullResults: false,
  urlPrefix: "https://docs.example.org/",
  siteName: undefined,
  tags: ["auth"],
  format: "markdown",
});

// Persistence helpers on `client.localIndex`:
const snapshot = client.localIndex.serialize();              // JSON-serializable SerializedLocalDocumentIndex
const restored = LocalDocumentIndex.deserialize(snapshot);
await client.localIndex.saveToCacheStore(client.cache, "local_index:v1");
await client.localIndex.loadFromCacheStore(client.cache, "local_index:v1");
client.localIndex.removeDocument("auth-spec-v2");            // accepts id OR URL
```

#### F. `client.checkEngines(options?: CheckEnginesOptions): Promise<EngineCheckReport>` & `client.getStatus()`
Pre-flight provider readiness probe (does not pollute search caches).

```ts
const report = await client.checkEngines({
  engines: "wikipedia,marginalia,github,arxiv", // or preset: "agent"
  canaryQuery: "typescript",
  timeoutMs: 6000,
  concurrency: 4,
  resetCircuitBreakersFirst: false,
});
// report.entries -> EngineCheckEntry[] ({ engine, status: "healthy"|"degraded"|"empty"|"blocked"|"error", hitCount, partialFailure, elapsedMs, sampleUrl, error })
// report.degradedCount -> number (providers returning partial hits alongside an upstream sub-request failure)
// report.formattedTable -> aligned CLI/Markdown table
```

---

## 4. LLM Function-Calling & MCP Tool Contracts (`FANOUT_LLM_TOOLS`)

Pass `FANOUT_LLM_TOOLS` directly as `tools` to any OpenAI-compatible `/v1/chat/completions` or WebLLM engine, and execute calls with `await dispatchFanoutToolCall(client, toolName, args)`:

| Tool Name | Required Args (`snake_case`) | Optional Args (`snake_case`) | Return String |
|---|---|---|---|
| `web_search` | `query: string` | `max_results: number`, `language: string`, `safe_search: boolean`, `deep_read: number`, `engines: string \| string[]`, `max_output_tokens: number`, `freshness: "auto"\|"live"\|"current"\|"evergreen"`, `force_fresh: boolean`, `full_results: boolean`, `include_local_index: boolean`, `format: ExportFormat` | Budgeted search results in `format` (default `"markdown"`). |
| `web_fetch` *(alias: `fetch_url`)* | `url: string` | `focus_query: string`, `max_output_tokens: number`, `include_images: boolean`, `respect_robots_txt: boolean`, `format: ExportFormat` | Up to 8,000 tokens by default in `format` (default `"markdown"`). |
| `web_map` | `url: string` | `path_prefix: string`, `include_external: boolean`, `include_subdomains: boolean`, `include_sitemap: boolean`, `max_links: number`, `max_output_tokens: number`, `respect_robots_txt: boolean`, `format: ExportFormat` | Deduplicated site map in `format`. |
| `web_crawl` | `url: string` | `focus_query: string`, `max_pages: number`, `max_depth: number`, `path_prefix: string`, `include_subdomains: boolean`, `max_output_tokens: number`, `respect_robots_txt: boolean`, `auto_index: boolean`, `format: ExportFormat` | Globally BM25-ranked multi-page crawl output in `format` (JSON includes `totalRankedPages`, `returnedPages`, and `budgetTruncated`, shortening excerpts before dropping top matches). |
| `local_index` | `title: string`, `markdown: string` | `url: string`, `id: string`, `site_name: string`, `tags: string[]` | JSON confirmation `{ ok: true, id, canonicalUrl, tokenCount, totalIndexedDocuments }`. |
| `local_search` | `query: string` | `max_results: number`, `max_output_tokens: number`, `url_prefix: string`, `site_name: string`, `tags: string[]`, `full_results: boolean`, `format: ExportFormat` | Offline zero-network BM25 results in `format` (JSON includes `totalMatches`, `returnedResults`, and `budgetTruncated`, distinguishing budget clipping from zero matches). |
| `check_engines` | *(none)* | `engines: string \| string[]`, `preset: EnginePreset`, `canary_query: string`, `timeout_ms: number`, `format: "markdown" \| "json"` | Readiness table (`"markdown"`) or JSON `EngineCheckReport`. |
| `fanout_status` | *(none)* | *(none)* | JSON snapshot of transport, active engines, circuit breakers, `localIndexDocuments`, and lifetime token savings. |

---

## 5. Exact `EnginePreset`, `EngineCategory`, `ExportFormat`, and Default Engine IDs

- **`ExportFormat`**: `"markdown" | "json" | "html" | "csv" | "rss"`
- **`EngineCategory`**: `"general" | "news" | "science" | "it" | "packages" | "images" | "videos" | "maps" | "encyclopedia"`
- **`EnginePreset`**:
  - Agent, general and image presets adapt to the query. Use `adaptive: false` to run the static lists below. Explicit engines or categories always use static selection. See [configuration and monthly budgets](provider-guide.md).
  - `"agent"` selects `wikipedia`, `wikidata`, `duckduckgo`, `duckduckgo_extra`, `marginalia`, `mojeek`, `brave`, `hackernews`, `stackoverflow`, `reddit`, `github`, `mdn`, `arxiv`, `openalex`.
  - `"open_apis"` selects `mwmbl`, `wiby`, `openlibrary`, `wikivoyage`, `wikibooks`, `wikiquote`, `wikisource`, `wikispecies`, `wikiversity`, `wiktionary`, `internet_archive`, `europe_pmc`, `wikipedia`, `wikidata`, `duckduckgo`, `marginalia`, `arxiv`, `pubmed`, `crossref`, `openalex`, `stackoverflow`, `stackexchange`, `reddit`, `hackernews`, `github`, `gitlab`, `openstreetmap`, `npm`, `crates`, `docker_hub`, `mdn`, `archlinux`, `wikinews`, `peertube`.
  - `"general"` selects `bing`, `mwmbl`, `duckduckgo`, `duckduckgo_extra`, `brave`, `mojeek`, `marginalia`, `startpage`, `qwant`, `yahoo`, `wikipedia`, `reddit`.
  - `"science"` selects `europe_pmc`, `arxiv`, `pubmed`, `crossref`, `openalex`, `wikipedia`, `wikidata`.
  - `"dev"` selects `stackoverflow`, `stackexchange`, `github`, `gitlab`, `hackernews`, `mdn`, `archlinux`, `npm`, `pypi`, `crates`, `docker_hub`.
  - `"packages"` selects `npm`, `pypi`, `crates`, `docker_hub`, `github`, `gitlab`.
  - `"news"` selects `google_news`, `bing_news`, `yahoo_news`, `wikinews`, `reddit`, `hackernews`.
  - `"images"` selects `bing_images`, `qwant_images`, `google_images`, `unsplash`, `wikidata_images`, `wikicommons_images`, `nasa_images`, `inaturalist`, `artic`, `openverse`.
  - `"media"` selects `wikidata_images`, `wikicommons_images`, `nasa_images`, `inaturalist`, `artic`, `openverse`, `unsplash`, `qwant_images`, `bing_images`, `google_images`, `peertube`, `youtube_noapi`, `vimeo`.
  - `"all"` selects all 60 keyless engines.

- `safeSearch: false` (`safe_search: false`) disables client-side maturity exclusions and requests Off from supporting engines. Preserve explicit `false` during argument serialization. Do not promise unrestricted upstream coverage.
- `web_fetch` includes page images by default. The reader collects up to 24 references from metadata and article markup, including lazy images, responsive sources and captions. Full Markdown lists up to 12. Compressed Markdown reserves at most 30% of the budget or 320 tokens, whichever is smaller. Below 180 tokens the generated image section is omitted. Use `include_images: false` to disable extraction. Treat all image URLs as untrusted and apply your own fetch policy before displaying them.
- `safeSearch: true` skips adapters without supported upstream filtering. The default registry supports it for `duckduckgo`, `marginalia`, `reddit`, `peertube`, `duckduckgo_extra`, `mojeek`, `brave`, `google`, `bing`, `qwant`, `yahoo`, `yandex`, `bing_news`, `yahoo_news`, `google_images`, `bing_images`, `qwant_images`, `openverse`. The optional Brave APIs and Pixabay also support filtering.

---

## 6. Strict `settings.yml` Schema

`parseSettingsYaml` rejects unknown section keys and unknown engine IDs. Only use the keys shown below:

```yaml
search:
  adaptive: true
  default_preset: agent          # agent | open_apis | general | dev | science | packages | news | images | media | all
  timeout_ms: 6500
  max_results: 10
  rrf_k: 60
  consensus_bonus: 0.012
  formats:
    - markdown
    - json
    - html
    - csv
    - rss
  # Optional explicit engine list (inline `engines: [wikipedia, github]` or block list).
  # Omit `engines` if you want `default_preset` to select its preset engines automatically.
  engines:
    - wikipedia
    - wikidata
    - duckduckgo
    - duckduckgo_extra
    - marginalia
    - mojeek
    - brave
    - hackernews
    - stackoverflow
    - reddit
    - github
    - mdn
    - arxiv
    - openalex

reader:
  timeout_ms: 7000
  max_bytes: 2097152
  char_threshold: 140
  include_links: true
  include_images: true
  block_private_networks: true
  respect_robots_txt: false
  robots_user_agent: fanoutjs

ranker:
  fetch_top_pages: 3
  max_output_tokens: 1600
  bm25_k1: 1.5
  bm25_b: 0.75
  context_window_sentences: 1

cache:
  enabled: true
  ttl_live_seconds: 900
  ttl_current_seconds: 21600
  ttl_evergreen_seconds: 604800
```

---

## 7. Error Taxonomy & Recovery Guidance

| Error Class / Type | When Thrown | Recommended Agent Handling |
|---|---|---|
| `SsrfBlockedError` | Target URL, redirect hop, or `dnsLookup` IP is private/loopback/link-local/intranet. | Do NOT bypass blindly. Report blocked private target to user, or set `allowPrivateNetworks: true` / `allowedHosts` only if user explicitly requested LAN access. |
| `RobotsBlockedError` | Target path is disallowed by `/robots.txt` (or `/robots.txt` returned `5xx`) while `respectRobotsTxt` is active. | Skip URL and choose an alternative public result or snippet. |
| `UnsupportedMediaTypeError` | `webFetch` encountered binary media (`application/pdf`, images, archives, audio/video). | Keep search snippet or route URL to a dedicated PDF/binary parser instead of HTML reader. |
| `EngineBlockedError` | Upstream search provider returned `403`, `429` or `503`, a MediaWiki throttle or a detected challenge. | The registry uses the supplied retry interval or defaults to five minutes. Custom adapters can pass `retryAfterMs` to `EngineBlockedError`. |
| `TypeError` | Invalid argument type passed to `dispatchFanoutToolCall` (e.g. non-object `args` or non-string `query`). | Fix tool argument types to match Section 4 schema before retrying. |
| `RangeError` | `maxOutputTokens` is too small to serialize a valid structured `rss`, `json`, or `html` envelope. | Increase `maxOutputTokens` (use `>= 60` for RSS/JSON envelopes) or request `format: "markdown"`. |

---

## 8. Extension Interfaces (Custom `CacheStore`, `FetchTransport`, `EngineDefinition`)

### 8.1 Custom Persistent `CacheStore` (e.g. SQLite / IndexedDB / Redis)
> **Snapshot Commit Contract**: When persisting `LocalDocumentIndex.saveToCacheStore(customStore, key)` against a custom 5-method `CacheStore`, `saveToCacheStore` stages and verifies a temporary record and then verifies final read-back of `key`. Ensure `set(entry)` either durably commits or rejects rather than silently dropping overwrites.

```ts
import type { CacheEntry, CacheStore } from "@argon/fanout-js";

const sqliteCache: CacheStore = {
  async get<T>(key: string): Promise<CacheEntry<T> | null> { /* return parsed entry or null */ },
  async set<T>(entry: CacheEntry<T>): Promise<void> { /* upsert JSON(entry) by entry.key */ },
  async listKeys(prefix?: string): Promise<string[]> { /* return keys starting with prefix ?? "" */ },
  async delete(key: string): Promise<void> { /* delete key */ },
  async clear(): Promise<void> { /* delete all keys in this namespace */ },
};
```

### 8.2 Custom Zero-Key `EngineDefinition`
> **Cache Scoping Note**: Custom adapter instances are isolated by a unique per-runtime nonce by default so two closures bound to different catalogs never collide in a shared cache. Set `cacheKey` (or `version`) explicitly when you *want* persistence across process restarts.

```ts
import { EngineBlockedError, type EngineDefinition } from "@argon/fanout-js";

const internalDocsEngine: EngineDefinition = {
  id: "my_catalog",              // custom IDs are supported
  label: "Custom Docs Search",
  kind: "open_api",
  categories: ["it"],
  weight: 1.25,
  agentSafe: true,
  requiresKey: false,
  supportsSafeSearch: false,
  cacheKey: "custom-docs-v1",    // explicit persistent cache discriminator
  async search(query, ctx) {
    const res = await ctx.transport.request({
      url: `https://api.example.org/search?q=${encodeURIComponent(query)}`,
      timeoutMs: ctx.timeoutMs,
    });
    if (res.status === 429) {
      throw new EngineBlockedError("my_catalog", 429, "Rate limited", 60_000);
    }
    const data = JSON.parse(res.text) as { items: Array<{ url: string; title: string; summary: string }> };
    return data.items.map((item, idx) => ({
      engine: "my_catalog",
      rank: idx + 1,
      url: item.url,
      title: item.title,
      snippet: item.summary,
      category: "it",
    }));
  },
};
```

### 8.3 CLI & `stdio` MCP Commands
> **Strict CLI Validation**: `fanout-mcp` rejects unknown flags, missing flag operands, conflicting modes, and non-integer or out-of-range `--timeout` values (`[1, 600000]` ms) with exit code `1` before touching files or probing providers.

```bash
# Build library + dist/cli/fanout-mcp.js + MV3 extension bundles
npm run build

# Validate settings.yml strictly (exit 0 = valid, exit 1 = error; add --json for JSON summary)
node dist/cli/fanout-mcp.js --check-config settings.yml

# Pre-flight provider readiness table (add --json for machine-readable report)
node dist/cli/fanout-mcp.js --check-engines --preset agent --query "typescript" --timeout 6000

# Launch stdio JSON-RPC 2.0 MCP server (exposes all 8 tools)
node dist/cli/fanout-mcp.js --config settings.yml
```
