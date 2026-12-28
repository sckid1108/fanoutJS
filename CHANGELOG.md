# Changelog

All notable changes to **`fanoutJS`** (`@argon/fanout-js`) are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [2.0.0 revision 4](https://github.com/sckid1108/fanoutJS/releases/tag/v2.0.0%2Brev.4) - 2026-12-27

Pin `v2.0.0+rev.4`. The package and MV3 manifest remain at `2.0.0`. All 60 default providers still work without API keys.

### Changed

- Prefer direct title matches over incidental keyword overlap in adaptive web fallback results. Preserve compound subjects such as `object-fit` and accept common abbreviated English months in queries with years.
- Collapse matching article aliases within a publisher after live page checks. Preserve independent publishers and avoid backfilling from unchecked preview candidates.
- Separate search caches from earlier rankings and continue recognizing older entries during invalidation. No manual cache reset is required.

---

## [2.0.0 revision 3](https://github.com/sckid1108/fanoutJS/releases/tag/v2.0.0%2Brev.3) - 2026-12-27

Pin `v2.0.0+rev.3`. The package and MV3 manifest remain at `2.0.0` and all 60 default adapters remain keyless.

### Changed

- HTML reads include structured image references and a budgeted Page Images section by default. Disable them with `includeImages: false`, `reader.include_images: false` in YAML or `include_images: false` in `web_fetch`.
- The extension exposes image extraction and three SafeSearch modes. Explicit Off retains maturity-flagged matches and requests unfiltered results where supported. Providers can still restrict their own results.

### Fixed

- Forward explicit Off settings across web and image providers, including the optional Pixabay and SearXNG adapters. Keep Off separate from filtered cache entries.
- Use Bing's image results endpoint and count unique assets toward its limit. Merge duplicate Wikimedia thumbnail sizes and prefer article photos over logos and maps.
- Preserve article sections named Page Images, enforce compression budgets and honor the image opt-out in tables. Reject unusable image references and known tracking pixels.
- Recognize adaptive and fixed search cache keys during invalidation and separate page, crawl and search entries by reader settings.

---

## [2.0.0 revision 2](https://github.com/sckid1108/fanoutJS/releases/tag/v2.0.0%2Brev.2) - 2026-12-27

Pin `v2.0.0+rev.2` or download its [release assets](https://github.com/sckid1108/fanoutJS/releases/tag/v2.0.0%2Brev.2). The package and extension versions remain 2.0.0. All 60 default adapters still work without user credentials.

### Fixed

- Adaptive web search omits confirmed HTTP 404, 410 and 451 responses, common missing-page titles and likely unrelated landing redirects during deep reads. It fills gaps from ranked candidates without exceeding the read limit and ranks temporary failures lower when readable evidence is available.
- Filter common search listings, monthly archives and old closure notices. Improve ranking for technical references, compiler options, requested list lengths, spelling mistakes in documentation queries and dated shopping results.
- Recognize CAPTCHA challenges that retain a search form. Ignore translated empty-result strings in scripts. Honor valid provider `Retry-After` values in seconds and HTTP dates.

### Changed

- Adaptive web search can ask backup providers for independent results when one source fills the list. Explicit provider selection and allowlists retain their scope.
- Adaptive searches use a new cache key to avoid reusing earlier rankings. No stored index migration is required. See the [upgrade notes](docs/MIGRATION.md#revision-2).

## [2.0.0 revision 1](https://github.com/sckid1108/fanoutJS/releases/tag/v2.0.0%2Brev.1) - 2026-12-27

The package and extension versions remain 2.0.0. Install from the `v2.0.0+rev.1` tag or its release assets for these changes. The original `v2.0.0` tag remains available.

### Fixed

- Scan HTML without retrying incomplete tag names, preserve short HTML fragments and valid optional end tags, and skip inline scripts. Apply the same structural limits to link discovery and report skipped maps.
- Start the Node reader worker inside the deadline guard, retain error types and handle large pages without a declared content type. Read XML encoding declarations and preserve tables with row headers.
- Restore older indexes even above the current capacity. Block further growth beyond the limits while permitting recovery and size reductions. Export `IndexCapacityError`.
- Keep signed technical values, compiler flags and component families in search. Retain limited partial web matches, preserve image constraints, improve plural matching and prefer exact titles.
- Merge HTTP and HTTPS search duplicates while preserving page identity in caches, crawling and the local index. Use HTTPS for display only when supplied by a result.
- Validate numeric map and crawl inputs before I/O. Reject empty provider intersections, report static routing and bound preview checks by the search deadline.

### Added

- Read per-query diagnostics from `response.routing`. Check `getStatus().readerWorkerAvailable` for worker configuration or provide a trusted local `readerWorkerUrl` to a bundled Node client.
- Added regression coverage for the reader, search, cache boundaries, persistence, transport and preview cancellation. See the [migration guide](docs/MIGRATION.md).

## [2.0.0] - 2026-12-27

- The [migration guide](docs/MIGRATION.md) covers the smaller root API, `/compat` and explicit provider lists.
- Keep 60 keyless engines and optional API accounts. Improve question, plural, model number, mixed-script and image matching. Report partial matches and routing outcomes. Add optional preview validation.
- Default to exact searches and six-hour freshness for unknown queries. Separate deadline failures, access denial, opaque redirects and authoritative removals.
- Bound reader work, robots parsing, local index growth and memory caches. Improve character decoding, redirect cleanup and validated address failover.
- Add scoped transports, typed errors, partial settings, custom engine IDs and more search tool options. Require explicit MCP config and limit default tool output.
- Build Git installs, bundle the tested DOM parser and remove the unused extension offscreen document. Extend the live benchmark to 30 general and 44 image queries.

## [1.1.6] - 2026-12-27

- Route agent, general and image searches by subject. Start backups on weak results or slow responses. Stop surplus requests and retain completed matches at the deadline.
- Add 19 keyless adapters, including Mwmbl, Wiby, Open Library, Wikimedia projects, Europe PMC, NASA, iNaturalist, Openverse, the Art Institute of Chicago and keyless Tavily.
- Add optional Brave Search, Exa Lite, Tavily, Pexels and Pixabay adapters with a shared monthly request ledger. Support operator-configured SearXNG web and image engines.
- Show provider health and image previews in the extension. Support the images preset in MCP. Resolve Bing News publisher links and merge duplicate Commons file views.
- Add a live relevance benchmark and provider compatibility guide.

## [1.1.5] - 2026-12-27

- Keep image captions, thumbnails and original assets together during fusion. Extract image metadata from Qwant and Google cards.
- Score candidates before truncating results and match word boundaries for Latin phrases.
- Use exact cache matches by default on image engines and preserve cached hits if Unsplash returns a malformed response.
- Forward cancellation across the extension message boundary using request IDs.

## [1.1.4] - 2026-12-17

### Added
- **Hybrid Deep-Read Provenance (`FusedSearchHit`)**: Added `excerptSource` (`"web_snippet" | "live_page" | "local_index" | "local_index_fallback"`), `liveFetchStatus` (`"ok" | "removed" | "unavailable"`), and `liveFetchError` across structured search hits and all five export formats (`markdown`, `json`, `html`, `csv`, `rss`).
- **Per-Origin `Crawl-delay` Enforcement (`webCrawl`)**: Enforces `robots.txt` `Crawl-delay` directives per origin during `webCrawl` while honoring `AbortSignal` cancellation and `maxDurationMs` crawl deadlines.
- **Provider-Specific Empty-SERP Verification**: Added `assertAuthoritativeHtmlEmptySerp` across built-in HTML search scrapers (`duckduckgo_extra`, `mojeek`, `brave`, `google`, `bing`, `startpage`, `qwant`, `yahoo`, `yandex`, `yahoo_news`, `google_images`, `bing_images`, `qwant_images`, `vimeo`, and `pypi`) so HTTP 200 maintenance pages and unrecognized DOM changes never retire valid cached hits.
- **Unit, Currency & Bipolar Constraint Signatures**: Preserves currency values (`$100` vs `€100` vs `£100`), percentages/per-mille/degrees (`5%`, `0.5‰`, `25°C`), and bipolar tolerances/supplies (`±12V`, `+/-12V`) as distinct constraints during approximate paraphrase lookup and empty-refresh invalidation.
- **Progressive JSON Excerpt Budgeting**: Added `fitJsonCollectionWithinTokenBudget` for `local_search` and `web_crawl` JSON outputs, accounting for wrapper overhead first, shortening excerpts on UTF-16 code-point boundaries before dropping top matches, and exposing `totalMatches` / `totalRankedPages` and `budgetTruncated`.
- **`O(1)` URL-to-Key Cache Reverse Index**: Added `CACHE_QUERY_URL_DEPENDENTS_SYMBOL` and `CACHE_PEEK_ENTRY_META_SYMBOL` on `MemoryCacheStore` and `ChromeStorageCacheStore` (with automatic `listKeys()` fallback for custom 5-method stores), eliminating full-cache page body scans on cold insertions and replacements.
- **GitHub Sponsorship Metadata**: Added `.github/FUNDING.yml` and `package.json` `funding` metadata for Buy Me a Coffee (`tenuvahdesigns`).

### Fixed
- **Causal Index Ordering on Older Removals**: `LocalDocumentIndex.recordCausalInvalidation` now preserves the caller's admission `writeSeq` when present instead of minting a later completion sequence, preventing an older `404`/`410`/`451` response from suppressing a newer already-admitted `200` write.
- **Bulk Index Reset Boundaries (`clear` & `loadSerialized`)**: Added shared `causalEpoch` reset boundaries expiring earlier write tickets and read pins and stamping restored records only after staged validation succeeds, preventing pre-reset fetches/crawls from mutating a cleared or restored index.
- **`fanout-mcp` Stream Resilience & Backpressure**:
  - Unified fast-lane control completion (`runControlDispatch`) so a `notifications/cancelled` frame followed by another request in the same open-input chunk drains immediately without stalling.
  - Added `input` stream `error` and premature-destroy `close` handling with terminal error absorption so broken input pipes cancel active/queued tasks and resolve `closed` once without terminating the host process.
  - Switched `StdioRpcFrameParser` to incremental frame extraction (`appendChunk` + `nextEvent` + `extractImmediateCancellations`) backed by an `O(1)` `FifoQueue`, keeping `activeRequests + queuedRequests <= maxPendingRequests` while output is backpressured.
  - Hardened CLI argument validation (`runCliCommand`) to reject unknown flags, missing operands, conflicting modes, and malformed or out-of-range integer `--timeout` values (`[1, 600000]`) before touching files or probing providers.
- **Disjoint Durable Snapshot Keys & Load Verification**:
  - Separated durable snapshot pointers and generation slots into length-delimited percent-encoded v2 keyspaces (`#v2:<len>%<encKey>::ptr` and `::slot:<gen>`) with ownership-checked legacy retirement so names containing `::ptr` or `::slot:` never collide.
  - Added bounded retry + serialized lock fallback when `loadFromCacheStore` overlaps a concurrent snapshot replacement, plus load-time key, generation, and payload fingerprint verification (and final commit read-back verification for custom 5-method `CacheStore` adapters).
- **Injective Cache Namespace Isolation**: Centralized percent-encoded namespace construction and prefix checks across `page:`, `search:`, `robots:`, and URL ordering keys so namespaces containing `:`, `|`, `%`, or Unicode never cross-evict sibling namespaces.
- **Ticket Allocation Cancellation Cleanup**: Wrapped search and reader order-ticket allocation inside a single `try / finally` with late-settlement guards so cancellation during sequence allocation leaves zero orphaned `activeInFlight` tickets.
- **MV3 Extension Score Label**: Updated extension search result cards to label `combinedScore` accurately as `"Score"` rather than `"RRF"`.

---

## [1.1.3] - 2026-12-17

### Added
- **Search Deep-Read Dependency Tracking (`_deepReadDeps`)**: Tracks `pageWriteSeq`, creation/fetch timestamps, raw body digests, and `superseded` flags so cached search summaries are automatically invalidated or skipped whenever an embedded deep-read page refreshes (`200`) or is withdrawn (`404`/`410`/`451`).
- **Staged Durable Snapshot Commits**: `ChromeStorageCacheStore` stages replacement `LocalDocumentIndex` snapshots into isolated generation slots, verifies read-back fingerprints before advancing the active pointer, and restricts disposable eviction strictly to confirmed storage quota errors.
- **Index-Scoped Causal Write Tickets & Read Pins**: Separated `LocalDocumentIndex` causal ordering from `CacheStore` instances so multiple clients sharing one index order writes accurately.

### Fixed
- Invalidated redirect-alias cache variants across extraction settings and workers whenever a canonical destination refreshes or returns `410 Gone`.
- Added MCP output-stream backpressure queuing (`highWaterMark` / `drain`) and synchronous/deferred write-callback `EPIPE` error handling.
- Rejected malformed GitHub JSON payloads (`items` collection validation), bounded public `webFetch` DNS/robots policy checks within the caller deadline, and cleared Reader focus queries when opening full Markdown from extension cards.

---

## [1.1.2] - 2026-12-17

### Added
- **`AbortSignal` Cancellation Across SDK, Tools & MCP**: Propagated `AbortSignal` across `webSearch`, `webFetch`, `webMap`, `webCrawl`, `checkEngines`, `dispatchFanoutToolCall`, and MCP `notifications/cancelled` without tripping provider circuit breakers on caller aborts.
- **Symlink-Aware `fanout-mcp` CLI Entrypoint**: Resolved canonical binary paths via `realpathSync` so global/local `npm` `.bin/fanout-mcp` symlinks launch the `stdio` server reliably while `import("@argon/fanout-js/mcp")` stays side-effect free.

### Fixed
- Aligned causal `writeSeq` ordering across `webCrawl`, `webFetch`, and `LocalDocumentIndex`.
- Shared Stack Exchange API `backoff` cooldown tracking across `checkEngines` diagnostics and live `webSearch` calls per client transport.
- Capped unique sitemap fetches per `webMap` invocation and preserved user-assigned document tags across no-op re-indexing.

---

## [1.1.1] - 2026-12-17

### Security
- **Node.js Connection-Time DNS & IP Socket Pinning**: `NativeFetchTransport` resolves A/AAAA records once per redirect hop, validates every candidate IP against active SSRF rules, and pins the outbound socket directly to the validated IP while preserving TLS SNI and X.509 hostname verification.
- **Browser Manual Redirect Guard**: Enforced `fetch(..., { redirect: "manual" })` in browser/MV3 contexts and rejected uninspectable `opaqueredirect` responses before any redirect target is contacted.
- **RFC 9309 UTF-8 & Fail-Closed Parity**: Normalized literal UTF-8 and percent-encoded paths identically in `RobotsTxtPolicy` and failed closed temporarily on `408`/`429`/`5xx` or unreachable `/robots.txt` responses without caching transient outages.

### Fixed
- Added shared binary/archive/PDF payload detection (`extractDocumentFromTransportResponse`) across `webFetch` and `webCrawl`, UTF-16 surrogate-safe token clipping (`sliceToCodePointBoundary`), formula-safe CSV escaping, lone-surrogate-safe XML escaping, and MCP protocol version negotiation (`2024-11-05` through `2025-11-25`).

---

## [1.1.0] - 2026-12-16

### Added
- **SSRF Private-Network & Redirect-Hop Guard (`SsrfBlockedError`)**: Default protection against loopback, RFC 1918 LAN, link-local/cloud IMDS (`169.254.169.254`), CGNAT, IPv4-mapped/6to4/NAT64 IPv6, and `.local`/`.internal` hosts.
- **RFC 9309 `robots.txt` Compliance (`RobotsTxtPolicy`)**: Wildcard `*`/`$`, longest-match-wins with `Allow` tie-break, `Crawl-delay`, and `Sitemap` discovery.
- **Site Mapper (`webMap`) & Hard-Bounded BFS Crawler (`webCrawl`)**: Pre-Readability `<nav>` link discovery, `sitemap.xml` / `<sitemapindex>` merging, `maxPages`/`maxDepth`/`maxAttempts`/`maxQueueSize`/`maxDurationMs` bounds, and global BM25 multi-page compression.
- **Offline Local Full-Text Index (`LocalDocumentIndex` / `localSearch`)**: Pure-TypeScript field-weighted inverted index ("Mini-Tantivy") with Unicode/CJK BM25 scoring, durable `CacheStore` persistence, and `includeLocalIndex: true` hybrid search fusion.
- **Pre-Flight Diagnostics & `stdio` MCP Server (`checkEngines` & `fanout-mcp`)**: CLI and programmatic provider health checker plus a standalone JSON-RPC 2.0 MCP server exposing all 8 tools.
- **Interactive Technical & LLM Agent Docs**: Added `docs/fanoutjs-docs.html` (interactive dark/light single-page reference with inline SVG diagrams) and `docs/fanoutjs-llm.md` (LLM coding agent specification).

---

## [1.0.0] - 2026-12-15

### Added
- **41 Zero-API-Key Search Providers** (`requiresKey: false` across 22 public JSON/XML/OpenSearch APIs and 19 DOM-parsed HTML scrapers) with burst-safe `agent` preset defaults and per-engine circuit breakers.
- **Weighted Reciprocal Rank Fusion (`fuseResultsWithRrf`)**: Search redirect unwrapping (DuckDuckGo, Google, Yahoo, UTF-8 base64url Bing), canonical URL deduplication, and multi-engine consensus bonuses.
- **Full-Page Markdown Reader (`webFetch`)**: `DOMParser` (`window.DOMParser` / `linkedom`) + code-language preservation + `@mozilla/readability` (with semantic `<main>`/`<article>` fallback) + `turndown` + `turndown-plugin-gfm` + RSS/Atom/RDF/JSON extractors.
- **Unicode/CJK Okapi BM25 Compressor & 5 Export Formats**: Query-focused passage selection within strict `maxOutputTokens` budgets across `markdown`, `json`, `html`, `csv`, and `rss` (RSS 2.0 XML).
- **Cross-Context Persistent Cache & Unpacked MV3 Browser Extension**: Volatility-classified TTLs (`15m` live, `6h` current, `7d` evergreen), directional/boolean/negation/quote-aware semantic query signatures, `MemoryCacheStore` + Web-Locks `ChromeStorageCacheStore`, TinyJS (`txiki.js` + WebView2) bridge support, and an unpacked Manifest V3 Side Panel / Tab extension (`extension/`).
