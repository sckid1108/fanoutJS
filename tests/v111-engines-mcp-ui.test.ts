import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it } from "vitest";
import { initExtensionApp } from "../extension/app.js";
import {
  attachMcpStreamServer,
  createMcpRpcDispatcher,
  LATEST_MCP_PROTOCOL_VERSION,
  StdioRpcFrameParser,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
} from "../src/cli/fanout-mcp.js";
import {
  clipStr,
  escapeCsvCell,
  escapeHtml,
  escapeXml,
  exportFetchedDocument,
  exportSearchResponse,
} from "../src/export/formatters.js";
import {
  CHARS_PER_TOKEN,
  DEFAULT_SETTINGS,
  dispatchFanoutToolCall,
  EngineBlockedError,
  estimateTokens,
  FanoutClient,
  fuseResultsWithRrf,
  parseSettingsYaml,
  truncateTextToTokenBudget,
  validateFanoutSettings,
  type EngineDefinition,
  type ExportFormat,
} from "../src/index.js";
import {
  createFixtureTransport,
  makeHtmlArticle,
  sharedTestDom,
} from "./helpers/test-fixtures.js";

function hasLoneUtf16Surrogate(text: string): boolean {
  return /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    text
  );
}

describe("v1.1.1 Providers, Readiness, Budgets, MCP, Settings & Extension UI Regressions (Findings 15–21, 23 + Ponytail Tracks A, F)", () => {
  it("Finding 15 (P2) & Ponytail Track F: signals parser error on malformed YouTube payloads while keeping genuine empty refreshes authoritative, and marks GitHub incomplete_results partial without 7-day caching", async () => {
    let ytMode: "valid_hit" | "malformed" | "valid_empty" = "valid_hit";

    const ytFixture = createFixtureTransport(() => {
      if (ytMode === "valid_hit") {
        const ytData = {
          contents: {
            twoColumnSearchResultsRenderer: {
              primaryContents: {
                sectionListRenderer: {
                  contents: [
                    {
                      itemSectionRenderer: {
                        contents: [
                          {
                            videoRenderer: {
                              videoId: "abc123xyz",
                              title: { runs: [{ text: "TypeScript Compiler Deep Dive" }] },
                              ownerText: { runs: [{ text: "TS Channel" }] },
                              detailedMetadataSnippets: [
                                { snippetText: { runs: [{ text: "AST & typechecker guide" }] } },
                              ],
                            },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        };
        return {
          contentType: "text/html; charset=utf-8",
          text: `<html><body><script>var ytInitialData = ${JSON.stringify(ytData)};</script></body></html>`,
        };
      }
      if (ytMode === "malformed") {
        return {
          contentType: "text/html; charset=utf-8",
          text: "<html><body><div>Unexpected consent interstitial with no ytInitialData</div></body></html>",
        };
      }
      // Genuine valid empty YouTube search result payload
      return {
        contentType: "text/html; charset=utf-8",
        text: `<html><body><script>var ytInitialData = {"contents":{"twoColumnSearchResultsRenderer":{"primaryContents":{"sectionListRenderer":{"contents":[]}}}}};</script></body></html>`,
      };
    });

    const ytClient = new FanoutClient({
      transport: ytFixture.transport,
      dom: sharedTestDom,
    });

    // 1. Seed valid YouTube search result into cache
    const ytSeed = await ytClient.webSearch("typescript compiler", {
      engines: "youtube_noapi",
      deepReadTopN: 0,
    });
    expect(ytSeed.results).toHaveLength(1);

    // 2. Malformed refresh reports engine failure AND preserves prior valid cached data!
    ytMode = "malformed";
    const ytMalformedRefresh = await ytClient.webSearch("typescript compiler", {
      engines: "youtube_noapi",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(ytMalformedRefresh.engineOutcomes[0].ok).toBe(false);

    const ytCachedSurvived = await ytClient.webSearch("typescript compiler", {
      engines: "youtube_noapi",
      deepReadTopN: 0,
    });
    expect(ytCachedSurvived.fromCache).toBe(true);
    expect(ytCachedSurvived.results).toHaveLength(1);

    // 3. Genuine valid empty YouTube response DOES invalidate the stale cached entry
    ytMode = "valid_empty";
    const ytValidEmpty = await ytClient.webSearch("typescript compiler", {
      engines: "youtube_noapi",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(ytValidEmpty.engineOutcomes[0].ok).toBe(true);
    expect(ytValidEmpty.results).toHaveLength(0);

    const ytAfterEmpty = await ytClient.webSearch("typescript compiler", {
      engines: "youtube_noapi",
      deepReadTopN: 0,
    });
    expect(ytAfterEmpty.fromCache).toBe(false);

    // 4. GitHub `incomplete_results: true` surfaces warning, sets partialFailure, and is NOT cached for 7 days
    let ghIncomplete = true;
    const ghFixture = createFixtureTransport(() => ({
      contentType: "application/json; charset=utf-8",
      text: JSON.stringify({
        total_count: ghIncomplete ? 1 : 2,
        incomplete_results: ghIncomplete,
        items: ghIncomplete
          ? [
              {
                html_url: "https://github.com/argon/fanout-js",
                full_name: "argon/fanout-js",
                description: "Zero-key metasearch",
                stargazers_count: 100,
                language: "TypeScript",
              },
            ]
          : [
              {
                html_url: "https://github.com/argon/fanout-js",
                full_name: "argon/fanout-js",
                description: "Zero-key metasearch",
                stargazers_count: 100,
                language: "TypeScript",
              },
              {
                html_url: "https://github.com/argon/a2ui-chatbot",
                full_name: "argon/a2ui-chatbot",
                description: "A2UI Generative UI Chatbot",
                stargazers_count: 85,
                language: "TypeScript",
              },
            ],
      }),
    }));

    const ghClient = new FanoutClient({
      transport: ghFixture.transport,
      dom: sharedTestDom,
    });
    const ghPartial = await ghClient.webSearch("argon fanout", {
      engines: "github",
      deepReadTopN: 0,
    });
    expect(ghPartial.results).toHaveLength(1);
    expect(ghPartial.engineOutcomes[0].partialFailure).toBe(true);
    expect(ghPartial.warnings?.some((w) => w.includes("incomplete_results"))).toBe(true);

    // Next ordinary call contacts GitHub again instead of serving the partial cache entry
    ghIncomplete = false;
    const ghRecovered = await ghClient.webSearch("argon fanout", {
      engines: "github",
      deepReadTopN: 0,
    });
    expect(ghRecovered.fromCache).toBe(false);
    expect(ghRecovered.results).toHaveLength(2);
  });

  it("Finding 16 (P2): classifies partially failed providers as 'degraded' (never 'healthy') in EngineCheckReport, summary counts, and formatted CLI output", async () => {
    const customEngines: EngineDefinition[] = [
      {
        id: "wikipedia",
        label: "Healthy Wiki",
        kind: "open_api",
        categories: ["general"],
        weight: 1,
        agentSafe: true,
        requiresKey: false,
        supportsSafeSearch: false,
        async search() {
          return [
            {
              engine: "wikipedia",
              rank: 1,
              url: "https://en.wikipedia.org/wiki/TypeScript",
              title: "TypeScript",
              snippet: "Healthy hit",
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
        async search() {
          return [];
        },
      },
      {
        id: "brave",
        label: "Blocked Brave",
        kind: "scraper",
        categories: ["general"],
        weight: 1,
        agentSafe: true,
        requiresKey: false,
        supportsSafeSearch: true,
        async search() {
          throw new EngineBlockedError("brave", 429, "HTTP 429 Too Many Requests", 60_000);
        },
      },
      {
        id: "github",
        label: "Error GitHub",
        kind: "open_api",
        categories: ["it"],
        weight: 1,
        agentSafe: true,
        requiresKey: false,
        supportsSafeSearch: false,
        async search() {
          throw new Error("HTTP 500 Internal Server Error");
        },
      },
    ];

    // Real built-in PyPI adapter: exact JSON lookup succeeds while HTML search fails with HTTP 503
    const { transport } = createFixtureTransport((req) => {
      if (req.url.includes("pypi.org/pypi/")) {
        return {
          status: 200,
          contentType: "application/json",
          text: JSON.stringify({
            info: {
              name: "typescript",
              version: "1.0.0",
              summary: "Exact PyPI package match",
              package_url: "https://pypi.org/project/typescript/",
            },
          }),
        };
      }
      if (req.url.includes("pypi.org/search/")) {
        return { status: 503, contentType: "text/html", text: "Service Unavailable" };
      }
      return { status: 200, text: "{}" };
    });

    const client = new FanoutClient({
      transport,
      dom: sharedTestDom,
      extraEngines: customEngines,
    });

    const report = await client.checkEngines({
      engines: ["wikipedia", "pypi", "marginalia", "brave", "github"],
      canaryQuery: "typescript",
    });

    expect(report.totalChecked).toBe(5);
    expect(report.healthyCount).toBe(1);
    expect(report.degradedCount).toBe(1);
    expect(report.emptyCount).toBe(1);
    expect(report.blockedCount).toBe(1);
    expect(report.errorCount).toBe(1);

    const pypiEntry = report.entries.find((e) => e.engine === "pypi");
    expect(pypiEntry?.status).toBe("degraded");
    expect(pypiEntry?.hitCount).toBe(1);
    expect(pypiEntry?.sampleUrl).toContain("pypi.org/project/typescript");
    expect(pypiEntry?.error).toContain("503");

    expect(report.formattedTable).toContain("1 healthy · 1 degraded · 1 empty · 1 blocked · 1 error");
    expect(report.formattedTable).toContain("DEGRADED");
  });

  it("Finding 17 (P2) & Ponytail Track A: enforces implicit and explicit token budgets across Markdown, JSON, HTML, CSV, and RSS for focused webFetch while keeping unbounded reads complete", async () => {
    const hugeParagraphs = Array.from(
      { length: 220 },
      (_, idx) =>
        `Section ${idx + 1}: Raft consensus protocol guarantees leader completeness, log replication safety, and deterministic state machine execution across distributed storage clusters.`
    );
    const { transport } = createFixtureTransport(() => ({
      contentType: "text/html; charset=utf-8",
      text: makeHtmlArticle("Distributed Consensus Reference", hugeParagraphs),
    }));

    const client = new FanoutClient({ transport, dom: sharedTestDom });

    // 1. Deliberately unbounded full-document read (no focusQuery, no maxOutputTokens) returns full ~8,000+ token JSON
    const fullUnboundedJson = await dispatchFanoutToolCall(client, "web_fetch", {
      url: "https://docs.example.org/raft-large",
      format: "json",
    });
    expect(estimateTokens(fullUnboundedJson)).toBeGreaterThan(4_000);
    expect(() => JSON.parse(fullUnboundedJson)).not.toThrow();

    // 2. Implicit default budget (focusQuery supplied, max_output_tokens omitted -> default 1600 tokens) respected across ALL 5 formats!
    const formats: ExportFormat[] = ["markdown", "json", "html", "csv", "rss"];
    for (const fmt of formats) {
      const out = await dispatchFanoutToolCall(client, "web_fetch", {
        url: "https://docs.example.org/raft-large",
        focus_query: "leader completeness log replication",
        format: fmt,
      });
      expect(
        estimateTokens(out),
        `format ${fmt} exceeded implicit 1600-token budget`
      ).toBeLessThanOrEqual(DEFAULT_SETTINGS.ranker.maxOutputTokens);

      if (fmt === "json") {
        const parsed = JSON.parse(out) as { title: string; markdown: string };
        expect(parsed.title).toBe("Distributed Consensus Reference");
      } else if (fmt === "rss") {
        const xmlDoc = sharedTestDom.parseXml(out);
        expect(xmlDoc.querySelector("rss > channel > title")?.textContent).toContain(
          "Distributed Consensus"
        );
      } else if (fmt === "html") {
        expect(out).toContain("<!doctype html>");
        expect(out).toContain("</html>");
      } else if (fmt === "csv") {
        expect(out.split("\n")[0]).toContain("url,title");
      }
    }

    // 3. Explicit budget (240 tokens) respected across all 5 formats, and impossible tiny budget (3 tokens for JSON/RSS) throws RangeError
    for (const fmt of formats) {
      const doc = await client.webFetch("https://docs.example.org/raft-large", {
        maxOutputTokens: 240,
        format: fmt,
      });
      const exported = exportFetchedDocument(doc, fmt);
      expect(estimateTokens(exported)).toBeLessThanOrEqual(240);
    }

    await expect(
      dispatchFanoutToolCall(client, "web_fetch", {
        url: "https://docs.example.org/raft-large",
        max_output_tokens: 3,
        format: "json",
      })
    ).rejects.toThrow(RangeError);

    // Ponytail Track A shared escaping helpers check
    expect(escapeCsvCell("=SUM(A1:A2)")).toBe("'=SUM(A1:A2)");
    expect(escapeCsvCell("=SUM(A1,A2)")).toBe("\"'=SUM(A1,A2)\"");
    expect(escapeHtml("<script>alert('x')</script>")).toBe(
      "&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;"
    );
    expect(escapeXml("A & B < C")).toBe("A &amp; B &lt; C");
  });

  it("Finding 18 (P2): negotiates only supported MCP protocol versions, suppresses replies to all valid JSON-RPC notifications, and returns -32600 for malformed messages", async () => {
    const client = new FanoutClient({
      transport: createFixtureTransport(() => ({ text: "{}" })).transport,
      dom: sharedTestDom,
    });
    const dispatch = createMcpRpcDispatcher(client);

    // 1. Supported protocol versions are echoed verbatim
    for (const ver of SUPPORTED_MCP_PROTOCOL_VERSIONS) {
      const initOk = await dispatch({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: ver },
      });
      expect((initOk?.result as { protocolVersion: string }).protocolVersion).toBe(ver);
    }

    // 2. Unsupported protocol version negotiates fallback LATEST_MCP_PROTOCOL_VERSION (never echoed)
    const initFallback = await dispatch({
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: { protocolVersion: "9999-99-99-unsupported" },
    });
    expect((initFallback?.result as { protocolVersion: string }).protocolVersion).toBe(
      LATEST_MCP_PROTOCOL_VERSION
    );

    // 3. Valid notifications (omitted `id`) across EVERY dispatch branch return `null` (zero replies)
    for (const notifMethod of [
      "notifications/initialized",
      "notifications/cancelled",
      "ping",
      "tools/list",
      "tools/call",
      "initialize",
      "unknown/customNotification",
    ]) {
      const reply = await dispatch({
        jsonrpc: "2.0",
        method: notifMethod,
        params:
          notifMethod === "tools/call"
            ? { name: "fanout_status", arguments: {} }
            : {},
      });
      expect(reply, `expected silence for notification ${notifMethod}`).toBeNull();
    }

    // 4. Malformed requests return -32600 Invalid Request
    for (const malformed of [
      null,
      ["batch-unsupported"],
      { id: 10, method: "ping" }, // missing jsonrpc: "2.0"
      { jsonrpc: "2.0", id: { bad: true }, method: "ping" }, // object id
      { jsonrpc: "2.0", id: 11, method: "" }, // empty method
    ]) {
      const errRes = await dispatch(malformed);
      expect(errRes?.error?.code).toBe(-32600);
    }

    // 5. Stream check: a notification followed by a numbered request yields ONLY the numbered reply
    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks: Buffer[] = [];
    output.on("data", (c: Buffer) => outChunks.push(c));

    const handle = attachMcpStreamServer(client, input, output);
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "tools/list" })}\n` +
        `${JSON.stringify({ jsonrpc: "2.0", id: 77, method: "ping" })}\n`
    );
    input.end();
    await handle.closed;

    const lines = Buffer.concat(outChunks)
      .toString("utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({ jsonrpc: "2.0", id: 77, result: {} });
  });

  it("Finding 19 (P2): enforces bounded MCP headers/frames, split multibyte framing, queue saturation limits, output backpressure, live crawl cancellation, and clean shutdown", async () => {
    // 1. Split multibyte UTF-8 in both Content-Length and JSONL modes + bounded oversized discard
    const parser = new StdioRpcFrameParser({ maxHeaderBytes: 64, maxFrameBytes: 256 });
    const payloadObj = { jsonrpc: "2.0", id: 1, method: "ping", params: { tag: "Café 量子 🚀" } };
    const payloadBytes = Buffer.from(JSON.stringify(payloadObj), "utf8");
    const clHeader = Buffer.from(`Content-Length: ${payloadBytes.length}\r\n\r\n`, "utf8");
    const fullClFrame = Buffer.concat([clHeader, payloadBytes]);

    // Feed 3 bytes at a time across multibyte code points
    const splitEvents = [];
    for (let i = 0; i < fullClFrame.length; i += 3) {
      splitEvents.push(...parser.pushEvents(fullClFrame.subarray(i, i + 3)));
    }
    expect(splitEvents).toHaveLength(1);
    expect(splitEvents[0].kind).toBe("frame");

    // Oversized unfinished JSONL line streams into discard mode without unbounded buffer growth, then parses next valid line
    const hugeChunk = "x".repeat(400);
    const errEvents1 = parser.pushEvents(hugeChunk);
    expect(errEvents1[0]).toMatchObject({ kind: "error", code: -32600 });
    expect(parser.bufferedBytes).toBeLessThanOrEqual(256);

    parser.pushEvents(hugeChunk); // still discarding same oversized line
    expect(parser.bufferedBytes).toBe(0);

    const recoveryEvents = parser.pushEvents(
      `tail-of-huge-line\n${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" })}\n`
    );
    expect(recoveryEvents).toHaveLength(1);
    expect(recoveryEvents[0]).toMatchObject({ kind: "frame", framing: "jsonl" });

    // Oversized Content-Length frame discards exact byte count and recovers cleanly for next frame
    const oversizedBody = Buffer.from("A".repeat(400), "utf8");
    const nextValidCl = Buffer.from(
      `Content-Length: ${payloadBytes.length}\r\n\r\n`,
      "utf8"
    );
    const clOversizeEvents = parser.pushEvents(
      Buffer.concat([
        Buffer.from(`Content-Length: ${oversizedBody.length}\r\n\r\n`, "utf8"),
        oversizedBody.subarray(0, 150),
      ])
    );
    expect(clOversizeEvents[0]).toMatchObject({ kind: "error", code: -32600 });
    expect(parser.bufferedBytes).toBe(0);

    const clAfterDiscard = parser.pushEvents(
      Buffer.concat([oversizedBody.subarray(150), nextValidCl, payloadBytes])
    );
    expect(clAfterDiscard).toHaveLength(1);
    expect(clAfterDiscard[0]).toMatchObject({ kind: "frame", framing: "content-length" });

    // 2. Live cancellation during a delayed `web_crawl`, queue saturation (-32000), backpressure, and clean shutdown
    let crawlEnteredResolve!: () => void;
    const crawlEntered = new Promise<void>((r) => {
      crawlEnteredResolve = r;
    });

    const slowCrawlTransport = createFixtureTransport(
      (req) =>
        new Promise((resolveReply, rejectReply) => {
          crawlEnteredResolve();
          const onAbort = () => {
            rejectReply(
              req.signal?.reason instanceof Error
                ? req.signal.reason
                : new Error("Crawl aborted by signal")
            );
          };
          if (req.signal?.aborted) {
            onAbort();
            return;
          }
          req.signal?.addEventListener("abort", onAbort, { once: true });
        })
    );

    const client = new FanoutClient({
      transport: slowCrawlTransport.transport,
      dom: sharedTestDom,
    });

    const input = new PassThrough();
    const writtenStrings: string[] = [];
    let simulateBackpressure = true;
    const controlledOutput = new Writable({
      write(chunk, _enc, cb) {
        writtenStrings.push(Buffer.from(chunk).toString("utf8"));
        cb();
      },
    });
    const origWrite = controlledOutput.write.bind(controlledOutput);
    controlledOutput.write = ((chunk: unknown, ...rest: unknown[]) => {
      origWrite(chunk as Buffer, ...(rest as [BufferEncoding, (err?: Error | null) => void]));
      if (simulateBackpressure) {
        simulateBackpressure = false;
        setTimeout(() => controlledOutput.emit("drain"), 10);
        return false;
      }
      return true;
    }) as typeof controlledOutput.write;

    const server = attachMcpStreamServer(client, input, controlledOutput, {
      maxConcurrentRequests: 1,
      maxPendingRequests: 2,
    });

    // Dispatch slow crawl (id: 100), queued crawl (id: 101), and excess request (id: 102 -> declined -32000) in one chunk
    input.write(
      [
        JSON.stringify({
          jsonrpc: "2.0",
          id: 100,
          method: "tools/call",
          params: {
            name: "web_crawl",
            arguments: { url: "https://slow-crawl.example.org/", respect_robots_txt: false },
          },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 101,
          method: "tools/call",
          params: {
            name: "web_crawl",
            arguments: { url: "https://slow-crawl.example.org/2", respect_robots_txt: false },
          },
        }),
        JSON.stringify({
          jsonrpc: "2.0",
          id: 102,
          method: "tools/call",
          params: { name: "fanout_status", arguments: {} },
        }),
      ].join("\n") + "\n"
    );

    await crawlEntered;

    // Fast-lane `notifications/cancelled` aborts active request 100 AND queued request 101 without waiting behind them!
    input.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 100, reason: "User stopped crawl" },
      })}\n` +
        `${JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 101, reason: "User stopped queued crawl" },
        })}\n`
    );

    // Follow with a normal `ping` (id: 103), end input stream, and verify clean shutdown
    await new Promise((r) => setTimeout(r, 30));
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 103, method: "ping" })}\n`);
    input.end();
    await server.closed;
    await server.close();

    const parsedResponses = writtenStrings
      .join("")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { id: number; error?: { code: number }; result?: unknown });

    // Request 102 was declined due to queue saturation (-32000), 100 & 101 were suppressed/cancelled, and 103 succeeded!
    expect(parsedResponses.find((r) => r.id === 102)?.error?.code).toBe(-32000);
    expect(parsedResponses.find((r) => r.id === 103)?.result).toEqual({});
  });

  it("Finding 20 (P2): validates numeric ranges and integer requirements across YAML and programmatic FanoutSettings and keeps every RRF score finite", () => {
    const invalidYamlSamples = [
      "search:\n  rrf_k: -1",
      "search:\n  rrf_k: 0",
      "search:\n  rrf_k: 10001",
      "search:\n  consensus_bonus: -0.5",
      "search:\n  timeout_ms: 0",
      "search:\n  max_results: -1",
      "search:\n  max_results: 501",
      "reader:\n  max_bytes: -2",
      "reader:\n  max_bytes: 0",
      "reader:\n  max_bytes: 1024.5",
      "reader:\n  timeout_ms: 0",
      "ranker:\n  fetch_top_pages: -1",
      "ranker:\n  max_output_tokens: 0",
      "ranker:\n  bm25_k1: -0.1",
      "ranker:\n  bm25_b: -0.01",
      "ranker:\n  bm25_b: 1.01",
      "ranker:\n  context_window_sentences: -1",
      "cache:\n  ttl_evergreen_seconds: -5",
      "cache:\n  ttl_current_seconds: 1.5",
      "cache:\n  ttl_live_seconds: -1",
    ];

    for (const yaml of invalidYamlSamples) {
      expect(() => parseSettingsYaml(yaml), `expected YAML to fail:\n${yaml}`).toThrow(
        RangeError
      );
    }

    // Valid boundary settings succeed (including documented zero values for fetch_top_pages, context_window_sentences, ttl_*_seconds, bm25_b: 0 and 1)
    const validBoundaryYaml = [
      "search:",
      "  rrf_k: 1",
      "  consensus_bonus: 0",
      "  timeout_ms: 1",
      "  max_results: 0",
      "reader:",
      "  max_bytes: 1",
      "  timeout_ms: 1",
      "ranker:",
      "  fetch_top_pages: 0",
      "  max_output_tokens: 1",
      "  bm25_k1: 0",
      "  bm25_b: 1",
      "  context_window_sentences: 0",
      "cache:",
      "  ttl_evergreen_seconds: 0",
      "  ttl_current_seconds: 0",
      "  ttl_live_seconds: 0",
    ].join("\n");
    const parsedValid = parseSettingsYaml(validBoundaryYaml);
    expect(() => validateFanoutSettings({ ...DEFAULT_SETTINGS, ...parsedValid })).not.toThrow();

    // Programmatic FanoutClient construction also rejects invalid numeric settings before I/O
    expect(() => new FanoutClient({ settings: { rrfK: -1 } })).toThrow(RangeError);
    expect(
      () =>
        new FanoutClient({
          settings: { reader: { ...DEFAULT_SETTINGS.reader, maxBytes: -2 } },
        })
    ).toThrow(RangeError);

    // Direct fuseResultsWithRrf also rejects non-positive rrfK and keeps valid scores strictly finite
    expect(() =>
      fuseResultsWithRrf(
        [
          {
            engine: "wikipedia",
            rank: 1,
            url: "https://example.org/a",
            title: "A",
            snippet: "A",
            category: "general",
          },
        ],
        { k: -1 }
      )
    ).toThrow(RangeError);

    const fused = fuseResultsWithRrf(
      [
        {
          engine: "wikipedia",
          rank: 1,
          url: "https://example.org/a",
          title: "A",
          snippet: "A",
          category: "general",
        },
      ],
      { k: 1, engineWeights: { wikipedia: 1 } }
    );
    expect(Number.isFinite(fused[0].combinedScore)).toBe(true);
  });

  it("Finding 21 (P3): clears stale results on pending and failed requests in both MV3 Extension Reader and Search tabs while preserving cross-tab state", async () => {
    const appHtml = readFileSync(resolve(process.cwd(), "extension/app.html"), "utf8");
    const uiDoc = sharedTestDom.parseHtml(appHtml);

    let readerBehavior: "ok_1" | "pending" | "fail" | "ok_2" = "ok_1";
    let searchBehavior: "ok_1" | "fail" | "ok_2" = "ok_1";
    let rejectPendingReader!: (err: Error) => void;
    let resolvePendingReaderEntered!: () => void;
    let pendingReaderEntered = new Promise<void>((r) => {
      resolvePendingReaderEntered = r;
    });

    const transport = {
      name: "ext-ui-transport",
      async request(req: { url: string }) {
        if (req.url.includes("wikipedia.org")) {
          if (searchBehavior === "fail") {
            throw new Error("Simulated search provider outage");
          }
          const title = searchBehavior === "ok_1" ? "First Search Hit" : "Third Search Hit";
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            finalUrl: req.url,
            contentType: "application/json",
            headers: {},
            text: JSON.stringify({
              query: { search: [{ pageid: 1, title, snippet: "Search body" }] },
            }),
            truncated: false,
            byteLength: 100,
            elapsedMs: 1,
          };
        }

        if (readerBehavior === "pending") {
          return new Promise<never>((_res, rej) => {
            rejectPendingReader = rej;
            resolvePendingReaderEntered();
          });
        }
        if (readerBehavior === "fail") {
          throw new Error("Simulated reader 502 Bad Gateway");
        }
        const docTitle = readerBehavior === "ok_1" ? "First Reader Doc" : "Replacement Reader Doc";
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          finalUrl: req.url,
          contentType: "text/html; charset=utf-8",
          headers: {},
          text: makeHtmlArticle(docTitle, [
            `Complete body text for ${docTitle} inside the MV3 extension UI.`,
          ]),
          truncated: false,
          byteLength: 200,
          elapsedMs: 1,
        };
      },
    };

    const client = new FanoutClient({ transport, dom: sharedTestDom });
    const controller = initExtensionApp(uiDoc, client);

    const tabSearch = uiDoc.getElementById("tab-search") as HTMLButtonElement;
    const tabReader = uiDoc.getElementById("tab-reader") as HTMLButtonElement;
    const searchQuery = uiDoc.getElementById("search-query") as HTMLInputElement;
    const searchEngines = uiDoc.getElementById("search-engines") as HTMLInputElement;
    const searchDeep = uiDoc.getElementById("search-deep") as HTMLInputElement;
    const searchFresh = uiDoc.getElementById("search-fresh") as HTMLInputElement;
    const searchForm = uiDoc.getElementById("search-form") as HTMLFormElement;
    const readerUrl = uiDoc.getElementById("reader-url") as HTMLInputElement;
    const readerForm = uiDoc.getElementById("reader-form") as HTMLFormElement;
    const statusLine = uiDoc.getElementById("status-line") as HTMLDivElement;
    const rawOutput = uiDoc.getElementById("raw-output") as HTMLPreElement;

    const submitEvent = () => new (uiDoc.defaultView?.Event ?? Event)("submit");

    // 1. Complete successful Search 1
    searchQuery.value = "first query";
    searchEngines.value = "wikipedia";
    searchDeep.checked = false;
    searchFresh.checked = true;
    searchForm.dispatchEvent(submitEvent());
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.getCurrentFormattedText().text).toContain("First Search Hit");

    // 2. Switch to Reader, load successful Reader Doc 1
    tabReader.click();
    readerUrl.value = "https://docs.example.org/doc-1";
    readerForm.dispatchEvent(submitEvent());
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.getCurrentFormattedText().text).toContain("First Reader Doc");

    // 3. Submit Reader request 2 (pending, then fails) -> export MUST be empty while pending AND after failure!
    readerBehavior = "pending";
    pendingReaderEntered = new Promise<void>((r) => {
      resolvePendingReaderEntered = r;
    });
    readerUrl.value = "https://docs.example.org/doc-2";
    readerForm.dispatchEvent(submitEvent());
    expect(controller.getCurrentFormattedText().text).toBe("");
    expect(rawOutput.textContent).toBe("");

    await pendingReaderEntered;
    rejectPendingReader(new Error("Simulated reader 502 Bad Gateway"));
    await new Promise((r) => setTimeout(r, 20));
    expect(statusLine.textContent).toContain("Reader error:");
    expect(controller.getCurrentFormattedText().text).toBe("");
    expect(rawOutput.textContent).toBe("");

    // Search tab result MUST still be preserved despite Reader failure
    tabSearch.click();
    expect(controller.getCurrentFormattedText().text).toContain("First Search Hit");

    // 4. Fail Search request 2 (throwing invalid engine error) -> Search export clears (never exports stale First Search Hit), then Search request 3 succeeds
    searchEngines.value = "unknown_typo_engine";
    searchQuery.value = "failing query";
    searchForm.dispatchEvent(submitEvent());
    await new Promise((r) => setTimeout(r, 20));
    expect(statusLine.textContent).toContain("Search error:");
    expect(controller.getCurrentFormattedText().text).toBe("");

    searchEngines.value = "wikipedia";
    searchBehavior = "ok_2";
    searchQuery.value = "third query";
    searchForm.dispatchEvent(submitEvent());
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.getCurrentFormattedText().text).toContain("Third Search Hit");

    // 5. Reader recovery succeeds and exports Replacement Reader Doc
    tabReader.click();
    readerBehavior = "ok_2";
    readerUrl.value = "https://docs.example.org/doc-3";
    readerForm.dispatchEvent(submitEvent());
    await new Promise((r) => setTimeout(r, 20));
    expect(controller.getCurrentFormattedText().text).toContain("Replacement Reader Doc");
  });

  it("Finding 23 (P3): preserves complete UTF-16 surrogate pairs around emoji and non-BMP characters at every clipping and token-budget boundary", () => {
    expect(CHARS_PER_TOKEN).toBe(3.8);
    const emojiStream = "A😀B🚀C𝕳D".repeat(40);

    // 1. Sweep every small token budget (1..25) and every character clip length (1..30): NEVER emit a lone surrogate!
    for (let tok = 1; tok <= 25; tok++) {
      const truncated = truncateTextToTokenBudget(emojiStream, tok);
      expect(hasLoneUtf16Surrogate(truncated), `lone surrogate at budget=${tok}`).toBe(
        false
      );
      expect(estimateTokens(truncated)).toBeLessThanOrEqual(tok);
    }

    for (let maxChars = 1; maxChars <= 30; maxChars++) {
      const clipped = clipStr(emojiStream, maxChars);
      expect(hasLoneUtf16Surrogate(clipped), `lone surrogate at maxChars=${maxChars}`).toBe(
        false
      );
      expect(clipped.length).toBeLessThanOrEqual(maxChars);
    }

    // 2. Structured exports containing emoji titles/snippets under tight budgets remain well-formed Unicode and parseable
    const { transport } = createFixtureTransport(() => ({
      text: JSON.stringify({
        query: {
          search: [
            {
              pageid: 1,
              title: "A😀B🚀C𝕳D ".repeat(12),
              snippet: "A😀B🚀C𝕳D ".repeat(30),
            },
          ],
        },
      }),
    }));
    const client = new FanoutClient({ transport, dom: sharedTestDom });

    return client
      .webSearch("emoji unicode boundary", {
        engines: "wikipedia",
        deepReadTopN: 0,
        maxOutputTokens: 90,
      })
      .then((res) => {
        for (const fmt of ["markdown", "json", "html", "csv", "rss"] as ExportFormat[]) {
          const out = exportSearchResponse(res, fmt);
          expect(hasLoneUtf16Surrogate(out), `lone surrogate in ${fmt} export`).toBe(
            false
          );
          expect(estimateTokens(out)).toBeLessThanOrEqual(90);
          if (fmt === "json") {
            expect(() => JSON.parse(out)).not.toThrow();
          } else if (fmt === "rss") {
            expect(sharedTestDom.parseXml(out).querySelector("rss > channel")).not.toBeNull();
          }
        }
      });
  });
});
