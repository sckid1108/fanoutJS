import { build as esbuildBuild } from "esbuild";
import { DOMParser as LinkedomDOMParser } from "linkedom";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { MessageChannel, Worker } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import { initExtensionApp } from "../extension/app.js";
import {
  createBackgroundMessageHandler,
  isAuthorizedInternalSender,
} from "../extension/background.js";
import {
  createMcpRpcDispatcher,
  encodeRpcResponse,
  runCliCommand,
  StdioRpcFrameParser,
} from "../src/cli/fanout-mcp.js";
import {
  ALL_ENGINE_IDS,
  assertSafePublicHttpUrl,
  canonicalizeUrl,
  ChromeStorageCacheStore,
  compressDocumentForQuery,
  computeParaphraseSimilarity,
  DEFAULT_SETTINGS,
  dispatchFanoutToolCall,
  ENGINE_PRESETS,
  EngineBlockedError,
  estimateTokens,
  evaluateRobotsTxt,
  exportFetchedDocument,
  exportSearchResponse,
  extractQuerySignatureTokens,
  FANOUT_LLM_TOOLS,
  FanoutClient,
  findUnclosedCodeFence,
  fuseResultsWithRrf,
  getActiveOrderTrackingStats,
  htmlToCleanMarkdown,
  IsomorphicDomParser,
  isPrivateOrReservedHost,
  LocalDocumentIndex,
  MemoryCacheStore,
  NativeFetchTransport,
  parseRobotsTxt,
  parseSettingsYaml,
  RobotsBlockedError,
  splitMarkdownIntoUnits,
  SsrfBlockedError,
  truncateTextToTokenBudget,
  UnsupportedMediaTypeError,
  unwrapSearchRedirectUrl,
  type CacheEntry,
  type CacheStore,
  type ChromeStorageAreaLike,
  type EngineDefinition,
  type FetchTransport,
  type RawEngineHit,
  type TransportRequest,
  type TransportResponse,
} from "../src/index.js";

const dom = new IsomorphicDomParser(
  LinkedomDOMParser as unknown as new () => DOMParser
);

function makeTransport(
  handler: (req: TransportRequest) => Partial<TransportResponse> & { text: string }
): { transport: FetchTransport; calls: string[] } {
  const calls: string[] = [];
  const transport: FetchTransport = {
    name: "stub-transport",
    async request(req) {
      calls.push(req.url);
      const res = handler(req);
      const maxBytes = req.maxBytes ?? 2 * 1024 * 1024;
      const truncated = res.truncated ?? res.text.length > maxBytes;
      const bodyText = truncated ? res.text.slice(0, maxBytes) : res.text;
      return {
        ok: res.ok ?? (res.status ? res.status >= 200 && res.status < 300 : true),
        status: res.status ?? 200,
        statusText: res.statusText ?? "OK",
        finalUrl: res.finalUrl ?? req.url,
        contentType: res.contentType ?? "application/json; charset=utf-8",
        headers: res.headers ?? {},
        text: bodyText,
        truncated,
        byteLength: bodyText.length,
        elapsedMs: 3,
      };
    },
  };
  return { transport, calls };
}

describe("URL canonicalization & redirect unwrapping", () => {
  const cases: Array<{ name: string; input: string; expected: string }> = [
    {
      name: "unwraps DuckDuckGo uddg redirect and strips utm tracking params",
      input:
        "https://duckduckgo.com/l/?uddg=https%3A%2F%2Fwww.Example.com%2Fdocs%2Fintro%2F%3Futm_source%3Dddg%26b%3D2%26a%3D1%23section",
      expected: "https://example.com/docs/intro?a=1&b=2",
    },
    {
      name: "unwraps Google /url?q= redirect and removes fbclid/gclid",
      input:
        "https://www.google.com/url?q=https://developer.mozilla.org/en-US/docs/Web/API/DOMParser/?fbclid=abc&gclid=xyz",
      expected: "https://developer.mozilla.org/en-US/docs/Web/API/DOMParser",
    },
    {
      name: "unwraps Yahoo /RU=.../RK= path redirect",
      input:
        "https://r.search.yahoo.com/_ylt=Awr/RV=2/RE=1/RO=10/RU=https%3a%2f%2farxiv.org%2fabs%2f2401.12345/RK=2/RS=xyz",
      expected: "https://arxiv.org/abs/2401.12345",
    },
  ];

  for (const tc of cases) {
    it(tc.name, () => {
      expect(canonicalizeUrl(tc.input)).toBe(tc.expected);
    });
  }
});

describe("Weighted Reciprocal Rank Fusion (RRF) & consensus deduplication", () => {
  it("merges tracking-polluted duplicate URLs across engines and applies hand-computed RRF + consensus boost", () => {
    const rawHits: RawEngineHit[] = [
      {
        engine: "wikipedia",
        rank: 1,
        url: "https://www.example.org/guide/?utm_source=wiki",
        title: "Guide",
        snippet: "Short",
        category: "general",
      },
      {
        engine: "wikipedia",
        rank: 3,
        url: "https://example.org/guide#overview",
        title: "Guide",
        snippet: "Short",
        category: "general",
      },
      {
        engine: "marginalia",
        rank: 2,
        url: "https://example.org/guide",
        title: "Comprehensive TypeScript Readability Guide",
        snippet: "Detailed article explaining DOMParser and Turndown.",
        category: "general",
      },
      {
        engine: "brave",
        rank: 1,
        url: "https://other.org/single-engine-top",
        title: "Single Engine Hit",
        snippet: "Only found by Brave.",
        category: "general",
      },
    ];

    const fused = fuseResultsWithRrf(rawHits, {
      k: 60,
      consensusBonus: 0.012,
      engineWeights: { wikipedia: 1.0, marginalia: 1.0, brave: 1.0 },
    });

    expect(fused).toHaveLength(2);
    expect(fused[0].canonicalUrl).toBe("https://example.org/guide");
    expect(fused[0].engines).toEqual(["wikipedia", "marginalia"]);
    expect(fused[0].rrfScore).toBeCloseTo(1 / 61 + 1 / 62 + 0.012, 5);
    expect(fused[0].title).toBe("Comprehensive TypeScript Readability Guide");
    expect(fused[1].canonicalUrl).toBe("https://other.org/single-engine-top");
    expect(fused[1].rrfScore).toBeCloseTo(1 / 61, 5);
  });
});

describe("Full-Page Reader (web_fetch), code-fence languages, and page-cache isolation", () => {
  const sampleHtml = `<!doctype html>
    <html lang="en">
    <head>
      <title>Fanout Reader Spec</title>
      <meta property="og:site_name" content="Argon Docs" />
    </head>
    <body>
      <nav><a href="/login">Sign In Navigation Noise</a></nav>
      <div class="cookie-banner">Accept all tracking cookies</div>
      <main>
        <article>
          <h1>Fanout Reader Architecture</h1>
          <p>The reader converts arbitrary HTML pages into compact Markdown for local LLM agents. See the <a href="/api/reference">API Reference</a> for full configuration details and runtime transports.</p>
          <p>Below is the benchmark comparison across extraction modes when processing multi-kilobyte documentation pages in browser extensions:</p>
          <table>
            <thead><tr><th>Stage</th><th>Library</th></tr></thead>
            <tbody>
              <tr><td>DOM</td><td>DOMParser</td></tr>
              <tr><td>Markdown</td><td>Turndown GFM</td></tr>
            </tbody>
          </table>
          <pre><code class="language-typescript">const doc = new DOMParser().parseFromString(html, "text/html");</code></pre>
          <pre data-lang="rust"><code>let client = FanoutClient::new();</code></pre>
          <div class="highlight highlight-source-python"><pre><code>print("ok")</code></pre></div>
          <img src="data:image/png;base64,AAAA" alt="tracking" />
        </article>
      </main>
      <script>window.__TRACKER__ = true;</script>
    </body>
    </html>`;

  it("strips boilerplate, resolves relative URLs, and preserves GFM tables & language labels across class/data-lang/wrappers (Finding #10)", async () => {
    const { transport } = makeTransport(() => ({
      contentType: "text/html; charset=utf-8",
      finalUrl: "https://docs.argon.dev/guides/reader",
      text: sampleHtml,
    }));

    const client = new FanoutClient({ transport, dom });
    const doc = await client.webFetch("https://docs.argon.dev/guides/reader");

    expect(doc.title).toContain("Fanout Reader");
    expect(doc.markdown).not.toContain("window.__TRACKER__");
    expect(doc.markdown).not.toContain("Accept all tracking cookies");
    expect(doc.markdown).not.toContain("data:image/png");
    expect(doc.markdown).not.toContain("[Image: tracking]");
    expect(doc.markdown).toContain("[API Reference](https://docs.argon.dev/api/reference)");
    expect(doc.markdown).toContain("| Stage | Library |");
    expect(doc.markdown).toContain("```typescript");
    expect(doc.markdown).toContain("```rust");
    expect(doc.markdown).toContain("```python");
  });

  it("isolates page cache by extraction options (includeLinks) and prevents truncated maxBytes reads from poisoning full fetches (Finding #4)", async () => {
    const { transport, calls } = makeTransport(() => ({
      contentType: "text/html; charset=utf-8",
      finalUrl: "https://docs.argon.dev/guides/reader",
      text: sampleHtml,
    }));

    const client = new FanoutClient({ transport, dom });

    const withoutLinks = await client.webFetch("https://docs.argon.dev/guides/reader", {
      includeLinks: false,
    });
    expect(withoutLinks.markdown).not.toContain("https://docs.argon.dev/api/reference");

    const withLinks = await client.webFetch("https://docs.argon.dev/guides/reader", {
      includeLinks: true,
    });
    expect(withLinks.markdown).toContain("[API Reference](https://docs.argon.dev/api/reference)");
    expect(calls).toHaveLength(2);

    // Truncated short fetch must mark `truncated: true` and must NOT satisfy a larger follow-up fetch
    const shortFetch = await client.webFetch("https://docs.argon.dev/guides/trunc-test", {
      maxBytes: 180,
    });
    expect(shortFetch.truncated).toBe(true);

    const fullFetch = await client.webFetch("https://docs.argon.dev/guides/trunc-test", {
      maxBytes: 50_000,
    });
    expect(fullFetch.truncated).toBe(false);
    expect(fullFetch.fromCache).toBe(false);
    expect(fullFetch.markdown).toContain("Turndown GFM");
  });
});

describe("Hard output-token ceilings & Unicode/CJK BM25 ranking (Findings #5 & #14)", () => {
  it("strictly respects maxOutputTokens across multi-heading docs, single oversized passages, and snippet-only webSearch (Finding #5)", async () => {
    const filler = Array.from(
      { length: 30 },
      (_, i) =>
        `## Irrelevant Section ${i + 1}\n\nCulinary history notes about medieval sourdough fermentation and ceramic oven temperatures in century ${i + 5}.`
    ).join("\n\n");

    const targetSection =
      "## Manifest V3 CORS Host Permissions\n\nTo fetch arbitrary cross-origin domains without CORS errors in Chromium, declare host_permissions with <all_urls> in manifest.json.";
    const longMarkdown = `# Complete Handbook\n\n${filler}\n\n${targetSection}\n\n${filler}`;

    const compressed = compressDocumentForQuery(
      longMarkdown,
      "Manifest V3 host_permissions <all_urls> CORS",
      140
    );
    expect(estimateTokens(compressed)).toBeLessThanOrEqual(140);
    expect(compressed).toContain("host_permissions");

    // Single monster passage without sentence breaks must also respect budget
    const giantSinglePassage = `# Giant\n\n${"word_token ".repeat(500)}target_keyword ${"word_token ".repeat(500)}`;
    const singleCompressed = compressDocumentForQuery(giantSinglePassage, "target_keyword", 50);
    expect(estimateTokens(singleCompressed)).toBeLessThanOrEqual(50);

    // Snippet-only webSearch with maxOutputTokens: 25 across 3 verbose results
    const { transport } = makeTransport(() => ({
      text: JSON.stringify({
        query: {
          search: [
            {
              pageid: 1,
              title: "First Verbose Result About Distributed Consensus Algorithms",
              snippet: "A very long encyclopedic excerpt ".repeat(15),
            },
            {
              pageid: 2,
              title: "Second Verbose Result About Paxos And Raft Replication",
              snippet: "Another extensive paragraph of details ".repeat(15),
            },
            {
              pageid: 3,
              title: "Third Verbose Result About Byzantine Fault Tolerance",
              snippet: "Yet more detailed commentary and analysis ".repeat(15),
            },
          ],
        },
      }),
    }));

    const client = new FanoutClient({ transport, dom });
    const searchRes = await client.webSearch("consensus algorithms", {
      engines: "wikipedia",
      deepReadTopN: 0,
      maxOutputTokens: 25,
    });
    expect(searchRes.estimatedCompressedTokens).toBeLessThanOrEqual(25);
    expect(estimateTokens(searchRes.synthesizedContextMarkdown)).toBeLessThanOrEqual(25);
    // formattedOutput and dispatchFanoutToolCall output consumed by LLM agents must ALSO obey the 25-token ceiling
    expect(estimateTokens(searchRes.formattedOutput)).toBeLessThanOrEqual(25);
    expect(searchRes.estimatedCompressedTokens).toBe(estimateTokens(searchRes.formattedOutput));

    const toolOutput = await dispatchFanoutToolCall(client, "web_search", {
      query: "consensus algorithms",
      engines: "wikipedia",
      max_output_tokens: 25,
      force_fresh: true,
    });
    expect(estimateTokens(toolOutput)).toBeLessThanOrEqual(25);
  });

  it("tokenizes and ranks non-Latin (Japanese) queries to extract a late answer passage instead of opening filler (Finding #14)", () => {
    const jpFiller = Array.from(
      { length: 25 },
      (_, i) =>
        `## 第${i + 1}章 伝統料理の歴史\n\n中世の陶芸窯と発酵パンの温度管理に関する歴史的な記録と考察です。`
    ).join("\n\n");

    const jpAnswer =
      "## 第26章 セキュリティと通信\n\nマニフェストV3のブラウザ拡張機能ではhost_permissionsに権限を宣言することでCORS制限を回避してページを取得できます。";
    const jpDoc = `# 技術ハンドブック\n\n${jpFiller}\n\n${jpAnswer}`;

    const compressed = compressDocumentForQuery(jpDoc, "ブラウザ拡張機能の権限とCORS制限", 110);
    expect(estimateTokens(compressed)).toBeLessThanOrEqual(110);
    expect(compressed).toContain("ブラウザ拡張機能");
    expect(compressed).toContain("CORS制限");
    expect(compressed).not.toContain("伝統料理の歴史");
  });
});

