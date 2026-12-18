import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_CRAWL_MAX_DEPTH,
  dispatchFanoutToolCall,
  evaluateRobotsTxt,
  FanoutClient,
  LocalDocumentIndex,
  MAX_CRAWL_MAX_DEPTH,
  NativeFetchTransport,
  parseRobotsTxt,
  RobotsBlockedError,
  SsrfBlockedError,
  UnsupportedMediaTypeError,
  type PinnedConnectionRawResponse,
  type PinnedConnectionRequest,
} from "../src/index.js";
import {
  createFixtureTransport,
  makeHtmlArticle,
  sharedTestDom,
} from "./helpers/test-fixtures.js";

describe("v1.1.1 Network Security, Robots, Crawler & Media Regressions (Findings 4, 5, 6, 9, 10, 11, 14, 22 + Ponytail Track B)", () => {
  it("Finding 4 (P1): enforces manual redirect validation in browser window contexts, rejects opaque redirects before contacting private targets, and validates the README TinyJS fanoutFetch snippet", async () => {
    const prevWindow = (globalThis as Record<string, unknown>).window;
    const seenRedirects: Array<{ url: string; redirectMode: RequestRedirect | undefined }> = [];

    try {
      // Simulate browser window document runtime
      (globalThis as Record<string, unknown>).window = { document: {} };

      const browserMockFetch = (async (
        input: string | URL | Request,
        init?: RequestInit
      ): Promise<Response> => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        seenRedirects.push({ url, redirectMode: init?.redirect });

        if (url === "https://public.example.org/opaque-bounce") {
          // Simulate browser cross-origin manual fetch returning opaqueredirect
          const opaque = {
            ok: false,
            status: 0,
            statusText: "",
            type: "opaqueredirect",
            url,
            redirected: false,
            headers: new Headers(),
            arrayBuffer: async () => new ArrayBuffer(0),
          } as unknown as Response;
          return opaque;
        }
        if (url === "https://public.example.org/private-302") {
          return new Response("", {
            status: 302,
            headers: { location: "http://127.0.0.1:8080/internal-admin" },
          });
        }
        if (url.startsWith("https://public.example.org/hop-")) {
          const idx = Number.parseInt(url.split("/hop-")[1], 10);
          if (idx < 3) {
            return new Response("", {
              status: 302,
              headers: { location: `https://public.example.org/hop-${idx + 1}` },
            });
          }
          return new Response("Final hop body", {
            status: 200,
            headers: { "content-type": "text/plain; charset=utf-8" },
          });
        }
        throw new Error(`Unexpected fetch to ${url}`);
      }) as typeof fetch;

      const browserTransport = new NativeFetchTransport(browserMockFetch, {
        maxRedirects: 3,
      });

      // 1. Opaque browser redirect MUST be rejected with SsrfBlockedError (and redirect: "manual" must be set)
      await expect(
        browserTransport.request({ url: "https://public.example.org/opaque-bounce" })
      ).rejects.toThrow(SsrfBlockedError);
      expect(seenRedirects[0]).toEqual({
        url: "https://public.example.org/opaque-bounce",
        redirectMode: "manual",
      });

      // 2. Visible 302 redirect to loopback MUST be blocked before issuing any request to 127.0.0.1
      seenRedirects.length = 0;
      await expect(
        browserTransport.request({ url: "https://public.example.org/private-302" })
      ).rejects.toThrow(SsrfBlockedError);
      expect(seenRedirects.map((s) => s.url)).toEqual([
        "https://public.example.org/private-302",
      ]);

      // 3. Permitted public-to-public redirect chain within maxRedirects succeeds, and every hop uses redirect: "manual"
      seenRedirects.length = 0;
      const okChain = await browserTransport.request({
        url: "https://public.example.org/hop-1",
      });
      expect(okChain.status).toBe(200);
      expect(okChain.finalUrl).toBe("https://public.example.org/hop-3");
      expect(seenRedirects.every((s) => s.redirectMode === "manual")).toBe(true);

      // 4. Exceeding maxRedirects rejects predictably
      const tightRedirectTransport = new NativeFetchTransport(browserMockFetch, {
        maxRedirects: 1,
      });
      await expect(
        tightRedirectTransport.request({ url: "https://public.example.org/hop-1" })
      ).rejects.toThrow(/Maximum redirects \(1\) exceeded/);
    } finally {
      if (prevWindow === undefined) {
        delete (globalThis as Record<string, unknown>).window;
      } else {
        (globalThis as Record<string, unknown>).window = prevWindow;
      }
    }

    // 5. Extract and test the actual README.md TinyJS `async fanoutFetch(req)` example for manual redirect SSRF blocking
    const readme = readFileSync(resolve(process.cwd(), "README.md"), "utf8");
    const startIdx = readme.indexOf("async fanoutFetch(req) {");
    expect(startIdx).toBeGreaterThan(0);
    const fenceEnd = readme.indexOf("```", startIdx);
    const snippetSource = readme.slice(startIdx, fenceEnd);
    const lastBrace = snippetSource.lastIndexOf("}");
    const methodBlock = snippetSource.slice(0, lastBrace + 1);

    const tinyVisited: string[] = [];
    const tinyStubFetch = async (url: string, init?: RequestInit): Promise<Response> => {
      expect(init?.redirect).toBe("manual");
      tinyVisited.push(url);
      if (url === "https://public.example.org/tiny-bounce") {
        return new Response("", {
          status: 302,
          headers: { location: "http://127.0.0.1:9000/secret" },
        });
      }
      return new Response("Should never reach loopback", { status: 200 });
    };

    const buildTinyHandler = new Function(
      "fetch",
      `return ({ ${methodBlock} }).fanoutFetch;`
    ) as (f: typeof tinyStubFetch) => (req: { url: string }) => Promise<unknown>;
    const fanoutFetch = buildTinyHandler(tinyStubFetch);

    await expect(
      fanoutFetch({ url: "https://public.example.org/tiny-bounce" })
    ).rejects.toThrow(/Blocked outbound request to private or reserved/i);
    expect(tinyVisited).toEqual(["https://public.example.org/tiny-bounce"]);
  });

  it("Finding 5 (P1): bounds failed page attempts, pre-reserves concurrent batch slots, caps queued candidate links, enforces overall maxDurationMs deadline, and reports stopReason", async () => {
    const brokenLinksHtml = Array.from(
      { length: 8 },
      (_, i) => `<a href="https://docs.example.org/broken-${i + 1}">Broken ${i + 1}</a>`
    ).join(" ");

    // 1. Seed + 8 broken links with maxPages: 2 (default maxAttempts = maxPages * 2 = 4) at concurrency 1 and 6
    for (const concurrency of [1, 6]) {
      const { transport, calls } = createFixtureTransport((req) => {
        if (req.url === "https://docs.example.org/robots.txt") {
          return { status: 404, text: "" };
        }
        if (req.url === "https://docs.example.org/") {
          return {
            contentType: "text/html; charset=utf-8",
            text: makeHtmlArticle(
              "Seed Documentation Index",
              ["Seed overview page linking to eight broken pages."],
              `<nav>${brokenLinksHtml}</nav>`
            ),
          };
        }
        return { status: 500, contentType: "text/html", text: "Internal Server Error" };
      });

      const client = new FanoutClient({ transport, dom: sharedTestDom });
      const res = await client.webCrawl("https://docs.example.org/", {
        maxPages: 2,
        maxAttempts: 4,
        maxDepth: 1,
        concurrency,
        respectRobotsTxt: true,
        autoIndex: false,
      });

      const pageCalls = calls.filter((u) => !u.endsWith("/robots.txt"));
      expect(res.pagesCrawled).toBe(1);
      expect(res.pageAttempts).toBe(4);
      expect(pageCalls).toHaveLength(4);
      expect(res.robotsRequests).toBe(1);
      expect(res.stopReason).toBe("max_attempts");
    }

    // 2. All-failure site stops cleanly with zero crawled pages and records skipped error without hanging
    const allFailFixture = createFixtureTransport(() => ({
      status: 503,
      contentType: "text/plain",
      text: "Unavailable",
    }));
    const allFailClient = new FanoutClient({
      transport: allFailFixture.transport,
      dom: sharedTestDom,
    });
    const allFailDrainRes = await allFailClient.webCrawl("https://down.example.org/", {
      maxPages: 2,
      maxAttempts: 4,
      concurrency: 6,
      respectRobotsTxt: false,
      autoIndex: false,
    });
    expect(allFailDrainRes.pagesCrawled).toBe(0);
    expect(allFailDrainRes.pageAttempts).toBe(1);
    expect(allFailDrainRes.skipped).toHaveLength(1);
    expect(allFailDrainRes.stopReason).toBe("completed");

    // 3. maxQueueSize caps queued links and sets stopReason: "queue_limit" when exhausted
    const manyLinks = Array.from(
      { length: 12 },
      (_, i) => `<a href="https://docs.example.org/p-${i + 1}">Page ${i + 1}</a>`
    ).join(" ");
    const queueFixture = createFixtureTransport((req) => ({
      contentType: "text/html; charset=utf-8",
      text: makeHtmlArticle(
        `Doc ${req.url}`,
        ["Documentation body text for bounded queue testing."],
        req.url === "https://docs.example.org/" ? `<nav>${manyLinks}</nav>` : ""
      ),
    }));
    const queueClient = new FanoutClient({
      transport: queueFixture.transport,
      dom: sharedTestDom,
    });
    const queueRes = await queueClient.webCrawl("https://docs.example.org/", {
      maxPages: 10,
      maxAttempts: 20,
      maxQueueSize: 3,
      respectRobotsTxt: false,
      autoIndex: false,
    });
    expect(queueRes.queuedLinksCount).toBeLessThanOrEqual(3);
    // 1 seed popped before discovery + 3 pending frontier links admitted (9 excess links dropped)
    expect(queueRes.pagesCrawled).toBe(4);
    expect(queueRes.stopReason).toBe("queue_limit");

    // 4. Overall maxDurationMs deadline stops slow crawls deterministically with stopReason: "timeout"
    const slowFixture = createFixtureTransport(async (req) => {
      if (req.url !== "https://slow.example.org/") {
        await new Promise((r) => setTimeout(r, 60));
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: makeHtmlArticle(
          "Slow Site",
          ["Slow page body text for deadline enforcement verification."],
          `<nav><a href="https://slow.example.org/step-1">Step 1</a><a href="https://slow.example.org/step-2">Step 2</a></nav>`
        ),
      };
    });
    const slowClient = new FanoutClient({
      transport: slowFixture.transport,
      dom: sharedTestDom,
    });
    const timeoutRes = await slowClient.webCrawl("https://slow.example.org/", {
      maxPages: 5,
      maxDurationMs: 25,
      concurrency: 1,
      respectRobotsTxt: false,
      autoIndex: false,
    });
    expect(timeoutRes.stopReason).toBe("timeout");
    expect(timeoutRes.pagesCrawled).toBeLessThan(3);
  });

  it("Finding 6 (P1): enforces host, subdomain, pathPrefix, and robots rules on redirect destinations and deduplicates canonical final URLs", async () => {
    const { transport } = createFixtureTransport((req) => {
      if (req.url === "https://docs.example.org/guide/") {
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle(
            "Guide Root",
            ["Main guide landing page linking to aliases and redirected routes."],
            `<nav>
              <a href="https://docs.example.org/guide/escape-host-a">Escape Host A</a>
              <a href="https://docs.example.org/guide/escape-path-b">Escape Path B</a>
              <a href="https://docs.example.org/guide/alias-1">Alias 1</a>
              <a href="https://docs.example.org/guide/alias-2">Alias 2</a>
            </nav>`
          ),
        };
      }
      if (req.url === "https://docs.example.org/guide/escape-host-a") {
        return {
          contentType: "text/html; charset=utf-8",
          finalUrl: "https://other.example.net/private/secret",
          text: makeHtmlArticle("Escaped Host Secret", [
            "Out-of-host redirected page that must never be counted or indexed.",
          ]),
        };
      }
      if (req.url === "https://docs.example.org/guide/escape-path-b") {
        return {
          contentType: "text/html; charset=utf-8",
          finalUrl: "https://docs.example.org/private/billing",
          text: makeHtmlArticle("Escaped Path Secret", [
            "Out-of-prefix redirected page that must never be counted or indexed.",
          ]),
        };
      }
      if (
        req.url === "https://docs.example.org/guide/alias-1" ||
        req.url === "https://docs.example.org/guide/alias-2"
      ) {
        return {
          contentType: "text/html; charset=utf-8",
          finalUrl: "https://docs.example.org/guide/canonical-install",
          text: makeHtmlArticle("Canonical Install Guide", [
            "Shared canonical destination reached via two separate guide alias links.",
          ]),
        };
      }
      if (req.url === "https://docs.example.org/map-seed") {
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle(
            "Map Seed",
            ["Seed linking to subdomain routes."],
            `<nav>
              <a href="https://api.docs.example.org/guide/auth">Subdomain Guide Auth</a>
              <a href="https://api.docs.example.org/blog/release">Subdomain Blog Post</a>
            </nav>`
          ),
        };
      }
      return { status: 404, text: "Not found" };
    });

    const localIndex = new LocalDocumentIndex();
    const client = new FanoutClient({ transport, dom: sharedTestDom, localIndex });

    const crawl = await client.webCrawl("https://docs.example.org/guide/", {
      pathPrefix: "/guide",
      maxPages: 10,
      maxDepth: 1,
      respectRobotsTxt: false,
      autoIndex: true,
    });

    // Only Guide Root + 1 deduplicated Canonical Install Guide should be accepted!
    expect(crawl.pages.map((p) => p.url)).toEqual([
      "https://docs.example.org/guide/",
      "https://docs.example.org/guide/canonical-install",
    ]);
    expect(crawl.pagesCrawled).toBe(2);
    expect(localIndex.size).toBe(2);
    expect(localIndex.getDocument("https://other.example.net/private/secret")).toBeNull();
    expect(localIndex.getDocument("https://docs.example.org/private/billing")).toBeNull();

    // Subdomain pathPrefix enforcement in webMap: `/blog` on subdomain rejected while `/guide/auth` admitted
    const mapped = await client.webMap("https://docs.example.org/map-seed", {
      includeSubdomains: true,
      pathPrefix: "/guide",
      includeSitemap: false,
      respectRobotsTxt: false,
    });
    const mappedUrls = mapped.links.map((l) => l.url);
    expect(mappedUrls).toContain("https://api.docs.example.org/guide/auth");
    expect(mappedUrls).not.toContain("https://api.docs.example.org/blog/release");
  });

  it("Finding 9 (P2): fails closed temporarily when /robots.txt times out, returns 429, or returns 503, preserves 404 allow-all, and recovers once the outage ends", async () => {
    let robotsMode: "timeout" | "429" | "503" | "404" = "timeout";
    const pageRequests: string[] = [];

    const { transport } = createFixtureTransport((req) => {
      if (req.url === "https://strict-site.example.org/robots.txt") {
        if (robotsMode === "timeout") {
          throw new Error("ETIMEDOUT simulated robots.txt network timeout");
        }
        if (robotsMode === "429") {
          return { status: 429, contentType: "text/plain", text: "Too Many Requests" };
        }
        if (robotsMode === "503") {
          return { status: 503, contentType: "text/plain", text: "Service Unavailable" };
        }
        return { status: 404, contentType: "text/plain", text: "Not Found" };
      }
      pageRequests.push(req.url);
      return {
        contentType: "text/html; charset=utf-8",
        text: makeHtmlArticle("Protected Origin Article", [
          "Article content accessible only after robots.txt policy allows access.",
        ]),
      };
    });

    const client = new FanoutClient({ transport, dom: sharedTestDom });

    for (const outageMode of ["timeout", "429", "503"] as const) {
      robotsMode = outageMode;
      await expect(
        client.webFetch("https://strict-site.example.org/article", {
          respectRobotsTxt: true,
        })
      ).rejects.toThrow(RobotsBlockedError);

      // Crawler also denies access when robots.txt fails with timeout/429/503
      const crawlBlocked = await client.webCrawl(
        "https://strict-site.example.org/article",
        {
          maxPages: 1,
          respectRobotsTxt: true,
          autoIndex: false,
        }
      );
      expect(crawlBlocked.pagesCrawled).toBe(0);
    }
    expect(pageRequests).toHaveLength(0);

    // Once outage resolves to HTTP 404 (no robots.txt), access immediately succeeds (temporary deny was NOT cached for 24h)
    robotsMode = "404";
    const recoveredDoc = await client.webFetch(
      "https://strict-site.example.org/article",
      { respectRobotsTxt: true }
    );
    expect(recoveredDoc.title).toBe("Protected Origin Article");
    expect(pageRequests).toEqual(["https://strict-site.example.org/article"]);
  });

  it("Finding 10 (P2): matches literal and percent-encoded accented, Japanese, and Chinese robots.txt paths identically while keeping reserved %2F distinct", () => {
    const parsed = parseRobotsTxt(
      [
        "User-agent: *",
        "Disallow: /café",
        "Disallow: /文書/ガイド",
        "Disallow: /文档/私密",
        "Allow: /文書/ガイド/公開$",
        "Disallow: / encoded%2Fslash",
        "Disallow: /encoded%2Fslash",
      ].join("\n")
    );

    // Accented literal vs encoded
    expect(evaluateRobotsTxt(parsed, "https://example.org/café/menu").allowed).toBe(false);
    expect(evaluateRobotsTxt(parsed, "https://example.org/caf%C3%A9/menu").allowed).toBe(
      false
    );
    expect(evaluateRobotsTxt(parsed, "https://example.org/caf%c3%a9/menu").allowed).toBe(
      false
    );

    // Japanese literal vs encoded + end-anchor Allow override
    expect(
      evaluateRobotsTxt(parsed, "https://example.org/文書/ガイド/内部").allowed
    ).toBe(false);
    expect(
      evaluateRobotsTxt(
        parsed,
        "https://example.org/%E6%96%87%E6%9B%B8/%E3%82%AC%E3%82%A4%E3%83%89/%E5%86%85%E9%83%A8"
      ).allowed
    ).toBe(false);
    expect(
      evaluateRobotsTxt(parsed, "https://example.org/文書/ガイド/公開").allowed
    ).toBe(true);

    // Chinese literal vs encoded
    expect(evaluateRobotsTxt(parsed, "https://example.org/文档/私密/page").allowed).toBe(
      false
    );
    expect(
      evaluateRobotsTxt(
        parsed,
        "https://example.org/%E6%96%87%E6%A1%A3/%E7%A7%81%E5%AF%86/page"
      ).allowed
    ).toBe(false);

    // Reserved `%2F` delimiter stays distinct from literal `/`
    expect(
      evaluateRobotsTxt(parsed, "https://example.org/encoded%2Fslash/item").allowed
    ).toBe(false);
    expect(
      evaluateRobotsTxt(parsed, "https://example.org/encoded%2fslash/item").allowed
    ).toBe(false);
    expect(
      evaluateRobotsTxt(parsed, "https://example.org/encoded/slash/item").allowed
    ).toBe(true);
  });

  it("Finding 11 (P2): pins validated DNS addresses at connection time across public, mixed, empty, and rebinding DNS sets and enforces default Node connection protection", async () => {
    const connectedTargets: Array<{ url: string; pinnedAddress?: string }> = [];
    const dnsMap = new Map<string, string[]>([
      ["public.example.org", ["93.184.216.34"]],
      ["mixed.example.org", ["93.184.216.34", "127.0.0.1"]],
      ["empty.example.org", []],
      ["allowed-internal.example.org", ["10.20.30.40"]],
    ]);
    let dynamicAttempt = 0;

    const fakePinnedAdapter = async (
      req: PinnedConnectionRequest
    ): Promise<PinnedConnectionRawResponse> => {
      connectedTargets.push({ url: req.url, pinnedAddress: req.pinnedAddress });
      if (req.url === "https://public.example.org/rebind-hop") {
        return {
          status: 302,
          statusText: "Found",
          headers: { location: "https://dynamic.example.org/target" },
          bodyBytes: new Uint8Array(0),
          truncated: false,
        };
      }
      return {
        status: 200,
        statusText: "OK",
        headers: { "content-type": "text/plain; charset=utf-8" },
        bodyBytes: new TextEncoder().encode("Pinned connection OK"),
        truncated: false,
      };
    };

    const transport = new NativeFetchTransport({
      dnsLookup: async (host) => {
        if (host === "dynamic.example.org") {
          dynamicAttempt += 1;
          return dynamicAttempt === 1 ? ["93.184.216.34"] : ["169.254.169.254"];
        }
        return dnsMap.get(host) ?? [];
      },
      pinnedConnectAdapter: fakePinnedAdapter,
      allowedHosts: ["allowed-internal.example.org"],
    });

    // 1. Public address set pins exact validated IP
    const okPublic = await transport.request({ url: "https://public.example.org/hello" });
    expect(okPublic.text).toBe("Pinned connection OK");
    expect(connectedTargets[0]).toEqual({
      url: "https://public.example.org/hello",
      pinnedAddress: "93.184.216.34",
    });

    // 2. Mixed public + loopback DNS answer MUST be blocked before connecting
    connectedTargets.length = 0;
    await expect(
      transport.request({ url: "https://mixed.example.org/data" })
    ).rejects.toThrow(SsrfBlockedError);
    expect(connectedTargets).toHaveLength(0);

    // 3. Empty DNS answer MUST be blocked before connecting
    await expect(
      transport.request({ url: "https://empty.example.org/data" })
    ).rejects.toThrow(SsrfBlockedError);
    expect(connectedTargets).toHaveLength(0);

    // 4. Changing/rebinding DNS across requests (first public, second 169.254.169.254 on redirect hop)
    const firstDynamic = await transport.request({
      url: "https://dynamic.example.org/target",
    });
    expect(firstDynamic.status).toBe(200);

    connectedTargets.length = 0;
    await expect(
      transport.request({ url: "https://public.example.org/rebind-hop" })
    ).rejects.toThrow(SsrfBlockedError);
    // Initial hop ran against 93.184.216.34, second hop to rebound 169.254.169.254 never connected!
    expect(connectedTargets).toEqual([
      { url: "https://public.example.org/rebind-hop", pinnedAddress: "93.184.216.34" },
    ]);

    // 5. Explicit allowedHosts exception permits connection to 10.20.30.40
    const allowedInternal = await transport.request({
      url: "https://allowed-internal.example.org/status",
    });
    expect(allowedInternal.status).toBe(200);
    expect(connectedTargets[connectedTargets.length - 1]?.pinnedAddress).toBe(
      "10.20.30.40"
    );

    // 6. Real Node HTTP loopback server verification: default NativeFetchTransport blocks a public-looking hostname whose DNS resolves to 127.0.0.1, and connects when allowPrivateNetworks: true
    let serverHits = 0;
    const server = createServer((_req, res) => {
      serverHits += 1;
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("local-node-server-ok");
    });
    await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
    const addr = server.address() as { port: number };

    try {
      const strictNodeTransport = new NativeFetchTransport({
        dnsLookup: async () => ["127.0.0.1"],
      });
      await expect(
        strictNodeTransport.request({
          url: `http://rebind-check.example.org:${addr.port}/probe`,
        })
      ).rejects.toThrow(SsrfBlockedError);
      expect(serverHits).toBe(0);

      const allowedNodeTransport = new NativeFetchTransport({
        blockPrivateNetworks: false,
        dnsLookup: async () => ["127.0.0.1"],
      });
      const livePinnedRes = await allowedNodeTransport.request({
        url: `http://rebind-check.example.org:${addr.port}/probe`,
      });
      expect(livePinnedRes.status).toBe(200);
      expect(livePinnedRes.text).toBe("local-node-server-ok");
      expect(serverHits).toBe(1);
    } finally {
      await new Promise<void>((res) => server.close(() => res()));
    }
  });

  it("Finding 14 (P2) & Ponytail Track B: shares media classification and binary sniffing across webFetch and webCrawl so ZIPs, PDFs, and binary payloads never enter the index", async () => {
    const zipPayload = "PK\x03\x04\x14\x00\x00\x00\x08\x00binary-archive-entry-contents";
    const controlBinaryPayload = "DATA\x00\x01\x02\x03\x04\x05\x06\x07binary-stream";
    const pdfPayload = "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj";

    const { transport } = createFixtureTransport((req) => {
      if (req.url === "https://docs.example.org/") {
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle(
            "Documentation Portal",
            ["Portal root linking to valid documents and downloadable binary assets."],
            `<nav>
              <a href="https://docs.example.org/release.bin">ZIP without extension</a>
              <a href="https://docs.example.org/raw-bytes">Headerless Binary</a>
              <a href="https://docs.example.org/manual-stream">Headerless PDF</a>
              <a href="https://docs.example.org/notes-txt">Plain Text Guide</a>
              <a href="https://docs.example.org/meta-json">JSON Spec</a>
              <a href="https://docs.example.org/feed-xml">RSS Feed</a>
            </nav>`
          ),
        };
      }
      if (req.url === "https://docs.example.org/release.bin") {
        return { contentType: "application/zip", text: zipPayload };
      }
      if (req.url === "https://docs.example.org/raw-bytes") {
        return { contentType: "", text: controlBinaryPayload };
      }
      if (req.url === "https://docs.example.org/manual-stream") {
        return { contentType: "text/html; charset=utf-8", text: pdfPayload };
      }
      if (req.url === "https://docs.example.org/notes-txt") {
        return {
          contentType: "text/plain; charset=utf-8",
          text: "Plain text deployment checklist with clear ASCII instructions.",
        };
      }
      if (req.url === "https://docs.example.org/meta-json") {
        return {
          contentType: "application/json; charset=utf-8",
          text: JSON.stringify({ service: "fanoutJS", version: "1.1.1" }),
        };
      }
      if (req.url === "https://docs.example.org/feed-xml") {
        return {
          contentType: "application/rss+xml; charset=utf-8",
          text: `<?xml version="1.0"?><rss version="2.0"><channel><title>Changelog</title><item><title>v1.1.1</title><link>https://docs.example.org/v111</link><description>Release notes</description></item></channel></rss>`,
        };
      }
      return { status: 404, text: "Not found" };
    });

    const localIndex = new LocalDocumentIndex();
    const client = new FanoutClient({ transport, dom: sharedTestDom, localIndex });

    // 1. Direct webFetch rejects all 3 binary payloads with UnsupportedMediaTypeError
    for (const badUrl of [
      "https://docs.example.org/release.bin",
      "https://docs.example.org/raw-bytes",
      "https://docs.example.org/manual-stream",
    ]) {
      await expect(client.webFetch(badUrl)).rejects.toThrow(UnsupportedMediaTypeError);
    }

    // 2. webCrawl over the exact same links skips all 3 binary payloads and indexes only the 4 valid text/HTML/JSON/XML docs!
    const crawl = await client.webCrawl("https://docs.example.org/", {
      maxPages: 10,
      maxAttempts: 20,
      maxDepth: 1,
      respectRobotsTxt: false,
      autoIndex: true,
    });

    const crawledUrls = crawl.pages.map((p) => p.url).sort();
    expect(crawledUrls).toEqual([
      "https://docs.example.org/",
      "https://docs.example.org/feed-xml",
      "https://docs.example.org/meta-json",
      "https://docs.example.org/notes-txt",
    ]);
    expect(localIndex.getDocument("https://docs.example.org/release.bin")).toBeNull();
    expect(localIndex.getDocument("https://docs.example.org/raw-bytes")).toBeNull();
    expect(localIndex.getDocument("https://docs.example.org/manual-stream")).toBeNull();
  });

  it("Finding 22 (P3): unifies default maxDepth (1) and maximum maxDepth (5) across SDK and web_crawl tool dispatcher and implements forceFresh leaf cache control", async () => {
    expect(DEFAULT_CRAWL_MAX_DEPTH).toBe(1);
    expect(MAX_CRAWL_MAX_DEPTH).toBe(5);

    let leafVersion = 1;
    const { transport, calls } = createFixtureTransport((req) => {
      const m = req.url.match(/\/level-(\d+)$/);
      const lvl = m ? Number.parseInt(m[1], 10) : 0;
      const nextLink =
        lvl < 7
          ? `<nav><a href="https://depth.example.org/level-${lvl + 1}">Next Level ${lvl + 1}</a></nav>`
          : "";
      return {
        contentType: "text/html; charset=utf-8",
        text: makeHtmlArticle(
          `Level ${lvl} rev${leafVersion}`,
          [`Depth level ${lvl} content body revision ${leafVersion}.`],
          nextLink
        ),
      };
    });

    const client = new FanoutClient({ transport, dom: sharedTestDom });

    // 1. Omitted maxDepth defaults to 1 (reaches level-0 and level-1 ONLY; never reaches depth-2 grandchild!)
    const omittedSdk = await client.webCrawl("https://depth.example.org/level-0", {
      maxPages: 20,
      respectRobotsTxt: false,
      autoIndex: false,
    });
    expect(omittedSdk.pages.map((p) => p.url)).toEqual([
      "https://depth.example.org/level-0",
      "https://depth.example.org/level-1",
    ]);

    const omittedToolRaw = await dispatchFanoutToolCall(client, "web_crawl", {
      url: "https://depth.example.org/level-0",
      max_pages: 20,
      respect_robots_txt: false,
      auto_index: false,
      format: "json",
    });
    const omittedTool = JSON.parse(omittedToolRaw) as {
      pages: Array<{ url: string; title: string }>;
    };
    expect(omittedTool.pages.map((p) => p.url)).toEqual([
      "https://depth.example.org/level-0",
      "https://depth.example.org/level-1",
    ]);

    // 2. maxDepth: 0 crawls only the seed URL
    const depthZero = await client.webCrawl("https://depth.example.org/level-0", {
      maxDepth: 0,
      maxPages: 20,
      respectRobotsTxt: false,
      autoIndex: false,
    });
    expect(depthZero.pages).toHaveLength(1);

    // 3. Over-limit maxDepth (e.g. 99) clamps to MAX_CRAWL_MAX_DEPTH === 5 (levels 0..5 = 6 pages, never level-6)
    const clampedSdk = await client.webCrawl("https://depth.example.org/level-0", {
      maxDepth: 99,
      maxPages: 20,
      respectRobotsTxt: false,
      autoIndex: false,
    });
    expect(clampedSdk.maxDepth).toBe(5);
    expect(clampedSdk.pages).toHaveLength(6);
    expect(clampedSdk.pages[5].url).toBe("https://depth.example.org/level-5");

    // 4. forceFresh behavior: crawling leaf without links (`level-7`) reuses page cache when forceFresh: false, and hits network when forceFresh: true
    await client.webFetch("https://depth.example.org/level-7");
    const callsBeforeCachedCrawl = calls.length;
    leafVersion = 2;

    const cachedLeafCrawl = await client.webCrawl("https://depth.example.org/level-7", {
      maxDepth: 0,
      forceFresh: false,
      respectRobotsTxt: false,
      autoIndex: false,
    });
    expect(calls.length).toBe(callsBeforeCachedCrawl);
    expect(cachedLeafCrawl.pages[0].title).toBe("Level 7 rev1");

    const freshLeafCrawl = await client.webCrawl("https://depth.example.org/level-7", {
      maxDepth: 0,
      forceFresh: true,
      respectRobotsTxt: false,
      autoIndex: false,
    });
    expect(calls.length).toBe(callsBeforeCachedCrawl + 1);
    expect(freshLeafCrawl.pages[0].title).toBe("Level 7 rev2");
  });
});
