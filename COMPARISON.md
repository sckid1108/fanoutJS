# Technical Comparison: `fanoutJS` vs. SearXNG vs. RustXNG

<p align="center">
  <img src="./docs/assets/fanoutjs-icon.png" alt="fanoutJS Logo" width="180" />
</p>

This document compares **[`fanoutJS` (`@argon/fanout-js`)](https://github.com/sckid1108/fanoutJS)**, **[SearXNG](https://github.com/searxng/searxng)**, and **[RustXNG](https://github.com/RustXNG/RustXNG)** across architecture, runtime footprint, retrieval & extraction pipelines, security models, licensing, and ideal deployment scenarios.

---

## fanoutJS 2.0.0 revision 4

This comparison describes the original provider survey. Revision 4 keeps 60 default keyless providers. Adaptive searches can consult a second web provider when only one has returned strong matches. Deep reads filter dead pages and likely irrelevant redirects. A replacement can be an unchecked snippet. The [provider guide](docs/provider-guide.md) explains how to interpret per-result status and provider cooldowns. Node ships a bundled DOM parser and an extraction worker. Browser pages use native DOM parsing. Queries are disclosed to selected providers. An explicit engine allowlist limits which providers a request can reach.

The web and image adapters share an explicit SafeSearch Off option. Each upstream service controls its own index and restrictions. The HTML reader can also return structured images from a known page with no search engine or API key. See [provider behavior](docs/provider-guide.md#safesearch).

## 1. Architectural Positioning

All three projects share a foundational principle: **query independent and public upstream search engines concurrently without per-query commercial search API keys, deduplicate and fuse results transparently, and keep user/agent search private and self-controlled.**

They diverge deliberately in **where they run** and **who consumes their output**:

```mermaid
flowchart LR
  subgraph SearXNG["SearXNG (Python Server Portal)"]
    S_UI["Human Web UI · Bangs · Preferences"] --> S_PY["Python Async Workers + Valkey/Redis"]
    S_PY --> S_ENG["240+ Regional & Vertical Engines + Image/Tor Proxies"]
  end

  subgraph RustXNG["RustXNG (Native Rust Grounding Daemon)"]
    R_API["REST (/search /scrape /crawl /map /extract) + HTTP MCP"] --> R_RS["Compiled Rust + Tokio + Tantivy Binary"]
    R_RS --> R_ENG["Concurrent Upstream Fan-Out + Local Tantivy Profiles"]
  end

  subgraph FanoutJS["fanoutJS (In-Process TypeScript SDK · MV3 · stdio MCP)"]
    F_IN["TS/Node/Bun/Deno SDK · WebView2/TinyJS · MV3 Extension · stdio MCP"] --> F_TS["Pure-TS RRF + Readability/Turndown + Mini-Tantivy BM25"]
    F_TS --> F_ENG["60 Zero-Key Providers + Causal Cache + 5 Token-Budgeted Exports"]
  end
```

- **[SearXNG](https://github.com/searxng/searxng)** is the mature, community-flagship **self-hosted Python privacy search portal** built primarily for human browsers across 240+ global engines, `!bang` shortcuts, outgoing proxy pools, and privacy-preserving image proxying.
- **[RustXNG](https://github.com/RustXNG/RustXNG)** re-imagines SearXNG from scratch in **compiled Rust (`Tokio` + `Tantivy`)** as a high-throughput, single-binary **self-hosted AI grounding and RAG server**, adding `/scrape`, `/extract`, `/map`, `/crawl`, local Tantivy search profiles, and a native HTTP Model Context Protocol (MCP) endpoint.
- **[`fanoutJS`](https://github.com/sckid1108/fanoutJS)** brings the agent-grounding architecture **directly in-process into TypeScript and browser runtimes** under the permissive **MIT License**—running inside Node.js, Bun, Deno, Electron/TinyJS (`WebView2` + `txiki.js`) desktop apps, `stdio` MCP clients, and an **unpacked Manifest V3 browser extension** with **zero external daemon, Docker container, Python environment, or Rust binary to deploy**.

---

## 2. Side-by-Side Feature & Engineering Matrix

| Dimension | `fanoutJS` (`@argon/fanout-js` v2.0.0) | SearXNG | RustXNG |
| :--- | :--- | :--- | :--- |
| **Repository** | [sckid1108/fanoutJS](https://github.com/sckid1108/fanoutJS) | [searxng/searxng](https://github.com/searxng/searxng) | [RustXNG/RustXNG](https://github.com/RustXNG/RustXNG) |
| **Primary Language** | Pure TypeScript (ESM, 4 runtime npm packages) | Python 3 + Jinja2 + Valkey/Redis | Rust (`Tokio` async runtime) |
| **Open-Source License** | **MIT** (commercial & embedded friendly) | **AGPL-3.0-or-later** | **AGPL-3.0-or-later** |
| **Deployment Model** | In-process TS/JS library, `stdio` MCP CLI, TinyJS desktop bundle, or unpacked MV3 browser extension | Self-hosted WSGI/ASGI web service ( typically Docker + reverse proxy + Valkey ) | Self-hosted single native binary or Docker HTTP service |
| **Runs Inside a Browser / Extension Without a Server?** | **Yes** — unpacked Manifest V3 extension (`<all_urls>`) & browser SPA (`open_apis` preset) | **No** (server-only) | **No** (server-only) |
| **Upstream Search Providers** | **60 zero-key providers** (`requiresKey: false`: 41 Open JSON/XML APIs + 19 DOM scrapers) | **240+ engines** (broadest regional, academic, torrent, map & optional API-key coverage) | **Dozens of SearXNG-inspired engines** across web, news, academic & developer sources |
| **Burst-Safe Agent Defaults** | Adaptive `agent` preset + per-engine circuit breakers with `Retry-After` support + Stack Exchange `backoff` + empty-SERP verification | Multi-user rate limiters (`limiter.toml`), outgoing proxy rotation & Tor support | High-concurrency Tokio scheduler, per-engine timeouts & clean agent profiles |
| **Result Fusion & Reranking** | Weighted Reciprocal Rank Fusion (`rrfK`) + multi-engine consensus bonus + Unicode/CJK Okapi BM25 reranking | Weighted position/time/category score aggregation | Concurrent deduplication, ranking & Tantivy-backed profile scoring |
| **Full-Page Markdown Extraction** | **Built-in (`webFetch`)**: `DOMParser` + code-language preservation + `@mozilla/readability` + `turndown-plugin-gfm` + RSS/Atom/JSON | **Not built-in** (returns search snippets and URLs) | **Built-in (`/scrape`, `/extract`)**: HTML-to-Markdown plus structured JSON-LD & table extraction |
| **Context-Window Token Compression** | **Built-in**: Heading-aware Unicode/CJK Okapi BM25 passage selector + surrogate-safe UTF-16 `maxOutputTokens` ceiling across all 5 formats | **None** | Markdown extraction & structured field filtering |
| **Site Mapping & Bounded Crawling** | **Built-in (`webMap`, `webCrawl`)**: Sitemap XML + pre-Readability `<nav>` BFS + per-origin `Crawl-delay` + global BM25 ranking | **None** | **Built-in (`/map`, `/crawl`)**: Bounded BFS walk honoring `robots.txt` into clean Markdown |
| **Local Offline Full-Text Index** | **Built-in (`LocalDocumentIndex`)**: Pure-TS field-weighted BM25 ("Mini-Tantivy") + fingerprinted durable `CacheStore` snapshots | **None** | **Built-in**: Native compiled Rust **Tantivy** full-text indexing profiles |
| **Model Context Protocol (MCP)** | **Built-in (`fanout-mcp`)**: Version-negotiated, incremental backpressure-aware, cancellable `stdio` JSON-RPC 2.0 server (8 tools) | Via third-party community MCP wrappers | **Built-in**: Native MCP server endpoint (Streamable HTTP) |
| **OpenAI / WebLLM Function Schemas** | **Built-in**: `FANOUT_LLM_TOOLS` + `dispatchFanoutToolCall` (`AbortSignal`-aware) | Not built-in | REST JSON endpoints + MCP tools |
| **SSRF & `robots.txt` Security** | Node connection-time DNS/IP socket pinning, browser `redirect: "manual"` opaque guard, fail-closed UTF-8 RFC 9309 `robots.txt` | Outgoing proxy isolation, `LinkToken`, bot protection, privacy image proxy | SSRF host/IP filtering, `robots.txt` compliance, native Rust memory safety |
| **Cache Consistency & Paraphrase Reuse** | Causal `writeSeq` ordering, `O(1)` URL-dependency reverse index, deep-read version tracking, exact matching by default and optional paraphrase matching | Short-lived engine/HTTP response cache | Low-latency Rust in-memory / persistent caching |
| **Export Formats** | `markdown`, `json`, `html`, `csv`, `rss` (RSS 2.0) | `html`, `json`, `csv`, `rss` | `json`, `markdown` |

---

## 3. Deep-Dive Comparisons

### 3.1 `fanoutJS` vs. SearXNG

**Where SearXNG excels:**
1. **Unmatched Global Engine Breadth (240+ Engines)**: SearXNG maintains the largest open-source catalog of regional, language-specific, academic, multimedia, and specialized scrapers, along with `!bang` syntax and rich human search filters.
2. **Multi-User Privacy Portal & Proxy Infrastructure**: When hosting a shared search website for a team, family, or public instance, SearXNG provides outgoing HTTP/SOCKS/Tor proxy rotation, anti-bot `limiter.toml` middleware, and privacy-preserving image/thumbnail proxying.

**Where `fanoutJS` excels:**
1. **Zero Daemon / Zero Python & Redis Ops**: SearXNG requires deploying a Python service (and typically Valkey/Redis + a reverse proxy). `fanoutJS` installs via `npm` and runs directly inside your TypeScript agent, CLI, desktop app, or Chrome/Edge Manifest V3 extension.
2. **End-to-End Search -> Read -> Compress Pipeline**: SearXNG stops at search result snippets. `fanoutJS` unwraps redirects, fetches top-ranked pages, runs Mozilla `@mozilla/readability` + `turndown` (GFM tables & language-tagged code blocks), and compresses long documents down to a strict `maxOutputTokens` budget using Okapi BM25 so local and cloud LLMs never overflow their context window.
3. **Permissive MIT Licensing**: `fanoutJS` is MIT-licensed, allowing direct embedding inside proprietary desktop apps, commercial SaaS products, and WebView2 executables without AGPL-3.0 network-copyleft obligations.

---

### 3.2 `fanoutJS` vs. RustXNG

`fanoutJS` and [RustXNG](https://github.com/RustXNG/RustXNG) share remarkably similar product goals—both evolved SearXNG's zero-key metasearch model into an **AI-agent grounding stack** featuring bounded site mapping (`webMap` / `/map`), BFS documentation crawling (`webCrawl` / `/crawl`), `robots.txt` and SSRF enforcement, local BM25/Tantivy full-text indexing, pre-flight engine health checks, and native MCP servers.

**Where RustXNG excels:**
1. **Native Multi-Threaded Rust + Tokio + Tantivy Throughput**: As a compiled Rust binary built on `Tokio` and native `Tantivy`, RustXNG delivers lower per-request CPU/memory overhead and higher sustained QPS when deployed as a shared, long-running microservice serving many concurrent agent containers over HTTP.
2. **Language-Agnostic Microservice & Structured `/extract`**: Non-JavaScript backends (Python, Go, Rust, Java) can query a single RustXNG HTTP/MCP container over the network, including dedicated `/extract` endpoints for JSON-LD and HTML metadata records.

**Where `fanoutJS` excels:**
1. **In-Process TypeScript Ergonomics & Zero Binary Distribution**: TypeScript/JavaScript apps, Electron/Tauri/TinyJS desktop apps, and Node/Bun CLIs can import `FanoutClient` directly with full static TypeScript types—no separate native binary per OS/architecture to cross-compile, bundle, supervise, or expose on a local TCP port.
2. **Browser & Unpacked Manifest V3 Execution**: Because `fanoutJS` is pure Web-standard TypeScript, it runs directly inside Chrome/Edge as an unpacked Manifest V3 Side Panel & Tab extension (`"host_permissions": ["<all_urls>"]`) using the browser's own network stack and native `window.DOMParser`, as well as inside WebView2 + `txiki.js` desktop apps.
3. **Mozilla Readability Fidelity & Pre-Serialization Token Budgets**: Uses the official `@mozilla/readability` + `turndown-plugin-gfm` pipeline with pre-Readability code-language preservation and exact pre-serialization `maxOutputTokens` budget fitting across `markdown`, `json`, `html`, `csv`, and `rss`.
4. **Causal Cache & Constraint-Aware Semantic Signatures**: Tracks causal `writeSeq` versions across shared persistent stores (`chrome.storage.local` + Web Locks), invalidates cached deep-read searches automatically when underlying pages refresh or return `410 Gone`, and guards approximate paraphrase hits against opposite inequalities, negations, currency mismatches (`$100` vs `€100`), percentages (`5%`), and bipolar tolerances (`±12V`).
5. **MIT vs. AGPL-3.0 Licensing**: `fanoutJS` uses the **MIT License**, whereas RustXNG uses **AGPL-3.0-or-later**.

---

### 3.3 SearXNG vs. RustXNG

- Choose **SearXNG** when your primary users are **humans in a web browser** who want a customizable, Google-replacing privacy search homepage with 240+ international engines, `!bangs`, and image proxying.
- Choose **RustXNG** when you want a **standalone self-hosted network daemon** replacing SearXNG specifically for **AI agents and RAG backends**, trading SearXNG's Python/Redis stack and 240-engine long tail for a fast, single-binary Rust server with `/crawl`, `/scrape`, Tantivy profiles, and Streamable HTTP MCP.

---

## 4. Quick Decision Guide

| Your Use Case | Recommended Choice |
| :--- | :--- |
| **TypeScript / Node.js / Bun / Deno AI agent or CLI** needing in-process zero-key search, Readability Markdown, crawling, offline BM25, or `stdio` MCP | **`fanoutJS`** |
| **Desktop AI app** (`WebView2`, `TinyJS`, `Electron`, `VS Code` extension) or **Commercial / MIT-licensed software** | **`fanoutJS`** |
| **Zero-server Chrome / Edge Side Panel & Tab metasearch + Markdown reader** (Manifest V3 extension) | **`fanoutJS`** |
| **Shared polyglot HTTP microservice / Docker grounding server** serving high-QPS Python/Go/Rust RAG workers | **RustXNG** |
| **Multi-user human privacy search engine portal** with 240+ engines, `!bangs`, Tor/proxy rotation, and image proxying | **SearXNG** |