describe("Search cache option scoping, directional paraphrase guards & quota resilience (Findings #3, #9, #11)", () => {
  it("separates search cache entries by language, maxResults, and output options (Finding #3)", async () => {
    const { transport, calls } = makeTransport((req) => {
      const isFrench = req.url.includes("fr.wikipedia.org");
      const items = isFrench
        ? [
            { pageid: 10, title: "Analyseur syntaxique", snippet: "Article en français 1" },
            { pageid: 11, title: "Grammaire formelle", snippet: "Article en français 2" },
          ]
        : [
            { pageid: 1, title: "Parser", snippet: "English article 1" },
            { pageid: 2, title: "Lexer", snippet: "English article 2" },
            { pageid: 3, title: "AST", snippet: "English article 3" },
          ];
      return { text: JSON.stringify({ query: { search: items } }) };
    });

    const client = new FanoutClient({ transport, dom });

    const enRes = await client.webSearch("parser", {
      engines: "wikipedia",
      language: "en",
      maxResults: 3,
      deepReadTopN: 0,
    });
    expect(enRes.results).toHaveLength(3);
    expect(enRes.results[0].url).toContain("en.wikipedia.org");

    const frRes = await client.webSearch("parser", {
      engines: "wikipedia",
      language: "fr",
      maxResults: 1,
      deepReadTopN: 0,
    });
    expect(frRes.fromCache).toBe(false);
    expect(frRes.results).toHaveLength(1);
    expect(frRes.results[0].url).toContain("fr.wikipedia.org");
    expect(calls).toHaveLength(2);
  });

  it("matches genuine paraphrases while rejecting opposite-direction queries and distinct versions (Finding #9)", async () => {
    const { transport, calls } = makeTransport((req) => ({
      text: JSON.stringify({
        query: {
          search: [{ pageid: 1, title: `Result for ${req.url}`, snippet: "Factual snippet" }],
        },
      }),
    }));

    const client = new FanoutClient({ transport, dom, semanticCacheThreshold: 0.75 });

    await client.webSearch("Convert Celsius to Fahrenheit", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(calls).toHaveLength(1);

    // Opposite direction MUST NOT hit cache
    const reversed = await client.webSearch("convert Fahrenheit to Celsius", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(reversed.fromCache).toBe(false);
    expect(calls).toHaveLength(2);

    // Genuine paraphrase with same version 5.8 hits semantic cache
    await client.webSearch("TypeScript 5.8 new features", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(calls).toHaveLength(3);

    const paraphrase = await client.webSearch("what are the new features in TypeScript 5.8?", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(paraphrase.fromCache).toBe(true);
    expect(paraphrase.cacheMatchType).toBe("semantic");
    expect(calls).toHaveLength(3);

    // Different version 5.9 MUST NOT hit 5.8 cache
    const diffVersion = await client.webSearch("TypeScript 5.9 new features", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(diffVersion.fromCache).toBe(false);
    expect(calls).toHaveLength(4);
  });

  it("returns computed search/fetch results even when cache persistence fails, and avoids write-on-read in ChromeStorageCacheStore (Finding #11)", async () => {
    const failingCache: CacheStore = {
      async get() {
        throw new Error("Storage corrupted");
      },
      async set() {
        throw new Error("QUOTA_BYTES quota exceeded");
      },
      async listKeys() {
        throw new Error("Storage corrupted");
      },
      async delete() {},
      async clear() {},
    };

    const { transport } = makeTransport((req) => {
      if (req.url.includes("wikipedia.org")) {
        return {
          text: JSON.stringify({
            query: { search: [{ pageid: 1, title: "Resilient Hit", snippet: "Works fine" }] },
          }),
        };
      }
      return {
        contentType: "text/html",
        text: "<html><body><main><h1>Readable Page</h1><p>Content survives full cache failure cleanly without throwing.</p></main></body></html>",
      };
    });

    const client = new FanoutClient({ transport, dom, cache: failingCache });
    const searchRes = await client.webSearch("resilience", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(searchRes.results[0].title).toContain("Resilient Hit");

    const docRes = await client.webFetch("https://example.com/page");
    expect(docRes.markdown).toContain("Readable Page");

    // Verify ChromeStorageCacheStore avoids write-on-read and evicts on quota pressure
    const backing = new Map<string, unknown>();
    let setCalls = 0;
    const mockArea: ChromeStorageAreaLike = {
      async get(keys) {
        if (keys === null || keys === undefined) return Object.fromEntries(backing.entries());
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (backing.has(k)) out[k] = backing.get(k);
        }
        return out;
      },
      async set(items) {
        setCalls += 1;
        for (const [k, v] of Object.entries(items)) backing.set(k, v);
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) backing.delete(k);
      },
    };

    const store = new ChromeStorageCacheStore({
      storage: mockArea,
      maxEntries: 2,
      maxTotalBytes: 50_000,
    });
    const makeEntry = (key: string, createdAt: number): CacheEntry<string> => ({
      key,
      normalizedQuery: key,
      tokens: [key],
      value: "payload",
      createdAt,
      expiresAt: Date.now() + 60_000,
      hits: 0,
    });

    await store.set(makeEntry("k1", 100));
    const writesAfterSet = setCalls;
    const readHit = await store.get<string>("k1");
    expect(readHit?.value).toBe("payload");
    expect(setCalls).toBe(writesAfterSet); // 0 writes on cache hit

    await store.set(makeEntry("k2", 200));
    await store.set(makeEntry("k3", 300)); // evicts oldest k1
    expect(await store.get("k1")).toBeNull();
    expect((await store.get<string>("k3"))?.value).toBe("payload");
  });
});

describe("Engine validation, safeSearch, StackExchange outage propagation, MV3 security & UI isolation (Findings #1, #2, #6, #7, #8, #12, #13)", () => {
  it("declares linkedom as a runtime dependency and enforces requiresKey=false across all 60 default engines (Findings #1 & #7)", async () => {
    const pkg = JSON.parse(
      readFileSync(resolve(process.cwd(), "package.json"), "utf8")
    ) as { dependencies?: Record<string, string> };
    expect(pkg.dependencies?.linkedom).toBeTruthy();

    const yamlText = readFileSync(resolve(process.cwd(), "settings.yml"), "utf8");
    const parsed = parseSettingsYaml(yamlText);
    expect(ALL_ENGINE_IDS).toHaveLength(60);
    expect(parsed.defaultPreset).toBe("agent");
    expect(parsed.engines).not.toContain("google");
    expect(parsed.engines).not.toContain("bing");

    const createdClient = await FanoutClient.create();
    expect(createdClient.registry.listDefinitions().map(d => d.id).sort()).toEqual([...ALL_ENGINE_IDS].sort());
    for (const def of createdClient.registry.listDefinitions()) {
      expect(def.requiresKey).toBe(false);
    }
  });

  it("rejects misspelled explicit engines before issuing requests and preserves empty category intersections (Finding #6)", async () => {
    const { transport, calls } = makeTransport(() => ({ text: "{}" }));
    const client = new FanoutClient({ transport, dom });

    await expect(
      client.webSearch("test query", { engines: "wikipeda" })
    ).rejects.toThrow(/Unknown engine ID/i);
    expect(calls).toHaveLength(0);

    const emptyIntersection = await client.webSearch("test query", {
      preset: "science",
      categories: "images",
      deepReadTopN: 0,
    });
    expect(emptyIntersection.enginesUsed).toEqual([]);
    expect(emptyIntersection.results).toEqual([]);
    expect(calls).toHaveLength(0);
  });

  it("enforces safeSearch parameters on supported providers and explicitly skips unsupported providers (Finding #8)", async () => {
    const { transport, calls } = makeTransport((req) => {
      if (req.url.includes("reddit.com")) {
        return {
          text: JSON.stringify({
            data: {
              children: [
                {
                  data: {
                    permalink: "/r/ts/1",
                    title: "Safe TypeScript Post",
                    over_18: false,
                    score: 10,
                    num_comments: 2,
                  },
                },
                {
                  data: {
                    permalink: "/r/nsfw/2",
                    title: "Adult Post",
                    over_18: true,
                    score: 10,
                    num_comments: 2,
                  },
                },
              ],
            },
          }),
        };
      }
      return { text: JSON.stringify({ results: [] }) };
    });

    const client = new FanoutClient({ transport, dom });
    const res = await client.webSearch("typescript", {
      engines: ["wikipedia", "marginalia", "reddit"],
      safeSearch: true,
      deepReadTopN: 0,
    });

    // Wikipedia lacks upstream safeSearch and must be skipped explicitly without being called
    expect(calls.some((u) => u.includes("wikipedia.org"))).toBe(false);
    const wikiOutcome = res.engineOutcomes.find((o) => o.engine === "wikipedia");
    expect(wikiOutcome?.skippedReason).toBe("safe_search_unsupported");
    expect(res.warnings?.[0]).toContain("wikipedia");

    // Marginalia & Reddit receive upstream safeSearch flags, and over_18 items are filtered
    expect(calls.some((u) => u.includes("api2.marginalia-search.com") && u.includes("nsfw=1"))).toBe(
      true
    );
    expect(calls.some((u) => u.includes("reddit.com") && u.includes("include_over_18=off"))).toBe(
      true
    );
    expect(res.results).toHaveLength(1);
    expect(res.results[0].title).toBe("Safe TypeScript Post");
  });

  it("keeps partial StackExchange results when one site succeeds, but trips the circuit breaker when all three fail (Finding #12)", async () => {
    let failAll = false;
    const { transport } = makeTransport((req) => {
      if (failAll || !req.url.includes("site=serverfault")) {
        return { status: 429, statusText: "Too Many Requests", text: "{}" };
      }
      return {
        text: JSON.stringify({
          items: [{ link: "https://serverfault.com/q/1", title: "DNS Config", score: 5 }],
        }),
      };
    });

    const client = new FanoutClient({ transport, dom });

    const partial = await client.webSearch("dns config", {
      engines: "stackexchange",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(partial.results).toHaveLength(1);
    expect(
      client.getStatus().enginesHealth.find((h) => h.id === "stackexchange")?.healthy
    ).toBe(true);

    failAll = true;
    const outage = await client.webSearch("dns outage", {
      engines: "stackexchange",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(outage.engineOutcomes[0].ok).toBe(false);
    expect(
      client.getStatus().enginesHealth.find((h) => h.id === "stackexchange")?.healthy
    ).toBe(false);
  });

  it("blocks external/localhost origins in MV3 background messaging and removes externally_connectable from manifest.json (Finding #2)", async () => {
    const manifest = JSON.parse(
      readFileSync(resolve(process.cwd(), "extension/manifest.json"), "utf8")
    ) as Record<string, unknown>;
    expect(manifest.externally_connectable).toBeUndefined();

    expect(
      isAuthorizedInternalSender(
        { id: "ext123", url: "http://localhost:3000/evil" },
        "ext123"
      )
    ).toBe(false);
    expect(
      isAuthorizedInternalSender(
        { id: "otherExt", url: "chrome-extension://otherExt/app.html" },
        "ext123"
      )
    ).toBe(false);
    expect(
      isAuthorizedInternalSender(
        { id: "ext123", url: "chrome-extension://ext123/app.html" },
        "ext123"
      )
    ).toBe(true);

    const { transport, calls } = makeTransport(() => ({ text: "ok" }));
    const handler = createBackgroundMessageHandler(
      {
        runtime: {
          id: "ext123",
          getURL: (p) => `chrome-extension://ext123/${p}`,
          sendMessage: async () => ({ ok: true }),
          onMessage: { addListener: () => {} },
        },
      },
      transport
    );

    let unauthorizedReply: unknown;
    handler(
      { type: "FANOUT_TRANSPORT_FETCH", request: { url: "https://example.com" } },
      { id: "attacker", url: "http://localhost:8080/" },
      (resp) => {
        unauthorizedReply = resp;
      }
    );
    expect(unauthorizedReply).toEqual({
      ok: false,
      error: "Unauthorized sender: internal extension contexts only.",
    });
    expect(calls).toHaveLength(0);
  });

  it("isolates MV3 extension UI tabs so a late search response does not overwrite the active Reader tab (Finding #13)", async () => {
    const appHtml = readFileSync(resolve(process.cwd(), "extension/app.html"), "utf8");
    const uiDoc = dom.parseHtml(appHtml);

    let resolveSlowSearch!: (res: TransportResponse) => void;
    const controlledTransport: FetchTransport = {
      name: "controlled",
      request(req) {
        if (req.url.includes("wikipedia.org")) {
          return new Promise<TransportResponse>((res) => {
            resolveSlowSearch = res;
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          statusText: "OK",
          finalUrl: req.url,
          contentType: "text/html",
          headers: {},
          text: "<html><head><title>Reader Doc</title></head><body><main><h1>Active Reader Heading</h1><p>Detailed reader body paragraph that stays visible while background search finishes.</p></main></body></html>",
          truncated: false,
          byteLength: 200,
          elapsedMs: 2,
        });
      },
    };

    const client = new FanoutClient({ transport: controlledTransport, dom });
    const controller = initExtensionApp(uiDoc, client);

    const searchQuery = uiDoc.getElementById("search-query") as HTMLInputElement;
    const searchEngines = uiDoc.getElementById("search-engines") as HTMLInputElement;
    const searchDeep = uiDoc.getElementById("search-deep") as HTMLInputElement;
    const searchForm = uiDoc.getElementById("search-form") as HTMLFormElement;
    const tabReader = uiDoc.getElementById("tab-reader") as HTMLButtonElement;
    const tabSearch = uiDoc.getElementById("tab-search") as HTMLButtonElement;
    const readerUrl = uiDoc.getElementById("reader-url") as HTMLInputElement;
    const readerForm = uiDoc.getElementById("reader-form") as HTMLFormElement;
    const rawOutput = uiDoc.getElementById("raw-output") as HTMLPreElement;
    const hitsContainer = uiDoc.getElementById("hits-container") as HTMLDivElement;

    // 1. Kick off a slow search
    searchQuery.value = "delayed query";
    searchEngines.value = "wikipedia";
    searchDeep.checked = false;
    searchForm.dispatchEvent(new (uiDoc.defaultView?.Event ?? Event)("submit"));

    // 2. Switch to Reader tab and complete a reader extraction while search is still in flight
    tabReader.click();
    readerUrl.value = "https://example.com/article";
    readerForm.dispatchEvent(new (uiDoc.defaultView?.Event ?? Event)("submit"));
    await new Promise((r) => setTimeout(r, 25));

    expect(controller.getActiveMode()).toBe("reader");
    expect(rawOutput.textContent).toContain("Active Reader Heading");

    // 3. Resolve the slow search AFTER user is viewing Reader tab
    resolveSlowSearch({
      ok: true,
      status: 200,
      statusText: "OK",
      finalUrl: "https://en.wikipedia.org/w/api.php",
      contentType: "application/json",
      headers: {},
      text: JSON.stringify({
        query: { search: [{ pageid: 7, title: "Late Search Title", snippet: "Late search hit" }] },
      }),
      truncated: false,
      byteLength: 120,
      elapsedMs: 50,
    });
    await new Promise((r) => setTimeout(r, 25));

    // Reader tab MUST remain intact and match Copy/Download output
    expect(hitsContainer.children.length).toBe(0);
    expect(rawOutput.textContent).toContain("Active Reader Heading");
    expect(rawOutput.textContent).not.toContain("Late Search Title");
    expect(controller.getCurrentFormattedText().text).toBe(rawOutput.textContent);

    // 4. Switching back to Search tab reveals the completed search result
    tabSearch.click();
    expect(rawOutput.textContent).toContain("Late Search Title");
    expect(controller.getCurrentFormattedText().text).toBe(rawOutput.textContent);
  });

  it("exports valid output across markdown, json, html, csv (with formula-injection guard), and rss 2.0 xml", async () => {
    const { transport } = makeTransport(() => ({
      text: JSON.stringify({
        query: {
          search: [
            {
              pageid: 42,
              title: '=CMD("calc") & <script>alert(1)</script>',
              snippet: 'Testing "quotes", commas, & XML <entities>.',
            },
          ],
        },
      }),
    }));

    const client = new FanoutClient({ transport, dom });
    const res = await client.webSearch("adversarial export test", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });

    const jsonOut = JSON.parse(exportSearchResponse(res, "json"));
    expect(jsonOut.results[0].engines).toEqual(["wikipedia"]);

    const csvOut = exportSearchResponse(res, "csv");
    expect(csvOut).toContain(`"'=CMD(""calc"")`);

    const htmlOut = exportSearchResponse(res, "html");
    expect(htmlOut).not.toContain("<script>alert(1)</script>");
    expect(htmlOut).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    const rssOut = exportSearchResponse(res, "rss");
    const xmlDoc = dom.parseXml(rssOut);
    expect(xmlDoc.querySelector("rss > channel > item > link")?.textContent).toContain(
      "wikipedia.org/wiki/"
    );

    const mdOut = exportSearchResponse(res, "markdown");
    expect(mdOut).toContain("# Search Results: adversarial export test");
  });
});

describe("Second-pass review regressions (comparison operators, reverse maxBytes, preset YAML, immutability, transient errors, JSON re-export)", () => {
  it("distinguishes opposite comparison operators (temperature > 30 vs temperature < 30) in both exact and paraphrase caches", async () => {
    const { transport, calls } = makeTransport((req) => ({
      text: JSON.stringify({
        query: {
          search: [{ pageid: 1, title: `Hit for ${decodeURIComponent(req.url)}`, snippet: "Temp rule" }],
        },
      }),
    }));

    const client = new FanoutClient({ transport, dom, semanticCacheThreshold: 0.7 });

    const gtRes = await client.webSearch("temperature > 30", {
      engines: "wikipedia",
      deepReadTopN: 0,
      allowParaphraseCache: false,
    });
    expect(gtRes.fromCache).toBe(false);
    expect(gtRes.query).toBe("temperature > 30");

    // Exact cache lookup with paraphrase disabled must NOT collide `<` with `>`
    const ltExact = await client.webSearch("temperature < 30", {
      engines: "wikipedia",
      deepReadTopN: 0,
      allowParaphraseCache: false,
    });
    expect(ltExact.fromCache).toBe(false);
    expect(ltExact.query).toBe("temperature < 30");
    expect(calls).toHaveLength(2);

    // Paraphrase cache enabled must ALSO reject `<=` or `>=` against `<` / `>`
    const gteParaphrase = await client.webSearch("temperature >= 30", {
      engines: "wikipedia",
      deepReadTopN: 0,
      allowParaphraseCache: true,
    });
    expect(gteParaphrase.fromCache).toBe(false);
    expect(calls).toHaveLength(3);
  });

  it("prevents a cached 1,024-byte page from bypassing a subsequent smaller maxBytes: 16 cap", async () => {
    const html1024 = `<html><head><title>Byte Cap Page</title></head><body><article><h1>Byte Cap Heading</h1><p>${"abcdefghij ".repeat(
      85
    )}</p></article></body></html>`;
    expect(html1024.length).toBeGreaterThanOrEqual(1000);

    const { transport, calls } = makeTransport(() => ({
      contentType: "text/html; charset=utf-8",
      text: html1024,
    }));

    const client = new FanoutClient({ transport, dom });

    const fullDoc = await client.webFetch("https://example.org/byte-cap");
    expect(fullDoc.fromCache).toBe(false);
    expect(fullDoc.truncated).toBe(false);
    expect(fullDoc.byteLength).toBe(html1024.length);

    // Smaller maxBytes: 16 must NOT reuse the 1,024-byte cached document
    const cappedDoc = await client.webFetch("https://example.org/byte-cap", {
      maxBytes: 16,
    });
    expect(cappedDoc.fromCache).toBe(false);
    expect(cappedDoc.truncated).toBe(true);
    expect(cappedDoc.byteLength).toBe(16);
    expect(calls).toHaveLength(2);

    // A generous maxBytes cap >= html1024.length DOES reuse the complete cached entry
    const generousDoc = await client.webFetch("https://example.org/byte-cap", {
      maxBytes: 4096,
    });
    expect(generousDoc.fromCache).toBe(true);
    expect(generousDoc.truncated).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("derives configured engines from search.default_preset when no explicit engines list is supplied", async () => {
    const { transport, calls } = makeTransport(() => ({
      text: JSON.stringify({ query: { search: [] }, results: [], message: { items: [] } }),
    }));

    const yamlClient = new FanoutClient({
      transport,
      dom,
      settingsYaml: "search:\n  default_preset: science\n",
    });
    expect(yamlClient.getStatus().defaultPreset).toBe("science");
    expect(yamlClient.getStatus().configuredEngines).toEqual(ENGINE_PRESETS.science);

    const res = await yamlClient.webSearch("quantum entanglement", { deepReadTopN: 0 });
    expect(res.enginesUsed).toEqual(ENGINE_PRESETS.science);
    expect(calls.some((u) => u.includes("reddit.com") || u.includes("marginalia"))).toBe(false);

    const configClient = new FanoutClient({
      transport,
      dom,
      settings: { defaultPreset: "packages" },
    });
    expect(configClient.settings.engines).toEqual(ENGINE_PRESETS.packages);
  });

  it("isolates cached responses from caller mutations (after live and cached reads) and isolates settings arrays across clients", async () => {
    const { transport } = makeTransport(() => ({
      text: JSON.stringify({
        query: { search: [{ pageid: 1, title: "Original Immutable Title", snippet: "Clean" }] },
      }),
    }));

    const clientA = new FanoutClient({ transport, dom });
    const clientB = new FanoutClient({ transport, dom });

    // Mutating clientA's settings arrays must not affect clientB or new clients
    clientA.settings.engines.push("google");
    clientA.settings.formats.pop();
    expect(clientB.settings.engines).not.toContain("google");
    expect(clientB.settings.formats).toHaveLength(5);

    const liveRes = await clientB.webSearch("immutability check", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    liveRes.results[0].title = "MUTATED_AFTER_LIVE";
    liveRes.results[0].engines.push("bing");

    const hit1 = await clientB.webSearch("immutability check", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(hit1.fromCache).toBe(true);
    expect(hit1.results[0].title).toBe("Original Immutable Title — Wikipedia");
    expect(hit1.results[0].engines).toEqual(["wikipedia"]);

    hit1.results[0].title = "MUTATED_AFTER_CACHE_HIT";
    const hit2 = await clientB.webSearch("immutability check", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(hit2.results[0].title).toBe("Original Immutable Title — Wikipedia");
  });

  it("does not cache incomplete search responses when a requested engine suffers a transient failure", async () => {
    let hnDown = true;
    const { transport } = makeTransport((req) => {
      if (req.url.includes("hn.algolia.com")) {
        if (hnDown) {
          return { status: 500, statusText: "Internal Server Error", text: "{}" };
        }
        return {
          text: JSON.stringify({
            hits: [{ objectID: "1", title: "Recovered HN Hit", url: "https://hn.example/1" }],
          }),
        };
      }
      return {
        text: JSON.stringify({
          query: { search: [{ pageid: 1, title: "Wiki Hit", snippet: "Evergreen content" }] },
        }),
      };
    });

    const client = new FanoutClient({ transport, dom });

    const degraded = await client.webSearch("evergreen distributed systems", {
      engines: ["wikipedia", "hackernews"],
      deepReadTopN: 0,
    });
    expect(degraded.results).toHaveLength(1);

    // Provider recovers; next query without forceFresh must retry instead of serving degraded 7-day cache
    hnDown = false;
    const recovered = await client.webSearch("evergreen distributed systems", {
      engines: ["wikipedia", "hackernews"],
      deepReadTopN: 0,
    });
    expect(recovered.fromCache).toBe(false);
    expect(recovered.results).toHaveLength(2);

    // Subsequent call after healthy response IS served from cache
    const cachedHealthy = await client.webSearch("evergreen distributed systems", {
      engines: ["wikipedia", "hackernews"],
      deepReadTopN: 0,
    });
    expect(cachedHealthy.fromCache).toBe(true);
    expect(cachedHealthy.results).toHaveLength(2);
  });

  it("omits formattedOutput when re-exporting completed search responses and fetched documents as JSON", async () => {
    const { transport } = makeTransport((req) => {
      if (req.url.includes("wikipedia.org")) {
        return {
          text: JSON.stringify({
            query: { search: [{ pageid: 1, title: "JSON Export Clean", snippet: "Body" }] },
          }),
        };
      }
      return {
        contentType: "text/html",
        text: "<html><head><title>Doc Title</title></head><body><article><h1>Doc Title</h1><p>Paragraph text that exceeds threshold for clean extraction.</p></article></body></html>",
      };
    });

    const client = new FanoutClient({ transport, dom });

    const htmlSearch = await client.webSearch("json export check", {
      engines: "wikipedia",
      deepReadTopN: 0,
      format: "html",
    });
    expect(htmlSearch.formattedOutput).toContain("<!doctype html>");

    const reExportedSearchJson = exportSearchResponse(htmlSearch, "json");
    expect(reExportedSearchJson).not.toContain("<!doctype html>");
    const parsedSearch = JSON.parse(reExportedSearchJson) as Record<string, unknown>;
    expect(parsedSearch.formattedOutput).toBeUndefined();
    expect(parsedSearch.format).toBeUndefined();

    const htmlDoc = await client.webFetch("https://example.org/doc", { format: "html" });
    expect(htmlDoc.formattedOutput).toContain("<!doctype html>");

    const reExportedDocJson = exportFetchedDocument(htmlDoc, "json");
    expect(reExportedDocJson).not.toContain("<!doctype html>");
    const parsedDoc = JSON.parse(reExportedDocJson) as Record<string, unknown>;
    expect(parsedDoc.formattedOutput).toBeUndefined();
  });
});

describe("Third-pass review regressions (structured tool JSON budgets, YAML validation, quoted phrases, partial outages, PyPI 429, +json MIME, XML sitemaps, deep truncation)", () => {
  it("returns parseable JSON and XML from dispatchFanoutToolCall under both default and tight 25-token budgets (Blocker #1)", async () => {
    const hugeArticleHtml = `<html><head><title>Large Article</title></head><body><article><h1>Large Article</h1>${Array.from(
      { length: 60 },
      (_, i) =>
        `<p>Paragraph ${i + 1} discusses distributed consensus protocols, quorum intersections, leader leases, and state machine replication in detail.</p>`
    ).join("")}</article></body></html>`;

    const { transport } = makeTransport((req) => {
      if (req.url.includes("wikipedia.org")) {
        return {
          text: JSON.stringify({
            query: {
              search: [
                { pageid: 1, title: "Paxos Protocol", snippet: "Consensus protocol ".repeat(20) },
                { pageid: 2, title: "Raft Consensus", snippet: "Leader election ".repeat(20) },
                { pageid: 3, title: "Viewstamped Replication", snippet: "State replication ".repeat(20) },
              ],
            },
          }),
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: hugeArticleHtml,
      };
    });

    const client = new FanoutClient({ transport, dom });

    // 1. web_search JSON with default 1600-token budget across huge deep-read pages MUST parse cleanly
    const defaultBudgetSearchJson = await dispatchFanoutToolCall(client, "web_search", {
      query: "distributed consensus",
      engines: "wikipedia",
      format: "json",
    });
    expect(estimateTokens(defaultBudgetSearchJson)).toBeLessThanOrEqual(
      client.settings.ranker.maxOutputTokens
    );
    const parsedDefaultSearch = JSON.parse(defaultBudgetSearchJson) as {
      results: unknown[];
    };
    expect(Array.isArray(parsedDefaultSearch.results)).toBe(true);

    // 2. web_search JSON with tiny 25-token budget MUST still be valid JSON within 25 tokens
    const tinySearchJson = await dispatchFanoutToolCall(client, "web_search", {
      query: "distributed consensus",
      engines: "wikipedia",
      max_output_tokens: 25,
      format: "json",
      force_fresh: true,
    });
    expect(estimateTokens(tinySearchJson)).toBeLessThanOrEqual(25);
    expect(() => JSON.parse(tinySearchJson)).not.toThrow();

    // 3. web_fetch JSON with tiny 25-token budget MUST still be valid JSON within 25 tokens
    const tinyFetchJson = await dispatchFanoutToolCall(client, "web_fetch", {
      url: "https://example.org/huge-article",
      max_output_tokens: 25,
      format: "json",
    });
    expect(estimateTokens(tinyFetchJson)).toBeLessThanOrEqual(25);
    expect(() => JSON.parse(tinyFetchJson)).not.toThrow();

    // 4. RSS XML with 48-token budget MUST remain spec-valid RSS 2.0 (title, link, description) within budget
    const validNoticeRss = await dispatchFanoutToolCall(client, "web_search", {
      query: "distributed consensus",
      engines: "wikipedia",
      max_output_tokens: 48,
      format: "rss",
      force_fresh: true,
    });
    expect(estimateTokens(validNoticeRss)).toBeLessThanOrEqual(48);
    const parsedNoticeRss = dom.parseXml(validNoticeRss);
    expect(parsedNoticeRss.querySelector("rss > channel > title")?.textContent?.trim()).toBeTruthy();
    expect(parsedNoticeRss.querySelector("rss > channel > link")?.textContent?.trim()).toMatch(
      /^https?:\/\//
    );
    expect(
      parsedNoticeRss.querySelector("rss > channel > description")?.textContent?.trim()
    ).toBeTruthy();
  });

  it("rejects misspelled or empty YAML engines lists instead of broadening to all 14 default engines (Blocker #2)", () => {
    expect(() => parseSettingsYaml("search:\n  engines: [wikipeda]\n")).toThrow(
      /Unknown engine ID/i
    );
    expect(() => parseSettingsYaml("search:\n  engines: []\n")).toThrow(
      /must specify at least one engine ID/i
    );
    expect(() => parseSettingsYaml("search:\n  engines:\n")).toThrow(
      /must specify at least one engine ID/i
    );
    expect(
      () => new FanoutClient({ dom, settingsYaml: "search:\n  engines: [wikipeda]\n" })
    ).toThrow(/Unknown engine ID/i);
    expect(() => new FanoutClient({ dom, settings: { engines: [] } })).toThrow(
      /must specify at least one engine ID/i
    );
  });

  it("isolates quoted phrase searches from unquoted searches in both directions (Finding #3)", async () => {
    const { transport, calls } = makeTransport((req) => ({
      text: JSON.stringify({
        query: { search: [{ pageid: 1, title: `Hit ${calls.length}`, snippet: req.url }] },
      }),
    }));

    const client = new FanoutClient({ transport, dom, semanticCacheThreshold: 0.7 });

    await client.webSearch('"distributed consensus"', {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(calls).toHaveLength(1);

    const unquotedAfterQuoted = await client.webSearch("distributed consensus", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(unquotedAfterQuoted.fromCache).toBe(false);
    expect(calls).toHaveLength(2);

    await client.webSearch("state machine replication", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(calls).toHaveLength(3);

    const quotedAfterUnquoted = await client.webSearch('"state machine replication"', {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(quotedAfterUnquoted.fromCache).toBe(false);
    expect(calls).toHaveLength(4);
  });

  it("marks partial StackExchange outages with partialFailure and does not cache them for 7 days (Finding #4)", async () => {
    let twoSitesDown = true;
    const { transport } = makeTransport((req) => {
      if (twoSitesDown && !req.url.includes("site=serverfault")) {
        return { status: 503, statusText: "Service Unavailable", text: "{}" };
      }
      const siteMatch = req.url.match(/site=([a-z]+)/)?.[1] ?? "se";
      return {
        text: JSON.stringify({
          items: [
            {
              link: `https://${siteMatch}.com/questions/10`,
              title: `Answer from ${siteMatch}`,
              score: 12,
            },
          ],
        }),
      };
    });

    const client = new FanoutClient({ transport, dom });

    const partial = await client.webSearch("linux routing table", {
      engines: "stackexchange",
      deepReadTopN: 0,
    });
    expect(partial.results).toHaveLength(1);
    expect(partial.engineOutcomes[0].ok).toBe(true);
    expect(partial.engineOutcomes[0].partialFailure).toBe(true);

    // After the other two sites recover, repeating the query MUST retry rather than returning the 1-site cache
    twoSitesDown = false;
    const recovered = await client.webSearch("linux routing table", {
      engines: "stackexchange",
      deepReadTopN: 0,
    });
    expect(recovered.fromCache).toBe(false);
    expect(recovered.results).toHaveLength(3);
    expect(recovered.engineOutcomes[0].partialFailure).toBeUndefined();
  });

  it("propagates PyPI HTTP 429 rate-limit responses as errors and trips the circuit breaker (Finding #5)", async () => {
    const { transport } = makeTransport(() => ({
      status: 429,
      statusText: "Too Many Requests",
      contentType: "text/html",
      text: "<html><body>Too Many Requests</body></html>",
    }));

    const client = new FanoutClient({ transport, dom });
    const res = await client.webSearch("python wheels", {
      engines: "pypi",
      deepReadTopN: 0,
    });

    expect(res.engineOutcomes[0].ok).toBe(false);
    expect(res.engineOutcomes[0].hitCount).toBe(0);
    const pypiHealth = client.getStatus().enginesHealth.find((h) => h.id === "pypi");
    expect(pypiHealth?.healthy).toBe(false);
  });

  it("parses +json media types with charset parameters (application/problem+json; charset=utf-8) without crashing (Finding #6)", async () => {
    const problemPayload = JSON.stringify({
      type: "https://example.org/probs/out-of-credit",
      title: "You do not have enough credit.",
      status: 403,
    });

    const { transport } = makeTransport(() => ({
      contentType: "application/problem+json; charset=utf-8",
      text: problemPayload,
    }));

    const client = new FanoutClient({ transport, dom });
    const doc = await client.webFetch("https://api.example.org/v1/account");

    expect(doc.extractionMethod).toBe("json");
    expect(doc.markdown).toContain("```json");
    expect(doc.markdown).toContain("out-of-credit");
  });

  it("preserves generic XML documents (such as sitemaps) while formatting RSS/Atom roots as feeds (Finding #7)", async () => {
    const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>
      <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
        <url><loc>https://example.org/guides/getting-started</loc><lastmod>2026-01-01</lastmod></url>
        <url><loc>https://example.org/guides/advanced-rrf</loc><lastmod>2026-01-02</lastmod></url>
      </urlset>`;

    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Release Feed</title>
        <item><title>v1.0 Released</title><link>https://example.org/v1</link><description>Initial release</description></item>
      </channel></rss>`;

    const { transport } = makeTransport((req) => ({
      contentType: "application/xml; charset=utf-8",
      text: req.url.endsWith("sitemap.xml") ? sitemapXml : rssXml,
    }));

    const client = new FanoutClient({ transport, dom });

    const sitemapDoc = await client.webFetch("https://example.org/sitemap.xml");
    expect(sitemapDoc.extractionMethod).toBe("xml");
    expect(sitemapDoc.markdown).toContain("```xml");
    expect(sitemapDoc.markdown).toContain("https://example.org/guides/getting-started");
    expect(sitemapDoc.markdown).toContain("https://example.org/guides/advanced-rrf");

    const feedDoc = await client.webFetch("https://example.org/feed.xml");
    expect(feedDoc.extractionMethod).toBe("rss-xml");
    expect(feedDoc.markdown).toContain("[v1.0 Released](https://example.org/v1)");
  });

  it("carries page truncation onto deep-read search hits and avoids caching incomplete deep reads (Finding #8)", async () => {
    let truncateArticle = true;
    const { transport } = makeTransport((req) => {
      if (req.url.includes("/w/api.php")) {
        return {
          text: JSON.stringify({
            query: { search: [{ pageid: 1, title: "Deep Read Target", snippet: "Short" }] },
          }),
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        truncated: truncateArticle,
        text: truncateArticle
          ? "<html><body><article><h1>Deep Read Target</h1><p>Partial truncated body paragraph over threshold for extraction test.</p>"
          : "<html><body><article><h1>Deep Read Target</h1><p>Complete untruncated body paragraph with final conclusion sentence included.</p></article></body></html>",
      };
    });

    const client = new FanoutClient({ transport, dom });

    const first = await client.webSearch("deep read truncation check", {
      engines: "wikipedia",
      deepReadTopN: 1,
    });
    expect(first.results[0].truncated).toBe(true);

    // Once upstream returns a complete response, repeating the search must NOT serve the truncated cache
    truncateArticle = false;
    const second = await client.webSearch("deep read truncation check", {
      engines: "wikipedia",
      deepReadTopN: 1,
    });
    expect(second.fromCache).toBe(false);
    expect(second.results[0].truncated).toBe(false);
    expect(second.results[0].compressedExcerpt).toContain("final conclusion sentence");

    // Healthy complete search IS cached for subsequent calls
    const third = await client.webSearch("deep read truncation check", {
      engines: "wikipedia",
      deepReadTopN: 1,
    });
    expect(third.fromCache).toBe(true);
    expect(third.results[0].truncated).toBe(false);
  });
});

describe("Fourth-pass review regressions (top-level YAML block lists, HTTP(S) URL validation, deep-cache reader settings, RSS 2.0 spec, generic RDF, SPA #/ routes, PyPI timeout partials, Atom rel=alternate)", () => {
  it("parses top-level YAML block-list engines consistently with inline lists and rejects unknown top-level keys (Blocker #1)", () => {
    const blockParsed = parseSettingsYaml("engines:\n  - wikipedia\n");
    expect(blockParsed.engines).toEqual(["wikipedia"]);

    const inlineParsed = parseSettingsYaml("engines: [wikipedia]\n");
    expect(inlineParsed.engines).toEqual(["wikipedia"]);

    expect(() => parseSettingsYaml("engines:\n")).toThrow(/must specify at least one engine ID/i);
    expect(() => parseSettingsYaml("engines:\n  - wikipeda\n")).toThrow(/Unknown engine ID/i);
    expect(() => parseSettingsYaml("bogus_section:\n  foo: bar\n")).toThrow(
      /Unknown top-level YAML section/i
    );
  });

  it("rejects non-HTTP(S) provider URLs centrally before fusion, HTML export, UI rendering, or webFetch (Blocker #2)", async () => {
    const { transport } = makeTransport(() => ({
      text: JSON.stringify({
        hits: [
          {
            objectID: "1",
            title: "XSS Link",
            url: "javascript:alert(document.cookie)",
            points: 99,
          },
          {
            objectID: "2",
            title: "Data URI Link",
            url: "data:text/html,<script>alert(1)</script>",
            points: 50,
          },
          {
            objectID: "3",
            title: "Local File Link",
            url: "file:///C:/Windows/win.ini",
            points: 40,
          },
          {
            objectID: "4",
            title: "Valid HTTPS Article",
            url: "https://news.example.org/post-4",
            points: 30,
          },
        ],
      }),
    }));

    const client = new FanoutClient({ transport, dom });
    const res = await client.webSearch("security check", {
      engines: "hackernews",
      deepReadTopN: 0,
      format: "html",
    });

    expect(res.results).toHaveLength(1);
    expect(res.results[0].url).toBe("https://news.example.org/post-4");
    expect(res.formattedOutput).not.toContain("javascript:");
    expect(res.formattedOutput).not.toContain("data:text/html");
    expect(res.formattedOutput).not.toContain("file:///");

    // Direct RRF fusion call must also filter unsafe schemes
    const directFused = fuseResultsWithRrf([
      {
        engine: "hackernews",
        rank: 1,
        url: "javascript:alert(1)",
        title: "Bad",
        snippet: "",
        category: "it",
      },
      {
        engine: "hackernews",
        rank: 2,
        url: "https://example.org/good",
        title: "Good",
        snippet: "",
        category: "it",
      },
    ]);
    expect(directFused).toHaveLength(1);
    expect(directFused[0].url).toBe("https://example.org/good");

    // webFetch must reject non-http(s) URLs upfront
    await expect(client.webFetch("javascript:alert(1)")).rejects.toThrow(
      /Unsupported or invalid HTTP\/HTTPS URL/i
    );
    await expect(client.webFetch("file:///etc/passwd")).rejects.toThrow(
      /Unsupported or invalid HTTP\/HTTPS URL/i
    );
  });

  it("scopes deep-search cache entries by effective reader settings so includeLinks: true never leaks into includeLinks: false (Blocker #3)", async () => {
    const sharedCache = new MemoryCacheStore();
    const { transport } = makeTransport((req) => {
      if (req.url.includes("/w/api.php")) {
        return {
          text: JSON.stringify({
            query: { search: [{ pageid: 1, title: "Deep Topic", snippet: "Short" }] },
          }),
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: '<html><body><article><h1>Deep Topic</h1><p>Read the <a href="https://docs.example.org/spec">Official Spec</a> for full protocol details and reference vectors.</p></article></body></html>',
      };
    });

    const clientLinksOn = new FanoutClient({
      transport,
      dom,
      cache: sharedCache,
      settings: { reader: { ...DEFAULT_SETTINGS.reader, includeLinks: true } },
    });
    const clientLinksOff = new FanoutClient({
      transport,
      dom,
      cache: sharedCache,
      settings: { reader: { ...DEFAULT_SETTINGS.reader, includeLinks: false } },
    });

    const withLinks = await clientLinksOn.webSearch("deep reader settings test", {
      engines: "wikipedia",
      deepReadTopN: 1,
    });
    expect(withLinks.results[0].compressedExcerpt).toContain(
      "[Official Spec](https://docs.example.org/spec)"
    );

    const withoutLinks = await clientLinksOff.webSearch("deep reader settings test", {
      engines: "wikipedia",
      deepReadTopN: 1,
    });
    expect(withoutLinks.fromCache).toBe(false);
    expect(withoutLinks.results[0].compressedExcerpt).toContain("Official Spec");
    expect(withoutLinks.results[0].compressedExcerpt).not.toContain(
      "https://docs.example.org/spec"
    );
  });

  it("rejects RSS budgets too small for required RSS 2.0 channel elements (3, 25, 30 tokens) and emits valid title/link/description when budget fits (Finding #4)", async () => {
    const { transport } = makeTransport(() => ({
      text: JSON.stringify({
        query: {
          search: [{ pageid: 1, title: "RSS Spec Item", snippet: "Detailed RSS item description." }],
        },
      }),
    }));

    const client = new FanoutClient({ transport, dom });

    for (const tooSmall of [3, 25, 30]) {
      await expect(
        dispatchFanoutToolCall(client, "web_search", {
          query: "rss budget test",
          engines: "wikipedia",
          max_output_tokens: tooSmall,
          format: "rss",
          force_fresh: true,
        })
      ).rejects.toThrow(/insufficient to serialize a valid RSS 2\.0/i);
    }

    const fullRss = await dispatchFanoutToolCall(client, "web_search", {
      query: "rss budget test",
      engines: "wikipedia",
      max_output_tokens: 180,
      format: "rss",
      force_fresh: true,
    });
    expect(estimateTokens(fullRss)).toBeLessThanOrEqual(180);
    const xml = dom.parseXml(fullRss);
    expect(xml.querySelector("parsererror")).toBeNull();
    expect(xml.querySelector("rss > channel > title")?.textContent?.trim()).toBeTruthy();
    expect(xml.querySelector("rss > channel > link")?.textContent?.trim()).toMatch(/^https?:\/\//);
    expect(xml.querySelector("rss > channel > description")?.textContent?.trim()).toBeTruthy();
    expect(xml.querySelectorAll("rss > channel > item").length).toBeGreaterThanOrEqual(1);
  });

  it("preserves generic RDF book/metadata XML documents while still extracting RSS 1.0 RDF feeds with <channel> (Finding #5)", async () => {
    const genericBookRdf = `<?xml version="1.0" encoding="UTF-8"?>
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:dc="http://purl.org/dc/elements/1.1/">
        <rdf:Description rdf:about="https://books.example.org/distributed-systems">
          <dc:title>Designing Reliable Distributed Systems</dc:title>
          <dc:description>A treatise on consensus, replication, and deterministic simulation testing.</dc:description>
        </rdf:Description>
      </rdf:RDF>`;

    const rss10Rdf = `<?xml version="1.0" encoding="UTF-8"?>
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns="http://purl.org/rss/1.0/">
        <channel rdf:about="https://news.example.org/rss">
          <title>Example Engineering RSS 1.0</title>
          <link>https://news.example.org/</link>
          <description>Updates</description>
        </channel>
        <item rdf:about="https://news.example.org/post-1">
          <title>Zero-Key RRF Pipeline</title>
          <link>https://news.example.org/post-1</link>
          <description>Fast local search fusion.</description>
        </item>
      </rdf:RDF>`;

    const { transport } = makeTransport((req) => ({
      contentType: "application/rdf+xml; charset=utf-8",
      text: req.url.endsWith("book.rdf") ? genericBookRdf : rss10Rdf,
    }));

    const client = new FanoutClient({ transport, dom });

    const bookDoc = await client.webFetch("https://books.example.org/book.rdf");
    expect(bookDoc.extractionMethod).toBe("xml");
    expect(bookDoc.markdown).toContain("Designing Reliable Distributed Systems");
    expect(bookDoc.markdown).toContain("deterministic simulation testing");

    const rss10Doc = await client.webFetch("https://news.example.org/feed.rdf");
    expect(rss10Doc.extractionMethod).toBe("rss-xml");
    expect(rss10Doc.markdown).toContain("[Zero-Key RRF Pipeline](https://news.example.org/post-1)");
  });

  it("preserves SPA route fragments (#/... and #!/...) as distinct results while deduplicating ordinary #section anchors (Finding #6)", () => {
    expect(canonicalizeUrl("https://docs.example.org/#/install/")).toBe(
      "https://docs.example.org/#/install"
    );
    expect(canonicalizeUrl("https://docs.example.org/#/billing")).toBe(
      "https://docs.example.org/#/billing"
    );
    expect(canonicalizeUrl("https://docs.example.org/#!/api/v2/")).toBe(
      "https://docs.example.org/#!/api/v2"
    );
    expect(canonicalizeUrl("https://docs.example.org/guide#section-2")).toBe(
      "https://docs.example.org/guide"
    );

    const fused = fuseResultsWithRrf([
      {
        engine: "wikipedia",
        rank: 1,
        url: "https://docs.example.org/#/install",
        title: "Installation Docs",
        snippet: "How to install",
        category: "it",
      },
      {
        engine: "marginalia",
        rank: 1,
        url: "https://docs.example.org/#/billing",
        title: "Billing Docs",
        snippet: "Pricing & invoices",
        category: "it",
      },
    ]);

    expect(fused).toHaveLength(2);
    expect(fused[0].engines).toHaveLength(1);
    expect(fused[1].engines).toHaveLength(1);
  });

  it("preserves an exact PyPI package match with partialFailure when the subsequent HTML search times out, and fails if neither yielded a hit (Finding #7)", async () => {
    const { transport } = makeTransport((req) => {
      if (req.url.includes("/pypi/requests/json")) {
        return {
          text: JSON.stringify({
            info: {
              name: "requests",
              version: "2.32.3",
              summary: "Python HTTP for Humans.",
              package_url: "https://pypi.org/project/requests/",
            },
          }),
        };
      }
      if (req.url.includes("/pypi/nonexistent_pkg_xyz/json")) {
        return { status: 404, statusText: "Not Found", text: "{}" };
      }
      throw new Error("Timeout after 8000ms");
    });

    const client = new FanoutClient({ transport, dom });

    const partialOk = await client.webSearch("requests", {
      engines: "pypi",
      deepReadTopN: 0,
    });
    expect(partialOk.results).toHaveLength(1);
    expect(partialOk.results[0].url).toBe("https://pypi.org/project/requests/");
    expect(partialOk.engineOutcomes[0].ok).toBe(true);
    expect(partialOk.engineOutcomes[0].partialFailure).toBe(true);

    const totalFail = await client.webSearch("nonexistent_pkg_xyz", {
      engines: "pypi",
      deepReadTopN: 0,
    });
    expect(totalFail.results).toHaveLength(0);
    expect(totalFail.engineOutcomes[0].ok).toBe(false);
    expect(totalFail.engineOutcomes[0].error).toContain("Timeout");
  });

  it("prefers Atom rel='alternate' and default omitted-rel article links over rel='self' feed metadata URLs (Finding #8)", async () => {
    const atomXml = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Engineering Blog</title>
        <entry>
          <title>Explicit Alternate Link Story</title>
          <link rel="self" type="application/atom+xml" href="https://blog.example.org/feeds/story-1.atom" />
          <link rel="alternate" type="text/html" href="https://blog.example.org/2026/05/story-1" />
          <summary>First story summary.</summary>
        </entry>
        <entry>
          <title>Default Omitted Rel Story</title>
          <link rel="self" type="application/atom+xml" href="https://blog.example.org/feeds/story-2.atom" />
          <link href="https://blog.example.org/2026/05/story-2" />
          <summary>Second story summary.</summary>
        </entry>
      </feed>`;

    const { transport } = makeTransport(() => ({
      contentType: "application/atom+xml; charset=utf-8",
      text: atomXml,
    }));

    const client = new FanoutClient({ transport, dom });
    const doc = await client.webFetch("https://blog.example.org/atom.xml");

    expect(doc.extractionMethod).toBe("rss-xml");
    expect(doc.markdown).toContain(
      "[Explicit Alternate Link Story](https://blog.example.org/2026/05/story-1)"
    );
    expect(doc.markdown).toContain(
      "[Default Omitted Rel Story](https://blog.example.org/2026/05/story-2)"
    );
    expect(doc.markdown).not.toContain(".atom");
  });
});

describe("Fifth-pass review regressions (YAML key spelling & section reset, natural-language negation, MediaWiki 200 errors, Stack Exchange backoff, Wikimedia language hostnames, RRF cache scoring, cache-hit format errors, quoted charset)", () => {
  it("rejects unknown YAML keys inside sections and resets the active section at every top-level key (Finding #1)", async () => {
    const { transport, calls } = makeTransport(() => ({
      text: JSON.stringify({
        query: { search: [{ pageid: 1, title: "Wikipedia Only", snippet: "Body" }] },
      }),
    }));

    // Misspelled keys inside search/reader/ranker/cache or top-level must throw before any requests run
    for (const badYaml of [
      "search:\n  engiens: [wikipedia]\n",
      "search:\n  engiens:\n    - wikipedia\n",
      "engiens: [wikipedia]\n",
      "reader:\n  inculde_links: false\n",
      "ranker:\n  max_tokens_typo: 500\n",
      "cache:\n  enabeld: true\n",
    ]) {
      expect(() => new FanoutClient({ transport, dom, settingsYaml: badYaml })).toThrow();
    }
    expect(calls).toHaveLength(0);

    // Top-level `engines: [wikipedia]` placed after a `reader:` section must reset section to top-level
    const afterReaderInline = new FanoutClient({
      transport,
      dom,
      settingsYaml: "reader:\n  include_links: false\nengines: [wikipedia]\n",
    });
    expect(afterReaderInline.settings.reader.includeLinks).toBe(false);
    expect(afterReaderInline.settings.engines).toEqual(["wikipedia"]);

    await afterReaderInline.webSearch("section reset check", { deepReadTopN: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("en.wikipedia.org");

    // Top-level block list placed after `reader:` must likewise reset section cleanly
    const afterReaderBlock = parseSettingsYaml(
      "reader:\n  include_links: false\nengines:\n  - wikipedia\n"
    );
    expect(afterReaderBlock.reader.includeLinks).toBe(false);
    expect(afterReaderBlock.engines).toEqual(["wikipedia"]);
  });

  it("prevents paraphrase cache hits when natural-language negation reverses or shifts meaning (Finding #2)", async () => {
    const { transport, calls } = makeTransport((req) => ({
      text: JSON.stringify({
        query: {
          search: [{ pageid: calls.length, title: `Result #${calls.length}`, snippet: req.url }],
        },
      }),
    }));

    const client = new FanoutClient({ transport, dom });

    const affirmative = await client.webSearch(
      "storage systems supporting encrypted incremental remote backup on Linux servers",
      { engines: "wikipedia", deepReadTopN: 0 }
    );
    expect(affirmative.fromCache).toBe(false);
    expect(calls).toHaveLength(1);

    const negatedWithNot = await client.webSearch(
      "storage systems not supporting encrypted incremental remote backup on Linux servers",
      { engines: "wikipedia", deepReadTopN: 0 }
    );
    expect(negatedWithNot.fromCache).toBe(false);
    expect(calls).toHaveLength(2);

    const negatedWithWithout = await client.webSearch(
      "storage systems supporting backup without encrypted incremental remote on Linux servers",
      { engines: "wikipedia", deepReadTopN: 0 }
    );
    expect(negatedWithWithout.fromCache).toBe(false);
    expect(calls).toHaveLength(3);

    const negatedDifferentClause = await client.webSearch(
      "storage systems supporting encrypted incremental remote backup not on Linux servers",
      { engines: "wikipedia", deepReadTopN: 0 }
    );
    expect(negatedDifferentClause.fromCache).toBe(false);
    expect(calls).toHaveLength(4);

    const negatedContraction = await client.webSearch(
      "storage systems that don't support encrypted incremental remote backup on Linux servers",
      { engines: "wikipedia", deepReadTopN: 0 }
    );
    // Matches `negatedWithNot` (`not_support`), NOT `affirmative`!
    expect(negatedContraction.fromCache).toBe(true);
    expect(negatedContraction.results[0].title).toBe("Result #2 — Wikipedia");
  });

  it("detects HTTP 200 MediaWiki API error envelopes and prevents caching incomplete multi-engine results for 7 days (Finding #3)", async () => {
    let wikiErrored = true;
    const { transport } = makeTransport((req) => {
      if (req.url.includes("wikipedia.org")) {
        if (wikiErrored) {
          return {
            status: 200,
            text: JSON.stringify({
              error: {
                code: "maxlag",
                info: "Waiting for db1099: 7 seconds lagged.",
              },
              servedby: "mw1412",
            }),
          };
        }
        return {
          status: 200,
          text: JSON.stringify({
            query: {
              search: [
                {
                  pageid: 42,
                  title: "Distributed Consensus",
                  snippet: "Wikipedia consensus overview",
                },
              ],
            },
          }),
        };
      }
      return {
        status: 200,
        text: JSON.stringify({
          items: [
            {
              link: "https://stackoverflow.com/questions/99/raft-quorum",
              title: "How Raft quorum works",
              score: 25,
              answer_count: 2,
              is_answered: true,
              tags: ["distributed-systems"],
            },
          ],
        }),
      };
    });

    const client = new FanoutClient({ transport, dom });

    const degraded = await client.webSearch("raft quorum intersection", {
      engines: ["wikipedia", "stackoverflow"],
      deepReadTopN: 0,
    });
    const wikiOutcome = degraded.engineOutcomes.find((o) => o.engine === "wikipedia");
    const soOutcome = degraded.engineOutcomes.find((o) => o.engine === "stackoverflow");
    expect(wikiOutcome?.ok).toBe(false);
    expect(wikiOutcome?.error).toContain("maxlag");
    expect(soOutcome?.ok).toBe(true);
    expect(degraded.results).toHaveLength(1);

    // Simulate Wikipedia recovering and reset circuit breaker cooldown so the immediate retry tests cache non-persistence
    wikiErrored = false;
    client.registry.resetCircuitBreakers();

    const recovered = await client.webSearch("raft quorum intersection", {
      engines: ["wikipedia", "stackoverflow"],
      deepReadTopN: 0,
    });
    expect(recovered.fromCache).toBe(false);
    expect(recovered.results).toHaveLength(2);
    expect(recovered.engineOutcomes.every((o) => o.ok)).toBe(true);
  });

  it("enforces Stack Exchange backoff cooldowns across both stackoverflow and stackexchange adapters (Finding #4)", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-10T00:00:00Z"));
      let includeBackoff = true;
      const { transport, calls } = makeTransport((req) => ({
        status: 200,
        text: JSON.stringify({
          items: [
            {
              link: `https://example.stackexchange.com/q/${calls.length}`,
              title: `SE Answer ${calls.length}`,
              score: 10,
              answer_count: 1,
              tags: ["ts"],
            },
          ],
          ...(includeBackoff ? { backoff: 60 } : {}),
        }),
      }));

      const client = new FanoutClient({ transport, dom });

      // First request succeeds and returns backoff: 60
      const first = await client.webSearch("typescript generics", {
        engines: "stackoverflow",
        deepReadTopN: 0,
      });
      expect(first.engineOutcomes[0].ok).toBe(true);
      expect(first.results).toHaveLength(1);
      expect(calls).toHaveLength(1);

      includeBackoff = false;

      // Second request to stackoverflow within 60s must honor backoff without calling transport
      const blockedSo = await client.webSearch("typescript conditional types", {
        engines: "stackoverflow",
        deepReadTopN: 0,
      });
      expect(calls).toHaveLength(1);
      expect(blockedSo.engineOutcomes[0].ok).toBe(false);
      expect(blockedSo.engineOutcomes[0].error).toMatch(/backoff/i);

      // Third request to stackexchange (same /2.3/search/advanced method) within 60s must ALSO honor the shared backoff
      const blockedSe = await client.webSearch("linux epoll edge triggered", {
        engines: "stackexchange",
        deepReadTopN: 0,
      });
      expect(calls).toHaveLength(1);
      expect(blockedSe.engineOutcomes[0].ok).toBe(false);
      expect(blockedSe.engineOutcomes[0].error).toMatch(/backoff/i);

      // After 61 seconds, the backoff expires and both adapters can call the API again
      vi.advanceTimersByTime(61_000);

      const resumedSo = await client.webSearch("typescript conditional types", {
        engines: "stackoverflow",
        deepReadTopN: 0,
      });
      expect(resumedSo.engineOutcomes[0].ok).toBe(true);
      expect(calls).toHaveLength(2);

      const resumedSe = await client.webSearch("linux epoll edge triggered", {
        engines: "stackexchange",
        deepReadTopN: 0,
      });
      expect(resumedSe.engineOutcomes[0].ok).toBe(true);
      expect(calls).toHaveLength(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("validates Wikimedia language tags and verifies constructed hostnames before calling transport (Finding #5)", async () => {
    const { transport, calls } = makeTransport(() => ({
      text: JSON.stringify({
        query: { search: [{ pageid: 1, title: "Bonjour", snippet: "Article" }] },
        search: [{ id: "Q1", label: "Universe", description: "Totality" }],
      }),
    }));

    const client = new FanoutClient({ transport, dom });

    // Malformed / host-injection language options must be rejected before issuing any transport requests
    // (both via FanoutClient.webSearch and when invoking Wikipedia/Wikinews/Wikidata adapters directly)
    for (const maliciousLang of [
      "evil.example.com#",
      "evil.example.com?",
      "user:pass@evil.example.com",
      "en.evil.example.com",
      "en/../../evil",
      "en&srsearch=injected",
      "123",
    ]) {
      await expect(
        client.webSearch("security hostname check", {
          engines: "wikipedia",
          language: maliciousLang,
          deepReadTopN: 0,
        })
      ).rejects.toThrow(/Invalid language tag/i);

      for (const eng of ["wikipedia", "wikinews", "wikidata"] as const) {
        const def = client.registry.getDefinition(eng)!;
        await expect(
          def.search("security hostname check", {
            transport,
            dom,
            maxPerEngine: 5,
            timeoutMs: 5000,
            language: maliciousLang,
          })
        ).rejects.toThrow(/Invalid language/i);
      }
    }
    expect(calls).toHaveLength(0);

    // Valid BCP-47 language tags resolve strictly to `<lang>.wikipedia.org` / `<lang>.wikinews.org`
    const frWiki = await client.webSearch("système distribué", {
      engines: "wikipedia",
      language: "fr-CA",
      deepReadTopN: 0,
    });
    expect(frWiki.engineOutcomes[0].ok).toBe(true);
    expect(new URL(calls[0]).hostname).toBe("fr.wikipedia.org");

    const jaNews = await client.webSearch("ニュース", {
      engines: "wikinews",
      language: "ja-JP",
      deepReadTopN: 0,
    });
    expect(jaNews.engineOutcomes[0].ok).toBe(true);
    expect(new URL(calls[1]).hostname).toBe("ja.wikinews.org");
  });

  it("scopes shared search cache entries by effective RRF and BM25 ranking settings (Finding #6)", async () => {
    const sharedCache = new MemoryCacheStore();
    const { transport, calls } = makeTransport(() => ({
      text: JSON.stringify({
        query: {
          // Title/snippet share zero query tokens so bm25Score = 0 and combinedScore = weight / (rrfK + 1)
          search: [{ pageid: 1, title: "Alpha Beta", snippet: "Gamma delta" }],
        },
      }),
    }));

    const clientK1 = new FanoutClient({
      transport,
      dom,
      cache: sharedCache,
      settings: { rrfK: 1 },
    });
    const clientK100 = new FanoutClient({
      transport,
      dom,
      cache: sharedCache,
      settings: { rrfK: 100 },
    });

    const resK1 = await clientK1.webSearch("unrelated token query", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    // wikipedia weight = 1.15 -> 1.15 / (1 + 1) = 0.575
    expect(resK1.results[0].combinedScore).toBeCloseTo(0.575, 6);
    expect(calls).toHaveLength(1);

    const resK100 = await clientK100.webSearch("unrelated token query", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    // wikipedia weight = 1.15 -> 1.15 / (100 + 1) = 0.011386
    expect(resK100.fromCache).toBe(false);
    expect(resK100.results[0].combinedScore).toBeCloseTo(0.011386, 6);
    expect(calls).toHaveLength(2);

    // Subsequent calls on each client hit their own distinctly scored cache entry
    const cachedK1 = await clientK1.webSearch("unrelated token query", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(cachedK1.fromCache).toBe(true);
    expect(cachedK1.results[0].combinedScore).toBeCloseTo(0.575, 6);

    const cachedK100 = await clientK100.webSearch("unrelated token query", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(cachedK100.fromCache).toBe(true);
    expect(cachedK100.results[0].combinedScore).toBeCloseTo(0.011386, 6);
    expect(calls).toHaveLength(2);
  });

  it("propagates formatter RangeError on a cache hit immediately without triggering a redundant provider or page request (Finding #7)", async () => {
    const { transport, calls } = makeTransport((req) => {
      if (req.url.includes("wikipedia.org")) {
        return {
          text: JSON.stringify({
            query: { search: [{ pageid: 1, title: "Cached Entry", snippet: "Cached snippet" }] },
          }),
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: "<html><head><title>Cached Page</title></head><body><article><h1>Cached Page</h1><p>Body paragraph exceeding char threshold so extraction succeeds cleanly.</p></article></body></html>",
      };
    });

    const client = new FanoutClient({ transport, dom });

    // Populate search cache with Markdown at maxOutputTokens: 3
    await client.webSearch("cache formatter isolation", {
      engines: "wikipedia",
      deepReadTopN: 0,
      maxOutputTokens: 3,
      format: "markdown",
    });
    expect(calls).toHaveLength(1);

    // Same cache key requested as RSS with 3-token budget must throw RangeError with ZERO extra provider calls
    await expect(
      client.webSearch("cache formatter isolation", {
        engines: "wikipedia",
        deepReadTopN: 0,
        maxOutputTokens: 3,
        format: "rss",
      })
    ).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(1);

    // Populate page cache and verify webFetch likewise does not re-fetch on a cache-hit formatter RangeError
    await client.webFetch("https://example.org/cached-article");
    expect(calls).toHaveLength(2);

    await expect(
      client.webFetch("https://example.org/cached-article", {
        format: "rss",
        maxOutputTokens: 3,
      })
    ).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(2);
  });

  it("strips single and double quotes from Content-Type charset headers so non-UTF-8 bytes decode without corruption (Finding #8)", async () => {
    // Windows-1252 bytes for: `<html><body><article><h1>Café Guide</h1><p>Welcome to the “café” on naïve avenue with enough text for readability extraction.</p></article></body></html>`
    // 0x93 = “, 0x94 = ”, 0xe9 = é, 0xef = ï, 0xc9 = É
    const prefix = new TextEncoder().encode(
      "<html><head><title>Caf"
    );
    const bodyMid1 = new TextEncoder().encode(
      " Guide</title></head><body><article><h1>Caf"
    );
    const bodyMid2 = new TextEncoder().encode(" Guide</h1><p>Welcome to the ");
    const bodyMid3 = new TextEncoder().encode("caf");
    const bodyMid4 = new TextEncoder().encode(" on na");
    const bodySuffix = new TextEncoder().encode(
      "ve avenue where bakers serve croissants and espresso all morning long.</p></article></body></html>"
    );

    const win1252Bytes = Uint8Array.from([
      ...prefix,
      0xe9, // é
      ...bodyMid1,
      0xe9, // é
      ...bodyMid2,
      0x93, // “ (Windows-1252)
      ...bodyMid3,
      0xe9, // é
      0x94, // ” (Windows-1252)
      ...bodyMid4,
      0xef, // ï
      ...bodySuffix,
    ]);

    const stubFetch: typeof fetch = async (input) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      const ct = urlStr.includes("single-quote")
        ? "text/html; charset='windows-1252'"
        : 'text/html; charset="windows-1252"';
      return new Response(win1252Bytes, {
        status: 200,
        headers: { "Content-Type": ct },
      });
    };

    const transport = new NativeFetchTransport(stubFetch);
    const client = new FanoutClient({ transport, dom });

    const docDoubleQuoted = await client.webFetch("https://cafe.example.org/double-quote");
    expect(docDoubleQuoted.markdown).not.toContain("\uFFFD");
    expect(docDoubleQuoted.title).toBe("Café Guide");
    expect(docDoubleQuoted.markdown).toContain("“café”");
    expect(docDoubleQuoted.markdown).toContain("naïve avenue");

    const docSingleQuoted = await client.webFetch("https://cafe.example.org/single-quote");
    expect(docSingleQuoted.markdown).not.toContain("\uFFFD");
    expect(docSingleQuoted.markdown).toContain("“café”");
  });
});

describe("Sixth-pass review regressions (LLM dispatcher engine arrays & type checks, truncated provider pages, custom adapter cache isolation, shared page-cache reader TTL, single transport registration, TinyJS README charset)", () => {
  it("supports string-array engine overrides in dispatchFanoutToolCall and rejects invalid argument types with zero transport calls (Finding #1)", async () => {
    const { transport, calls } = makeTransport((req) => {
      if (req.url.includes("wikipedia.org")) {
        return {
          text: JSON.stringify({
            query: { search: [{ pageid: 1, title: "Array Engine Hit", snippet: "Body" }] },
          }),
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: "<html><head><title>Article</title></head><body><article><h1>Article</h1><p>Body paragraph exceeding char threshold for extraction.</p></article></body></html>",
      };
    });

    const client = new FanoutClient({ transport, dom });

    // Invalid tool arguments must throw before issuing ANY transport calls
    for (const badSearchArgs of [
      { query: "consensus", engines: 123 },
      { query: "consensus", engines: null },
      { query: "consensus", engines: {} },
      { query: "consensus", engines: [123] },
      { query: "consensus", engines: [] },
      { query: "consensus", engines: ["wikipeda"] },
      { query: "consensus", max_output_tokens: "25" },
      { query: "consensus", max_output_tokens: -10 },
      { query: "consensus", format: "xml" },
      { query: "consensus", freshness: "stale" },
      { query: "consensus", force_fresh: "yes" },
      { query: 999 },
    ] as Array<Record<string, unknown>>) {
      await expect(dispatchFanoutToolCall(client, "web_search", badSearchArgs)).rejects.toThrow();
    }
    await expect(
      dispatchFanoutToolCall(client, "web_fetch", { url: 12345 } as Record<string, unknown>)
    ).rejects.toThrow();
    expect(calls).toHaveLength(0);

    // Passing `engines: ["wikipedia"]` restricts strictly to Wikipedia (not all 14 default engines)
    const out = await dispatchFanoutToolCall(client, "web_search", {
      query: "consensus",
      engines: ["wikipedia"],
      format: "json",
    });
    const distinctHosts = Array.from(new Set(calls.map((u) => new URL(u).hostname)));
    expect(distinctHosts).toEqual(["en.wikipedia.org"]);
    const parsed = JSON.parse(out) as { enginesUsed: string[] };
    expect(parsed.enginesUsed).toEqual(["wikipedia"]);
  });

  it("keeps usable hits from a truncated search-provider page, reports partialFailure, and skips 7-day caching (Finding #2)", async () => {
    let providerTruncated = true;
    const { transport } = makeTransport(() => {
      if (providerTruncated) {
        return {
          contentType: "text/html; charset=utf-8",
          truncated: true,
          text: `<html><body><ol id="b_results">
            <li class="b_algo"><h2><a href="https://example.org/hit-1">First Readable Result</a></h2><div class="b_caption"><p>First snippet.</p></div></li>
            <li class="b_algo"><h2><a href="https://example.org/hit-2`,
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        truncated: false,
        text: `<html><body><ol id="b_results">
          <li class="b_algo"><h2><a href="https://example.org/hit-1">First Readable Result</a></h2><div class="b_caption"><p>First snippet.</p></div></li>
          <li class="b_algo"><h2><a href="https://example.org/hit-2">Second Complete Result</a></h2><div class="b_caption"><p>Second snippet.</p></div></li>
        </ol></body></html>`,
      };
    });

    const client = new FanoutClient({ transport, dom });

    const partial = await client.webSearch("truncated bing search", {
      engines: "bing",
      deepReadTopN: 0,
    });
    expect(partial.results).toHaveLength(1);
    expect(partial.results[0].url).toBe("https://example.org/hit-1");
    expect(partial.engineOutcomes[0].ok).toBe(true);
    expect(partial.engineOutcomes[0].partialFailure).toBe(true);

    // Once upstream returns the full page, repeating WITHOUT forceFresh must fetch both hits instead of serving 1 from cache
    providerTruncated = false;
    const complete = await client.webSearch("truncated bing search", {
      engines: "bing",
      deepReadTopN: 0,
    });
    expect(complete.fromCache).toBe(false);
    expect(complete.results).toHaveLength(2);
    expect(complete.engineOutcomes[0].partialFailure).toBeUndefined();

    // Complete untruncated search IS cached for subsequent calls
    const cached = await client.webSearch("truncated bing search", {
      engines: "bing",
      deepReadTopN: 0,
    });
    expect(cached.fromCache).toBe(true);
    expect(cached.results).toHaveLength(2);
  });

  it("isolates shared search cache entries across distinct custom engine definitions, versions, and safeSearch capabilities (Finding #3)", async () => {
    const sharedCache = new MemoryCacheStore();

    const clientSafeCapable = new FanoutClient({
      dom,
      cache: sharedCache,
      extraEngines: [
        {
          id: "wikipedia",
          label: "Custom Wiki v1 (Safe Capable)",
          kind: "open_api",
          categories: ["encyclopedia"],
          weight: 1.15,
          agentSafe: true,
          requiresKey: false,
          supportsSafeSearch: true,
          async search() {
            return [
              {
                engine: "wikipedia",
                rank: 1,
                url: "https://safe.example.org/article-1",
                title: "Safe Filtered Hit",
                snippet: "Filtered content",
                category: "encyclopedia",
              },
            ];
          },
        },
      ],
    });

    const clientSafeUnsupported = new FanoutClient({
      dom,
      cache: sharedCache,
      extraEngines: [
        {
          id: "wikipedia",
          label: "Custom Wiki v2 (No Safe Filter)",
          kind: "open_api",
          categories: ["encyclopedia"],
          weight: 1.15,
          agentSafe: true,
          requiresKey: false,
          supportsSafeSearch: false,
          async search() {
            return [
              {
                engine: "wikipedia",
                rank: 1,
                url: "https://unfiltered.example.org/article-2",
                title: "Unfiltered Hit",
                snippet: "Unfiltered content",
                category: "encyclopedia",
              },
            ];
          },
        },
      ],
    });

    const clientDifferentImpl = new FanoutClient({
      dom,
      cache: sharedCache,
      extraEngines: [
        {
          id: "wikipedia",
          label: "Custom Wiki v3 (Different Safe Impl)",
          kind: "open_api",
          categories: ["encyclopedia"],
          weight: 1.15,
          agentSafe: true,
          requiresKey: false,
          supportsSafeSearch: true,
          version: "3.0.0",
          async search() {
            return [
              {
                engine: "wikipedia",
                rank: 1,
                url: "https://v3.example.org/article-3",
                title: "V3 Safe Hit",
                snippet: "V3 content",
                category: "encyclopedia",
              },
            ];
          },
        },
      ],
    });

    const first = await clientSafeCapable.webSearch("custom adapter cache check", {
      engines: "wikipedia",
      safeSearch: true,
      deepReadTopN: 0,
    });
    expect(first.results).toHaveLength(1);
    expect(first.results[0].url).toBe("https://safe.example.org/article-1");

    // Second client's adapter does NOT support safeSearch: must skip and return 0 results, never reusing Client 1's hit
    const second = await clientSafeUnsupported.webSearch("custom adapter cache check", {
      engines: "wikipedia",
      safeSearch: true,
      deepReadTopN: 0,
    });
    expect(second.fromCache).toBe(false);
    expect(second.results).toHaveLength(0);
    expect(second.engineOutcomes[0].skippedReason).toBe("safe_search_unsupported");

    // Third client supports safeSearch with same ID & weight, but has a distinct adapter implementation
    const third = await clientDifferentImpl.webSearch("custom adapter cache check", {
      engines: "wikipedia",
      safeSearch: true,
      deepReadTopN: 0,
    });
    expect(third.fromCache).toBe(false);
    expect(third.results).toHaveLength(1);
    expect(third.results[0].url).toBe("https://v3.example.org/article-3");
  });

  it("enforces the reading client's ttlCurrentSeconds freshness policy on shared page caches (Finding #4)", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-10T01:00:00Z"));
      const sharedCache = new MemoryCacheStore();
      let fetchGeneration = 0;
      const { transport, calls } = makeTransport(() => {
        fetchGeneration += 1;
        return {
          contentType: "text/html; charset=utf-8",
          text: `<html><head><title>Gen ${fetchGeneration}</title></head><body><article><h1>Gen ${fetchGeneration}</h1><p>Generation ${fetchGeneration} article body text exceeding threshold for clean Readability extraction.</p></article></body></html>`,
        };
      });

      const writerDefaultTtl = new FanoutClient({
        transport,
        dom,
        cache: sharedCache,
      });
      const readerZeroTtl = new FanoutClient({
        transport,
        dom,
        cache: sharedCache,
        settings: { cache: { ...DEFAULT_SETTINGS.cache, ttlCurrentSeconds: 0 } },
      });
      const readerShortTtl = new FanoutClient({
        transport,
        dom,
        cache: sharedCache,
        settings: { cache: { ...DEFAULT_SETTINGS.cache, ttlCurrentSeconds: 10 } },
      });

      const doc1 = await writerDefaultTtl.webFetch("https://example.org/freshness-policy");
      expect(doc1.fromCache).toBe(false);
      expect(doc1.title).toBe("Gen 1");
      expect(calls).toHaveLength(1);

      // Zero-TTL reader sharing the cache in the exact same millisecond must NOT reuse the cached page
      const docZero = await readerZeroTtl.webFetch("https://example.org/freshness-policy");
      expect(docZero.fromCache).toBe(false);
      expect(docZero.title).toBe("Gen 2");
      expect(calls).toHaveLength(2);

      // 10s-TTL reader within 5s CAN reuse writer's cached page
      vi.advanceTimersByTime(5_000);
      const docWithin10s = await readerShortTtl.webFetch("https://example.org/freshness-policy");
      expect(docWithin10s.fromCache).toBe(true);
      expect(calls).toHaveLength(2);

      // At t + 11s (still well inside writer's 6h expiresAt), 10s-TTL reader's own max age has expired
      vi.advanceTimersByTime(6_000);
      const docAfter11s = await readerShortTtl.webFetch("https://example.org/freshness-policy");
      expect(docAfter11s.fromCache).toBe(false);
      expect(docAfter11s.title).toBe("Gen 3");
      expect(calls).toHaveLength(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("registers each transport at most once in EngineRegistry across repeated live searches (Finding #5)", async () => {
    const { transport, calls } = makeTransport((req) => ({
      text: JSON.stringify({
        query: { search: [{ pageid: 1, title: "Hit", snippet: req.url }] },
      }),
    }));

    const client = new FanoutClient({ transport, dom });

    for (let i = 0; i < 12; i++) {
      await client.webSearch(`live search ${i}`, {
        engines: "wikipedia",
        deepReadTopN: 0,
        forceFresh: true,
      });
    }

    expect(calls).toHaveLength(12);
    const observed = (
      client.registry as unknown as { observedTransports: Array<WeakRef<FetchTransport>> }
    ).observedTransports;
    expect(observed).toHaveLength(1);
  });

  it("decodes non-UTF-8 charsets cleanly in the documented TinyJS fanoutFetch README handler (Finding #6)", async () => {
    const readmePath = resolve(process.cwd(), "README.md");
    const readmeText = readFileSync(readmePath, "utf-8");

    const fnStart = readmeText.indexOf("async fanoutFetch(req) {");
    expect(fnStart).toBeGreaterThan(0);
    const blockEnd = readmeText.indexOf("```", fnStart);
    const methodBlock = readmeText.slice(fnStart, blockEnd).trim();

    // Instantiate the exact `async fanoutFetch(req)` method documented in README.md against a stubbed fetch
    const factory = new Function(
      "fetch",
      `return ({ ${methodBlock} }).fanoutFetch;`
    ) as (f: typeof fetch) => (req: TransportRequest) => Promise<TransportResponse>;

    const win1252CafeBytes = Uint8Array.from([
      ...new TextEncoder().encode("<p>"),
      0x93, // “
      ...new TextEncoder().encode("caf"),
      0xe9, // é
      0x94, // ”
      ...new TextEncoder().encode(" na"),
      0xef, // ï
      ...new TextEncoder().encode("ve</p>"),
    ]);

    const stubFetch: typeof fetch = async () =>
      new Response(win1252CafeBytes, {
        status: 200,
        headers: { "Content-Type": 'text/html; charset="windows-1252"' },
      });

    const fanoutFetch = factory(stubFetch);
    const res = await fanoutFetch({ url: "https://cafe.example.org/" });
    expect(res.text).not.toContain("\uFFFD");
    expect(res.text).toBe("<p>“café” naïve</p>");
  });
});

describe("Seventh-pass review regressions (factory closure adapter isolation, oversized refresh invalidation, concurrent ChromeStorageCacheStore writes, Atom xml:base resolution, PDF/binary media rejection)", () => {
  it("isolates factory-created custom adapter closures by default while allowing deliberate sharing via cacheKey/version (Finding #1)", async () => {
    const sharedCache = new MemoryCacheStore();

    function makeCatalogAdapter(
      catalog: Record<string, { url: string; title: string; snippet: string }>,
      explicitCacheKey?: string
    ): { adapter: EngineDefinition; calls: number; getCalls(): number } {
      let callCount = 0;
      const adapter: EngineDefinition = {
        id: "wikipedia",
        label: "Catalog Closure Adapter",
        kind: "open_api",
        categories: ["encyclopedia"],
        weight: 1.15,
        agentSafe: true,
        requiresKey: false,
        supportsSafeSearch: true,
        ...(explicitCacheKey ? { cacheKey: explicitCacheKey } : {}),
        async search(query) {
          callCount += 1;
          const entry = catalog[query];
          if (!entry) return [];
          return [
            {
              engine: "wikipedia",
              rank: 1,
              url: entry.url,
              title: entry.title,
              snippet: entry.snippet,
              category: "encyclopedia",
            },
          ];
        },
      };
      return {
        adapter,
        calls: callCount,
        getCalls: () => callCount,
      };
    }

    const catalogA = makeCatalogAdapter({
      "widget spec": {
        url: "https://catalog-a.example.org/widget",
        title: "Catalog A Widget",
        snippet: "From Catalog A",
      },
    });
    const catalogB = makeCatalogAdapter({
      "widget spec": {
        url: "https://catalog-b.example.org/widget",
        title: "Catalog B Widget",
        snippet: "From Catalog B",
      },
    });

    const clientA = new FanoutClient({
      dom,
      cache: sharedCache,
      extraEngines: [catalogA.adapter],
    });
    const clientB = new FanoutClient({
      dom,
      cache: sharedCache,
      extraEngines: [catalogB.adapter],
    });

    const resA = await clientA.webSearch("widget spec", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(resA.results[0].url).toBe("https://catalog-a.example.org/widget");
    expect(catalogA.getCalls()).toBe(1);

    // Client B's closure has identical source text, ID, and weight, but is bound to Catalog B: must NOT hit A's cache
    const resB = await clientB.webSearch("widget spec", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(resB.fromCache).toBe(false);
    expect(resB.results[0].url).toBe("https://catalog-b.example.org/widget");
    expect(catalogB.getCalls()).toBe(1);

    // Deliberate sharing via an explicit `cacheKey` discriminator works across two separate closures
    const shared1 = makeCatalogAdapter(
      {
        "shared item": {
          url: "https://shared.example.org/item",
          title: "Shared Item",
          snippet: "Shared",
        },
      },
      "shared-catalog-v1"
    );
    const shared2 = makeCatalogAdapter(
      {
        "shared item": {
          url: "https://shared.example.org/item",
          title: "Shared Item",
          snippet: "Shared",
        },
      },
      "shared-catalog-v1"
    );

    const clientShared1 = new FanoutClient({
      dom,
      cache: sharedCache,
      extraEngines: [shared1.adapter],
    });
    const clientShared2 = new FanoutClient({
      dom,
      cache: sharedCache,
      extraEngines: [shared2.adapter],
    });

    await clientShared1.webSearch("shared item", { engines: "wikipedia", deepReadTopN: 0 });
    expect(shared1.getCalls()).toBe(1);

    const hitShared2 = await clientShared2.webSearch("shared item", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(hitShared2.fromCache).toBe(true);
    expect(shared2.getCalls()).toBe(0);
  });

  it("invalidates an existing cached page when a forced refresh produces an oversized replacement (Finding #2)", async () => {
    const backing = new Map<string, unknown>();
    const storageArea: ChromeStorageAreaLike = {
      async get(keys) {
        if (keys === null || keys === undefined) {
          return Object.fromEntries(backing.entries());
        }
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (backing.has(k)) out[k] = backing.get(k);
        }
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) {
          backing.set(k, structuredClone(v));
        }
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) backing.delete(k);
      },
    };

    const store = new ChromeStorageCacheStore({
      namespace: "fanout_oversize_test:",
      storage: storageArea,
      maxEntryBytes: 4_000,
    });

    let serveOversized = false;
    const { transport, calls } = makeTransport(() => {
      if (!serveOversized) {
        return {
          contentType: "text/html; charset=utf-8",
          text: "<html><head><title>Old Page</title></head><body><article><h1>Old Page</h1><p>Old version paragraph with enough length to pass readability threshold cleanly.</p></article></body></html>",
        };
      }
      const hugeBody = "Updated replacement sentence with expanded specification details. ".repeat(
        80
      );
      return {
        contentType: "text/html; charset=utf-8",
        text: `<html><head><title>New Large Page</title></head><body><article><h1>New Large Page</h1><p>${hugeBody}</p></article></body></html>`,
      };
    });

    const client = new FanoutClient({ transport, dom, cache: store });

    const initial = await client.webFetch("https://example.org/evolving-spec");
    expect(initial.fromCache).toBe(false);
    expect(initial.title).toBe("Old Page");
    expect(calls).toHaveLength(1);

    const cachedOld = await client.webFetch("https://example.org/evolving-spec");
    expect(cachedOld.fromCache).toBe(true);
    expect(cachedOld.title).toBe("Old Page");
    expect(calls).toHaveLength(1);

    // Forced refresh returns ~5,200 chars (> maxEntryBytes: 4000); must evict the stale "Old Page" entry
    serveOversized = true;
    const refreshed = await client.webFetch("https://example.org/evolving-spec", {
      forceFresh: true,
    });
    expect(refreshed.fromCache).toBe(false);
    expect(refreshed.title).toBe("New Large Page");
    expect(calls).toHaveLength(2);

    // Next ordinary fetch must NOT return "Old Page" from cache
    const subsequent = await client.webFetch("https://example.org/evolving-spec");
    expect(subsequent.fromCache).toBe(false);
    expect(subsequent.title).toBe("New Large Page");
    expect(subsequent.markdown).not.toContain("Old version paragraph");
    expect(calls).toHaveLength(3);
  });

  it("coordinates concurrent ChromeStorageCacheStore writes so maxEntries is never exceeded (Finding #3)", async () => {
    const backing = new Map<string, unknown>();
    const delayTick = () => new Promise<void>((r) => setTimeout(r, 2));
    const asyncStorage: ChromeStorageAreaLike = {
      async get(keys) {
        await delayTick();
        if (keys === null || keys === undefined) {
          return Object.fromEntries(backing.entries());
        }
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (backing.has(k)) out[k] = backing.get(k);
        }
        return out;
      },
      async set(items) {
        await delayTick();
        for (const [k, v] of Object.entries(items)) {
          backing.set(k, structuredClone(v));
        }
      },
      async remove(keys) {
        await delayTick();
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) backing.delete(k);
      },
    };

    const store1 = new ChromeStorageCacheStore({
      namespace: "fanout_concurrent:",
      storage: asyncStorage,
      maxEntries: 1,
    });
    const store2 = new ChromeStorageCacheStore({
      namespace: "fanout_concurrent:",
      storage: asyncStorage,
      maxEntries: 1,
    });

    const now = Date.now();
    const makeEntry = (key: string, idx: number): CacheEntry<string> => ({
      key,
      normalizedQuery: key,
      tokens: [key],
      value: `payload-${idx}`,
      createdAt: now + idx,
      expiresAt: now + 60_000,
      hits: 0,
    });

    await Promise.all([
      store1.set(makeEntry("page:a", 1)),
      store1.set(makeEntry("page:b", 2)),
      store2.set(makeEntry("page:c", 3)),
    ]);

    const finalKeys = await store1.listKeys();
    expect(finalKeys).toHaveLength(1);
    const rawNamespacedKeys = Array.from(backing.keys()).filter((k) =>
      k.startsWith("fanout_ns:18:fanout_concurrent:")
    );
    expect(rawNamespacedKeys).toHaveLength(1);
  });

  it("resolves relative Atom article links against inherited xml:base attributes starting from finalUrl (Finding #4)", async () => {
    const atomWithXmlBase = `<?xml version="1.0" encoding="utf-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom" xml:base="/articles/">
        <title>Platform Updates</title>
        <entry>
          <title>Root xml:base Entry</title>
          <link href="updates" />
          <summary>Resolved against /articles/ rather than /feeds/.</summary>
        </entry>
        <entry xml:base="2026/05/">
          <title>Nested xml:base Entry</title>
          <link rel="alternate" type="text/html" href="release-notes" />
          <summary>Resolved against /articles/2026/05/.</summary>
        </entry>
      </feed>`;

    const { transport } = makeTransport(() => ({
      contentType: "application/atom+xml; charset=utf-8",
      text: atomWithXmlBase,
    }));

    const client = new FanoutClient({ transport, dom });
    const doc = await client.webFetch("https://example.org/feeds/feed");

    expect(doc.extractionMethod).toBe("rss-xml");
    expect(doc.markdown).toContain(
      "[Root xml:base Entry](https://example.org/articles/updates)"
    );
    expect(doc.markdown).toContain(
      "[Nested xml:base Entry](https://example.org/articles/2026/05/release-notes)"
    );
    expect(doc.markdown).not.toContain("/feeds/updates");
  });

  it("rejects PDF and binary media types in webFetch while retaining search snippets during deep searches (Finding #5)", async () => {
    const rawPdfBody = `%PDF-1.7
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
%%EOF`;

    const { transport } = makeTransport((req) => {
      if (req.url.includes("wikipedia.org/w/api.php")) {
        return {
          text: JSON.stringify({
            query: {
              search: [
                {
                  pageid: 1,
                  title: "Consensus_Paper.pdf",
                  snippet: "Formal safety proof of Paxos and Raft consensus protocols.",
                },
                {
                  pageid: 2,
                  title: "Consensus_Guide",
                  snippet: "Introductory HTML overview.",
                },
              ],
            },
          }),
        };
      }
      if (req.url.endsWith("Consensus_Paper.pdf") || req.url.endsWith("/paper.pdf")) {
        return {
          contentType: "application/pdf",
          text: rawPdfBody,
        };
      }
      if (req.url.endsWith("/archive.zip")) {
        return {
          contentType: "application/zip",
          text: "PK\u0003\u0004binaryzippayload",
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: "<html><head><title>Consensus Guide</title></head><body><article><h1>Consensus Guide</h1><p>State machine replication uses quorum intersections to guarantee linearizable commits across replicas.</p></article></body></html>",
      };
    });

    const client = new FanoutClient({ transport, dom });

    // Direct webFetch on PDF or binary archives must reject with UnsupportedMediaTypeError
    await expect(client.webFetch("https://example.org/paper.pdf")).rejects.toThrow(
      UnsupportedMediaTypeError
    );
    await expect(client.webFetch("https://example.org/archive.zip")).rejects.toThrow(
      UnsupportedMediaTypeError
    );

    // Deep search encountering a PDF hit must retain the search snippet instead of emitting raw PDF syntax
    const searchRes = await client.webSearch("consensus protocols", {
      engines: "wikipedia",
      deepReadTopN: 2,
    });

    const pdfHit = searchRes.results.find((r) => r.url.endsWith("Consensus_Paper.pdf"));
    const htmlHit = searchRes.results.find((r) => r.url.endsWith("Consensus_Guide"));
    expect(pdfHit).toBeDefined();
    expect(pdfHit?.fetchedMarkdown).toBeUndefined();
    expect(pdfHit?.compressedExcerpt).toBeUndefined();
    expect(pdfHit?.snippet).toContain(
      "Formal safety proof of Paxos and Raft consensus protocols."
    );
    expect(htmlHit?.compressedExcerpt).toContain("quorum intersections");

    expect(searchRes.synthesizedContextMarkdown).toContain(
      "Formal safety proof of Paxos and Raft consensus protocols."
    );
    expect(searchRes.synthesizedContextMarkdown).not.toContain("%PDF-");
    expect(searchRes.synthesizedContextMarkdown).not.toContain("endobj");
    expect(searchRes.formattedOutput).not.toContain("%PDF-");
    expect(searchRes.formattedOutput).not.toContain("endobj");
  });
});

describe("Eighth-pass review regressions (per-runtime custom adapter nonces across restarts, cross-handle/cross-context cache limit coordination, side-effect-free expired reads, repeated query parameter order, dot-delimited redirect host matching)", () => {
  it("prevents custom adapters across simulated runtime restarts from colliding in a persistent cache unless cacheKey is explicitly set (P1)", async () => {
    const persistentBacking = new Map<string, unknown>();
    const makeHandle = (): ChromeStorageAreaLike => ({
      async get(keys) {
        if (keys === null || keys === undefined) {
          return Object.fromEntries(persistentBacking.entries());
        }
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (persistentBacking.has(k)) out[k] = structuredClone(persistentBacking.get(k));
        }
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) {
          persistentBacking.set(k, structuredClone(v));
        }
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) persistentBacking.delete(k);
      },
    });

    // Runtime 1: fresh module evaluation where adapter counter starts at 1
    vi.resetModules();
    const runtime1 = await import("../src/index.js");
    const store1 = new runtime1.ChromeStorageCacheStore("fanout_restart:", makeHandle());
    const client1 = new runtime1.FanoutClient({
      dom,
      cache: store1,
      extraEngines: [
        {
          id: "wikipedia",
          label: "Catalog Adapter",
          kind: "open_api",
          categories: ["encyclopedia"],
          weight: 1.15,
          agentSafe: true,
          requiresKey: false,
          supportsSafeSearch: true,
          async search() {
            return [
              {
                engine: "wikipedia",
                rank: 1,
                url: "https://catalog-a.example.org/item",
                title: "Catalog A Item",
                snippet: "From Runtime 1 Catalog A",
                category: "encyclopedia",
              },
            ];
          },
        },
      ],
    });

    const r1 = await client1.webSearch("persistent catalog lookup", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(r1.results[0].url).toBe("https://catalog-a.example.org/item");

    // Runtime 2: simulated restart (fresh module evaluation resets object ID counter to 1, generating a new runtime nonce)
    vi.resetModules();
    const runtime2 = await import("../src/index.js");
    const store2 = new runtime2.ChromeStorageCacheStore("fanout_restart:", makeHandle());
    let catalogBCalls = 0;
    const client2 = new runtime2.FanoutClient({
      dom,
      cache: store2,
      extraEngines: [
        {
          id: "wikipedia",
          label: "Catalog Adapter",
          kind: "open_api",
          categories: ["encyclopedia"],
          weight: 1.15,
          agentSafe: true,
          requiresKey: false,
          supportsSafeSearch: true,
          async search() {
            catalogBCalls += 1;
            return [
              {
                engine: "wikipedia",
                rank: 1,
                url: "https://catalog-b.example.org/item",
                title: "Catalog B Item",
                snippet: "From Runtime 2 Catalog B",
                category: "encyclopedia",
              },
            ];
          },
        },
      ],
    });

    const r2 = await client2.webSearch("persistent catalog lookup", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(r2.fromCache).toBe(false);
    expect(catalogBCalls).toBe(1);
    expect(r2.results[0].url).toBe("https://catalog-b.example.org/item");

    // Intentional cross-restart persistence still works when an explicit `cacheKey` is supplied
    const keyedClient1 = new runtime1.FanoutClient({
      dom,
      cache: store1,
      extraEngines: [
        {
          id: "wikipedia",
          label: "Pinned Catalog Adapter",
          kind: "open_api",
          categories: ["encyclopedia"],
          weight: 1.15,
          agentSafe: true,
          requiresKey: false,
          supportsSafeSearch: true,
          cacheKey: "catalog-pinned-v1",
          async search() {
            return [
              {
                engine: "wikipedia",
                rank: 1,
                url: "https://pinned.example.org/item",
                title: "Pinned Item",
                snippet: "Persisted across restarts",
                category: "encyclopedia",
              },
            ];
          },
        },
      ],
    });
    await keyedClient1.webSearch("pinned query", { engines: "wikipedia", deepReadTopN: 0 });

    let pinnedR2Calls = 0;
    const keyedClient2 = new runtime2.FanoutClient({
      dom,
      cache: store2,
      extraEngines: [
        {
          id: "wikipedia",
          label: "Pinned Catalog Adapter",
          kind: "open_api",
          categories: ["encyclopedia"],
          weight: 1.15,
          agentSafe: true,
          requiresKey: false,
          supportsSafeSearch: true,
          cacheKey: "catalog-pinned-v1",
          async search() {
            pinnedR2Calls += 1;
            return [];
          },
        },
      ],
    });
    const pinnedHit = await keyedClient2.webSearch("pinned query", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(pinnedHit.fromCache).toBe(true);
    expect(pinnedR2Calls).toBe(0);
    expect(pinnedHit.results[0].url).toBe("https://pinned.example.org/item");
  });

  it("enforces maxEntries across separate ChromeStorageAreaLike handles and separate extension module contexts (P2 #2)", async () => {
    const sharedData = new Map<string, unknown>();
    const tick = () => new Promise<void>((r) => setTimeout(r, 2));

    // Create two completely distinct storage handle objects sharing the same backing data
    const makeSeparateHandle = (): ChromeStorageAreaLike => ({
      async get(keys) {
        await tick();
        if (keys === null || keys === undefined) {
          return Object.fromEntries(sharedData.entries());
        }
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (sharedData.has(k)) out[k] = structuredClone(sharedData.get(k));
        }
        return out;
      },
      async set(items) {
        await tick();
        for (const [k, v] of Object.entries(items)) {
          sharedData.set(k, structuredClone(v));
        }
      },
      async remove(keys) {
        await tick();
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) sharedData.delete(k);
      },
    });

    // Load two isolated module realms (simulating extension app.html + offscreen.html) with distinct handles
    vi.resetModules();
    const contextA = await import("../src/cache/stores.js");
    vi.resetModules();
    const contextB = await import("../src/cache/stores.js");

    const storeA = new contextA.ChromeStorageCacheStore({
      namespace: "fanout_multi_ctx:",
      storage: makeSeparateHandle(),
      maxEntries: 1,
    });
    const storeB = new contextB.ChromeStorageCacheStore({
      namespace: "fanout_multi_ctx:",
      storage: makeSeparateHandle(),
      maxEntries: 1,
    });

    const now = Date.now();
    await Promise.all([
      storeA.set({
        key: "k1",
        normalizedQuery: "k1",
        tokens: ["k1"],
        value: "from-context-a",
        createdAt: now,
        expiresAt: now + 60_000,
        hits: 0,
      }),
      storeB.set({
        key: "k2",
        normalizedQuery: "k2",
        tokens: ["k2"],
        value: "from-context-b",
        createdAt: now + 1,
        expiresAt: now + 60_000,
        hits: 0,
      }),
    ]);

    const remainingKeys = await storeA.listKeys();
    expect(remainingKeys).toHaveLength(1);
    const rawKeys = Array.from(sharedData.keys()).filter((k) =>
      k.startsWith("fanout_ns:17:fanout_multi_ctx:")
    );
    expect(rawKeys).toHaveLength(1);
  });

  it("returns a side-effect-free cache miss on expired reads so a concurrent refresh is never deleted (P2 #3)", async () => {
    const now = Date.now();
    const fk = "fanout_ns:12:fanout_race:target";
    const backing = new Map<string, unknown>([
      [
        fk,
        {
          key: "target",
          normalizedQuery: "target",
          tokens: ["target"],
          value: "expired-stale-value",
          createdAt: now - 20_000,
          expiresAt: now - 1, // already expired
          hits: 0,
        } satisfies CacheEntry<string>,
      ],
    ]);

    let releaseFirstGet!: () => void;
    const firstGetStarted = new Promise<void>((resolveStart) => {
      releaseFirstGet = () => resolveStart();
    });
    let pauseNextGet = true;
    let removeCallsOnTarget = 0;

    const raceStorage: ChromeStorageAreaLike = {
      async get(keys) {
        if (keys === fk && pauseNextGet) {
          pauseNextGet = false;
          const snapshot = { [fk]: structuredClone(backing.get(fk)) };
          releaseFirstGet();
          // Yield while concurrent refresh completes its `set`
          await new Promise<void>((r) => setTimeout(r, 10));
          return snapshot;
        }
        if (keys === null || keys === undefined) {
          return Object.fromEntries(backing.entries());
        }
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (backing.has(k)) out[k] = structuredClone(backing.get(k));
        }
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) {
          backing.set(k, structuredClone(v));
        }
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        if (list.includes(fk)) removeCallsOnTarget += 1;
        for (const k of list) backing.delete(k);
      },
    };

    const store = new ChromeStorageCacheStore("fanout_race:", raceStorage);

    // Start read of expired entry
    const pendingExpiredRead = store.get<string>("target");
    await firstGetStarted;

    // Concurrent refresh writes a fresh replacement before the expired read finishes
    await store.set<string>({
      key: "target",
      normalizedQuery: "target",
      tokens: ["target"],
      value: "fresh-replacement",
      createdAt: now + 5,
      expiresAt: now + 60_000,
      hits: 0,
    });

    const expiredReadResult = await pendingExpiredRead;
    expect(expiredReadResult).toBeNull();
    expect(removeCallsOnTarget).toBe(0);

    // The concurrent fresh replacement MUST still be intact!
    const afterRace = await store.get<string>("target");
    expect(afterRace?.value).toBe("fresh-replacement");
  });

  it("preserves value order for repeated query parameter names in ordinary URLs and SPA route fragments (P2 #4)", () => {
    const urlPriceThenDate = "https://shop.example.org/items?z=1&sort=price&sort=date&a=2";
    const urlDateThenPrice = "https://shop.example.org/items?a=2&sort=date&sort=price&z=1";
    const urlPriceThenDateReorderedKeys =
      "https://www.shop.example.org/items/?a=2&utm_source=test&sort=price&z=1&sort=date";

    expect(canonicalizeUrl(urlPriceThenDate)).toBe(
      "https://shop.example.org/items?a=2&sort=price&sort=date&z=1"
    );
    expect(canonicalizeUrl(urlDateThenPrice)).toBe(
      "https://shop.example.org/items?a=2&sort=date&sort=price&z=1"
    );
    expect(canonicalizeUrl(urlPriceThenDateReorderedKeys)).toBe(
      canonicalizeUrl(urlPriceThenDate)
    );

    // RRF fusion must keep `?sort=price&sort=date` and `?sort=date&sort=price` as distinct results
    const fused = fuseResultsWithRrf([
      {
        engine: "wikipedia",
        rank: 1,
        url: "https://shop.example.org/items?sort=price&sort=date",
        title: "Sorted by Price then Date",
        snippet: "Primary sort: price",
        category: "general",
      },
      {
        engine: "marginalia",
        rank: 1,
        url: "https://shop.example.org/items?sort=date&sort=price",
        title: "Sorted by Date then Price",
        snippet: "Primary sort: date",
        category: "general",
      },
    ]);
    expect(fused).toHaveLength(2);
    expect(fused[0].engines).toHaveLength(1);
    expect(fused[1].engines).toHaveLength(1);

    // SPA `#/...` route fragments must likewise preserve repeated parameter value order
    const spaPriceDate = "https://app.example.org/#/catalog?b=1&sort=price&sort=date&a=0";
    const spaDatePrice = "https://app.example.org/#/catalog?a=0&sort=date&sort=price&b=1";
    expect(canonicalizeUrl(spaPriceDate)).toBe(
      "https://app.example.org/#/catalog?a=0&b=1&sort=price&sort=date"
    );
    expect(canonicalizeUrl(spaDatePrice)).toBe(
      "https://app.example.org/#/catalog?a=0&b=1&sort=date&sort=price"
    );
    expect(canonicalizeUrl(spaPriceDate)).not.toBe(canonicalizeUrl(spaDatePrice));
  });

  it("matches exact provider domains or dot-delimited subdomains when unwrapping redirects so lookalike domains are never substituted (P2 #5)", async () => {
    const lookalikeDdg =
      "https://notduckduckgo.com/l/?uddg=https%3A%2F%2Fwrong.example.org%2Fstolen";
    const lookalikeYahoo =
      "https://notyahoo.com/_ylt=Awr/RV=2/RU=https%3A%2F%2Fwrong.example.org%2Fstolen/RK=2";
    const lookalikeBing =
      "https://notbing.com/ck/a?u=a1aHR0cHM6Ly93cm9uZy5leGFtcGxlLm9yZy9zdG9sZW4";

    expect(unwrapSearchRedirectUrl(lookalikeDdg)).toBe(lookalikeDdg);
    expect(unwrapSearchRedirectUrl(lookalikeYahoo)).toBe(lookalikeYahoo);
    expect(unwrapSearchRedirectUrl(lookalikeBing)).toBe(lookalikeBing);

    // Genuine exact domains and dot-delimited subdomains continue to unwrap cleanly
    expect(
      unwrapSearchRedirectUrl(
        "https://html.duckduckgo.com/l/?uddg=https%3A%2F%2Freal.example.org%2Fdoc"
      )
    ).toBe("https://real.example.org/doc");
    expect(
      unwrapSearchRedirectUrl(
        "https://www.bing.com/ck/a?u=a1aHR0cHM6Ly9yZWFsLmV4YW1wbGUub3JnL2RvYw"
      )
    ).toBe("https://real.example.org/doc");

    // webFetch on `notduckduckgo.com` must request `notduckduckgo.com`, NOT the `uddg` query value
    const { transport, calls } = makeTransport(() => ({
      contentType: "text/html; charset=utf-8",
      text: "<html><head><title>Not DDG</title></head><body><article><h1>Not DDG</h1><p>Independent site whose hostname ends with duckduckgo.com without a dot boundary.</p></article></body></html>",
    }));

    const client = new FanoutClient({ transport, dom });
    const doc = await client.webFetch(lookalikeDdg);
    expect(calls).toEqual([lookalikeDdg]);
    expect(doc.url).toBe(lookalikeDdg);
    expect(doc.title).toBe("Not DDG");
  });
});

describe("Ninth-pass review regressions (Boolean operators & grouping in paraphrase cache, prefix-free storage namespaces, missing Content-Type HTML extraction, verbatim fenced code whitespace, CommonMark closing fences in chunker)", () => {
  it("distinguishes Boolean operators (AND vs OR, && vs ||) and parenthesized grouping in paraphrase caching (P2 #1)", async () => {
    const { transport, calls } = makeTransport((req) => ({
      text: JSON.stringify({
        query: {
          search: [{ pageid: calls.length, title: `Hit ${calls.length}`, snippet: req.url }],
        },
      }),
    }));

    const client = new FanoutClient({ transport, dom, semanticCacheThreshold: 0.7 });

    const andRes = await client.webSearch("solar AND wind", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(andRes.fromCache).toBe(false);
    expect(calls).toHaveLength(1);

    // `solar OR wind` must NOT reuse `solar AND wind`
    const orRes = await client.webSearch("solar OR wind", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(orRes.fromCache).toBe(false);
    expect(calls).toHaveLength(2);
    expect(orRes.results[0].title).toBe("Hit 2 — Wikipedia");

    // Different parenthesized Boolean grouping must NOT collide either
    const groupA = await client.webSearch("(solar OR wind) AND storage", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(groupA.fromCache).toBe(false);
    expect(calls).toHaveLength(3);

    const groupB = await client.webSearch("solar OR (wind AND storage)", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(groupB.fromCache).toBe(false);
    expect(calls).toHaveLength(4);
  });

  it("isolates persistent cache namespaces even when one namespace string is a prefix of another (docs: vs docs:en:) (P2 #2)", async () => {
    const backing = new Map<string, unknown>();
    const storageArea: ChromeStorageAreaLike = {
      async get(keys) {
        if (keys === null || keys === undefined) {
          return Object.fromEntries(backing.entries());
        }
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (backing.has(k)) out[k] = structuredClone(backing.get(k));
        }
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) {
          backing.set(k, structuredClone(v));
        }
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) backing.delete(k);
      },
    };

    const docsStore = new ChromeStorageCacheStore({
      namespace: "docs:",
      storage: storageArea,
      maxEntries: 1,
    });
    const docsEnStore = new ChromeStorageCacheStore({
      namespace: "docs:en:",
      storage: storageArea,
      maxEntries: 1,
    });

    const now = Date.now();
    await docsEnStore.set({
      key: "guide",
      normalizedQuery: "guide",
      tokens: ["guide"],
      value: "english-guide",
      createdAt: now,
      expiresAt: now + 60_000,
      hits: 0,
    });

    // `docs:` must NOT list `docs:en:` entries
    expect(await docsStore.listKeys()).toEqual([]);
    expect(await docsEnStore.listKeys()).toEqual(["guide"]);

    // Writing & evicting under `docs:` (with maxEntries: 1) must NOT evict `docs:en:` entries
    await docsStore.set({
      key: "root-1",
      normalizedQuery: "root-1",
      tokens: ["root"],
      value: "v1",
      createdAt: now + 1,
      expiresAt: now + 60_000,
      hits: 0,
    });
    await docsStore.set({
      key: "root-2",
      normalizedQuery: "root-2",
      tokens: ["root"],
      value: "v2",
      createdAt: now + 2,
      expiresAt: now + 60_000,
      hits: 0,
    });
    expect(await docsStore.listKeys()).toEqual(["root-2"]);
    expect((await docsEnStore.get<string>("guide"))?.value).toBe("english-guide");

    // Clearing `docs:` must NOT erase `docs:en:`
    await docsStore.clear();
    expect(await docsStore.listKeys()).toEqual([]);
    expect(await docsEnStore.listKeys()).toEqual(["guide"]);
    expect((await docsEnStore.get<string>("guide"))?.value).toBe("english-guide");
  });

  it("extracts readable HTML and title when Content-Type is omitted while continuing to respect explicit text/plain (P2 #3)", async () => {
    const htmlMarkup =
      "<html><head><title>Headerless Article Title</title></head><body><article><h1>Headerless Article Title</h1><p>This HTML document was served by an origin that omitted the Content-Type response header entirely.</p></article></body></html>";
    const htmlBytes = new TextEncoder().encode(htmlMarkup);

    const stubFetch: typeof fetch = async (input) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      if (urlStr.endsWith("/explicit-plain")) {
        return new Response(htmlBytes, {
          status: 200,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      // Uint8Array body with empty headers produces a Response with NO Content-Type header (`headers.get("content-type") === null`)
      return new Response(htmlBytes, { status: 200 });
    };

    const transport = new NativeFetchTransport(stubFetch);
    const client = new FanoutClient({ transport, dom });

    const headerlessDoc = await client.webFetch("https://example.org/headerless-page");
    expect(headerlessDoc.contentType).toBe("");
    expect(headerlessDoc.extractionMethod).toBe("readability");
    expect(headerlessDoc.title).toBe("Headerless Article Title");
    expect(headerlessDoc.markdown).not.toContain("<html>");
    expect(headerlessDoc.markdown).toContain(
      "omitted the Content-Type response header entirely."
    );

    const explicitPlainDoc = await client.webFetch("https://example.org/explicit-plain");
    expect(explicitPlainDoc.extractionMethod).toBe("plain-text");
    expect(explicitPlainDoc.markdown).toContain("<html><head><title>Headerless Article Title</title>");
  });

  it("preserves consecutive newlines and trailing whitespace inside fenced code samples while cleaning surrounding prose (P2 #4)", async () => {
    const pythonSnippet = 'msg = """first\n\n\n\nsecond"""\ntrailing_spaces = "keep   "\nprint(repr(msg))';
    const escapedPython = pythonSnippet.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const html = `<article>
      <h1>Python String Literal Guide</h1>
      <p>First prose paragraph explaining multiline strings in Python.</p>
      <p></p><p></p>
      <pre><code class="language-python">${escapedPython}</code></pre>
      <p>Second prose paragraph confirming output fidelity across conversions.</p>
    </article>`;

    const md = htmlToCleanMarkdown(html);
    // Prose blank runs are normalized, while the 4 consecutive newlines and trailing spaces inside the Python block remain intact
    expect(md).toContain(pythonSnippet);
    expect(md).not.toContain("Python.\n\n\n");

    const { transport } = makeTransport(() => ({
      contentType: "text/html; charset=utf-8",
      text: `<html><head><title>Python String Literal Guide</title></head><body>${html}</body></html>`,
    }));
    const client = new FanoutClient({ transport, dom });
    const doc = await client.webFetch("https://example.org/python-strings");
    expect(doc.markdown).toContain(pythonSnippet);
  });

  it("requires a closing code fence to contain only matching fence characters and optional whitespace so ~~~js never splits a tilde block or absorbs the next heading (P2 #5)", () => {
    const markdownWithNestedFenceInfo = [
      "# Code Fence Tutorial",
      "",
      "~~~markdown",
      "Here is how to write a JavaScript code block with tildes:",
      "~~~js",
      "const answer = 42;",
      "~~~",
      "",
      "## Post-Fence Architecture Heading",
      "",
      "Quorum replication ensures fault-tolerant durability across zones.",
    ].join("\n");

    // Note: in CommonMark §4.5, inside an outer `~~~markdown` fence:
    // - `~~~js` has an info string (`js`), so it is NOT a closing fence.
    // - The line `~~~` (only tildes + optional spaces) IS the single valid closing fence.
    // - `## Post-Fence Architecture Heading` is outside the code block and MUST be parsed as `kind: "heading"`.
    const units = splitMarkdownIntoUnits(markdownWithNestedFenceInfo);
    const codeUnits = units.filter((u) => u.kind === "code");
    const headingUnits = units.filter((u) => u.kind === "heading");

    expect(codeUnits).toHaveLength(1);
    expect(codeUnits[0].text).toContain("~~~js\nconst answer = 42;\n~~~");
    expect(codeUnits[0].text).not.toContain("Post-Fence Architecture Heading");

    expect(headingUnits.map((h) => h.text)).toEqual([
      "# Code Fence Tutorial",
      "## Post-Fence Architecture Heading",
    ]);

    const sentenceUnit = units.find((u) => u.kind === "sentence");
    expect(sentenceUnit?.headingPath).toBe(
      "Code Fence Tutorial > Post-Fence Architecture Heading"
    );

    const compressedProse = compressDocumentForQuery(
      markdownWithNestedFenceInfo,
      "quorum replication durability",
      35
    );
    expect(compressedProse).toContain("Post-Fence Architecture Heading");
    expect(compressedProse).toContain("Quorum replication ensures fault-tolerant durability");
    expect(compressedProse).not.toContain("const answer = 42;");

    const compressedCode = compressDocumentForQuery(
      markdownWithNestedFenceInfo,
      "JavaScript code block tildes",
      45
    );
    expect(compressedCode).toContain("~~~markdown");
    expect(compressedCode).toContain("~~~js\nconst answer = 42;\n~~~");
    expect(compressedCode).not.toContain("Post-Fence Architecture Heading");
  });
});

describe("Tenth-pass review regressions (empty Markdown ATX headings, empty-refresh search cache invalidation, legacy persistent cache upgrade cleanup, NEAR/N proximity distance, fence-aware budget truncation, opening-structure HTML sniffing)", () => {
  it("consumes empty Markdown ATX headings (# , ##, ### ### ) without hanging splitMarkdownIntoUnits or compressDocumentForQuery (P1 #1)", () => {
    const mdWithEmptyHeadings = [
      "# Top Guide",
      "Introductory overview of distributed leases and replication.",
      "# ",
      "##   ",
      "### ### ",
      "## Quorum Leases",
      "Replicas renew quorum leases to serve linearizable local reads safely.",
    ].join("\n");

    const units = splitMarkdownIntoUnits(mdWithEmptyHeadings);
    const headings = units.filter((u) => u.kind === "heading").map((u) => u.text);
    expect(headings).toEqual(["# Top Guide", "## Quorum Leases"]);

    // `# ` at level 1 popped `# Top Guide`, so `## Quorum Leases` stands at root of headingPath
    const leaseSentence = units.find(
      (u) => u.kind === "sentence" && u.text.includes("linearizable local reads")
    );
    expect(leaseSentence?.headingPath).toBe("Quorum Leases");

    const compressed = compressDocumentForQuery(mdWithEmptyHeadings, "quorum leases", 26);
    expect(compressed).toContain("Quorum Leases");
    expect(compressed).toContain("linearizable local reads");
  });

  it("invalidates prior cached search results when a forced refresh succeeds with zero hits (P2 #2)", async () => {
    let returnHit = true;
    const { transport, calls } = makeTransport(() => ({
      text: JSON.stringify({
        query: {
          search: returnHit
            ? [{ pageid: 1, title: "Ephemeral Listing", snippet: "Available item" }]
            : [],
        },
      }),
    }));

    const client = new FanoutClient({ transport, dom });

    const first = await client.webSearch("ephemeral listing query", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(first.results).toHaveLength(1);
    expect(calls).toHaveLength(1);

    const cachedHit = await client.webSearch("ephemeral listing query", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(cachedHit.fromCache).toBe(true);
    expect(cachedHit.results).toHaveLength(1);
    expect(calls).toHaveLength(1);

    // Provider now returns 0 results cleanly on forced refresh
    returnHit = false;
    const refreshedEmpty = await client.webSearch("ephemeral listing query", {
      engines: "wikipedia",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(refreshedEmpty.fromCache).toBe(false);
    expect(refreshedEmpty.results).toHaveLength(0);
    expect(calls).toHaveLength(2);

    // Subsequent ordinary search must NOT serve the old cached hit
    const afterEmptyRefresh = await client.webSearch("ephemeral listing query", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(afterEmptyRefresh.fromCache).toBe(false);
    expect(afterEmptyRefresh.results).toHaveLength(0);
    expect(calls).toHaveLength(3);
  });

  it("cleans up expired legacy persistent cache entries and migrates valid ones on upgrade without touching sibling namespaces (P2 #3)", async () => {
    const now = Date.now();
    const backing = new Map<string, unknown>([
      // Legacy default-namespace expired entry (`fanout_cache:<key>`)
      [
        "fanout_cache:search:expired",
        {
          key: "search:expired",
          normalizedQuery: "expired",
          tokens: ["expired"],
          value: "stale-v1",
          createdAt: now - 100_000,
          expiresAt: now - 500,
          hits: 1,
        } satisfies CacheEntry<string>,
      ],
      // Legacy default-namespace active entry (`fanout_cache:<key>`)
      [
        "fanout_cache:page:valid",
        {
          key: "page:valid",
          normalizedQuery: "https://example.org/valid",
          tokens: [],
          value: "migrated-v1-doc",
          createdAt: now - 1_000,
          expiresAt: now + 60_000,
          hits: 2,
        } satisfies CacheEntry<string>,
      ],
      // Legacy sibling-namespace entry (`docs:en:guide`) that `docs:` must NOT erase
      [
        "docs:en:guide",
        {
          key: "guide",
          normalizedQuery: "guide",
          tokens: ["guide"],
          value: "legacy-en-guide",
          createdAt: now - 500,
          expiresAt: now + 60_000,
          hits: 0,
        } satisfies CacheEntry<string>,
      ],
    ]);

    const storageArea: ChromeStorageAreaLike = {
      async get(keys) {
        if (keys === null || keys === undefined) {
          return Object.fromEntries(backing.entries());
        }
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (backing.has(k)) out[k] = structuredClone(backing.get(k));
        }
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) {
          backing.set(k, structuredClone(v));
        }
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) backing.delete(k);
      },
    };

    const defaultStore = new ChromeStorageCacheStore("fanout_cache:", storageArea);

    // Listing keys triggers legacy upgrade: purges expired legacy key & migrates valid legacy key
    expect(await defaultStore.listKeys()).toEqual(["page:valid"]);
    expect(backing.has("fanout_cache:search:expired")).toBe(false);
    expect(backing.has("fanout_cache:page:valid")).toBe(false);
    expect((await defaultStore.get<string>("page:valid"))?.value).toBe("migrated-v1-doc");

    await defaultStore.clear();
    expect(await defaultStore.listKeys()).toEqual([]);

    // `docs:` store must NOT touch legacy `docs:en:guide`, whereas `docs:en:` migrates and reads it
    const docsStore = new ChromeStorageCacheStore("docs:", storageArea);
    await docsStore.clear();
    expect(backing.has("docs:en:guide")).toBe(true);

    const docsEnStore = new ChromeStorageCacheStore("docs:en:", storageArea);
    expect((await docsEnStore.get<string>("guide"))?.value).toBe("legacy-en-guide");
    expect(backing.has("docs:en:guide")).toBe(false);
  });

  it("preserves proximity operator distances (NEAR/3 vs NEAR/20, AROUND(3) vs AROUND(20)) in paraphrase signatures (P2 #4)", async () => {
    expect(
      computeParaphraseSimilarity(
        extractQuerySignatureTokens("solar NEAR/3 wind"),
        extractQuerySignatureTokens("solar NEAR/20 wind")
      )
    ).toBe(0);

    expect(
      computeParaphraseSimilarity(
        extractQuerySignatureTokens("solar AROUND(3) wind"),
        extractQuerySignatureTokens("solar AROUND(20) wind")
      )
    ).toBe(0);

    const { transport, calls } = makeTransport((req) => ({
      text: JSON.stringify({
        query: {
          search: [{ pageid: calls.length, title: `Near Hit ${calls.length}`, snippet: req.url }],
        },
      }),
    }));

    const client = new FanoutClient({ transport, dom });
    await client.webSearch("solar NEAR/3 wind", { engines: "wikipedia", deepReadTopN: 0 });
    expect(calls).toHaveLength(1);

    const near20 = await client.webSearch("solar NEAR/20 wind", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(near20.fromCache).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("closes open Markdown code fences during token-budget truncation even when inner ~~~js lines appear (P2 #5)", () => {
    const mdExample = [
      "~~~markdown",
      "Nested fence demo:",
      "~~~js",
      "const firstValue = 100;",
      "const secondValue = 200;",
      "const thirdValue = 300;",
      "const fourthValue = 400;",
      "~~~",
    ].join("\n");

    // Budget of 16 tokens (~60 chars) cuts after `~~~js` and before the closing `~~~`
    const truncated = truncateTextToTokenBudget(mdExample, 16);
    expect(estimateTokens(truncated)).toBeLessThanOrEqual(16);
    expect(truncated).toContain("~~~js");
    expect(findUnclosedCodeFence(truncated)).toBeNull();
    expect(truncated.trimEnd().endsWith("\n~~~")).toBe(true);
  });

  it("keeps headerless plain-text guides containing inline <p> examples as plain-text instead of running HTML extraction (P2 #6)", async () => {
    const plainTextGuide =
      "HTML Quick Reference\n\nType <p> to start a paragraph and </p> to end it in an HTML file.";
    const plainBytes = new TextEncoder().encode(plainTextGuide);

    const htmlPage =
      "<!DOCTYPE html><html><head><title>Real HTML Page</title></head><body><article><h1>Real HTML Page</h1><p>Actual HTML document served without a Content-Type header, containing enough body prose beyond the 220-character readability extraction threshold so Mozilla Readability extracts the full article body cleanly.</p></article></body></html>";
    const htmlBytes = new TextEncoder().encode(htmlPage);

    const stubFetch: typeof fetch = async (input) => {
      const urlStr = typeof input === "string" ? input : input.toString();
      // Uint8Array body with no headers produces a Response with no Content-Type header
      return new Response(urlStr.endsWith("/guide.txt") ? plainBytes : htmlBytes, {
        status: 200,
      });
    };

    const transport = new NativeFetchTransport(stubFetch);
    const client = new FanoutClient({ transport, dom });

    const guideDoc = await client.webFetch("https://example.org/guide.txt");
    expect(guideDoc.contentType).toBe("");
    expect(guideDoc.extractionMethod).toBe("plain-text");
    expect(guideDoc.markdown).toContain("Type <p> to start a paragraph and </p> to end it");

    const realHtmlDoc = await client.webFetch("https://example.org/index");
    expect(realHtmlDoc.contentType).toBe("");
    expect(realHtmlDoc.extractionMethod).toBe("readability");
    expect(realHtmlDoc.title).toBe("Real HTML Page");
  });
});

describe("Eleventh-pass review regressions (quoted phrase exclusions, authoritative empty refresh across paraphrase reads, quota-safe legacy migration retry, PDF refresh cache invalidation, RSS/Atom includeLinks: false)", () => {
  it("preserves exclusion and field operators attached to quoted phrases so maps -\"new york\" never matches maps \"new york\" (P2 #1)", async () => {
    for (const [excludedQuery, includedQuery] of [
      ['maps -"new york"', 'maps "new york"'],
      ['-"new york"', '"new york"'],
      ['maps !"new york"', 'maps "new york"'],
      ['maps NOT "new york"', 'maps "new york"'],
      ['maps +"new york"', 'maps -"new york"'],
      ['maps -site:nyc.gov', 'maps site:nyc.gov'],
      ['maps -intitle:"new york"', 'maps intitle:"new york"'],
    ] as const) {
      expect(
        computeParaphraseSimilarity(
          extractQuerySignatureTokens(excludedQuery),
          extractQuerySignatureTokens(includedQuery)
        )
      ).toBe(0);
    }

    // Genuine paraphrase with the SAME quoted exclusion still matches
    expect(
      computeParaphraseSimilarity(
        extractQuerySignatureTokens('maps -"new york"'),
        extractQuerySignatureTokens('map -"New York"')
      )
    ).toBe(1);

    const { transport, calls } = makeTransport((req) => {
      const q = new URL(req.url).searchParams.get("srsearch") ?? "";
      const isExcluded = q.includes('-"new york"');
      return {
        text: JSON.stringify({
          query: {
            search: [
              {
                pageid: calls.length,
                title: isExcluded ? "Upstate Maps (Excluding NYC)" : "New York City Subway Map",
                snippet: q,
              },
            ],
          },
        }),
      };
    });

    const client = new FanoutClient({ transport, dom });

    const excluded = await client.webSearch('maps -"new york"', {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(excluded.fromCache).toBe(false);
    expect(excluded.results[0].title).toBe("Upstate Maps (Excluding NYC) — Wikipedia");
    expect(calls).toHaveLength(1);

    const included = await client.webSearch('maps "new york"', {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(included.fromCache).toBe(false);
    expect(included.results[0].title).toBe("New York City Subway Map — Wikipedia");
    expect(calls).toHaveLength(2);
  });

  it("makes a successful empty refresh authoritative for subsequent paraphrase-enabled reads even when the refresh disabled paraphrase matching (P2 #2)", async () => {
    let returnHit = true;
    const { transport, calls } = makeTransport(() => ({
      text: JSON.stringify({
        query: {
          search: returnHit
            ? [{ pageid: 1, title: "Bicycle Repair Manual", snippet: "Chain and brake guide" }]
            : [],
        },
      }),
    }));

    const client = new FanoutClient({ transport, dom });

    const initial = await client.webSearch("how to repair bicycles", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(initial.results).toHaveLength(1);
    expect(calls).toHaveLength(1);

    // Provider now returns zero hits; caller refreshes `repair bicycles` with paraphrase matching disabled
    returnHit = false;
    const emptyRefresh = await client.webSearch("repair bicycles", {
      engines: "wikipedia",
      deepReadTopN: 0,
      forceFresh: true,
      allowParaphraseCache: false,
    });
    expect(emptyRefresh.fromCache).toBe(false);
    expect(emptyRefresh.results).toHaveLength(0);
    expect(calls).toHaveLength(2);

    // Next ordinary `repair bicycles` search (paraphrase matching enabled) must NOT return the old cached hit
    const nextParaphraseEnabled = await client.webSearch("repair bicycles", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(nextParaphraseEnabled.fromCache).toBe(false);
    expect(nextParaphraseEnabled.results).toHaveLength(0);
    expect(calls).toHaveLength(3);

    // Original phrasing must also have been invalidated
    const nextOriginalPhrasing = await client.webSearch("how to repair bicycles", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(nextOriginalPhrasing.fromCache).toBe(false);
    expect(nextOriginalPhrasing.results).toHaveLength(0);
    expect(calls).toHaveLength(4);
  });

  it("preserves unexpired legacy persistent cache entries when migration write fails for quota reasons and completes migration on retry (P2 #3)", async () => {
    const now = Date.now();
    const backing = new Map<string, unknown>([
      [
        "fanout_cache:page:valid",
        {
          key: "page:valid",
          normalizedQuery: "https://example.org/valid",
          tokens: [],
          value: "only-valid-copy",
          createdAt: now - 1_000,
          expiresAt: now + 60_000,
          hits: 1,
        } satisfies CacheEntry<string>,
      ],
      [
        "fanout_cache:page:expired",
        {
          key: "page:expired",
          normalizedQuery: "https://example.org/expired",
          tokens: [],
          value: "expired-copy",
          createdAt: now - 100_000,
          expiresAt: now - 500,
          hits: 0,
        } satisfies CacheEntry<string>,
      ],
    ]);

    let rejectWritesForQuota = true;
    const storageArea: ChromeStorageAreaLike = {
      async get(keys) {
        if (keys === null || keys === undefined) {
          return Object.fromEntries(backing.entries());
        }
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (backing.has(k)) out[k] = structuredClone(backing.get(k));
        }
        return out;
      },
      async set(items) {
        if (rejectWritesForQuota) {
          throw new Error("QUOTA_BYTES quota exceeded");
        }
        for (const [k, v] of Object.entries(items)) {
          backing.set(k, structuredClone(v));
        }
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) backing.delete(k);
      },
    };

    const store = new ChromeStorageCacheStore("fanout_cache:", storageArea);

    // First read fails migration write due to quota: expired legacy entry is purged, valid legacy entry MUST remain intact & readable
    const duringQuotaPressure = await store.get<string>("page:valid");
    expect(duringQuotaPressure?.value).toBe("only-valid-copy");
    expect(backing.has("fanout_cache:page:expired")).toBe(false);
    expect(backing.has("fanout_cache:page:valid")).toBe(true);
    expect(await store.listKeys()).toEqual(["page:valid"]);

    // Once quota recovers, the next read retries migration, writes the new-format key, and removes the legacy key
    rejectWritesForQuota = false;
    const afterQuotaRecovery = await store.get<string>("page:valid");
    expect(afterQuotaRecovery?.value).toBe("only-valid-copy");
    expect(backing.has("fanout_cache:page:valid")).toBe(false);
    expect(backing.has("fanout_ns:13:fanout_cache:page:valid")).toBe(true);
  });

  it("invalidates prior cached page entries when a forced refresh discovers the URL now serves a PDF or unsupported binary media type (P2 #4)", async () => {
    let servePdf = false;
    const { transport, calls } = makeTransport(() => {
      if (servePdf) {
        return {
          contentType: "application/pdf",
          text: "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n",
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: '<html><head><title>Draft Report</title></head><body><article><h1>Draft Report</h1><p>Initial HTML version of the annual report with a <a href="https://example.org/ref">reference</a> and enough prose for Readability.</p></article></body></html>',
      };
    });

    const client = new FanoutClient({ transport, dom });

    // Cache both default (includeLinks: true) and linkless (includeLinks: false) extraction variants
    const htmlWithLinks = await client.webFetch("https://example.org/report");
    const htmlNoLinks = await client.webFetch("https://example.org/report", {
      includeLinks: false,
    });
    expect(htmlWithLinks.title).toBe("Draft Report");
    expect(htmlNoLinks.title).toBe("Draft Report");
    expect(calls).toHaveLength(2);

    const cachedConfirm = await client.webFetch("https://example.org/report");
    expect(cachedConfirm.fromCache).toBe(true);
    expect(calls).toHaveLength(2);

    // Upstream replaces the HTML page with a PDF; forced refresh detects the PDF and invalidates cached HTML variants
    servePdf = true;
    await expect(
      client.webFetch("https://example.org/report", { forceFresh: true })
    ).rejects.toThrow(UnsupportedMediaTypeError);
    expect(calls).toHaveLength(3);

    // Subsequent ordinary fetches (without forceFresh) must NOT serve the old HTML from cache
    await expect(client.webFetch("https://example.org/report")).rejects.toThrow(
      UnsupportedMediaTypeError
    );
    expect(calls).toHaveLength(4);

    await expect(
      client.webFetch("https://example.org/report", { includeLinks: false })
    ).rejects.toThrow(UnsupportedMediaTypeError);
    expect(calls).toHaveLength(5);
  });

  it("emits plain item headings without Markdown links when includeLinks: false is used on RSS and Atom feeds (P2 #5)", async () => {
    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0">
        <channel>
          <title>Engineering Feed</title>
          <item>
            <title>Story</title>
            <link>https://example.org/story</link>
            <pubDate>Thu, 10 Dec 2026 09:00:00 GMT</pubDate>
            <description>Summary of the story release.</description>
          </item>
        </channel>
      </rss>`;

    const atomXml = `<?xml version="1.0" encoding="UTF-8"?>
      <feed xmlns="http://www.w3.org/2005/Atom">
        <title>Atom Updates</title>
        <entry>
          <title>Atom Story</title>
          <link rel="alternate" href="https://example.org/atom-story"/>
          <updated>2026-12-10T09:00:00Z</updated>
          <summary>Atom summary body.</summary>
        </entry>
      </feed>`;

    const { transport } = makeTransport((req) =>
      req.url.endsWith("/feed.atom")
        ? { contentType: "application/atom+xml; charset=utf-8", text: atomXml }
        : { contentType: "application/rss+xml; charset=utf-8", text: rssXml }
    );

    const client = new FanoutClient({ transport, dom });

    const rssNoLinks = await client.webFetch("https://example.org/feed.rss", {
      includeLinks: false,
    });
    expect(rssNoLinks.extractionMethod).toBe("rss-xml");
    expect(rssNoLinks.markdown).toContain("## Story");
    expect(rssNoLinks.markdown).not.toContain("[Story](");
    expect(rssNoLinks.markdown).not.toContain("https://example.org/story");

    const atomNoLinks = await client.webFetch("https://example.org/feed.atom", {
      includeLinks: false,
    });
    expect(atomNoLinks.extractionMethod).toBe("rss-xml");
    expect(atomNoLinks.markdown).toContain("## Atom Story");
    expect(atomNoLinks.markdown).not.toContain("[Atom Story](");
    expect(atomNoLinks.markdown).not.toContain("https://example.org/atom-story");

    // With includeLinks: true, links continue to render normally
    const rssWithLinks = await client.webFetch("https://example.org/feed.rss", {
      includeLinks: true,
    });
    expect(rssWithLinks.markdown).toContain("## [Story](https://example.org/story)");

    const atomWithLinks = await client.webFetch("https://example.org/feed.atom", {
      includeLinks: true,
    });
    expect(atomWithLinks.markdown).toContain("## [Atom Story](https://example.org/atom-story)");
  });
});

describe("Twelfth-pass review regressions (out-of-order search cache ordering, HTTP 410/404 page cache invalidation, DOM-structural challenge detection, quoted underscore vs space identifiers, multi-code <pre> extraction, threshold-consistent empty invalidation)", () => {
  it("prevents an older delayed search completion from overwriting a newer empty refresh or newer search result (P2 #1)", async () => {
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((res) => {
      markFirstEntered = res;
    });
    let releaseDelayedFirst!: () => void;
    const delayedFirstGate = new Promise<void>((res) => {
      releaseDelayedFirst = res;
    });

    let callIndex = 0;
    const calls: string[] = [];
    const transport: FetchTransport = {
      name: "delayed-stub-transport",
      async request(req) {
        callIndex += 1;
        const myCall = callIndex;
        calls.push(req.url);
        if (myCall === 1) {
          markFirstEntered();
          await delayedFirstGate;
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            finalUrl: req.url,
            contentType: "application/json; charset=utf-8",
            headers: {},
            text: JSON.stringify({
              query: {
                search: [{ pageid: 1, title: "Stale Slow Hit", snippet: "Outdated response" }],
              },
            }),
            byteLength: 120,
            truncated: false,
            elapsedMs: 50,
          };
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          finalUrl: req.url,
          contentType: "application/json; charset=utf-8",
          headers: {},
          text: JSON.stringify({ query: { search: [] } }),
          byteLength: 32,
          truncated: false,
          elapsedMs: 2,
        };
      },
    };

    const client = new FanoutClient({ transport, dom });

    // Start Search 1 (slow, will return 1 hit later) and wait until it is in flight inside transport
    const pendingFirst = client.webSearch("out of order widget", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    await firstEntered;

    // While Search 1 is still in flight, run Search 2 (forceFresh: true) which completes immediately with 0 hits
    const freshEmpty = await client.webSearch("out of order widget", {
      engines: "wikipedia",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(freshEmpty.results).toHaveLength(0);
    expect(calls).toHaveLength(2);

    // Now allow Search 1 to finish with its stale hit
    releaseDelayedFirst();
    const firstCompleted = await pendingFirst;
    expect(firstCompleted.results).toHaveLength(1);

    // Search 3 must NOT receive Search 1's stale hit from cache because Search 2 was newer
    const third = await client.webSearch("out of order widget", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(third.fromCache).toBe(false);
    expect(third.results).toHaveLength(0);
    expect(calls).toHaveLength(3);
  });

  it("invalidates cached page variants when a refresh receives HTTP 410 Gone or 404 Not Found while preserving cache across transient 503 errors (P2 #2)", async () => {
    let goneStatus: 200 | 410 = 200;
    let transientStatus: 200 | 503 = 200;

    const { transport, calls } = makeTransport((req) => {
      if (req.url.endsWith("/transient")) {
        if (transientStatus === 503) {
          return { ok: false, status: 503, statusText: "Service Unavailable", text: "Busy" };
        }
        return {
          contentType: "text/html; charset=utf-8",
          text: "<html><head><title>Transient Page</title></head><body><article><h1>Transient Page</h1><p>Body prose exceeding Readability character threshold for clean article extraction.</p></article></body></html>",
        };
      }

      if (goneStatus === 410) {
        return { ok: false, status: 410, statusText: "Gone", text: "Removed" };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: '<html><head><title>Removed Article</title></head><body><article><h1>Removed Article</h1><p>Initial article content with a <a href="https://example.org/x">link</a> and enough text for Readability.</p></article></body></html>',
      };
    });

    const client = new FanoutClient({ transport, dom });

    await client.webFetch("https://example.org/post");
    await client.webFetch("https://example.org/post", { includeLinks: false });
    expect(calls).toHaveLength(2);

    // Forced refresh gets HTTP 410 Gone -> must evict all cached extraction variants for that URL
    goneStatus = 410;
    await expect(
      client.webFetch("https://example.org/post", { forceFresh: true })
    ).rejects.toThrow(/HTTP 410 Gone/);
    expect(calls).toHaveLength(3);

    // Subsequent ordinary fetches (without forceFresh) must NOT serve the removed page from cache
    await expect(client.webFetch("https://example.org/post")).rejects.toThrow(/HTTP 410 Gone/);
    expect(calls).toHaveLength(4);

    await expect(
      client.webFetch("https://example.org/post", { includeLinks: false })
    ).rejects.toThrow(/HTTP 410 Gone/);
    expect(calls).toHaveLength(5);

    // Contrast: a transient HTTP 503 on refresh must NOT purge a valid cached page
    await client.webFetch("https://example.org/transient");
    expect(calls).toHaveLength(6);
    transientStatus = 503;
    await expect(
      client.webFetch("https://example.org/transient", { forceFresh: true })
    ).rejects.toThrow(/HTTP 503/);
    expect(calls).toHaveLength(7);

    const stillCachedAfter503 = await client.webFetch("https://example.org/transient");
    expect(stillCachedAfter503.fromCache).toBe(true);
    expect(stillCachedAfter503.title).toBe("Transient Page");
    expect(calls).toHaveLength(7);
  });

  it("does not trip scraper anti-bot circuit breakers when result snippets mention 'verify you are human', while still blocking real CAPTCHA DOM pages (P2 #3)", async () => {
    let serveRealChallengeDom = false;
    const { transport, calls } = makeTransport(() => {
      if (serveRealChallengeDom) {
        return {
          contentType: "text/html; charset=utf-8",
          text: `<html><head><title>Bot Verification</title></head><body>
            <form id="challenge-form" action="/__cf_chl_tk">
              <div class="cf-turnstile" data-sitekey="0x4AAAAAA"></div>
              <p>Please verify you are human to continue.</p>
            </form>
          </body></html>`,
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: `<html><head><title>verify you are human at DuckDuckGo</title></head><body>
          <div id="links" class="results">
            <div class="result">
              <h2 class="result__title"><a class="result__a" href="https://security.example.org/turnstile">Understanding Bot Checks</a></h2>
              <a class="result__snippet">How sites verify you are human with cf-turnstile or g-recaptcha after detected unusual traffic.</a>
            </div>
          </div>
        </body></html>`,
      };
    });

    const client = new FanoutClient({ transport, dom });

    const first = await client.webSearch("bot checks overview", {
      engines: "duckduckgo_extra",
      deepReadTopN: 0,
    });
    expect(first.engineOutcomes[0].ok).toBe(true);
    expect(first.results).toHaveLength(1);
    expect(first.results[0].snippet).toContain("verify you are human");
    expect(calls).toHaveLength(1);

    // Circuit breaker must remain closed for the next unrelated search
    const second = await client.webSearch("unrelated typescript query", {
      engines: "duckduckgo_extra",
      deepReadTopN: 0,
    });
    expect(second.engineOutcomes[0].ok).toBe(true);
    expect(second.results).toHaveLength(1);
    expect(calls).toHaveLength(2);

    // Real CAPTCHA widget DOM with zero result cards MUST still be detected and trip the circuit breaker
    serveRealChallengeDom = true;
    const challenged = await client.webSearch("blocked burst query", {
      engines: "duckduckgo_extra",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(challenged.engineOutcomes[0].ok).toBe(false);
    expect(challenged.engineOutcomes[0].error).toMatch(/Anti-bot challenge detected/i);
    const ddgHealth = client
      .getStatus()
      .enginesHealth.find((e) => e.id === "duckduckgo_extra")!;
    expect(ddgHealth.healthy).toBe(false);
    expect(ddgHealth.cooldownUntil).toBeGreaterThan(Date.now());
  });

  it("preserves literal underscores vs spaces inside quoted text so \"user id\" migration never collides with \"user_id\" migration (P2 #4)", async () => {
    expect(
      computeParaphraseSimilarity(
        extractQuerySignatureTokens('"user id" migration'),
        extractQuerySignatureTokens('"user_id" migration')
      )
    ).toBe(0);

    expect(
      computeParaphraseSimilarity(
        extractQuerySignatureTokens('-"user id" migration'),
        extractQuerySignatureTokens('-"user_id" migration')
      )
    ).toBe(0);

    expect(
      computeParaphraseSimilarity(
        extractQuerySignatureTokens('intitle:"user id" migration'),
        extractQuerySignatureTokens('intitle:"user_id" migration')
      )
    ).toBe(0);

    const { transport, calls } = makeTransport((req) => {
      const q = new URL(req.url).searchParams.get("srsearch") ?? "";
      return {
        text: JSON.stringify({
          query: {
            search: [
              {
                pageid: calls.length,
                title: q.includes('"user_id"') ? "Snake_Case Column Migration" : "Spaced Phrase Migration",
                snippet: q,
              },
            ],
          },
        }),
      };
    });

    const client = new FanoutClient({ transport, dom });

    const spaced = await client.webSearch('"user id" migration', {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(spaced.fromCache).toBe(false);
    expect(spaced.results[0].title).toBe("Spaced Phrase Migration — Wikipedia");
    expect(calls).toHaveLength(1);

    const underscored = await client.webSearch('"user_id" migration', {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(underscored.fromCache).toBe(false);
    expect(underscored.results[0].title).toBe("Snake_Case Column Migration — Wikipedia");
    expect(calls).toHaveLength(2);
  });

  it("extracts the full <pre> text across multiple sibling <code> elements and detects language from child elements (P2 #5)", async () => {
    const html = `<html><head><title>CLI Setup</title></head><body><article>
      <h1>CLI Setup</h1>
      <p>Run both commands sequentially in your project workspace directory to install dependencies and verify all checks pass cleanly.</p>
      <pre><code>npm install</code>\n<code class="language-bash">npm test</code></pre>
      <p>Explicit line-break elements between sibling code tags are also preserved cleanly:</p>
      <pre><code class="language-sh">npm run lint</code><br><code>npm run build</code></pre>
    </article></body></html>`;

    const { transport } = makeTransport(() => ({
      contentType: "text/html; charset=utf-8",
      text: html,
    }));

    const client = new FanoutClient({ transport, dom });
    const doc = await client.webFetch("https://example.org/cli-setup");

    expect(doc.markdown).toContain("```bash\nnpm install\nnpm test\n```");
    expect(doc.markdown).toContain("```sh\nnpm run lint\nnpm run build\n```");
  });

  it("uses the client's configured semanticCacheThreshold consistently for empty-search invalidation so threshold 1 does not evict shorter queries (P3 #6)", async () => {
    const { transport, calls } = makeTransport((req) => {
      const q = new URL(req.url).searchParams.get("srsearch") ?? "";
      return {
        text: JSON.stringify({
          query: {
            search:
              q === "bronze garden valve"
                ? [{ pageid: 1, title: "Bronze Garden Valve", snippet: "3/4-inch brass/bronze valve" }]
                : [],
          },
        }),
      };
    });

    const client = new FanoutClient({
      transport,
      dom,
      semanticCacheThreshold: 1,
    });

    const first = await client.webSearch("bronze garden valve", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(first.results).toHaveLength(1);
    expect(calls).toHaveLength(1);

    // Similarity between `bronze garden valve` (3 tokens) and `bronze garden valve diagram` (4 tokens) is 0.75 < 1
    const secondEmpty = await client.webSearch("bronze garden valve diagram", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(secondEmpty.results).toHaveLength(0);
    expect(calls).toHaveLength(2);

    // Repeating `bronze garden valve` must still hit the exact cache without a third provider request
    const thirdCached = await client.webSearch("bronze garden valve", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(thirdCached.fromCache).toBe(true);
    expect(thirdCached.results).toHaveLength(1);
    expect(calls).toHaveLength(2);
  });
});

describe("Thirteenth-pass review regressions (cross-client shared persistent storage ordering, late 410 Gone write-sequence guard, zero-leak retirement of ordering records, inline <code> adjacency inside <pre>, UTF-8 Bing redirect decoding)", () => {
  it("coordinates search ordering across separate clients and separate ChromeStorageCacheStore instances sharing persistent storage (P2 #1)", async () => {
    const backing = new Map<string, unknown>();
    const makeHandle = (): ChromeStorageAreaLike => ({
      async get(keys) {
        if (keys === null || keys === undefined) {
          return Object.fromEntries(backing.entries());
        }
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (backing.has(k)) out[k] = structuredClone(backing.get(k));
        }
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) {
          backing.set(k, structuredClone(v));
        }
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) backing.delete(k);
      },
    });

    const store1 = new ChromeStorageCacheStore("shared_order_ns:", makeHandle());
    const store2 = new ChromeStorageCacheStore("shared_order_ns:", makeHandle());

    let markClient1Entered!: () => void;
    const client1Entered = new Promise<void>((res) => {
      markClient1Entered = res;
    });
    let releaseClient1!: () => void;
    const client1Gate = new Promise<void>((res) => {
      releaseClient1 = res;
    });

    let totalCalls = 0;
    const transport1: FetchTransport = {
      name: "client1-delayed-transport",
      async request(req) {
        totalCalls += 1;
        markClient1Entered();
        await client1Gate;
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          finalUrl: req.url,
          contentType: "application/json; charset=utf-8",
          headers: {},
          text: JSON.stringify({
            query: {
              search: [{ pageid: 1, title: "Old Client1 Hit", snippet: "Stale data" }],
            },
          }),
          byteLength: 100,
          truncated: false,
          elapsedMs: 40,
        };
      },
    };

    const transport2: FetchTransport = {
      name: "client2-fast-transport",
      async request(req) {
        totalCalls += 1;
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          finalUrl: req.url,
          contentType: "application/json; charset=utf-8",
          headers: {},
          text: JSON.stringify({ query: { search: [] } }),
          byteLength: 32,
          truncated: false,
          elapsedMs: 2,
        };
      },
    };

    const client1 = new FanoutClient({ transport: transport1, dom, cache: store1 });
    const client2 = new FanoutClient({ transport: transport2, dom, cache: store2 });

    // Client 1 starts a search and pauses mid-flight
    const delayedSearch = client1.webSearch("shared storage item", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    await client1Entered;

    // Client 2 (using its own ChromeStorageCacheStore on the same namespace/storage) completes an empty refresh
    const emptyRefresh = await client2.webSearch("shared storage item", {
      engines: "wikipedia",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(emptyRefresh.results).toHaveLength(0);
    expect(totalCalls).toBe(2);

    // Client 1's older search finishes now; it must NOT write its old hit over Client 2's newer invalidation
    releaseClient1();
    const client1Result = await delayedSearch;
    expect(client1Result.results).toHaveLength(1);

    // Subsequent ordinary search on Client 2 must NOT return Client 1's old hit from shared storage
    const subsequent = await client2.webSearch("shared storage item", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(subsequent.fromCache).toBe(false);
    expect(subsequent.results).toHaveLength(0);
    expect(totalCalls).toBe(3);
  });

  it("prevents a late HTTP 410 Gone response from deleting a newer successful page refresh (P2 #2)", async () => {
    let markFirstEntered!: () => void;
    const firstEntered = new Promise<void>((res) => {
      markFirstEntered = res;
    });
    let releaseFirst410!: () => void;
    const first410Gate = new Promise<void>((res) => {
      releaseFirst410 = res;
    });

    let callCount = 0;
    const transport: FetchTransport = {
      name: "late-410-transport",
      async request(req) {
        callCount += 1;
        const myCall = callCount;
        if (myCall === 1) {
          markFirstEntered();
          await first410Gate;
          return {
            ok: false,
            status: 410,
            statusText: "Gone",
            finalUrl: req.url,
            contentType: "text/plain; charset=utf-8",
            headers: {},
            text: "Gone",
            byteLength: 4,
            truncated: false,
            elapsedMs: 45,
          };
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          finalUrl: req.url,
          contentType: "text/html; charset=utf-8",
          headers: {},
          text: "<html><head><title>Fresh Restored Copy</title></head><body><article><h1>Fresh Restored Copy</h1><p>Newly republished article body exceeding Readability character threshold so extraction caches cleanly.</p></article></body></html>",
          byteLength: 230,
          truncated: false,
          elapsedMs: 3,
        };
      },
    };

    const client = new FanoutClient({ transport, dom });

    // Older Request 1 starts and hangs before returning 410 Gone
    const older410Promise = client.webFetch("https://example.org/republished", {
      forceFresh: true,
    });
    await firstEntered;

    // Newer Request 2 runs and caches fresh text (`writeSeq = 2`)
    const newerFresh = await client.webFetch("https://example.org/republished", {
      forceFresh: true,
    });
    expect(newerFresh.title).toBe("Fresh Restored Copy");
    expect(callCount).toBe(2);

    // Older Request 1 now finishes with 410 Gone (`fetchSeq = 1 < writeSeq = 2`)
    releaseFirst410();
    await expect(older410Promise).rejects.toThrow(/HTTP 410 Gone/);

    // Next ordinary read MUST hit the fresh cached copy without making a third network request
    const cachedAfterLate410 = await client.webFetch("https://example.org/republished");
    expect(cachedAfterLate410.fromCache).toBe(true);
    expect(cachedAfterLate410.title).toBe("Fresh Restored Copy");
    expect(callCount).toBe(2);
  });

  it("retires search and page ordering records as soon as no older in-flight request remains so memory stays bounded (P2 #3)", async () => {
    const boundedCache = new MemoryCacheStore(3);
    const backing = new Map<string, unknown>();
    const persistentArea: ChromeStorageAreaLike = {
      async get(keys) {
        if (keys === null || keys === undefined) return Object.fromEntries(backing.entries());
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) if (backing.has(k)) out[k] = structuredClone(backing.get(k));
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) backing.set(k, structuredClone(v));
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) backing.delete(k);
      },
    };
    const persistentCache = new ChromeStorageCacheStore({
      namespace: "retire_test_ns:",
      storage: persistentArea,
      maxEntries: 3,
    });

    let holdSlowRequest = true;
    let markSlowEntered!: () => void;
    const slowEntered = new Promise<void>((res) => {
      markSlowEntered = res;
    });
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((res) => {
      releaseSlow = res;
    });

    const transport: FetchTransport = {
      name: "retire-test-transport",
      async request(req) {
        if (holdSlowRequest && req.url.includes("held-query")) {
          holdSlowRequest = false;
          markSlowEntered();
          await slowGate;
        }
        if (req.url.includes("wikipedia.org")) {
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            finalUrl: req.url,
            contentType: "application/json; charset=utf-8",
            headers: {},
            text: JSON.stringify({
              query: { search: [{ pageid: 1, title: "Hit", snippet: req.url }] },
            }),
            byteLength: 90,
            truncated: false,
            elapsedMs: 1,
          };
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          finalUrl: req.url,
          contentType: "text/html; charset=utf-8",
          headers: {},
          text: "<html><head><title>Doc</title></head><body><article><h1>Doc</h1><p>Readable document body exceeding threshold for testing ordering retirement.</p></article></body></html>",
          byteLength: 180,
          truncated: false,
          elapsedMs: 1,
        };
      },
    };

    const memClient = new FanoutClient({ transport, dom, cache: boundedCache });
    const persistClient = new FanoutClient({ transport, dom, cache: persistentCache });

    // Hold one older request in flight while issuing a burst of newer searches and fetches
    const heldPromise = memClient.webSearch("held-query", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    await slowEntered;

    for (let i = 0; i < 15; i++) {
      await memClient.webSearch(`distinct memory query ${i}`, {
        engines: "wikipedia",
        deepReadTopN: 0,
      });
      await memClient.webFetch(`https://example.org/mem-page-${i}`);
      await persistClient.webSearch(`distinct persistent query ${i}`, {
        engines: "wikipedia",
        deepReadTopN: 0,
      });
      await persistClient.webFetch(`https://example.org/persist-page-${i}`);
    }

    // While `heldPromise` is still in flight on `boundedCache`, newer records on `boundedCache` are actively tracked,
    // whereas `persistentCache` (which has zero in-flight requests) has already retired all records to 0!
    const whileHeldMem = getActiveOrderTrackingStats(boundedCache);
    expect(whileHeldMem.activeInFlight).toBe(1);
    expect(whileHeldMem.trackedKeys).toBeGreaterThan(0);

    const settledPersist = getActiveOrderTrackingStats(persistentCache);
    expect(settledPersist.activeInFlight).toBe(0);
    expect(settledPersist.trackedKeys).toBe(0);
    expect(settledPersist.trackedSearchScopes).toBe(0);
    expect(settledPersist.trackedUrls).toBe(0);
    expect(settledPersist.activeNamedDomains).toBe(0);

    // As soon as `heldPromise` finishes, `boundedCache` also retires 100% of ordering records to 0
    releaseSlow();
    await heldPromise;

    const afterDrainMem = getActiveOrderTrackingStats(boundedCache);
    expect(afterDrainMem.activeInFlight).toBe(0);
    expect(afterDrainMem.trackedKeys).toBe(0);
    expect(afterDrainMem.trackedSearchScopes).toBe(0);
    expect(afterDrainMem.trackedUrls).toBe(0);
  });

  it("preserves inline text adjacency across sibling <code> elements inside <pre> without splitting single-line statements (P2 #4)", async () => {
    const html = `<html><head><title>Counter</title></head><body><article>
      <h1>Counter</h1>
      <p>Incrementing an accumulator across two inline syntax-highlighted code tags inside a single pre block:</p>
      <pre><code class="language-js">total</code><code> += 1</code></pre>
      <p>Multi-line blocks using source newlines, br elements, or div wrappers continue to break lines cleanly:</p>
      <pre><code class="language-bash">npm install</code>\n<code>npm test</code></pre>
      <pre><code class="language-sh"><div>echo first</div><div>echo second</div></code></pre>
    </article></body></html>`;

    const { transport } = makeTransport(() => ({
      contentType: "text/html; charset=utf-8",
      text: html,
    }));

    const client = new FanoutClient({ transport, dom });
    const doc = await client.webFetch("https://example.org/inline-code-pre");

    expect(doc.markdown).toContain("```js\ntotal += 1\n```");
    expect(doc.markdown).not.toContain("total\n += 1");
    expect(doc.markdown).toContain("```bash\nnpm install\nnpm test\n```");
    expect(doc.markdown).toContain("```sh\necho first\necho second\n```");
  });

  it("decodes base64 Bing redirect destinations as UTF-8 so non-ASCII paths like /café are never double-encoded (P2 #5)", () => {
    const targetUtf8Url = "https://example.org/café?menu=crème";
    const utf8Bytes = new TextEncoder().encode(targetUtf8Url);
    let binary = "";
    for (const b of utf8Bytes) {
      binary += String.fromCharCode(b);
    }
    const b64Url = btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const bingRedirect = `https://www.bing.com/ck/a?!&&p=abc123&u=a1${b64Url}&ntb=1`;

    expect(unwrapSearchRedirectUrl(bingRedirect)).toBe(targetUtf8Url);
    expect(canonicalizeUrl(bingRedirect)).toBe(
      "https://example.org/caf%C3%A9?menu=cr%C3%A8me"
    );
    expect(canonicalizeUrl(bingRedirect)).not.toContain("%C3%83%C2%A9");
  });
});

describe("Fourteenth-pass review regressions (persistent write versions across process restart, expired ordering-lease write blocking, single-letter identifier signatures, independent storage backend isolation, fuseResultsWithRrf maxResults: 0)", () => {
  it("allocates monotonic persistent write versions across restarts and cache snapshots so forced refreshes replace pre-restart entries (P1 #1)", async () => {
    const makeAreaFromMap = (map: Map<string, unknown>): ChromeStorageAreaLike => ({
      async get(keys) {
        if (keys === null || keys === undefined) return Object.fromEntries(map.entries());
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) if (map.has(k)) out[k] = structuredClone(map.get(k));
        return out;
      },
      async set(items) {
        for (const [k, v] of Object.entries(items)) map.set(k, structuredClone(v));
      },
      async remove(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) map.delete(k);
      },
    });

    // Session 1: execute several requests so writeSeq advances well past 1, then snapshot storage
    const session1Map = new Map<string, unknown>();
    const session1Store = new ChromeStorageCacheStore(
      "restart_persist_ns:",
      makeAreaFromMap(session1Map)
    );
    const { transport: t1 } = makeTransport((req) => {
      if (req.url.includes("wikipedia.org")) {
        return {
          text: JSON.stringify({
            query: { search: [{ pageid: 1, title: "Old Pre-Restart Hit", snippet: "v1" }] },
          }),
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: "<html><head><title>Old Pre-Restart Page</title></head><body><article><h1>Old Pre-Restart Page</h1><p>Initial version of document stored before simulated Node process restart.</p></article></body></html>",
      };
    });
    const client1 = new FanoutClient({ transport: t1, dom, cache: session1Store });

    for (let i = 0; i < 4; i++) {
      await client1.webFetch(`https://example.org/warmup-${i}`);
    }
    await client1.webFetch("https://example.org/target-page");
    await client1.webSearch("restart query", { engines: "wikipedia", deepReadTopN: 0 });

    const fullSnapshotJson = JSON.stringify(Object.fromEntries(session1Map.entries()));

    // Also test a legacy/hand-loaded snapshot that lacks `__fanout_meta__:clock` while entries still carry `writeSeq > 1`
    const legacySnapshotObj = JSON.parse(fullSnapshotJson) as Record<string, unknown>;
    delete legacySnapshotObj["__fanout_meta__:clock"];
    const legacySnapshotJson = JSON.stringify(legacySnapshotObj);

    const g = globalThis as unknown as Record<symbol, unknown>;
    const orderRegSym = Symbol.for("argon.fanout.cacheOrderRegistry");
    const metaLockSym = Symbol.for("argon.fanout.metaClockBootstrapLock");
    const savedOrderReg = g[orderRegSym];
    const savedMetaLock = g[metaLockSym];

    try {
      for (const snapJson of [fullSnapshotJson, legacySnapshotJson]) {
        // Simulate a brand-new Node process: clear global ordering state and reload modules fresh
        delete g[orderRegSym];
        delete g[metaLockSym];
        vi.resetModules();
        const freshMod = await import("../src/index.js");

        const restoredMap = new Map<string, unknown>(
          Object.entries(JSON.parse(snapJson) as Record<string, unknown>)
        );
        const restoredStore = new freshMod.ChromeStorageCacheStore(
          "restart_persist_ns:",
          makeAreaFromMap(restoredMap)
        );

        let session2Calls = 0;
        const { transport: t2 } = makeTransport((req) => {
          session2Calls += 1;
          if (req.url.includes("wikipedia.org")) {
            return {
              text: JSON.stringify({
                query: {
                  search: [{ pageid: 2, title: "Fresh Post-Restart Hit", snippet: "v2" }],
                },
              }),
            };
          }
          return {
            contentType: "text/html; charset=utf-8",
            text: "<html><head><title>Fresh Post-Restart Page</title></head><body><article><h1>Fresh Post-Restart Page</h1><p>Updated document version fetched via forceFresh in the newly restarted process.</p></article></body></html>",
          };
        });

        const client2 = new freshMod.FanoutClient({
          transport: t2,
          dom,
          cache: restoredStore,
        });

        // Forced page refresh returns Fresh, and the NEXT ordinary fetch must ALSO return Fresh from cache (never Old)
        const forcedDoc = await client2.webFetch("https://example.org/target-page", {
          forceFresh: true,
        });
        expect(forcedDoc.fromCache).toBe(false);
        expect(forcedDoc.title).toBe("Fresh Post-Restart Page");
        expect(session2Calls).toBe(1);

        const nextOrdinaryDoc = await client2.webFetch("https://example.org/target-page");
        expect(nextOrdinaryDoc.fromCache).toBe(true);
        expect(nextOrdinaryDoc.title).toBe("Fresh Post-Restart Page");
        expect(session2Calls).toBe(1);

        // Forced search refresh likewise replaces the pre-restart cached search entry
        const forcedSearch = await client2.webSearch("restart query", {
          engines: "wikipedia",
          deepReadTopN: 0,
          forceFresh: true,
        });
        expect(forcedSearch.fromCache).toBe(false);
        expect(forcedSearch.results[0].title).toBe("Fresh Post-Restart Hit — Wikipedia");
        expect(session2Calls).toBe(2);

        const nextOrdinarySearch = await client2.webSearch("restart query", {
          engines: "wikipedia",
          deepReadTopN: 0,
        });
        expect(nextOrdinarySearch.fromCache).toBe(true);
        expect(nextOrdinarySearch.results[0].title).toBe("Fresh Post-Restart Hit — Wikipedia");
        expect(session2Calls).toBe(2);
      }
    } finally {
      g[orderRegSym] = savedOrderReg;
      g[metaLockSym] = savedMetaLock;
    }
  });

  it("prevents a delayed request whose ordering lease expired from writing or invalidating cache entries (P2 #2)", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-10T10:00:00Z"));

      let markFirstEntered!: () => void;
      const firstEntered = new Promise<void>((res) => {
        markFirstEntered = res;
      });
      let releaseFirst!: () => void;
      const firstGate = new Promise<void>((res) => {
        releaseFirst = res;
      });

      let callNum = 0;
      const transport: FetchTransport = {
        name: "lease-expiry-transport",
        async request(req) {
          callNum += 1;
          if (callNum === 1) {
            markFirstEntered();
            await firstGate;
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              finalUrl: req.url,
              contentType: "application/json; charset=utf-8",
              headers: {},
              text: JSON.stringify({
                query: {
                  search: [{ pageid: 1, title: "Stale Expired-Lease Hit", snippet: "Old" }],
                },
              }),
              byteLength: 100,
              truncated: false,
              elapsedMs: 100,
            };
          }
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            finalUrl: req.url,
            contentType: "application/json; charset=utf-8",
            headers: {},
            text: JSON.stringify({ query: { search: [] } }),
            byteLength: 32,
            truncated: false,
            elapsedMs: 2,
          };
        },
      };

      const client = new FanoutClient({ transport, dom });

      const firstPromise = client.webSearch("expired lease item", {
        engines: "wikipedia",
        deepReadTopN: 0,
      });
      await firstEntered;

      // Advance simulated clock past the 5-minute ordering lease
      vi.advanceTimersByTime(6 * 60 * 1000);

      // Complete a newer empty refresh
      const newerRefresh = await client.webSearch("expired lease item", {
        engines: "wikipedia",
        deepReadTopN: 0,
        forceFresh: true,
      });
      expect(newerRefresh.results).toHaveLength(0);
      expect(callNum).toBe(2);

      // Release the first request (whose ordering ticket has expired); it must NOT write its stale hit
      releaseFirst();
      const firstResult = await firstPromise;
      expect(firstResult.results).toHaveLength(1);

      const thirdRead = await client.webSearch("expired lease item", {
        engines: "wikipedia",
        deepReadTopN: 0,
      });
      expect(thirdRead.fromCache).toBe(false);
      expect(thirdRead.results).toHaveLength(0);
      expect(callNum).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves standalone single-letter identifiers so vitamin B sources never collides with vitamin D sources (P2 #3)", async () => {
    for (const [qA, qB] of [
      ["vitamin B sources", "vitamin D sources"],
      ["vitamin A sources", "vitamin D sources"],
      ["vitamin a sources", "vitamin b sources"],
      ["best natural dietary food sources of vitamin B", "best natural dietary food sources of vitamin D"],
      ["C programming language", "R programming language"],
      ["USB A connector", "USB C connector"],
      ["hepatitis A vaccine", "hepatitis B vaccine"],
    ] as const) {
      expect(
        computeParaphraseSimilarity(
          extractQuerySignatureTokens(qA),
          extractQuerySignatureTokens(qB)
        )
      ).toBe(0);
    }

    // Genuine paraphrases sharing the SAME single-letter identifier continue to match
    expect(
      computeParaphraseSimilarity(
        extractQuerySignatureTokens("vitamin B sources"),
        extractQuerySignatureTokens("sources of vitamin B")
      )
    ).toBeGreaterThanOrEqual(0.75);

    const { transport, calls } = makeTransport((req) => {
      const q = new URL(req.url).searchParams.get("srsearch") ?? "";
      return {
        text: JSON.stringify({
          query: {
            search: [
              {
                pageid: calls.length,
                title: q.includes("vitamin D") ? "Cholecalciferol Foods" : "Cobalamin & Folate Foods",
                snippet: q,
              },
            ],
          },
        }),
      };
    });

    const client = new FanoutClient({ transport, dom });

    const vitB = await client.webSearch("vitamin B sources", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(vitB.fromCache).toBe(false);
    expect(vitB.results[0].title).toBe("Cobalamin & Folate Foods — Wikipedia");
    expect(calls).toHaveLength(1);

    const vitD = await client.webSearch("vitamin D sources", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(vitD.fromCache).toBe(false);
    expect(vitD.results[0].title).toBe("Cholecalciferol Foods — Wikipedia");
    expect(calls).toHaveLength(2);
  });

  it("isolates request ordering across independent storage backends even when their namespace names match (P3 #4)", async () => {
    const makeIndependentBackend = (): ChromeStorageAreaLike => {
      const map = new Map<string, unknown>();
      return {
        async get(keys) {
          if (keys === null || keys === undefined) return Object.fromEntries(map.entries());
          const list = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const k of list) if (map.has(k)) out[k] = structuredClone(map.get(k));
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) map.set(k, structuredClone(v));
        },
        async remove(keys) {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) map.delete(k);
        },
      };
    };

    const storeA = new ChromeStorageCacheStore("identical_ns:", makeIndependentBackend());
    const storeB = new ChromeStorageCacheStore("identical_ns:", makeIndependentBackend());

    let markAEntered!: () => void;
    const aEntered = new Promise<void>((res) => {
      markAEntered = res;
    });
    let releaseA!: () => void;
    const aGate = new Promise<void>((res) => {
      releaseA = res;
    });

    let callsA = 0;
    const transportA: FetchTransport = {
      name: "backend-a-transport",
      async request(req) {
        callsA += 1;
        if (callsA === 1) {
          markAEntered();
          await aGate;
        }
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          finalUrl: req.url,
          contentType: "application/json; charset=utf-8",
          headers: {},
          text: JSON.stringify({
            query: { search: [{ pageid: 1, title: "Store A Valid Hit", snippet: "Isolated" }] },
          }),
          byteLength: 96,
          truncated: false,
          elapsedMs: 10,
        };
      },
    };

    let callsB = 0;
    const transportB: FetchTransport = {
      name: "backend-b-transport",
      async request(req) {
        callsB += 1;
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          finalUrl: req.url,
          contentType: "application/json; charset=utf-8",
          headers: {},
          text: JSON.stringify({ query: { search: [] } }),
          byteLength: 32,
          truncated: false,
          elapsedMs: 1,
        };
      },
    };

    const clientA = new FanoutClient({ transport: transportA, dom, cache: storeA });
    const clientB = new FanoutClient({ transport: transportB, dom, cache: storeB });

    const searchAPromise = clientA.webSearch("isolated catalog entry", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    await aEntered;

    // Empty refresh in independent storeB must NOT suppress storeA's valid cache write
    const emptyB = await clientB.webSearch("isolated catalog entry", {
      engines: "wikipedia",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(emptyB.results).toHaveLength(0);
    expect(callsB).toBe(1);

    releaseA();
    const firstA = await searchAPromise;
    expect(firstA.results).toHaveLength(1);
    expect(callsA).toBe(1);

    // Repeating the query in clientA must serve from storeA's cache without another provider call
    const cachedA = await clientA.webSearch("isolated catalog entry", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(cachedA.fromCache).toBe(true);
    expect(cachedA.results[0].title).toBe("Store A Valid Hit — Wikipedia");
    expect(callsA).toBe(1);
  });

  it("honors maxResults: 0 as an empty result set in fuseResultsWithRrf (P3 #5)", () => {
    const sampleHit: RawEngineHit = {
      engine: "wikipedia",
      rank: 1,
      url: "https://en.wikipedia.org/wiki/Quorum",
      title: "Quorum",
      snippet: "Distributed consensus quorum",
      category: "encyclopedia",
    };

    expect(fuseResultsWithRrf([sampleHit], { maxResults: 0 })).toEqual([]);
    expect(fuseResultsWithRrf([sampleHit], { maxResults: 1 })).toHaveLength(1);
    expect(fuseResultsWithRrf([sampleHit])).toHaveLength(1);
  });
});

describe("Fifteenth-pass review regressions (cross-worker invalidation & ordering across separate Node worker_threads sharing one storage backend)", () => {
  it("prevents an older worker from resurrecting stale search hits or 410-removed pages after a newer worker invalidates them, and retires worker ledgers cleanly", async () => {
    const workerHarnessTs = `
      import { parentPort, workerData } from "node:worker_threads";
      import { ChromeStorageCacheStore, FanoutClient, IsomorphicDomParser } from "./src/index.ts";
      import { DOMParser as LinkedomDOMParser } from "linkedom";

      const storagePort = workerData.storagePort;
      let nextRpcId = 1;
      const pendingRpc = new Map();

      storagePort.on("message", (msg) => {
        const waiter = pendingRpc.get(msg.id);
        if (!waiter) return;
        pendingRpc.delete(msg.id);
        if (msg.error) waiter.reject(new Error(msg.error));
        else waiter.resolve(msg.result);
      });

      function callStorage(op, payload) {
        const id = nextRpcId++;
        return new Promise((resolveRpc, rejectRpc) => {
          pendingRpc.set(id, { resolve: resolveRpc, reject: rejectRpc });
          storagePort.postMessage({ id, op, payload });
        });
      }

      const sharedArea = {
        get: (keys) => callStorage("get", keys ?? null),
        set: (items) => callStorage("set", items),
        remove: (keys) => callStorage("remove", keys),
      };

      const store = new ChromeStorageCacheStore("multi_worker_ns:", sharedArea);
      const dom = new IsomorphicDomParser(LinkedomDOMParser);

      const heldGates = new Map();

      const transport = {
        name: "worker-rpc-transport",
        async request(req) {
          const plan = currentPlan;
          plan.callCount += 1;
          if (plan.holdGateId) {
            const gateId = plan.holdGateId;
            plan.holdGateId = null;
            let releaseFn;
            const gate = new Promise((r) => { releaseFn = r; });
            heldGates.set(gateId, releaseFn);
            parentPort.postMessage({ type: "entered", gateId });
            await gate;
          }

          if (plan.mode === "search_hit") {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              finalUrl: req.url,
              contentType: "application/json; charset=utf-8",
              headers: {},
              text: JSON.stringify({
                query: { search: [{ pageid: 1, title: plan.title, snippet: plan.title }] },
              }),
              byteLength: 100,
              truncated: false,
              elapsedMs: 5,
            };
          }
          if (plan.mode === "search_empty") {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              finalUrl: req.url,
              contentType: "application/json; charset=utf-8",
              headers: {},
              text: JSON.stringify({ query: { search: [] } }),
              byteLength: 32,
              truncated: false,
              elapsedMs: 2,
            };
          }
          if (plan.mode === "page_ok") {
            const html = "<html><head><title>" + plan.title + "</title></head><body><article><h1>" + plan.title + "</h1><p>Full readable body text exceeding the character threshold for cross-worker cache verification.</p></article></body></html>";
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              finalUrl: req.url,
              contentType: "text/html; charset=utf-8",
              headers: {},
              text: html,
              byteLength: html.length,
              truncated: false,
              elapsedMs: 3,
            };
          }
          return {
            ok: false,
            status: 410,
            statusText: "Gone",
            finalUrl: req.url,
            contentType: "text/plain; charset=utf-8",
            headers: {},
            text: "Gone",
            byteLength: 4,
            truncated: false,
            elapsedMs: 2,
          };
        },
      };

      let currentPlan = { mode: "search_empty", title: "", holdGateId: null, callCount: 0 };
      const client = new FanoutClient({ transport, dom, cache: store });

      parentPort.on("message", async (cmd) => {
        if (cmd.action === "release") {
          const fn = heldGates.get(cmd.gateId);
          heldGates.delete(cmd.gateId);
          if (fn) fn();
          return;
        }

        currentPlan = {
          mode: cmd.mode,
          title: cmd.title ?? "",
          holdGateId: cmd.holdGateId ?? null,
          callCount: 0,
        };

        try {
          if (cmd.op === "search") {
            const res = await client.webSearch(cmd.query, {
              engines: "wikipedia",
              deepReadTopN: 0,
              forceFresh: Boolean(cmd.forceFresh),
            });
            parentPort.postMessage({
              type: "done",
              reqId: cmd.reqId,
              ok: true,
              fromCache: res.fromCache,
              titles: res.results.map((r) => r.title),
              providerCalls: currentPlan.callCount,
            });
          } else {
            const doc = await client.webFetch(cmd.url, {
              forceFresh: Boolean(cmd.forceFresh),
            });
            parentPort.postMessage({
              type: "done",
              reqId: cmd.reqId,
              ok: true,
              fromCache: doc.fromCache,
              title: doc.title,
              providerCalls: currentPlan.callCount,
            });
          }
        } catch (err) {
          parentPort.postMessage({
            type: "done",
            reqId: cmd.reqId,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            providerCalls: currentPlan.callCount,
          });
        }
      });
    `;

    const bundled = await esbuildBuild({
      stdin: {
        contents: workerHarnessTs,
        resolveDir: process.cwd(),
        loader: "ts",
      },
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
    });
    const workerCode = bundled.outputFiles[0].text;

    const sharedBacking = new Map<string, unknown>();
    const attachStorageHost = (port: MessageChannel["port1"]): void => {
      port.on("message", (msg: { id: number; op: string; payload: unknown }) => {
        try {
          if (msg.op === "get") {
            const keys = msg.payload as string | string[] | null;
            if (keys === null || keys === undefined) {
              port.postMessage({ id: msg.id, result: Object.fromEntries(sharedBacking.entries()) });
              return;
            }
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (sharedBacking.has(k)) out[k] = structuredClone(sharedBacking.get(k));
            }
            port.postMessage({ id: msg.id, result: out });
          } else if (msg.op === "set") {
            for (const [k, v] of Object.entries(msg.payload as Record<string, unknown>)) {
              sharedBacking.set(k, structuredClone(v));
            }
            port.postMessage({ id: msg.id, result: undefined });
          } else if (msg.op === "remove") {
            const keys = msg.payload as string | string[];
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) sharedBacking.delete(k);
            port.postMessage({ id: msg.id, result: undefined });
          }
        } catch (e) {
          port.postMessage({
            id: msg.id,
            error: e instanceof Error ? e.message : String(e),
          });
        }
      });
    };

    const spawnTestWorker = () => {
      const ch = new MessageChannel();
      attachStorageHost(ch.port1);
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: { storagePort: ch.port2 },
        transferList: [ch.port2],
      });

      let reqSeq = 1;
      const doneWaiters = new Map<number, (v: Record<string, unknown>) => void>();
      const gateWaiters = new Map<string, () => void>();

      worker.on("message", (msg: Record<string, unknown>) => {
        if (msg.type === "entered" && typeof msg.gateId === "string") {
          const gw = gateWaiters.get(msg.gateId);
          gateWaiters.delete(msg.gateId);
          gw?.();
        } else if (msg.type === "done" && typeof msg.reqId === "number") {
          const dw = doneWaiters.get(msg.reqId);
          doneWaiters.delete(msg.reqId);
          dw?.(msg);
        }
      });

      return {
        worker,
        port: ch.port1,
        sendCmd(
          cmd: Record<string, unknown>,
          holdGateId?: string
        ): {
          entered: Promise<void>;
          done: Promise<Record<string, unknown>>;
        } {
          const reqId = reqSeq++;
          const entered = holdGateId
            ? new Promise<void>((r) => gateWaiters.set(holdGateId, r))
            : Promise.resolve();
          const done = new Promise<Record<string, unknown>>((r) =>
            doneWaiters.set(reqId, r)
          );
          worker.postMessage({ ...cmd, reqId, holdGateId });
          return { entered, done };
        },
        release(gateId: string): void {
          worker.postMessage({ action: "release", gateId });
        },
      };
    };

    const w1 = spawnTestWorker();
    const w2 = spawnTestWorker();

    try {
      // Case 1: Search returned a replacement hit across workers -> next ordinary read returns replacement from cache
      const c1Slow = w1.sendCmd(
        { op: "search", query: "worker replacement query", mode: "search_hit", title: "Old Worker1 Hit" },
        "g_replace"
      );
      await c1Slow.entered;

      const c1Refresh = await w2.sendCmd({
        op: "search",
        query: "worker replacement query",
        mode: "search_hit",
        title: "Replacement Worker2 Hit",
        forceFresh: true,
      }).done;
      expect(c1Refresh.titles).toEqual(["Replacement Worker2 Hit — Wikipedia"]);

      w1.release("g_replace");
      await c1Slow.done;

      const c1NextRead = await w2.sendCmd({
        op: "search",
        query: "worker replacement query",
        mode: "search_empty",
      }).done;
      expect(c1NextRead.fromCache).toBe(true);
      expect(c1NextRead.providerCalls).toBe(0);
      expect(c1NextRead.titles).toEqual(["Replacement Worker2 Hit — Wikipedia"]);

      // Case 2: Search returned zero hits across workers -> older worker must NOT write stale hit back!
      // Seed an initial cached hit first so Worker 2's refresh actually removes an existing cached value too
      await w2.sendCmd({
        op: "search",
        query: "worker zero hit query",
        mode: "search_hit",
        title: "Seeded Old Hit",
      }).done;

      const c2Slow = w1.sendCmd(
        {
          op: "search",
          query: "worker zero hit query",
          mode: "search_hit",
          title: "Stale Late Worker1 Hit",
          forceFresh: true,
        },
        "g_empty"
      );
      await c2Slow.entered;

      const c2EmptyRefresh = await w2.sendCmd({
        op: "search",
        query: "worker zero hit query",
        mode: "search_empty",
        forceFresh: true,
      }).done;
      expect(c2EmptyRefresh.titles).toEqual([]);

      w1.release("g_empty");
      const c2SlowDone = await c2Slow.done;
      expect(c2SlowDone.titles).toEqual(["Stale Late Worker1 Hit — Wikipedia"]);

      const c2NextRead = await w2.sendCmd({
        op: "search",
        query: "worker zero hit query",
        mode: "search_empty",
      }).done;
      expect(c2NextRead.fromCache).toBe(false);
      expect(c2NextRead.providerCalls).toBe(1);
      expect(c2NextRead.titles).toEqual([]);

      // Case 3: Page fetch returned 410 Gone across workers -> older worker must NOT write stale page back!
      await w2.sendCmd({
        op: "fetch",
        url: "https://example.org/worker-page",
        mode: "page_ok",
        title: "Seeded Old Page",
      }).done;

      const c3Slow = w1.sendCmd(
        {
          op: "fetch",
          url: "https://example.org/worker-page",
          mode: "page_ok",
          title: "Stale Late Worker1 Page",
          forceFresh: true,
        },
        "g_410"
      );
      await c3Slow.entered;

      const c3GoneRefresh = await w2.sendCmd({
        op: "fetch",
        url: "https://example.org/worker-page",
        mode: "page_410",
        forceFresh: true,
      }).done;
      expect(c3GoneRefresh.ok).toBe(false);
      expect(String(c3GoneRefresh.error)).toMatch(/HTTP 410 Gone/);

      w1.release("g_410");
      const c3SlowDone = await c3Slow.done;
      expect(c3SlowDone.ok).toBe(true);

      const c3NextRead = await w2.sendCmd({
        op: "fetch",
        url: "https://example.org/worker-page",
        mode: "page_410",
      }).done;
      expect(c3NextRead.ok).toBe(false);
      expect(c3NextRead.providerCalls).toBe(1);
      expect(String(c3NextRead.error)).toMatch(/HTTP 410 Gone/);

      // All transient worker ledger keys must be retired once in-flight requests drain across both workers
      const lingeringWorkerLedgers = Array.from(sharedBacking.keys()).filter((k) =>
        k.startsWith("__fanout_meta__:worker:")
      );
      expect(lingeringWorkerLedgers).toEqual([]);
    } finally {
      w1.port.close();
      w2.port.close();
      await Promise.all([w1.worker.terminate(), w2.worker.terminate()]);
    }
  });
});

describe("RustXNG Feature 1: SSRF private-network & redirect-hop guard", () => {
  it("blocks loopback, RFC 1918 LAN, cloud IMDS, CGNAT, IPv4-mapped IPv6, and intranet hosts while permitting public domains", () => {
    const blockedUrls = [
      "http://127.0.0.1:8080/admin",
      "http://localhost:3000/api",
      "http://sub.localhost/secret",
      "http://0.0.0.0/",
      "http://10.0.0.5/internal",
      "http://172.16.0.1/router",
      "http://172.31.255.254/router",
      "http://192.168.1.100/config",
      "http://169.254.169.254/latest/meta-data/",
      "http://100.64.12.34/cgnat",
      "http://[::1]:8080/",
      "http://[::ffff:127.0.0.1]/mapped-loopback",
      "http://[::ffff:169.254.169.254]/mapped-imds",
      "http://[fe80::1]/link-local",
      "http://[fd12:3456:789a::1]/ula",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://printer.local/status",
      "http://auth.corp.internal/token",
      "http://intranet-fileserver/share",
    ];
    for (const u of blockedUrls) {
      expect(() => assertSafePublicHttpUrl(u), `expected ${u} to be blocked`).toThrow(
        SsrfBlockedError
      );
    }

    // Boundary check: 172.15.255.255 and 172.32.0.1 are public IPv4 outside 172.16.0.0/12
    expect(isPrivateOrReservedHost("172.15.255.255")).toBe(false);
    expect(isPrivateOrReservedHost("172.32.0.1")).toBe(false);
    expect(isPrivateOrReservedHost("100.128.0.1")).toBe(false);
    expect(() => assertSafePublicHttpUrl("https://developer.mozilla.org/en-US/")).not.toThrow();
    expect(() =>
      assertSafePublicHttpUrl("http://printer.local/status", {
        allowedHosts: ["printer.local"],
      })
    ).not.toThrow();
  });

  it("blocks HTTP 302 redirect hops from a public URL to 127.0.0.1 before contacting the private target, strips cross-origin auth headers, and enforces dnsLookup rebinding protection", async () => {
    const contactedUrls: Array<{ url: string; headers: Record<string, string> }> = [];
    const customFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const urlStr = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs = (init?.headers ?? {}) as Record<string, string>;
      contactedUrls.push({ url: urlStr, headers: { ...hdrs } });

      if (urlStr === "https://public.example.org/bounce-to-private") {
        return new Response("", {
          status: 302,
          headers: { location: "http://127.0.0.1:9200/_cluster/health" },
        });
      }
      if (urlStr === "https://public.example.org/bounce-to-cdn") {
        return new Response("", {
          status: 302,
          headers: { location: "https://cdn.example.net/article" },
        });
      }
      if (urlStr === "https://cdn.example.net/article") {
        return new Response(
          "<html><head><title>CDN Article</title></head><body><article><h1>CDN Article</h1><p>Public content delivered safely after cross-origin redirect.</p></article></body></html>",
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          }
        );
      }
      return new Response("Should never reach private network!", { status: 200 });
    }) as typeof fetch;

    const nativeTransport = new NativeFetchTransport(customFetch);

    // 1. Public -> 127.0.0.1 redirect MUST throw SsrfBlockedError and NEVER invoke fetch() on 127.0.0.1
    await expect(
      nativeTransport.request({ url: "https://public.example.org/bounce-to-private" })
    ).rejects.toThrow(SsrfBlockedError);
    expect(contactedUrls.map((c) => c.url)).toEqual([
      "https://public.example.org/bounce-to-private",
    ]);

    // 2. Public -> Public cross-origin redirect succeeds and strips Authorization / Cookie headers on hop
    contactedUrls.length = 0;
    const okRes = await nativeTransport.request({
      url: "https://public.example.org/bounce-to-cdn",
      headers: { Authorization: "Bearer secret", Cookie: "sid=123" },
    });
    expect(okRes.status).toBe(200);
    expect(okRes.finalUrl).toBe("https://cdn.example.net/article");
    expect(contactedUrls).toHaveLength(2);
    expect(contactedUrls[0].headers.Authorization).toBe("Bearer secret");
    expect(contactedUrls[1].headers.Authorization).toBeUndefined();
    expect(contactedUrls[1].headers.Cookie).toBeUndefined();

    // 3. DNS-rebinding hook blocks public-looking hostname that resolves to 169.254.169.254 before fetch() runs
    contactedUrls.length = 0;
    const dnsProtectedClient = new FanoutClient({
      dom,
      transport: new NativeFetchTransport(customFetch, {
        dnsLookup: async (host) =>
          host === "rebind.attacker.example" ? ["169.254.169.254"] : ["93.184.216.34"],
      }),
      dnsLookup: async (host) =>
        host === "rebind.attacker.example" ? ["169.254.169.254"] : ["93.184.216.34"],
    });
    await expect(
      dnsProtectedClient.webFetch("https://rebind.attacker.example/steal")
    ).rejects.toThrow(SsrfBlockedError);
    expect(contactedUrls).toHaveLength(0);
  });

  it("filters private/loopback URLs out of search hits by default, invalidates cached pages that begin redirecting to private IPs, and allows opt-in via allowPrivateNetworks", async () => {
    let redirectToLoopback = false;
    const { transport, calls } = makeTransport((req) => ({
      contentType: "text/html; charset=utf-8",
      finalUrl: redirectToLoopback ? "http://127.0.0.1:8000/private" : req.url,
      text: "<html><head><title>Mutable Page</title></head><body><article><h1>Mutable Page</h1><p>Initial public version of the page before upstream redirect changes.</p></article></body></html>",
    }));

    const customEngine: EngineDefinition = {
      id: "marginalia",
      label: "Custom Mixed Engine",
      kind: "open_api",
      categories: ["general"],
      weight: 1,
      agentSafe: true,
      requiresKey: false,
      supportsSafeSearch: false,
      async search(): Promise<RawEngineHit[]> {
        return [
          {
            engine: "marginalia",
            rank: 1,
            url: "http://192.168.1.1/router-login",
            title: "Private Router",
            snippet: "Internal admin",
            category: "general",
          },
          {
            engine: "marginalia",
            rank: 2,
            url: "https://docs.example.org/guide",
            title: "Public Guide",
            snippet: "Safe public documentation",
            category: "general",
          },
        ];
      },
    };

    const client = new FanoutClient({ transport, dom, extraEngines: [customEngine] });

    // Private search hit is filtered out automatically
    const searchRes = await client.webSearch("router guide", {
      engines: "marginalia",
      deepReadTopN: 0,
    });
    expect(searchRes.results.map((r) => r.url)).toEqual(["https://docs.example.org/guide"]);

    // Explicit allowPrivateNetworks: true retains private LAN hit when deliberately querying LAN docs
    const lanSearch = await client.webSearch("router guide", {
      engines: "marginalia",
      deepReadTopN: 0,
      allowPrivateNetworks: true,
    });
    expect(lanSearch.results).toHaveLength(2);

    // Cache public page, then simulate forced refresh redirecting to 127.0.0.1 -> must invalidate cached copy!
    const initialDoc = await client.webFetch("https://docs.example.org/mutable");
    expect(initialDoc.title).toBe("Mutable Page");
    expect(calls).toHaveLength(1);

    redirectToLoopback = true;
    await expect(
      client.webFetch("https://docs.example.org/mutable", { forceFresh: true })
    ).rejects.toThrow(SsrfBlockedError);
    expect(calls).toHaveLength(2);

    // Subsequent ordinary fetch MUST NOT return the invalidated pre-redirect cached page!
    await expect(client.webFetch("https://docs.example.org/mutable")).rejects.toThrow(
      SsrfBlockedError
    );
    expect(calls).toHaveLength(3);
  });
});

describe("RustXNG Feature 4: RFC 9309 robots.txt compliance", () => {
  it("enforces RFC 9309 specific user-agent precedence, wildcard/end-anchor longest-match-wins with Allow tie-break, Crawl-delay, and Sitemap extraction", () => {
    const robotsTxt = [
      "User-agent: *",
      "Disallow: /",
      "Crawl-delay: 10",
      "",
      "User-agent: FanoutBot/1.0",
      "Disallow: /docs",
      "Allow: /docs/public",
      "Disallow: /*.pdf$",
      "Allow: /equal-tie",
      "Disallow: /equal-tie",
      "Crawl-delay: 2",
      "",
      "Sitemap: https://docs.example.org/sitemap.xml",
    ].join("\n");

    const parsed = parseRobotsTxt(robotsTxt);
    expect(parsed.sitemaps).toEqual(["https://docs.example.org/sitemap.xml"]);

    // Specific group `fanoutbot` overrides `*` (so `/` is allowed even though `*` disallowed `/`)
    expect(evaluateRobotsTxt(parsed, "/", "FanoutBot").allowed).toBe(true);
    expect(evaluateRobotsTxt(parsed, "/docs/secret", "FanoutBot").allowed).toBe(false);
    // Longest match wins: `/docs/public` (12) beats `/docs` (5)
    expect(evaluateRobotsTxt(parsed, "/docs/public/intro", "FanoutBot").allowed).toBe(true);
    // Wildcard + `$` end-anchor blocks `.pdf` at end of URL but allows `.pdf-guide`
    expect(evaluateRobotsTxt(parsed, "/guides/spec.pdf", "FanoutBot").allowed).toBe(false);
    expect(evaluateRobotsTxt(parsed, "/guides/spec.pdf-guide", "FanoutBot").allowed).toBe(true);
    // RFC 9309 §2.2.2 pattern-length specificity: `Allow: /docs/public` (12 octets) beats `Disallow: /*.pdf$` (7 octets)
    expect(evaluateRobotsTxt(parsed, "/docs/public/spec.pdf", "FanoutBot").allowed).toBe(true);
    // Equal pattern length tie-break: Allow wins over Disallow per RFC 9309 §2.2.2
    expect(evaluateRobotsTxt(parsed, "/equal-tie", "FanoutBot").allowed).toBe(true);
    expect(evaluateRobotsTxt(parsed, "/", "FanoutBot").crawlDelaySeconds).toBe(2);

    // Unlisted user-agent falls back to `*`
    expect(evaluateRobotsTxt(parsed, "/about", "OtherCrawler").allowed).toBe(false);
  });

  it("blocks disallowed URLs in webFetch when respectRobotsTxt is enabled, permits 404 robots.txt, and fails closed on 503 robots.txt", async () => {
    let robotsStatus = 200;
    const { transport, calls } = makeTransport((req) => {
      if (req.url.endsWith("/robots.txt")) {
        return {
          status: robotsStatus,
          statusText: robotsStatus === 200 ? "OK" : robotsStatus === 404 ? "Not Found" : "Service Unavailable",
          contentType: "text/plain; charset=utf-8",
          text:
            robotsStatus === 200
              ? "User-agent: fanoutjs\nDisallow: /private/\nAllow: /public/\n"
              : "",
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: "<html><head><title>Allowed Page</title></head><body><article><h1>Allowed Page</h1><p>Public article body permitted by origin robots.txt policy.</p></article></body></html>",
      };
    });

    const client = new FanoutClient({ transport, dom });

    // Disallowed path throws RobotsBlockedError BEFORE fetching `/private/report`
    await expect(
      client.webFetch("https://siteA.example.org/private/report", { respectRobotsTxt: true })
    ).rejects.toThrow(RobotsBlockedError);
    expect(calls).toEqual(["https://sitea.example.org/robots.txt"]);

    // Allowed path reuses cached origin robots.txt and fetches the page
    const allowedDoc = await client.webFetch("https://siteA.example.org/public/guide", {
      respectRobotsTxt: true,
    });
    expect(allowedDoc.title).toBe("Allowed Page");
    expect(calls).toEqual([
      "https://sitea.example.org/robots.txt",
      "https://sitea.example.org/public/guide",
    ]);

    // 404 on /robots.txt permits access (RFC 9309 §2.3.1.3)
    robotsStatus = 404;
    const siteBDoc = await client.webFetch("https://siteB.example.org/anything", {
      respectRobotsTxt: true,
    });
    expect(siteBDoc.title).toBe("Allowed Page");

    // 503 on /robots.txt temporarily disallows crawling (RFC 9309 §2.3.1.4)
    robotsStatus = 503;
    await expect(
      client.webFetch("https://siteC.example.org/anything", { respectRobotsTxt: true })
    ).rejects.toThrow(RobotsBlockedError);
  });
});

describe("RustXNG Feature 2: webMap(url) & bounded webCrawl(url)", () => {
  it("discovers and deduplicates page links (with nav/section context) + sitemapindex/urlset entries while enforcing pathPrefix segment boundaries and JSON/RSS budgets", async () => {
    const pages: Record<string, { contentType: string; text: string }> = {
      "https://docs.example.org/docs": {
        contentType: "text/html; charset=utf-8",
        text: `<html><head><title>Docs Hub</title></head><body>
          <nav aria-label="Sidebar">
            <a href="/docs/install?utm_source=nav">Installation</a>
            <a href="/docs/api#overview">API Reference</a>
            <a href="/docs-legacy/old">Legacy Docs</a>
          </nav>
          <main>
            <section><h2>Guides</h2><a href="/docs/security">Security Guide</a></section>
            <a href="https://external.example.com/blog">External Blog</a>
            <a href="/assets/logo.png">Logo Asset</a>
          </main>
        </body></html>`,
      },
      "https://docs.example.org/robots.txt": {
        contentType: "text/plain; charset=utf-8",
        text: "User-agent: *\nAllow: /\nSitemap: https://docs.example.org/sitemap-index.xml\n",
      },
      "https://docs.example.org/sitemap-index.xml": {
        contentType: "application/xml; charset=utf-8",
        text: `<?xml version="1.0" encoding="UTF-8"?>
          <sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
            <sitemap><loc>https://docs.example.org/sitemap-docs.xml</loc></sitemap>
          </sitemapindex>`,
      },
      "https://docs.example.org/sitemap-docs.xml": {
        contentType: "application/xml; charset=utf-8",
        text: `<?xml version="1.0" encoding="UTF-8"?>
          <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
            <url><loc>https://docs.example.org/docs/install</loc></url>
            <url><loc>https://docs.example.org/docs/deployment</loc></url>
            <url><loc>https://docs.example.org/docs-legacy/old-sitemap</loc></url>
          </urlset>`,
      },
    };

    const { transport } = makeTransport((req) => {
      const hit = pages[req.url];
      if (!hit) return { status: 404, statusText: "Not Found", text: "Not found" };
      return hit;
    });

    const client = new FanoutClient({ transport, dom });
    const mapped = await client.webMap("https://docs.example.org/docs", {
      pathPrefix: "/docs",
      format: "json",
      maxOutputTokens: 250,
    });

    // `/docs-legacy/...`, external domain, and `.png` static asset MUST be excluded
    const urls = mapped.links.map((l) => l.canonicalUrl);
    expect(urls).toEqual([
      "https://docs.example.org/docs/install",
      "https://docs.example.org/docs/api",
      "https://docs.example.org/docs/security",
      "https://docs.example.org/docs/deployment",
    ]);

    const installEntry = mapped.links.find(
      (l) => l.canonicalUrl === "https://docs.example.org/docs/install"
    )!;
    expect(installEntry.source).toBe("both");
    expect(installEntry.section).toBe("Nav: Sidebar");

    const parsedJson = JSON.parse(mapped.formattedOutput) as { links: unknown[] };
    expect(Array.isArray(parsedJson.links)).toBe(true);
    expect(estimateTokens(mapped.formattedOutput)).toBeLessThanOrEqual(250);
  });

  it("crawls bounded BFS depth/pages, discovers links inside <nav> before Readability strips them, skips robots-disallowed paths, auto-indexes into localIndex, and ranks by focusQuery BM25", async () => {
    const site: Record<string, { contentType: string; text: string }> = {
      "https://handbook.example.org/robots.txt": {
        contentType: "text/plain; charset=utf-8",
        text: "User-agent: fanoutjs\nDisallow: /docs/internal-runbook\nAllow: /docs/\n",
      },
      "https://handbook.example.org/docs": {
        contentType: "text/html; charset=utf-8",
        text: `<html><head><title>Handbook Welcome</title></head><body>
          <nav class="sidebar">
            <a href="/docs/raft-consensus">Raft Consensus</a>
            <a href="/docs/internal-runbook">Internal Runbook</a>
          </nav>
          <article>
            <h1>Handbook Welcome</h1>
            <p>General welcome overview to the distributed engineering handbook with introductory onboarding notes.</p>
          </article>
        </body></html>`,
      },
      "https://handbook.example.org/docs/raft-consensus": {
        contentType: "text/html; charset=utf-8",
        text: `<html><head><title>Raft Quorum & Log Replication</title></head><body>
          <nav class="sidebar"><a href="/docs/deep-depth-2">Depth 2 Page</a></nav>
          <article>
            <h1>Raft Quorum & Log Replication</h1>
            <p>Leader election requires a strict majority quorum of voting nodes before appending committed Raft log entries.</p>
          </article>
        </body></html>`,
      },
      "https://handbook.example.org/docs/deep-depth-2": {
        contentType: "text/html; charset=utf-8",
        text: `<html><head><title>Depth 2 Page</title></head><body><article><h1>Depth 2</h1><p>Should not be fetched when maxDepth is 1.</p></article></body></html>`,
      },
    };

    const { transport, calls } = makeTransport((req) => {
      const hit = site[req.url];
      if (!hit) return { status: 404, statusText: "Not Found", text: "404" };
      return hit;
    });

    const client = new FanoutClient({ transport, dom });
    const crawl = await client.webCrawl("https://handbook.example.org/docs", {
      maxDepth: 1,
      maxPages: 5,
      pathPrefix: "/docs",
      focusQuery: "Raft majority quorum leader election",
      maxOutputTokens: 300,
    });

    // Depth-0 welcome + Depth-1 raft-consensus crawled; Depth-1 internal-runbook skipped by robots.txt; Depth-2 untouched
    expect(crawl.pagesCrawled).toBe(2);
    expect(crawl.pagesIndexed).toBe(2);
    expect(calls).not.toContain("https://handbook.example.org/docs/internal-runbook");
    expect(calls).not.toContain("https://handbook.example.org/docs/deep-depth-2");
    expect(
      crawl.skipped.some(
        (s) =>
          s.url === "https://handbook.example.org/docs/internal-runbook" &&
          /robots\.txt/i.test(s.reason)
      )
    ).toBe(true);

    // Global BM25 ranking places the depth-1 Raft page AHEAD of the depth-0 Welcome page!
    expect(crawl.pages[0].url).toBe("https://handbook.example.org/docs/raft-consensus");
    expect(crawl.pages[0].bm25Score).toBeGreaterThan(crawl.pages[1].bm25Score);
    expect(estimateTokens(crawl.formattedOutput)).toBeLessThanOrEqual(300);

    // Auto-indexed into client.localIndex -> offline search works with ZERO additional network calls!
    const callsBeforeOffline = calls.length;
    const offlineHit = client.localSearch("majority quorum voting nodes");
    expect(calls.length).toBe(callsBeforeOffline);
    expect(offlineHit.results[0].url).toBe("https://handbook.example.org/docs/raft-consensus");
  });
});

describe("RustXNG Feature 3: Pre-flight engine health checker & CLI diagnostics", () => {
  it("classifies healthy, empty, blocked, and error engines accurately and validates settings.yml via CLI flags", async () => {
    const testEngines: EngineDefinition[] = [
      {
        id: "wikipedia",
        label: "Healthy Wiki",
        kind: "open_api",
        categories: ["general"],
        weight: 1,
        agentSafe: true,
        requiresKey: false,
        supportsSafeSearch: false,
        async search(): Promise<RawEngineHit[]> {
          return [
            {
              engine: "wikipedia",
              rank: 1,
              url: "https://en.wikipedia.org/wiki/TypeScript",
              title: "TypeScript",
              snippet: "Typed superset of JavaScript",
              category: "general",
            },
          ];
        },
      },
      {
        id: "marginalia",
        label: "Empty Marginalia",
        kind: "open_api",
        categories: ["general"],
        weight: 1,
        agentSafe: true,
        requiresKey: false,
        supportsSafeSearch: false,
        async search(): Promise<RawEngineHit[]> {
          return [];
        },
      },
      {
        id: "brave",
        label: "Rate-Limited Brave",
        kind: "scraper",
        categories: ["general"],
        weight: 1,
        agentSafe: true,
        requiresKey: false,
        supportsSafeSearch: true,
        async search(): Promise<RawEngineHit[]> {
          throw new EngineBlockedError("brave", 429, "HTTP 429 Too Many Requests", 60_000);
        },
      },
      {
        id: "github",
        label: "500 GitHub",
        kind: "open_api",
        categories: ["it"],
        weight: 1,
        agentSafe: true,
        requiresKey: false,
        supportsSafeSearch: false,
        async search(): Promise<RawEngineHit[]> {
          throw new Error("HTTP 500 Internal Server Error");
        },
      },
    ];

    const { transport } = makeTransport(() => ({ text: "{}" }));
    const client = new FanoutClient({ transport, dom, extraEngines: testEngines });

    const report = await client.checkEngines({
      engines: ["wikipedia", "marginalia", "brave", "github"],
      canaryQuery: "typescript",
      concurrency: 2,
    });

    expect(report.totalChecked).toBe(4);
    expect(report.healthyCount).toBe(1);
    expect(report.emptyCount).toBe(1);
    expect(report.blockedCount).toBe(1);
    expect(report.errorCount).toBe(1);
    expect(report.entries.map((e) => [e.engine, e.status])).toEqual([
      ["wikipedia", "healthy"],
      ["marginalia", "empty"],
      ["brave", "blocked"],
      ["github", "error"],
    ]);
    expect(report.formattedTable).toContain("HEALTHY");
    expect(report.formattedTable).toContain("BLOCKED");

    // Verify CLI `--check-config` on valid vs invalid YAML and `--check-engines --json`
    const tmpDir = mkdtempSync(resolve(tmpdir(), "fanout-cli-test-"));
    try {
      const validCfg = resolve(tmpDir, "valid.yml");
      const invalidCfg = resolve(tmpDir, "invalid.yml");
      writeFileSync(
        validCfg,
        "search:\n  default_preset: science\nreader:\n  block_private_networks: true\n  respect_robots_txt: true\n",
        "utf8"
      );
      writeFileSync(invalidCfg, "search:\n  engiens: [wikipedia]\n", "utf8");

      let outBuf = "";
      let errBuf = "";
      const io = {
        stdout: (s: string) => {
          outBuf += s;
        },
        stderr: (s: string) => {
          errBuf += s;
        },
      };

      const codeValid = await runCliCommand(["--check-config", validCfg, "--json"], io, client);
      expect(codeValid).toBe(0);
      const parsedCfg = JSON.parse(outBuf) as { defaultPreset: string; enginesCount: number };
      expect(parsedCfg.defaultPreset).toBe("science");
      expect(parsedCfg.enginesCount).toBe(ENGINE_PRESETS.science.length);

      outBuf = "";
      errBuf = "";
      const codeInvalid = await runCliCommand(["--check-config", invalidCfg], io, client);
      expect(codeInvalid).toBe(1);
      expect(errBuf).toMatch(/Unknown key "engiens"/);

      outBuf = "";
      const codeEngines = await runCliCommand(
        ["--check-engines", "--engines", "wikipedia,brave", "--json"],
        io,
        client
      );
      expect(codeEngines).toBe(0);
      const cliReport = JSON.parse(outBuf) as { healthyCount: number; blockedCount: number };
      expect(cliReport.healthyCount).toBe(1);
      expect(cliReport.blockedCount).toBe(1);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("RustXNG Feature 5: Pure-TS LocalDocumentIndex ('Mini-Tantivy') & hybrid webSearch fusion", () => {
  it("supports field-weighted BM25, Unicode/CJK queries, clean re-index posting replacement, removal, CacheStore persistence, and revision-scoped hybrid webSearch caching", async () => {
    const idx = new LocalDocumentIndex();

    // Title match vs body-only mention
    idx.indexDocument({
      id: "doc-body",
      url: "https://kb.example.org/general-notes",
      title: "General Architecture Notes",
      markdown: "Among many topics, we briefly mention WebGPU compute pipelines once at the end.",
      tags: ["notes"],
    });
    idx.indexDocument({
      id: "doc-title",
      url: "https://kb.example.org/webgpu-guide",
      title: "WebGPU Compute Pipelines Guide",
      markdown: "Detailed walkthrough of shader workgroups and storage buffers.",
      tags: ["webgpu", "graphics"],
    });
    // CJK document
    idx.indexDocument({
      id: "doc-cjk",
      title: "量子暗号通信プロトコル設計",
      markdown: "光ファイバー網における量子鍵配送（QKD）の誤り訂正手順を解説する。",
      tags: ["security", "quantum"],
    });

    const gpuHits = idx.search("WebGPU compute");
    expect(gpuHits.results[0].id).toBe("doc-title");
    expect(gpuHits.results[0].score).toBeGreaterThan(gpuHits.results[1].score);

    const cjkHits = idx.search("量子鍵配送");
    expect(cjkHits.results).toHaveLength(1);
    expect(cjkHits.results[0].id).toBe("doc-cjk");

    // Re-indexing an existing document MUST purge obsolete postings so old terms no longer match!
    idx.indexDocument({
      id: "doc-body",
      url: "https://kb.example.org/general-notes",
      title: "Updated Storage Notes",
      markdown: "Completely replaced text discussing SQLite WAL checkpointing only.",
      tags: ["sqlite"],
    });
    expect(idx.size).toBe(3);
    expect(idx.search("WebGPU compute").results.map((r) => r.id)).toEqual(["doc-title"]);
    expect(idx.search("SQLite WAL").results.map((r) => r.id)).toEqual(["doc-body"]);

    // Persist to CacheStore -> restore into a brand-new LocalDocumentIndex -> removeDocument
    const cache = new MemoryCacheStore();
    await idx.saveToCacheStore(cache);
    const restored = new LocalDocumentIndex();
    expect(await restored.loadFromCacheStore(cache)).toBe(true);
    expect(restored.size).toBe(3);
    expect(restored.removeDocument("https://kb.example.org/webgpu-guide")).toBe(true);
    expect(restored.size).toBe(2);
    expect(restored.search("WebGPU compute").results).toHaveLength(0);

    // Hybrid webSearch(..., { includeLocalIndex: true }):
    // Indexing a new local document MUST invalidate the hybrid search cache scope automatically!
    const { transport, calls } = makeTransport(() => ({
      text: JSON.stringify({
        query: {
          search: [
            {
              pageid: 1,
              title: "SQLite Overview",
              snippet: "Embedded relational database engine",
            },
          ],
        },
      }),
    }));
    const client = new FanoutClient({ transport, dom, localIndex: restored });

    const hybrid1 = await client.webSearch("SQLite WAL", {
      engines: "wikipedia",
      deepReadTopN: 1,
      includeLocalIndex: true,
    });
    expect(hybrid1.results.some((r) => r.engines.includes("local_index"))).toBe(true);
    const callsAfterFirst = calls.length;

    // Adding a new local document bumps `localIndex.revision`, so repeating the exact same hybrid query includes it!
    client.indexDocument({
      id: "local-wal-deep-dive",
      title: "SQLite WAL Internals",
      markdown: "SQLite WAL mode uses a write-ahead log and shared-memory wal-index.",
    });
    const hybrid2 = await client.webSearch("SQLite WAL", {
      engines: "wikipedia",
      deepReadTopN: 1,
      includeLocalIndex: true,
    });
    expect(hybrid2.fromCache).toBe(false);
    expect(calls.length).toBeGreaterThan(callsAfterFirst);
    expect(hybrid2.results.some((r) => r.title === "SQLite WAL Internals")).toBe(true);
    // Notice `local://local-wal-deep-dive` was NOT sent to HTTP transport during `deepReadTopN: 1`!
    expect(calls.some((u) => u.startsWith("local://"))).toBe(false);
  });
});

describe("RustXNG Feature 6: fanout-mcp stdio JSON-RPC 2.0 server", () => {
  it("handles initialize, notifications, tools/list, tools/call, SSRF tool errors, and multi-byte UTF-8 Content-Length + JSONL framing", async () => {
    expect(FANOUT_LLM_TOOLS.map((t) => t.function.name)).toEqual([
      "web_search",
      "web_fetch",
      "web_map",
      "web_crawl",
      "local_index",
      "local_search",
      "check_engines",
      "fanout_status",
    ]);

    const { transport } = makeTransport(() => ({
      contentType: "text/html; charset=utf-8",
      text: "<html><head><title>Public Page</title></head><body><article><h1>Public Page</h1><p>Clean readable body.</p></article></body></html>",
    }));
    const client = new FanoutClient({ transport, dom });
    const dispatch = createMcpRpcDispatcher(client);

    const initRes = await dispatch({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2024-11-05" },
    });
    expect(initRes?.result).toMatchObject({
      protocolVersion: "2024-11-05",
      serverInfo: { name: "fanout-mcp" },
    });

    // Notifications must produce null (no stdout frame emitted)
    expect(
      await dispatch({ jsonrpc: "2.0", method: "notifications/initialized" })
    ).toBeNull();

    const listRes = (await dispatch({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/list",
    })) as { result: { tools: Array<{ name: string; inputSchema: object }> } };
    expect(listRes.result.tools).toHaveLength(8);

    // Index + search offline via MCP tools/call
    const idxCall = (await dispatch({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: {
        name: "local_index",
        arguments: {
          title: "Café Crème & 量子メモ",
          markdown: "Offline MCP document about deterministic Raft snapshots and café.",
          tags: ["mcp", "raft"],
        },
      },
    })) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(idxCall.result.isError).toBe(false);

    const searchCall = (await dispatch({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "local_search",
        arguments: { query: "deterministic Raft snapshots", format: "json" },
      },
    })) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(searchCall.result.isError).toBe(false);
    const parsedSearch = JSON.parse(searchCall.result.content[0].text) as {
      results: Array<{ title: string }>;
    };
    expect(parsedSearch.results[0].title).toBe("Café Crème & 量子メモ");

    // SSRF block during MCP tools/call returns structured `isError: true` without throwing
    const ssrfCall = (await dispatch({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "web_fetch",
        arguments: { url: "http://169.254.169.254/latest/meta-data/" },
      },
    })) as { result: { isError: boolean; content: Array<{ text: string }> } };
    expect(ssrfCall.result.isError).toBe(true);
    expect(ssrfCall.result.content[0].text).toMatch(
      /Blocked outbound request to private or reserved address/i
    );

    // Multi-byte UTF-8 Content-Length frame split across arbitrary byte chunks
    const parser = new StdioRpcFrameParser();
    const utf8Frame = encodeRpcResponse(
      { jsonrpc: "2.0", id: 99, result: { note: "Café 量子 🚀" } },
      "content-length"
    );
    const rawBuf = Buffer.from(utf8Frame, "utf8");
    expect(parser.push(rawBuf.subarray(0, 11))).toEqual([]);
    expect(parser.push(rawBuf.subarray(11, 35))).toEqual([]);
    const completed = parser.push(rawBuf.subarray(35));
    expect(completed).toHaveLength(1);
    expect(completed[0].framing).toBe("content-length");
    expect(JSON.parse(completed[0].rawJson)).toMatchObject({
      id: 99,
      result: { note: "Café 量子 🚀" },
    });
  });

  it("communicates over real child_process stdio pipes with src/cli/fanout-mcp.ts", async () => {
    const tsxCli = resolve(process.cwd(), "node_modules/typescript/bin/tsc");
    expect(typeof tsxCli).toBe("string");

    // Compile library if dist/cli/fanout-mcp.js is not built yet, or test compiled entrypoint directly
    const mcpEntry = resolve(process.cwd(), "dist/cli/fanout-mcp.js");
    const { execFileSync } = await import("node:child_process");
    execFileSync(process.execPath, [tsxCli, "-p", "tsconfig.build.json"], {
      cwd: process.cwd(),
      stdio: "pipe",
    });

    const child = spawn(process.execPath, [mcpEntry], {
      cwd: process.cwd(),
      stdio: ["pipe", "pipe", "pipe"],
    });

    try {
      const parser = new StdioRpcFrameParser();
      const received: Array<Record<string, unknown>> = [];
      let notifyWaiters: (() => void) | null = null;

      child.stdout.on("data", (chunk: Buffer) => {
        for (const frame of parser.push(chunk)) {
          received.push(JSON.parse(frame.rawJson) as Record<string, unknown>);
        }
        notifyWaiters?.();
      });

      const waitForCount = (count: number): Promise<void> =>
        new Promise((res, rej) => {
          if (received.length >= count) {
            res();
            return;
          }
          const timer = setTimeout(
            () => rej(new Error(`Timed out waiting for ${count} MCP responses (got ${received.length})`)),
            8000
          );
          notifyWaiters = () => {
            if (received.length >= count) {
              clearTimeout(timer);
              notifyWaiters = null;
              res();
            }
          };
        });

      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`
      );
      child.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`
      );
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "local_index",
            arguments: { title: "Stdio Child Doc", markdown: "Subprocess MCP stdio round-trip verified." },
          },
        })}\n`
      );
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "local_search",
            arguments: { query: "Subprocess MCP stdio round-trip", format: "json" },
          },
        })}\n`
      );

      await waitForCount(3);
      expect(received[0]).toMatchObject({ id: 1, jsonrpc: "2.0" });
      expect(received[1]).toMatchObject({ id: 2, result: { isError: false } });
      const searchPayload = JSON.parse(
        ((received[2].result as { content: Array<{ text: string }> }).content[0].text)
      ) as { results: Array<{ title: string }> };
      expect(searchPayload.results[0].title).toBe("Stdio Child Doc");
    } finally {
      child.kill();
    }
  }, 20000);
});
