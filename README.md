<p align="center">
  <img src="./docs/assets/fanoutjs-logo.png" alt="fanoutJS Logo" width="230" />
</p>

# `fanoutJS` (`@argon/fanout-js`)

[![Version](https://img.shields.io/badge/version-1.1.6-0f5bd8.svg)](./CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-116336.svg)](./LICENSE)
[![Zero API Keys](https://img.shields.io/badge/Search%20Engines-60%20Zero--Key-0b43a0.svg)](#1-60-zero-api-key-search-engines)
[![MCP Server](https://img.shields.io/badge/MCP-stdio%20JSON--RPC%202.0-3730a3.svg)](#4-model-context-protocol-stdio-mcp-server--fanout-mcp--cli-diagnostics)
[![Buy Me A Coffee](https://img.shields.io/badge/Buy%20Me%20a%20Coffee-tenuvahdesigns-FFDD00.svg?logo=buy-me-a-coffee&logoColor=black)](https://www.buymeacoffee.com/tenuvahdesigns)

Zero-key, pure-TypeScript **SearXNG-style metasearch fan-out**, **Reciprocal Rank Fusion (RRF)**, **full-page `@mozilla/readability` + `turndown` Markdown reader**, **hard-bounded BFS documentation crawler**, **offline local BM25 full-text index ("Mini-Tantivy")**, **`stdio` Model Context Protocol (MCP) server**, and **unpacked Manifest V3 browser extension** (`"host_permissions": ["<all_urls>"]`), inspired by [`firish/webfetch`](https://github.com/firish/webfetch), **[SearXNG](https://github.com/searxng/searxng)**, and **[RustXNG](https://github.com/RustXNG/RustXNG)**.

- **Repository**: [https://github.com/sckid1108/fanoutJS](https://github.com/sckid1108/fanoutJS)
- **Interactive Architecture & SVG Reference**: [`docs/fanoutjs-docs.html`](./docs/fanoutjs-docs.html)
- **LLM Coding Agent Integration Spec**: [`docs/fanoutjs-llm.md`](./docs/fanoutjs-llm.md)
- **SearXNG & RustXNG Comparison**: [`COMPARISON.md`](./COMPARISON.md)
- **Release History**: [`CHANGELOG.md`](./CHANGELOG.md)
- **Sponsor**: [Buy Me a Coffee — `@tenuvahdesigns`](https://www.buymeacoffee.com/tenuvahdesigns)

---

## Key Capabilities

### 1. 60 Zero-API-Key Search Engines
The default registry runs without user credentials.
- **19 new keyless adapters** include `mwmbl`, `wiby`, `openlibrary`, `wikivoyage`, `wikibooks`, `wikiquote`, `wikisource`, `wikispecies`, `wikiversity`, `wiktionary`, `internet_archive`, `europe_pmc`, `tavily_keyless`, `wikidata_images`, `wikicommons_images`, `nasa_images`, `inaturalist`, `artic`, `openverse`.
- **22 Zero-Key Open APIs & Feeds**: `wikipedia`, `wikidata`, `duckduckgo`, `marginalia` (v2 `API-Key: public` + v1 fallback), `arxiv`, `pubmed`, `crossref`, `openalex`, `stackoverflow`, `stackexchange`, `reddit`, `hackernews`, `github`, `gitlab`, `openstreetmap`, `wikinews`, `peertube`, `npm`, `crates`, `docker_hub`, `mdn`, `archlinux`.
- **19 Zero-Key General Web, News, Images, Video & Package Scrapers (`DOMParser`)**: `duckduckgo_extra`, `mojeek`, `brave`, `google`, `bing`, `startpage`, `qwant`, `yahoo`, `yandex`, `google_news`, `bing_news`, `yahoo_news`, `google_images`, `bing_images`, `qwant_images`, `unsplash`, `youtube_noapi`, `vimeo`, `pypi`.
- Adaptive search selects sources by intent, limits weak matches, and uses backup engines if useful results are scarce or slow. Explicit engine lists and category filters stay within the requested scope. Use `adaptive: false` for the static presets.

```ts
const client = await FanoutClient.create()
const web = await client.webSearch("Eiffel Tower opening hours")
const images = await client.webSearch("Saturn V", { preset: "images" })
```

See [provider configuration, budgets and verification](docs/provider-guide.md) and the [249-entry SearXNG review](docs/searxng-review.md).

### 2. Full-Page Markdown Reader (`webFetch`)
- Passes URLs through `DOMParser` (`window.DOMParser` in browsers/WebView2 or `linkedom` in Node.js) -> relative-URL normalization -> pre-Readability code-fence language preservation -> `@mozilla/readability` (with semantic `<main>`/`<article>` fallback when technical tables or code blocks would be lost) -> `turndown` + `turndown-plugin-gfm`.
- Also extracts pretty-printed JSON (`application/json`, `application/*+json`), RSS 2.0, Atom (with inherited `xml:base` and `rel="alternate"`), RDF, generic XML, and plain text, while rejecting binary media (`application/pdf`, archives, images, executables) via `UnsupportedMediaTypeError`.

### 3. Weighted RRF Fusion + Unicode/CJK Okapi BM25 Compression + Causal Cache
- Unwraps search redirect URLs, strips tracking parameters while preserving SPA hash routes (`#/install`) and repeated query parameter ordering, and fuses rankings via weighted Reciprocal Rank Fusion + multi-engine consensus bonuses.
- Heading-aware Unicode & CJK bigram Okapi BM25 passage compressor with surrogate-safe UTF-16 code-point clipping and fenced-code closure inside strict `maxOutputTokens` budgets.
- Option-, namespace-, direction-, negation-, boolean-, quote-, currency- (`$100` vs `€100`), percentage- (`5%`), and tolerance- (`±12V`) aware query caching (`15m` live, `6h` current, `7d` evergreen TTLs) with `O(1)` URL-to-key reverse indexing and cross-worker causal `writeSeq` ordering.

### 4. SSRF Private-Network Guard & RFC 9309 `robots.txt` Compliance
- **SSRF Protection (`blockPrivateNetworks: true` default)**: Blocks loopback (`127.0.0.0/8`, `::1`, `localhost`), RFC 1918 LAN (`10/8`, `172.16/12`, `192.168/16`), link-local / cloud metadata (`169.254.169.254`, `fe80::/10`, `metadata.google.internal`), CGNAT, IPv4-mapped/6to4/NAT64 IPv6, single-label intranet hosts, and `.local`/`.internal` domains across initial URLs, every redirect hop, `finalUrl`, cached hits, and search hits.
  - **Node.js / `fanout-mcp`**: Default `NativeFetchTransport` resolves DNS once per hop, validates every A/AAAA record against active SSRF rules, and pins the outbound socket directly to the validated IP (preventing DNS rebinding while preserving TLS SNI and X.509 certificate verification).
  - **Browser / Manifest V3 Extension**: Enforces `fetch(..., { redirect: "manual" })` and rejects uninspectable `opaqueredirect` responses before any redirect target is contacted.
- **RFC 9309 `robots.txt` Policy (`respectRobotsTxt`)**: Pure-TypeScript parser and cached origin policy supporting `User-agent` precedence, `*` and `$` wildcards, UTF-8 percent-encoding parity, longest-match-wins with `Allow` tie-break, fail-closed temporary `5xx` handling, `Sitemap` discovery, and per-origin `Crawl-delay` pacing during `webCrawl`.

### 5. Site Mapper (`webMap`), Bounded BFS Crawler (`webCrawl`) & Local BM25 Index (`LocalDocumentIndex`)
- **`webMap(url)`**: Merges seed DOM links (with enclosing `<nav>` / heading context) + `/robots.txt` `Sitemap:` directives + `/sitemap.xml` (`<urlset>` & `<sitemapindex>`).
- **`webCrawl(url)`**: Hard-bounded BFS documentation crawler (`maxPages`, `maxDepth`, `maxAttempts`, `maxQueueSize`, `maxDurationMs`, `pathPrefix`) that discovers links before Readability strips `<nav>` sidebars, paces per-origin `Crawl-delay`, auto-indexes pages into `LocalDocumentIndex`, and globally ranks/compresses crawled pages via Okapi BM25.
- **`LocalDocumentIndex` ("Mini-Tantivy")**: Zero-dependency field-weighted inverted index supporting instant offline Unicode/CJK BM25 search (`localSearch`), fingerprinted durable `CacheStore` snapshots, epoch-safe `clear()`/`loadSerialized()` boundaries, and hybrid `webSearch(..., { includeLocalIndex: true })` fusion with live-removal (`410`) and temporary-outage (`503`) provenance.

### 6. 5 Budgeted Export Formats, 8 LLM Tools & `stdio` MCP Server (`fanout-mcp`)
- **5 Export Formats**: `markdown`, `json`, `html`, `csv`, and `rss` (valid RSS 2.0 XML) with pre-serialization token-budget fitting.
- **8 OpenAI / WebLLM & MCP Tools**: `web_search`, `web_fetch`, `web_map`, `web_crawl`, `local_index`, `local_search`, `check_engines`, and `fanout_status` via `FANOUT_LLM_TOOLS`, `dispatchFanoutToolCall`, or the bounded, backpressure-aware, cancellable `fanout-mcp` `stdio` server.

---

## Quick Start & Release Build

```bash
git clone https://github.com/sckid1108/fanoutJS.git
cd fanoutJS
npm install

# Typecheck + build dist/ ESM library, dist/cli/fanout-mcp.js, and unpacked MV3 extension bundles
npm run build:release

# Validate settings.yml
npm run check:config

# Run Vitest suite
npm test
```

---

## Using `fanoutJS` in Any TypeScript / JavaScript Program

### 1. Install or Link the Package

Install from GitHub, a packed release tarball, or a local workspace path in `package.json`:

```json
{
  "dependencies": {
    "@argon/fanout-js": "github:sckid1108/fanoutJS"
  }
}
```

*(In a monorepo where `fanoutJS` lives under `lib/fanoutJS`, use `"@argon/fanout-js": "file:./lib/fanoutJS"`).*

### 2. Search, Read Full Pages, and Export (`Node.js` / `Bun` / `Deno`)

Use `await FanoutClient.create()` in non-browser runtimes: it automatically uses connection-pinned `NativeFetchTransport` (no CORS restrictions) and resolves `linkedom`'s `DOMParser` when `window.DOMParser` is absent.

```ts
import { readFileSync } from "node:fs";
import {
  FanoutClient,
  type WebSearchResponse,
  type FetchedDocument,
} from "@argon/fanout-js";

// Optional: load SearXNG-style settings.yml
const settingsYaml = readFileSync("./settings.yml", "utf8");
const fanout = await FanoutClient.create({ settingsYaml });

// 1. Multi-engine zero-key search + RRF + top-page Readability/Turndown + BM25 compression
const search: WebSearchResponse = await fanout.webSearch(
  "mozilla readability turndown typescript",
  {
    preset: "agent", // "agent" | "open_apis" | "general" | "dev" | "science" | "packages" | "news" | "media" | "all"
    deepReadTopN: 3,
    maxOutputTokens: 1200,
    freshness: "auto", // "auto" | "live" | "current" | "evergreen"
    safeSearch: false,
    format: "markdown", // "markdown" | "json" | "html" | "csv" | "rss"
  }
);

console.log(search.formattedOutput);
console.log(`Saved ${search.tokenSavingsPct}% tokens across ${search.enginesUsed.length} engines`);

// 2. Direct Full-Page Reader (web_fetch)
const page: FetchedDocument = await fanout.webFetch(
  "https://developer.mozilla.org/en-US/docs/Web/API/DOMParser",
  {
    focusQuery: "parseFromString text/html",
    maxOutputTokens: 500,
    includeLinks: true,
    includeImages: false,
    format: "markdown",
  }
);

console.log(page.compressedMarkdown ?? page.markdown);
```

### 3. Site Mapping, Bounded Docs Crawling, Offline Local BM25 Index & Engine Health Check

```ts
import { DEFAULT_SETTINGS, FanoutClient } from "@argon/fanout-js";

const fanout = await FanoutClient.create({
  autoIndexFetchedPages: true,
  settings: {
    reader: {
      ...DEFAULT_SETTINGS.reader,
      blockPrivateNetworks: true, // default: blocks loopback, RFC1918 LAN, 169.254.169.254, redirect hops
      respectRobotsTxt: false,    // opt-in for single webFetch; defaults to true on webCrawl
    },
  },
});

// 1. Discover site structure + sitemap.xml URLs
const map = await fanout.webMap("https://developer.mozilla.org/en-US/docs/Web/API", {
  pathPrefix: "/en-US/docs/Web/API",
  maxLinks: 50,
});
console.log(map.formattedOutput);

// 2. Bounded BFS documentation crawl (respectRobotsTxt: true, Crawl-delay pacing & autoIndex: true by default)
const crawl = await fanout.webCrawl("https://developer.mozilla.org/en-US/docs/Web/API/DOMParser", {
  maxPages: 5,
  maxDepth: 1,
  focusQuery: "parseFromString HTML error handling",
  maxOutputTokens: 1200,
});
console.log(crawl.synthesizedContextMarkdown);

// 3. Zero-network offline BM25 search over crawled/indexed docs (persists via serialize() or saveToCacheStore())
const offline = fanout.localSearch("parseFromString HTML", { maxResults: 3 });
console.log(offline.formattedOutput);

// 4. Pre-flight zero-key provider readiness probe
const report = await fanout.checkEngines({ engines: "wikipedia,github,hackernews" });
console.log(report.formattedTable);
```

### 4. Model Context Protocol (`stdio` MCP Server — `fanout-mcp`) & CLI Diagnostics

After running `npm run build`, `fanoutJS` provides a standalone `stdio` JSON-RPC 2.0 MCP server (supporting both newline-delimited JSON-RPC and `Content-Length` framing, protocol versions `2024-11-05` through `2025-11-25`, incremental backpressure flow control, and live `notifications/cancelled` cancellation) plus strict CLI diagnostics:

```bash
# Validate settings.yml strictly (--json for structured output)
npm run check:config

# Probe zero-key search providers before launching an agent run
npm run check:engines -- --preset open_apis --query "typescript" --timeout 6000
```

Add `fanout-mcp` to Claude Desktop, Cursor, Antigravity, or VS Code MCP settings:

```json
{
  "mcpServers": {
    "fanout": {
      "command": "node",
      "args": [
        "/absolute/path/to/fanoutJS/dist/cli/fanout-mcp.js",
        "--config",
        "/absolute/path/to/fanoutJS/settings.yml"
      ]
    }
  }
}
```

### 5. OpenAI / LM Studio / WebLLM Function-Calling Integration

`fanoutJS` ships ready-to-bind OpenAI-compatible tool definitions (`web_search`, `web_fetch`, `web_map`, `web_crawl`, `local_index`, `local_search`, `check_engines`, `fanout_status`) and an `AbortSignal`-aware tool dispatcher:

```ts
import {
  FanoutClient,
  FANOUT_LLM_TOOLS,
  dispatchFanoutToolCall,
} from "@argon/fanout-js";

const fanout = await FanoutClient.create();

// 1. Pass `tools: FANOUT_LLM_TOOLS` to any OpenAI-compatible /chat/completions request
const completion = await fetch("http://127.0.0.1:1234/v1/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({
    model: "local-model",
    messages: [{ role: "user", content: "Search recent WebGPU TypeScript libraries and summarize." }],
    tools: FANOUT_LLM_TOOLS,
  }),
}).then((r) => r.json());

// 2. Execute any requested tool call locally
for (const call of completion.choices[0]?.message?.tool_calls ?? []) {
  const args = JSON.parse(call.function.arguments);
  const toolMarkdown = await dispatchFanoutToolCall(fanout, call.function.name, args);
  console.log(toolMarkdown);
}
```

---

## Using `fanoutJS` with TinyJS (`txiki.js` + WebView2 Desktop Apps)

TinyJS apps have a split architecture that pairs naturally with `fanoutJS` **without needing a browser extension**:
- **Backend (`src/backend/main.js` on `txiki.js`)**: Has native OS `fetch()` with **zero CORS blocks** across all 60 engines and arbitrary domains, plus `tjs:sqlite` (note: `txiki.js` is not Node.js, so avoid Node `fs`/`Buffer` imports in backend code).
- **Frontend (`src/frontend/index.html` on WebView2)**: Has native Chromium `window.DOMParser` and WebGPU (`WebLLM`).

The cleanest TinyJS integration runs `FanoutClient` in **WebView2** (using native `window.DOMParser`, `@mozilla/readability`, and `turndown`) while delegating raw HTTP `fetch()` calls over `tiny.api.call(...)` to `txiki.js`.

### Step 1 — Bundle `fanoutJS` as a Single Browser ESM File for WebView2

Run `esbuild` to create a self-contained browser bundle (marking `linkedom` external because WebView2 already provides native `window.DOMParser`):

```bash
npx --prefix lib/fanoutJS esbuild lib/fanoutJS/src/index.ts \
  --bundle --format=esm --platform=browser --target=es2022 \
  --external:linkedom \
  --outfile=src/frontend/vendor/fanout.mjs
```

### Step 2 — Expose a CORS-Free `fanoutFetch` Handler in `src/backend/main.js`

Add `fanoutFetch` inside `export const api = { ... }` in your TinyJS `src/backend/main.js`. It uses pure Web-standard `fetch`, `AbortController`, `ReadableStream`, and charset-aware `TextDecoder` (100% compatible with `txiki.js`):

```js
// Inside `export const api = { ... }` in src/backend/main.js
async fanoutFetch(req) {
  const rawUrl = String(req?.url || "").trim();
  const allowPrivate = req?.allowPrivateNetworks === true;

  const assertSafeUrl = (candidate) => {
    let parsed;
    try {
      parsed = new URL(candidate);
    } catch {
      throw new Error(`Invalid URL: "${candidate}"`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error("Only http:// and https:// URLs are allowed.");
    }
    if (!allowPrivate) {
      const h = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
      if (
        !h ||
        (!h.includes(".") && !h.includes(":")) ||
        h === "localhost" ||
        h === "metadata.google.internal" ||
        h.endsWith(".localhost") ||
        h.endsWith(".local") ||
        h.endsWith(".internal") ||
        h === "::1" ||
        h === "::" ||
        /^fe[89ab][0-9a-f]:/i.test(h) ||
        /^f[cd][0-9a-f]{2}:/i.test(h) ||
        /^::ffff:(?:127\.|10\.|192\.168\.|169\.254\.|0\.)/i.test(h)
      ) {
        throw new Error(`Blocked outbound request to private or reserved host "${parsed.hostname}"`);
      }
      const m4 = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
      if (m4) {
        const [a, b] = [Number(m4[1]), Number(m4[2])];
        if (
          a === 0 ||
          a === 10 ||
          a === 127 ||
          (a === 100 && b >= 64 && b <= 127) ||
          (a === 169 && b === 254) ||
          (a === 172 && b >= 16 && b <= 31) ||
          (a === 192 && b === 168) ||
          a >= 224
        ) {
          throw new Error(`Blocked outbound request to private or reserved IP "${parsed.hostname}"`);
        }
      }
    }
    return parsed.href;
  };

  let currentUrl = assertSafeUrl(rawUrl);
  let currentMethod = req?.method || "GET";
  let currentBody = req?.body;
  let currentHeaders = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7",
    "Accept-Language": "en-US,en;q=0.9",
    ...(req?.headers || {}),
  };

  const timeoutMs = req?.timeoutMs ?? 8000;
  const maxBytes = req?.maxBytes ?? 2 * 1024 * 1024;
  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let res;
    let hops = 0;
    while (true) {
      res = await fetch(currentUrl, {
        method: currentMethod,
        headers: currentHeaders,
        body: currentBody,
        redirect: "manual",
        signal: controller.signal,
      });

      if (res.type === "opaqueredirect" || (res.status === 0 && !res.ok)) {
        throw new Error(`Blocked uninspectable opaque redirect from ${currentUrl}`);
      }

      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const loc = res.headers.get("location")?.trim();
        if (!loc) break;
        try { await res.body?.cancel(); } catch {}
        hops += 1;
        if (hops > 10) throw new Error("Maximum redirects (10) exceeded.");
        const nextUrl = assertSafeUrl(new URL(loc, currentUrl).href);
        if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
          delete currentHeaders.Authorization;
          delete currentHeaders.authorization;
          delete currentHeaders.Cookie;
          delete currentHeaders.cookie;
        }
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && currentMethod === "POST")) {
          currentMethod = "GET";
          currentBody = undefined;
        }
        currentUrl = nextUrl;
        continue;
      }
      break;
    }

    const finalUrl = assertSafeUrl(res.url || currentUrl);
    const headers = {};
    res.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });

    let truncated = false;
    let totalBytes = 0;
    const chunks = [];

    if (res.body?.getReader) {
      const reader = res.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          if (totalBytes + value.byteLength > maxBytes) {
            const keep = maxBytes - totalBytes;
            if (keep > 0) {
              chunks.push(value.subarray(0, keep));
              totalBytes += keep;
            }
            truncated = true;
            try { await reader.cancel(); } catch {}
            break;
          }
          chunks.push(value);
          totalBytes += value.byteLength;
        }
      }
    } else {
      const buf = new Uint8Array(await res.arrayBuffer());
      truncated = buf.byteLength > maxBytes;
      totalBytes = truncated ? maxBytes : buf.byteLength;
      chunks.push(truncated ? buf.subarray(0, maxBytes) : buf);
    }

    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const c of chunks) {
      merged.set(c, offset);
      offset += c.byteLength;
    }

    const contentType = headers["content-type"] ?? "";
    const charsetMatch = contentType.match(
      /(?:^|;)\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;"']+))/i
    );
    const charset =
      (charsetMatch?.[1] ?? charsetMatch?.[2] ?? charsetMatch?.[3] ?? "")
        .trim()
        .replace(/^["']+|["']+$/g, "")
        .toLowerCase() || "utf-8";
    let text;
    try {
      text = new TextDecoder(charset).decode(merged);
    } catch {
      text = new TextDecoder("utf-8").decode(merged);
    }

    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      finalUrl,
      contentType,
      headers,
      text,
      truncated,
      byteLength: totalBytes,
      elapsedMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}
```

### Step 3 — Import `fanout.mjs` in TinyJS Frontend (`src/frontend/index.html`)

Pass a custom `FetchTransport` backed by `tiny.api.call("fanoutFetch", req)`:

```js
import {
  FanoutClient,
  IsomorphicDomParser,
  FANOUT_LLM_TOOLS,
  dispatchFanoutToolCall,
} from "./vendor/fanout.mjs";

const tinyJsTransport = {
  name: "tinyjs-ipc-fetch",
  request(req) {
    return tiny.api.call("fanoutFetch", req);
  },
};

const fanout = new FanoutClient({
  transport: tinyJsTransport,
  dom: new IsomorphicDomParser(), // uses WebView2's native window.DOMParser
});

// Zero-CORS multi-engine search + Readability/Turndown extraction inside TinyJS:
const search = await fanout.webSearch("TinyJS WebView2 txiki sqlite", {
  preset: "agent",
  deepReadTopN: 3,
  maxOutputTokens: 1200,
});
console.log(search.synthesizedContextMarkdown);

// Direct Full-Page Markdown Reader inside TinyJS:
const article = await fanout.webFetch("https://example.com", {
  maxOutputTokens: 800,
});
console.log(article.markdown);
```

*(Optional: To persist `fanoutJS` cache entries or durable `LocalDocumentIndex` snapshots in TinyJS's `tjs:sqlite`, implement the 5-method `CacheStore` interface — `get`, `set`, `listKeys`, `delete`, `clear` — ensuring `set` commits or rejects reliably so `saveToCacheStore` read-back verification succeeds).*

---

## Using in Browser Web Apps & Unpacked Manifest V3 Extension

### Option A — Unpacked Manifest V3 Extension (Zero CORS Blocks Across `<all_urls>`)

1. Build the extension bundles:
   ```bash
   npm install
   npm run build
   ```
2. Open `chrome://extensions` (or `edge://extensions`).
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the `extension` folder inside your `fanoutJS` checkout.
5. Click the **fanoutJS** toolbar icon (or open the Side Panel) to launch the SearXNG-style Metasearch & Full-Page Markdown Reader UI.

### Option B — Standard Browser SPA (Vite / React / Svelte / Vue Without Extension)

In a regular web page subject to browser CORS rules, configure `preset: "open_apis"` (or pass CORS-enabled engines such as `wikipedia,wikidata,arxiv,pubmed,crossref,openalex,hackernews,github,gitlab,stackoverflow,openstreetmap,wikinews,peertube`):

```ts
import { FanoutClient } from "@argon/fanout-js";

const fanout = new FanoutClient(); // uses browser fetch() + native window.DOMParser
const res = await fanout.webSearch("WebGPU compute shaders", {
  engines: "wikipedia,arxiv,openalex,github,hackernews,stackoverflow",
  deepReadTopN: 0,
  format: "json",
});
```

---

## Documentation & Engine Reference

- **Interactive Single-Page Architecture Reference**: Open [`docs/fanoutjs-docs.html`](./docs/fanoutjs-docs.html) in any browser for interactive dark/light inline SVG system diagrams, live searchable 60-engine catalog filters, subsystem/algorithmic analysis, and SearXNG/RustXNG comparison tables.
- **Autonomous LLM Coding Agent Specification**: Feed [`docs/fanoutjs-llm.md`](./docs/fanoutjs-llm.md) directly to AI coding agents (Claude, Gemini, Cursor, Antigravity, Codex) for anti-hallucination rules, exact TypeScript/tool schemas, and error-recovery contracts.
- **SearXNG vs. RustXNG vs. `fanoutJS` Architecture Comparison**: See [`COMPARISON.md`](./COMPARISON.md) for a deep technical matrix across deployment footprints, licensing (`MIT` vs `AGPL-3.0-or-later`), scraping/crawling pipelines, local Tantivy/BM25 indexing, SSRF models, and MCP transports.
- **Presets (`options.preset`)**:
  - `"agent"` (default) and `"general"` use adaptive routing.
  - `"images"` matches image captions against the requested subject and returns direct media links.
  - `"open_apis"`, `"dev"`, `"science"`, `"packages"`, `"news"`, `"media"` and `"all"` select static sets. The default registry has 60 keyless engines.
- **Export Formats (`options.format`)**: `"markdown"`, `"json"`, `"html"`, `"csv"`, `"rss"`.

---

## Sponsor & Support

If `fanoutJS` helps power your AI agents, research tools, or TypeScript apps, you can support ongoing development via **Buy Me a Coffee**:

<a href="https://www.buymeacoffee.com/tenuvahdesigns" target="_blank" rel="noopener noreferrer">
  <img src="https://cdn.buymeacoffee.com/buttons/v2/default-yellow.png" alt="Buy Me A Coffee — tenuvahdesigns" height="48" />
</a>

- **Buy Me a Coffee**: [https://www.buymeacoffee.com/tenuvahdesigns](https://www.buymeacoffee.com/tenuvahdesigns)

---

## License

Released under the [MIT License](./LICENSE).
