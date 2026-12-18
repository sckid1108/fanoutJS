import { build as esbuildBuild } from "esbuild";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { MessageChannel, Worker } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import { initExtensionApp } from "../extension/app.js";
import {
  attachMcpStreamServer,
  isCliEntrypoint,
  StdioRpcFrameParser,
} from "../src/cli/fanout-mcp.js";
import { executeWebCrawl } from "../src/crawler/site-crawler.js";
import { clearStackExchangeMethodCooldowns } from "../src/engines/open-api-engines.js";
import {
  ChromeStorageCacheStore,
  DEFAULT_SETTINGS,
  dispatchFanoutToolCall,
  estimateTokens,
  FANOUT_LLM_TOOLS,
  FANOUT_VERSION,
  FanoutClient,
  LocalDocumentIndex,
  MemoryCacheStore,
  NativeFetchTransport,
  RobotsBlockedError,
  RobotsTxtPolicy,
  SsrfBlockedError,
  UnsupportedMediaTypeError,
  type ExportFormat,
  type FetchedDocument,
  type PinnedConnectionRawResponse,
} from "../src/index.js";
import { executeWebFetch } from "../src/reader/web-fetch.js";
import {
  createFixtureTransport,
  createInstrumentedChromeStorage,
  makeHtmlArticle,
  sharedTestDom,
} from "./helpers/test-fixtures.js";

function isWellFormedUnicode(str: string): boolean {
  const maybeNative = (str as unknown as { isWellFormed?: () => boolean }).isWellFormed;
  if (typeof maybeNative === "function") {
    return maybeNative.call(str);
  }
  return !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
    str
  );
}

function createGate() {
  let release!: () => void;
  let markEntered!: () => void;
  const entered = new Promise<void>((r) => {
    markEntered = r;
  });
  const wait = new Promise<void>((r) => {
    release = r;
  });
  return { entered, wait, markEntered, release };
}

describe("v1.1.2 Review & Repair Plan Regressions (R01–R18)", () => {
  it("R01 (P1): orders crawl vs direct read writes in both completion orders (200 and 410), across two independent workers, and rejects expired crawl tickets", async () => {
    const targetUrl = "https://docs.example.org/r01-page";

    // 1. Single-runtime race: slow depth-0 forced crawl ("stale apples") vs newer forced direct read ("fresh pears")
    {
      const crawlGate = createGate();
      let callNum = 0;
      const cache = new MemoryCacheStore();
      const { transport } = createFixtureTransport(async () => {
        const myCall = ++callNum;
        if (myCall === 1) {
          crawlGate.markEntered();
          await crawlGate.wait;
          return {
            contentType: "text/html; charset=utf-8",
            text: makeHtmlArticle("stale apples", [
              "Delayed crawl body containing stale apples content.",
            ]),
          };
        }
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle("fresh pears", [
            "Newer direct read body containing fresh pears content.",
          ]),
        };
      });

      const client = new FanoutClient({ transport, dom: sharedTestDom, cache });
      const slowCrawl = client.webCrawl(targetUrl, {
        maxDepth: 0,
        maxPages: 1,
        forceFresh: true,
        respectRobotsTxt: false,
        autoIndex: false,
      });
      await crawlGate.entered;

      const newerDirect = await client.webFetch(targetUrl, { forceFresh: true });
      expect(newerDirect.title).toBe("fresh pears");

      crawlGate.release();
      await slowCrawl;

      const cacheKeys = await cache.listKeys("page:");
      expect(cacheKeys).toHaveLength(1);
      const rawCached = await cache.get<FetchedDocument>(cacheKeys[0]);
      expect(rawCached?.value.title).toBe("fresh pears");

      const nextRead = await client.webFetch(targetUrl);
      expect(nextRead.fromCache).toBe(true);
      expect(nextRead.title).toBe("fresh pears");
    }

    // 2. Single-runtime race: slow crawl ("stale apples") vs newer forced direct read returning HTTP 410 Gone
    {
      const crawlGate = createGate();
      let mode: "seed" | "slow_crawl" | "gone_410" = "seed";
      const cache = new MemoryCacheStore();
      const { transport } = createFixtureTransport(async () => {
        if (mode === "seed") {
          return {
            contentType: "text/html; charset=utf-8",
            text: makeHtmlArticle("initial seed", ["Initial cached page before race."]),
          };
        }
        if (mode === "slow_crawl") {
          crawlGate.markEntered();
          await crawlGate.wait;
          return {
            contentType: "text/html; charset=utf-8",
            text: makeHtmlArticle("stale apples", [
              "Delayed crawl body that must not resurrect withdrawn content.",
            ]),
          };
        }
        return { status: 410, statusText: "Gone", contentType: "text/html", text: "Gone" };
      });

      const client = new FanoutClient({ transport, dom: sharedTestDom, cache });
      await client.webFetch(targetUrl);

      mode = "slow_crawl";
      const slowCrawl = client.webCrawl(targetUrl, {
        maxDepth: 0,
        maxPages: 1,
        forceFresh: true,
        respectRobotsTxt: false,
        autoIndex: false,
      });
      await crawlGate.entered;

      mode = "gone_410";
      await expect(client.webFetch(targetUrl, { forceFresh: true })).rejects.toThrow(
        /HTTP 410/
      );

      crawlGate.release();
      await slowCrawl;

      expect(await cache.listKeys("page:")).toEqual([]);
      await expect(client.webFetch(targetUrl)).rejects.toThrow(/HTTP 410/);
    }

    // 3. Reverse order: slow direct read ("stale direct") vs newer forced crawl ("newer crawl") + expired crawl ticket
    {
      const directGate = createGate();
      let step = 0;
      const cache = new MemoryCacheStore();
      const { transport } = createFixtureTransport(async () => {
        const s = ++step;
        if (s === 1) {
          directGate.markEntered();
          await directGate.wait;
          return {
            contentType: "text/html; charset=utf-8",
            text: makeHtmlArticle("stale direct", [
              "Older direct read finishing after newer crawl.",
            ]),
          };
        }
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle("newer crawl", [
            "Newer forced crawl page that must survive older direct read.",
          ]),
        };
      });

      const client = new FanoutClient({ transport, dom: sharedTestDom, cache });
      const slowDirect = client.webFetch(targetUrl, { forceFresh: true });
      await directGate.entered;

      const fastCrawl = await client.webCrawl(targetUrl, {
        maxDepth: 0,
        maxPages: 1,
        forceFresh: true,
        respectRobotsTxt: false,
        autoIndex: false,
      });
      expect(fastCrawl.pages[0].title).toBe("newer crawl");

      directGate.release();
      await slowDirect;

      const afterReverse = await client.webFetch(targetUrl);
      expect(afterReverse.fromCache).toBe(true);
      expect(afterReverse.title).toBe("newer crawl");

      // Expired crawl ticket cannot overwrite cache even without a concurrent writer
      const expiredCache = new MemoryCacheStore();
      const expiredGate = createGate();
      const expiredTransport = createFixtureTransport(async () => {
        expiredGate.markEntered();
        await expiredGate.wait;
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle("expired crawl write", [
            "Crawl whose ordering lease expired before completion.",
          ]),
        };
      });

      const expiredCrawlPromise = executeWebCrawl(
        targetUrl,
        {
          transport: expiredTransport.transport,
          dom: sharedTestDom,
          settings: DEFAULT_SETTINGS,
          cache: expiredCache,
          robotsPolicy: new RobotsTxtPolicy(),
          orderLeaseMs: 12,
        },
        {
          maxDepth: 0,
          maxPages: 1,
          forceFresh: true,
          respectRobotsTxt: false,
          autoIndex: false,
        }
      );
      await expiredGate.entered;
      await new Promise((r) => setTimeout(r, 30));
      expiredGate.release();
      await expiredCrawlPromise;
      expect(await expiredCache.listKeys("page:")).toEqual([]);
    }

    // 4. Two independent worker threads sharing ChromeStorageCacheStore + Web Locks: slow crawl in Worker 1 vs newer direct 200 & 410 in Worker 2
    const workerTs = `
      import { DOMParser } from "linkedom";
      import { parentPort, workerData } from "node:worker_threads";
      import { ChromeStorageCacheStore, FanoutClient, IsomorphicDomParser } from "./src/index.ts";

      const { port } = workerData;
      let rpcId = 1;
      const pending = new Map();
      const lockWaiters = new Map();

      port.on("message", (msg) => {
        if (msg.kind === "lock_ok") {
          const w = lockWaiters.get(msg.id);
          lockWaiters.delete(msg.id);
          w?.();
          return;
        }
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error));
        else p.resolve(msg.result);
      });

      const callHost = (op, payload) =>
        new Promise((resolve, reject) => {
          const id = rpcId++;
          pending.set(id, { resolve, reject });
          port.postMessage({ id, op, payload });
        });

      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          locks: {
            async request(name, _opts, cb) {
              const lockId = rpcId++;
              await new Promise((res) => {
                lockWaiters.set(lockId, res);
                port.postMessage({ id: lockId, op: "lock_acquire", payload: { name } });
              });
              try {
                return await cb();
              } finally {
                await callHost("lock_release", { name });
              }
            },
          },
        },
      });

      const storage = {
        get: (keys) => callHost("get", keys ?? null),
        set: (items) => callHost("set", items),
        remove: (keys) => callHost("remove", keys),
      };

      const gates = new Map();
      let plan = { status: 200, label: "v0", holdGate: undefined, calls: 0 };

      const transport = {
        name: "r01-worker-transport",
        async request(req) {
          plan.calls += 1;
          if (plan.holdGate) {
            const g = plan.holdGate;
            plan.holdGate = undefined;
            parentPort?.postMessage({ type: "entered", gate: g });
            await new Promise((res) => gates.set(g, res));
          }
          if (plan.status === 410) {
            return {
              ok: false,
              status: 410,
              statusText: "Gone",
              finalUrl: req.url,
              contentType: "text/html",
              headers: {},
              text: "Gone",
              truncated: false,
              byteLength: 4,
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
            text: \`<html><head><title>\${plan.label}</title></head><body><article><h1>\${plan.label}</h1><p>Content for \${plan.label} across isolated workers.</p></article></body></html>\`,
            truncated: false,
            byteLength: 180,
            elapsedMs: 1,
          };
        },
      };

      const client = new FanoutClient({
        transport,
        dom: new IsomorphicDomParser(DOMParser),
        cache: new ChromeStorageCacheStore({ namespace: "r01_workers:", storage }),
      });

      parentPort?.on("message", async (cmd) => {
        if (cmd.action === "release") {
          const fn = gates.get(cmd.gate);
          gates.delete(cmd.gate);
          fn?.();
          return;
        }
        plan = { status: cmd.status ?? 200, label: cmd.label ?? "v0", holdGate: cmd.holdGate, calls: 0 };
        try {
          if (cmd.op === "crawl") {
            const c = await client.webCrawl(cmd.url, {
              maxDepth: 0,
              maxPages: 1,
              forceFresh: Boolean(cmd.forceFresh),
              respectRobotsTxt: false,
              autoIndex: false,
            });
            parentPort?.postMessage({ type: "done", reqId: cmd.reqId, ok: true, title: c.pages[0]?.title, calls: plan.calls });
          } else {
            const d = await client.webFetch(cmd.url, { forceFresh: Boolean(cmd.forceFresh) });
            parentPort?.postMessage({ type: "done", reqId: cmd.reqId, ok: true, fromCache: d.fromCache, title: d.title, calls: plan.calls });
          }
        } catch (err) {
          parentPort?.postMessage({ type: "done", reqId: cmd.reqId, ok: false, error: String(err), calls: plan.calls });
        }
      });
    `;

    const bundled = await esbuildBuild({
      stdin: { contents: workerTs, resolveDir: process.cwd(), loader: "ts" },
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
    });
    const code = bundled.outputFiles[0].text;
    const sharedMap = new Map<string, unknown>();
    const heldLocks = new Set<string>();
    const lockWaitQ = new Map<string, Array<() => void>>();

    const spawnW = () => {
      const ch = new MessageChannel();
      ch.port1.on("message", (msg: { id: number; op: string; payload: unknown }) => {
        if (msg.op === "lock_acquire") {
          const { name } = msg.payload as { name: string };
          const grant = () => {
            heldLocks.add(name);
            ch.port1.postMessage({ id: msg.id, kind: "lock_ok" });
          };
          if (!heldLocks.has(name)) grant();
          else lockWaitQ.set(name, [...(lockWaitQ.get(name) ?? []), grant]);
          return;
        }
        if (msg.op === "lock_release") {
          const { name } = msg.payload as { name: string };
          const q = lockWaitQ.get(name);
          const next = q?.shift();
          if (next) next();
          else heldLocks.delete(name);
          ch.port1.postMessage({ id: msg.id, result: undefined });
          return;
        }
        if (msg.op === "get") {
          const keys = msg.payload as string | string[] | null;
          if (!keys) {
            ch.port1.postMessage({ id: msg.id, result: Object.fromEntries(sharedMap.entries()) });
            return;
          }
          const arr = Array.isArray(keys) ? keys : [keys];
          const out: Record<string, unknown> = {};
          for (const k of arr) if (sharedMap.has(k)) out[k] = structuredClone(sharedMap.get(k));
          ch.port1.postMessage({ id: msg.id, result: out });
          return;
        }
        if (msg.op === "set") {
          for (const [k, v] of Object.entries(msg.payload as Record<string, unknown>)) {
            sharedMap.set(k, structuredClone(v));
          }
          ch.port1.postMessage({ id: msg.id, result: undefined });
          return;
        }
        if (msg.op === "remove") {
          const keys = msg.payload as string | string[];
          for (const k of Array.isArray(keys) ? keys : [keys]) sharedMap.delete(k);
          ch.port1.postMessage({ id: msg.id, result: undefined });
        }
      });

      const worker = new Worker(code, {
        eval: true,
        workerData: { port: ch.port2 },
        transferList: [ch.port2],
      });
      let seq = 1;
      const doneWaiters = new Map<number, (v: Record<string, unknown>) => void>();
      const gateWaiters = new Map<string, () => void>();
      worker.on("message", (m: Record<string, unknown>) => {
        if (m.type === "entered" && typeof m.gate === "string") {
          gateWaiters.get(m.gate)?.();
          gateWaiters.delete(m.gate);
        } else if (m.type === "done" && typeof m.reqId === "number") {
          doneWaiters.get(m.reqId)?.(m);
          doneWaiters.delete(m.reqId);
        }
      });
      return {
        worker,
        port: ch.port1,
        send(cmd: Record<string, unknown>, holdGate?: string) {
          const reqId = seq++;
          const entered = holdGate
            ? new Promise<void>((r) => gateWaiters.set(holdGate, r))
            : Promise.resolve();
          const done = new Promise<Record<string, unknown>>((r) => doneWaiters.set(reqId, r));
          worker.postMessage({ ...cmd, reqId, holdGate });
          return { entered, done };
        },
        release(gate: string) {
          worker.postMessage({ action: "release", gate });
        },
      };
    };

    const w1 = spawnW();
    const w2 = spawnW();
    try {
      const slowWorkerCrawl = w1.send(
        { op: "crawl", url: targetUrl, label: "stale apples", forceFresh: true },
        "g_w_200"
      );
      await slowWorkerCrawl.entered;
      const fastWorkerRead = await w2.send({
        op: "fetch",
        url: targetUrl,
        label: "fresh pears",
        forceFresh: true,
      }).done;
      expect(fastWorkerRead.title).toBe("fresh pears");
      w1.release("g_w_200");
      await slowWorkerCrawl.done;

      const checkAfter200 = await w2.send({
        op: "fetch",
        url: targetUrl,
        label: "unused",
      }).done;
      expect(checkAfter200.fromCache).toBe(true);
      expect(checkAfter200.calls).toBe(0);
      expect(checkAfter200.title).toBe("fresh pears");

      // Repeat cross-worker with newer 410 Gone
      const slowWorkerCrawl2 = w1.send(
        { op: "crawl", url: targetUrl, label: "stale apples", forceFresh: true },
        "g_w_410"
      );
      await slowWorkerCrawl2.entered;
      const goneWorkerRead = await w2.send({
        op: "fetch",
        url: targetUrl,
        status: 410,
        forceFresh: true,
      }).done;
      expect(goneWorkerRead.ok).toBe(false);
      w1.release("g_w_410");
      await slowWorkerCrawl2.done;

      const checkAfter410 = await w2.send({
        op: "fetch",
        url: targetUrl,
        status: 410,
      }).done;
      expect(checkAfter410.ok).toBe(false);
      expect(checkAfter410.calls).toBe(1);
    } finally {
      w1.port.close();
      w2.port.close();
      await Promise.all([w1.worker.terminate(), w2.worker.terminate()]);
    }
  }, 20000);

  it("R02 (P1): invalidates cached pages consistently across webFetch and webCrawl for 404, 410, 451, unsupported media, blocked redirects, and thrown policy errors while preserving cache on 503", async () => {
    type FailureCase =
      | "404"
      | "410"
      | "451"
      | "unsupported_pdf"
      | "blocked_redirect"
      | "thrown_policy"
      | "503_transient";

    const cases: Array<{ kind: FailureCase; shouldInvalidate: boolean }> = [
      { kind: "404", shouldInvalidate: true },
      { kind: "410", shouldInvalidate: true },
      { kind: "451", shouldInvalidate: true },
      { kind: "unsupported_pdf", shouldInvalidate: true },
      { kind: "blocked_redirect", shouldInvalidate: true },
      { kind: "thrown_policy", shouldInvalidate: true },
      { kind: "503_transient", shouldInvalidate: false },
    ];

    for (const caller of ["webFetch", "webCrawl"] as const) {
      for (const tc of cases) {
        const pageUrl = `https://docs.example.org/r02-${caller}-${tc.kind}`;
        let phase: "seed" | "fail" | "recover" = "seed";
        const cache = new MemoryCacheStore();

        const { transport, calls } = createFixtureTransport((req) => {
          if (phase === "seed" || phase === "recover") {
            return {
              contentType: "text/html; charset=utf-8",
              text: makeHtmlArticle(`Page ${phase}`, [
                `Valid cached article body during ${phase} phase.`,
              ]),
            };
          }
          switch (tc.kind) {
            case "404":
              return { status: 404, statusText: "Not Found", text: "Not Found" };
            case "410":
              return { status: 410, statusText: "Gone", text: "Gone" };
            case "451":
              return { status: 451, statusText: "Unavailable", text: "Legal block" };
            case "unsupported_pdf":
              return {
                status: 200,
                contentType: "application/pdf",
                text: "%PDF-1.7 binary payload",
              };
            case "blocked_redirect":
              return {
                status: 302,
                finalUrl: "http://127.0.0.1:8080/internal",
                contentType: "text/html",
                text: "Redirected to private host",
              };
            case "thrown_policy":
              throw new SsrfBlockedError(req.url, "127.0.0.1", "simulated-transport-policy");
            case "503_transient":
              return { status: 503, statusText: "Service Unavailable", text: "Retry later" };
          }
        });

        const client = new FanoutClient({ transport, dom: sharedTestDom, cache });

        // 1. Seed valid page into cache (1 transport call)
        const seeded = await client.webFetch(pageUrl);
        expect(seeded.title).toBe("Page seed");
        expect(calls).toHaveLength(1);

        // 2. Refresh via `webFetch` or `webCrawl` under the failure condition (2nd transport call)
        phase = "fail";
        if (caller === "webFetch") {
          await expect(client.webFetch(pageUrl, { forceFresh: true })).rejects.toThrow();
        } else {
          if (tc.kind === "thrown_policy" || tc.kind === "blocked_redirect") {
            await expect(
              client.webCrawl(pageUrl, {
                maxDepth: 0,
                maxPages: 1,
                forceFresh: true,
                respectRobotsTxt: false,
                autoIndex: false,
              })
            ).rejects.toThrow(SsrfBlockedError);
          } else {
            const cRes = await client.webCrawl(pageUrl, {
              maxDepth: 0,
              maxPages: 1,
              forceFresh: true,
              respectRobotsTxt: false,
              autoIndex: false,
            });
            expect(cRes.pagesCrawled).toBe(0);
          }
        }
        expect(calls).toHaveLength(2);

        // 3. Inspect physical cache AND verify subsequent ordinary read
        const remainingKeys = await cache.listKeys("page:");
        phase = "recover";
        if (tc.shouldInvalidate) {
          expect(
            remainingKeys,
            `expected ${caller}/${tc.kind} to evict stale cache entry`
          ).toEqual([]);
          const afterRead = await client.webFetch(pageUrl);
          expect(afterRead.fromCache).toBe(false);
          expect(afterRead.title).toBe("Page recover");
          expect(calls).toHaveLength(3);
        } else {
          expect(
            remainingKeys,
            `expected ${caller}/${tc.kind} to preserve valid cache entry`
          ).toHaveLength(1);
          const afterRead = await client.webFetch(pageUrl);
          expect(afterRead.fromCache).toBe(true);
          expect(afterRead.title).toBe("Page seed");
          expect(calls).toHaveLength(2);
        }
      }
    }
  });

  it("R03 (P1): keeps LocalDocumentIndex causally aligned with page cache across direct reads, deep reads, crawls, redirected aliases, and disabled page caching", async () => {
    // 1. Direct webFetch race (with cache enabled AND disabled): older "fruit" must NEVER overwrite newer "vegetable" in LocalDocumentIndex
    for (const cacheEnabled of [true, false]) {
      const url = `https://docs.example.org/r03-direct-${cacheEnabled}`;
      const slowGate = createGate();
      let reqNum = 0;
      const cache = new MemoryCacheStore();
      const localIndex = new LocalDocumentIndex();
      const { transport } = createFixtureTransport(async () => {
        const n = ++reqNum;
        if (n === 1) {
          slowGate.markEntered();
          await slowGate.wait;
          return {
            contentType: "text/html; charset=utf-8",
            text: makeHtmlArticle("Orchard Fruit Edition", [
              "Older complete fruit response with mango papaya keywords.",
            ]),
          };
        }
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle("Garden Vegetable Edition", [
            "Newer complete vegetable response with broccoli spinach keywords.",
          ]),
        };
      });

      const client = new FanoutClient({
        transport,
        dom: sharedTestDom,
        cache,
        localIndex,
        autoIndexFetchedPages: true,
        settings: {
          cache: { ...DEFAULT_SETTINGS.cache, enabled: cacheEnabled },
        },
      });

      const pFruit = client.webFetch(url, { forceFresh: true });
      await slowGate.entered;
      const docVeg = await client.webFetch(url, { forceFresh: true });
      expect(docVeg.title).toBe("Garden Vegetable Edition");

      slowGate.release();
      const docFruit = await pFruit;
      // Caller of the older request still receives its own response
      expect(docFruit.title).toBe("Orchard Fruit Edition");

      // Inspect BOTH stores IMMEDIATELY before any further fetch!
      if (cacheEnabled) {
        const keys = await cache.listKeys("page:");
        const cachedEntry = await cache.get<FetchedDocument>(keys[0]);
        expect(cachedEntry?.value.title).toBe("Garden Vegetable Edition");
      }
      expect(localIndex.search("broccoli spinach").results).toHaveLength(1);
      expect(localIndex.search("mango papaya").results).toHaveLength(0);
      expect(localIndex.getDocument(url)?.title).toBe("Garden Vegetable Edition");
    }

    // 2. Redirected aliases + webCrawl `pagesIndexed` count + deep-read `webSearch`:
    // Slow crawl on `/alias-fruit` -> `/canonical-doc` vs newer direct read on `/alias-veg` -> `/canonical-doc`
    const aliasGate = createGate();
    const sharedCache = new MemoryCacheStore();
    const sharedIndex = new LocalDocumentIndex();
    const { transport } = createFixtureTransport(async (req) => {
      if (req.url.includes("wikipedia.org")) {
        return {
          text: JSON.stringify({
            query: {
              search: [
                {
                  pageid: 1,
                  title: "Alias Doc",
                  snippet: "Redirected doc",
                },
              ],
            },
          }),
        };
      }
      if (req.url === "https://docs.example.org/alias-fruit") {
        aliasGate.markEntered();
        await aliasGate.wait;
        return {
          contentType: "text/html; charset=utf-8",
          finalUrl: "https://docs.example.org/canonical-doc",
          text: makeHtmlArticle("Stale Alias Fruit", [
            "Older alias response containing pineapple guava terms.",
          ]),
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        finalUrl: "https://docs.example.org/canonical-doc",
        text: makeHtmlArticle("Newer Alias Vegetable", [
          "Newer alias response containing asparagus kale terms.",
        ]),
      };
    });

    const client = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: sharedCache,
      localIndex: sharedIndex,
      autoIndexFetchedPages: true,
    });

    const slowAliasCrawl = client.webCrawl("https://docs.example.org/alias-fruit", {
      maxDepth: 0,
      maxPages: 1,
      forceFresh: true,
      respectRobotsTxt: false,
      autoIndex: true,
    });
    await aliasGate.entered;

    await client.webFetch("https://docs.example.org/alias-veg", { forceFresh: true });

    aliasGate.release();
    const crawlRes = await slowAliasCrawl;
    // Superseded crawl write MUST NOT count as an accepted index write!
    expect(crawlRes.pagesIndexed).toBe(0);
    expect(sharedIndex.getDocument("https://docs.example.org/canonical-doc")?.title).toBe(
      "Newer Alias Vegetable"
    );
    expect(sharedIndex.search("pineapple guava").results).toHaveLength(0);
    expect(sharedIndex.search("asparagus kale").results).toHaveLength(1);
  });

  it("R04 (P1): protects pre-v1.1.1 legacy index snapshots from retry cleanup, non-quota errors, and LRU eviction until replacement durable snapshot is confirmed", async () => {
    const rawBacking: Record<string, unknown> = {};
    let failMode: "none" | "quota" | "io_error" = "none";
    const removedKeysLog: string[] = [];

    const storage = {
      async get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
        if (!keys) return structuredClone(rawBacking);
        const list = Array.isArray(keys) ? keys : [keys];
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (k in rawBacking) out[k] = structuredClone(rawBacking[k]);
        }
        return out;
      },
      async set(items: Record<string, unknown>): Promise<void> {
        const keys = Object.keys(items);
        if (keys.some((k) => k.startsWith("fanout_snap:"))) {
          if (failMode === "quota") {
            throw new Error("QuotaExceededError: QUOTA_BYTES quota exceeded");
          }
          if (failMode === "io_error") {
            throw new Error("EIO transient disk hardware error");
          }
        }
        for (const [k, v] of Object.entries(items)) {
          rawBacking[k] = structuredClone(v);
        }
      },
      async remove(keys: string | string[]): Promise<void> {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          removedKeysLog.push(k);
          delete rawBacking[k];
        }
      },
    };

    // Seed two pre-v1.1.1 legacy serialized snapshots ("local_index:v1" and custom "notes:v1") in ordinary cache namespace + 1 disposable page entry
    const originalIdx = new LocalDocumentIndex();
    originalIdx.indexDocument({
      url: "https://handbook.example.org/legacy-1",
      title: "Legacy Baseline Doc",
      markdown: "Original persisted runbook with critical recovery steps.",
      tags: ["critical", "v1"],
    });
    const secondaryIdx = new LocalDocumentIndex();
    secondaryIdx.indexDocument({
      title: "Secondary Custom Key Snapshot",
      markdown: "Independent snapshot stored under custom key notes:v1.",
      tags: ["notes"],
    });

    const now = Date.now();
    const nsPrefix = "fanout_ns:13:fanout_cache:";
    rawBacking[`${nsPrefix}local_index:v1`] = {
      key: "local_index:v1",
      normalizedQuery: "local_index:v1",
      tokens: [],
      value: originalIdx.serialize(),
      createdAt: now,
      expiresAt: now + 86_400_000,
      hits: 0,
    };
    rawBacking[`${nsPrefix}notes:v1`] = {
      key: "notes:v1",
      normalizedQuery: "notes:v1",
      tokens: [],
      value: secondaryIdx.serialize(),
      createdAt: now,
      expiresAt: now + 86_400_000,
      hits: 0,
    };
    rawBacking[`${nsPrefix}page:disposable-1`] = {
      key: "page:disposable-1",
      normalizedQuery: "https://example.org/tmp",
      tokens: [],
      value: { title: "Disposable Cache Entry" },
      createdAt: now,
      expiresAt: now + 86_400_000,
      hits: 0,
    };

    const store = new ChromeStorageCacheStore({
      namespace: "fanout_cache:",
      storage,
      maxEntries: 2,
    });

    // Verify initial legacy load works
    const checkInitial = new LocalDocumentIndex();
    expect(await checkInitial.loadFromCacheStore(store, "local_index:v1")).toBe(true);
    expect(checkInitial.size).toBe(1);

    // Prepare updated index to migrate
    const updatedIdx = new LocalDocumentIndex();
    updatedIdx.indexDocument({
      url: "https://handbook.example.org/v2",
      title: "Migrated Replacement Doc",
      markdown: "Replacement corpus for fanout_snap migration.",
      tags: ["v2"],
    });

    // Failure 1: non-quota storage error MUST NOT delete disposable entry or legacy snapshots
    failMode = "io_error";
    removedKeysLog.length = 0;
    await expect(updatedIdx.saveToCacheStore(store, "local_index:v1")).rejects.toThrow(
      /EIO/
    );
    expect(rawBacking[`${nsPrefix}page:disposable-1`]).toBeDefined();
    expect(rawBacking[`${nsPrefix}local_index:v1`]).toBeDefined();
    expect(rawBacking[`${nsPrefix}notes:v1`]).toBeDefined();

    // Failure 2: quota error evicts disposable entry on retry, retry still fails -> BOTH legacy snapshots MUST survive!
    failMode = "quota";
    await expect(updatedIdx.saveToCacheStore(store, "local_index:v1")).rejects.toThrow(
      /QUOTA_BYTES/
    );
    expect(rawBacking[`${nsPrefix}page:disposable-1`]).toBeUndefined();
    expect(rawBacking[`${nsPrefix}local_index:v1`]).toBeDefined();
    expect(rawBacking[`${nsPrefix}notes:v1`]).toBeDefined();

    // Fresh client STILL loads original documents and metadata after two failed saves!
    const freshAfterTwoFailures = new LocalDocumentIndex();
    expect(
      await freshAfterTwoFailures.loadFromCacheStore(store, "local_index:v1")
    ).toBe(true);
    expect(freshAfterTwoFailures.listDocuments()[0]).toMatchObject({
      title: "Legacy Baseline Doc",
      tags: ["critical", "v1"],
    });

    // Successful migration writes `fanout_snap:`, retires ONLY `local_index:v1` legacy duplicate, and preserves `notes:v1`!
    failMode = "none";
    await updatedIdx.saveToCacheStore(store, "local_index:v1");
    expect(rawBacking[`${nsPrefix}local_index:v1`]).toBeUndefined();
    expect(rawBacking[`${nsPrefix}notes:v1`]).toBeDefined();

    const reloadedMigrated = new LocalDocumentIndex();
    expect(await reloadedMigrated.loadFromCacheStore(store, "local_index:v1")).toBe(true);
    expect(reloadedMigrated.listDocuments()[0].title).toBe("Migrated Replacement Doc");

    const reloadedSecondary = new LocalDocumentIndex();
    expect(await reloadedSecondary.loadFromCacheStore(store, "notes:v1")).toBe(true);
    expect(reloadedSecondary.listDocuments()[0].title).toBe(
      "Secondary Custom Key Snapshot"
    );
  });

  it("R05, R09 & R10 (P1/P2): drains all accepted MCP requests on EOF, scopes cancellation strictly to live tasks, halts dispatch on slow stdout backpressure, and settles on broken pipes", async () => {
    const { transport } = createFixtureTransport(async (req) => {
      if (req.url.includes("slow-eof")) {
        await new Promise((r) => setTimeout(r, 25));
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: makeHtmlArticle("MCP Fetch Doc", [
          "Extracted article body returned through MCP stdio server.",
        ]),
      };
    });
    const client = new FanoutClient({ transport, dom: sharedTestDom });

    // 1. R05: EOF with all slots occupied + queued work at concurrency 1 AND default concurrency (4)
    for (const concurrency of [1, 4]) {
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: Buffer[] = [];
      output.on("data", (c: Buffer) => chunks.push(c));

      const srv = attachMcpStreamServer(client, input, output, {
        maxConcurrentRequests: concurrency,
      });

      const batchRequests = [
        ...Array.from({ length: concurrency }, (_, i) =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: i + 1,
            method: "tools/call",
            params: {
              name: "web_fetch",
              arguments: { url: `https://docs.example.org/slow-eof-${i + 1}` },
            },
          })
        ),
        JSON.stringify({ jsonrpc: "2.0", id: 101, method: "tools/list" }),
        JSON.stringify({ jsonrpc: "2.0", id: 102, method: "tools/list" }),
      ];

      input.end(batchRequests.join("\n") + "\n");
      await srv.closed;

      expect(srv.getStats().activeRequests).toBe(0);
      expect(srv.getStats().queuedRequests).toBe(0);

      const replies = Buffer.concat(chunks)
        .toString("utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id: number; result?: unknown });

      const expectedIds = [
        ...Array.from({ length: concurrency }, (_, i) => i + 1),
        101,
        102,
      ];
      expect(replies.map((r) => r.id).sort((a, b) => a - b)).toEqual(
        expectedIds.sort((a, b) => a - b)
      );
    }

    // 2. R09: Unknown, repeated, and completed cancellation IDs NEVER suppress future requests reusing those IDs
    {
      const input = new PassThrough();
      const output = new PassThrough();
      const chunks: Buffer[] = [];
      output.on("data", (c: Buffer) => chunks.push(c));

      const srv = attachMcpStreamServer(client, input, output, {
        maxConcurrentRequests: 1,
      });

      // Cancel unknown numeric ID 31 twice and unknown string ID "req-alpha"
      input.write(
        [
          JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: 31 },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: 31 },
          }),
          JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: "req-alpha" },
          }),
          JSON.stringify({ jsonrpc: "2.0", id: 31, method: "tools/list" }),
          JSON.stringify({ jsonrpc: "2.0", id: 32, method: "tools/list" }),
          JSON.stringify({ jsonrpc: "2.0", id: "req-alpha", method: "tools/list" }),
        ].join("\n") + "\n"
      );
      input.end();
      await srv.closed;

      const replies = Buffer.concat(chunks)
        .toString("utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { id: number | string; result?: { tools: unknown[] } });

      expect(replies.map((r) => r.id)).toEqual([31, 32, "req-alpha"]);
      expect(replies.every((r) => Array.isArray(r.result?.tools))).toBe(true);
    }

    // 3. R10: Slow stdout reader (`highWaterMark: 1`, withholding first callback) halts pumpQueue dispatch until drain
    {
      const input = new PassThrough();
      const writtenPayloads: string[] = [];
      let releaseFirstWrite: (() => void) | null = null;
      let firstWriteEnteredResolve!: () => void;
      const firstWriteEntered = new Promise<void>((r) => {
        firstWriteEnteredResolve = r;
      });
      let holdWrites = true;

      const slowWritable = new Writable({
        highWaterMark: 1,
        write(chunk, _enc, cb) {
          writtenPayloads.push(Buffer.from(chunk).toString("utf8"));
          if (holdWrites) {
            holdWrites = false;
            releaseFirstWrite = cb;
            firstWriteEnteredResolve();
            return;
          }
          cb();
        },
      });

      const srv = attachMcpStreamServer(client, input, slowWritable, {
        maxConcurrentRequests: 1,
      });

      const tenRequests = Array.from({ length: 10 }, (_, idx) =>
        JSON.stringify({ jsonrpc: "2.0", id: idx + 1, method: "tools/list" })
      );
      input.write(tenRequests.join("\n") + "\n");

      await firstWriteEntered;
      await Promise.resolve();
      // Only request #1 wrote; requests 2..10 MUST remain queued with zero extra dispatch while output is full!
      expect(writtenPayloads).toHaveLength(1);
      expect(srv.getStats().queuedRequests).toBe(9);
      expect(srv.getStats().activeRequests).toBe(0);

      // Release blocked output and end input -> all 10 IDs drain cleanly once each
      releaseFirstWrite!();
      input.end();
      await srv.closed;

      const ids = writtenPayloads
        .join("")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => (JSON.parse(l) as { id: number }).id);
      expect(ids).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    }

    // 4. R10 broken pipe: destroying output settles `server.closed` promptly without hanging
    {
      const input = new PassThrough();
      const brokenOut = new Writable({
        highWaterMark: 1,
        write(_chunk, _enc, _cb) {
          // withhold callback and destroy pipe
          setImmediate(() => brokenOut.destroy(new Error("EPIPE broken pipe")));
        },
      });
      const srv = attachMcpStreamServer(client, input, brokenOut, {
        maxConcurrentRequests: 1,
      });
      input.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n` +
          `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`
      );
      await srv.closed;
      expect(srv.getStats().queuedRequests).toBe(0);
    }
  });

  it("R06 (P2): caps unique sitemap requests at 4 across duplicates, 404s, timeouts, and nested sitemapindex files, and stops immediately on cancellation", async () => {
    const sitemapCalls: string[] = [];
    const { transport } = createFixtureTransport((req) => {
      if (req.url === "https://map.example.org/") {
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle("Seed", ["Map seed"]),
        };
      }
      if (req.url === "https://map.example.org/robots.txt") {
        return {
          contentType: "text/plain",
          text: [
            "Sitemap: https://map.example.org/sm-index.xml",
            "Sitemap: https://map.example.org/sm-index.xml", // duplicate!
            "Sitemap: https://map.example.org/sm-404-a.xml",
            "Sitemap: https://map.example.org/sm-timeout.xml",
            "Sitemap: https://map.example.org/sm-ok-fourth.xml",
            "Sitemap: https://map.example.org/sm-fifth-never.xml",
            "Sitemap: https://map.example.org/sm-sixth-never.xml",
          ].join("\n"),
        };
      }
      sitemapCalls.push(req.url);
      if (req.url.endsWith("sm-index.xml")) {
        return {
          contentType: "application/xml",
          text: `<?xml version="1.0"?><sitemapindex><sitemap><loc>https://map.example.org/sm-nested-never.xml</loc></sitemap></sitemapindex>`,
        };
      }
      if (req.url.endsWith("sm-404-a.xml")) {
        return { status: 404, text: "Not found" };
      }
      if (req.url.endsWith("sm-timeout.xml")) {
        throw new Error("Timeout after 5000ms");
      }
      return {
        contentType: "application/xml",
        text: `<?xml version="1.0"?><urlset><url><loc>https://map.example.org/found-page</loc></url></urlset>`,
      };
    });

    const client = new FanoutClient({ transport, dom: sharedTestDom });
    const mapped = await client.webMap("https://map.example.org/", { maxLinks: 10 });

    expect(sitemapCalls).toEqual([
      "https://map.example.org/sm-index.xml",
      "https://map.example.org/sm-404-a.xml",
      "https://map.example.org/sm-timeout.xml",
      "https://map.example.org/sm-ok-fourth.xml",
    ]);
    expect(mapped.sitemapAttempts).toBe(4);
    expect(mapped.sitemapsChecked).toEqual([
      "https://map.example.org/sm-index.xml",
      "https://map.example.org/sm-ok-fourth.xml",
    ]);
    expect(mapped.links.map((l) => l.url)).toContain("https://map.example.org/found-page");

    // Mid-sitemap cancellation stops immediately without dispatching remaining sitemaps
    const cancelCtrl = new AbortController();
    const cancelCalls: string[] = [];
    const cancelTransport = createFixtureTransport((req) => {
      if (req.url.endsWith("/robots.txt")) {
        return {
          contentType: "text/plain",
          text: [
            "Sitemap: https://cancel.example.org/s1.xml",
            "Sitemap: https://cancel.example.org/s2.xml",
            "Sitemap: https://cancel.example.org/s3.xml",
          ].join("\n"),
        };
      }
      if (req.url === "https://cancel.example.org/") {
        return {
          contentType: "text/html",
          text: makeHtmlArticle("Cancel Seed", ["Seed"]),
        };
      }
      cancelCalls.push(req.url);
      cancelCtrl.abort(new Error("User cancelled map"));
      return { status: 404, text: "Not found" };
    });
    const cancelClient = new FanoutClient({
      transport: cancelTransport.transport,
      dom: sharedTestDom,
    });
    await expect(
      cancelClient.webMap("https://cancel.example.org/", { signal: cancelCtrl.signal })
    ).rejects.toThrow(/User cancelled map/);
    expect(cancelCalls).toEqual(["https://cancel.example.org/s1.xml"]);
  });

  it("R07 (P2): enforces transport timeout across initial and redirect DNS lookups, reports total elapsed time, and discards late crawl responses before cache or index mutation", async () => {
    // 1. Slow initial DNS lookup (85ms) vs 15ms request timeout -> rejects promptly without calling connect adapter
    let adapterCalls = 0;
    const slowDnsTransport = new NativeFetchTransport({
      dnsLookup: async () => {
        await new Promise((r) => setTimeout(r, 85));
        return ["93.184.216.34"];
      },
      pinnedConnectAdapter: async () => {
        adapterCalls += 1;
        return {
          status: 200,
          statusText: "OK",
          headers: { "content-type": "text/plain" },
          bodyBytes: new Uint8Array(0),
          truncated: false,
        };
      },
    });

    const tStart = Date.now();
    await expect(
      slowDnsTransport.request({ url: "https://slow-dns.example.org/", timeoutMs: 15 })
    ).rejects.toThrow(/Timeout after 15ms/);
    expect(Date.now() - tStart).toBeLessThan(75);
    expect(adapterCalls).toBe(0);

    // 2. Slow redirect-hop DNS lookup also times out promptly, while fast DNS reports realistic total elapsedMs
    let hopDnsCalls = 0;
    const redirectDnsTransport = new NativeFetchTransport({
      dnsLookup: async (host) => {
        hopDnsCalls += 1;
        if (host === "hop2.example.org") {
          await new Promise((r) => setTimeout(r, 85));
        } else {
          await new Promise((r) => setTimeout(r, 12));
        }
        return ["93.184.216.34"];
      },
      pinnedConnectAdapter: async (req): Promise<PinnedConnectionRawResponse> => {
        if (req.url === "https://hop1.example.org/start") {
          return {
            status: 302,
            statusText: "Found",
            headers: { location: "https://hop2.example.org/dest" },
            bodyBytes: new Uint8Array(0),
            truncated: false,
          };
        }
        return {
          status: 200,
          statusText: "OK",
          headers: { "content-type": "text/plain" },
          bodyBytes: new TextEncoder().encode("ok"),
          truncated: false,
        };
      },
    });

    const okFast = await redirectDnsTransport.request({
      url: "https://hop1.example.org/ok",
      timeoutMs: 250,
    });
    expect(okFast.elapsedMs).toBeGreaterThanOrEqual(8);

    await expect(
      redirectDnsTransport.request({
        url: "https://hop1.example.org/start",
        timeoutMs: 25,
      })
    ).rejects.toThrow(/Timeout after 25ms/);
    expect(hopDnsCalls).toBeGreaterThanOrEqual(2);

    // 3. 1-page crawl with maxDurationMs: 15 against an adapter ignoring abort and returning after 80ms:
    // finishes promptly with stopReason: "timeout" and ZERO late writes to cache or LocalDocumentIndex!
    const cache = new MemoryCacheStore();
    const localIndex = new LocalDocumentIndex();
    const stubbornTransport = {
      name: "stubborn-adapter",
      async request(req: { url: string }) {
        await new Promise((r) => setTimeout(r, 80));
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          finalUrl: req.url,
          contentType: "text/html; charset=utf-8",
          headers: {},
          text: makeHtmlArticle("Late Crawl Page", [
            "Late response arriving past maxDurationMs that must be discarded.",
          ]),
          truncated: false,
          byteLength: 180,
          elapsedMs: 80,
        };
      },
    };

    const crawlClient = new FanoutClient({
      transport: stubbornTransport,
      dom: sharedTestDom,
      cache,
      localIndex,
    });
    const crawlStart = Date.now();
    const lateCrawl = await crawlClient.webCrawl("https://late.example.org/", {
      maxPages: 1,
      maxDurationMs: 15,
      respectRobotsTxt: false,
      autoIndex: true,
    });
    expect(Date.now() - crawlStart).toBeLessThan(70);
    expect(lateCrawl.stopReason).toBe("timeout");
    expect(lateCrawl.pagesCrawled).toBe(0);
    expect(lateCrawl.pagesIndexed).toBe(0);

    // Wait until the 80ms adapter promise finishes in the background and confirm ZERO late mutations!
    await new Promise((r) => setTimeout(r, 95));
    expect(localIndex.size).toBe(0);
    expect(await cache.listKeys("page:")).toEqual([]);
  });

  it("R08 (P2): pre-aborted calls issue zero requests, mid-flight search/deep-read cancellation neither opens circuit breakers nor caches partial results, and genuine failures still open circuits", async () => {
    let providerShouldFail = false;
    let blockDeepRead = false;
    const deepGate = createGate();

    const { transport, calls } = createFixtureTransport(async (req) => {
      if (req.signal?.aborted) {
        throw req.signal.reason instanceof Error
          ? req.signal.reason
          : new Error("Transport aborted");
      }
      if (req.url.includes("api.github.com")) {
        if (providerShouldFail) {
          throw new Error("HTTP 502 Bad Gateway from upstream");
        }
        return {
          contentType: "application/json",
          text: JSON.stringify({
            total_count: 1,
            incomplete_results: false,
            items: [
              {
                html_url: "https://docs.example.org/repo-guide",
                full_name: "argon/repo-guide",
                description: "Repository guide",
                stargazers_count: 42,
                language: "TypeScript",
              },
            ],
          }),
        };
      }
      if (blockDeepRead) {
        deepGate.markEntered();
        await new Promise<never>((_res, rej) => {
          req.signal?.addEventListener(
            "abort",
            () =>
              rej(
                req.signal?.reason instanceof Error
                  ? req.signal.reason
                  : new Error("Deep read aborted")
              ),
            { once: true }
          );
        });
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: makeHtmlArticle("Repo Guide", ["Full deep-read guide content."]),
      };
    });

    const cache = new MemoryCacheStore();
    const client = new FanoutClient({ transport, dom: sharedTestDom, cache });

    // 1. Pre-aborted calls across all APIs & tool dispatcher issue ZERO transport requests
    const preAborted = new AbortController();
    preAborted.abort(new Error("Already cancelled"));

    await expect(
      client.webSearch("argon", { engines: "github", signal: preAborted.signal })
    ).rejects.toThrow(/Already cancelled/);
    await expect(
      client.webFetch("https://docs.example.org/repo-guide", { signal: preAborted.signal })
    ).rejects.toThrow(/Already cancelled/);
    await expect(
      client.checkEngines({ engines: "github", signal: preAborted.signal })
    ).rejects.toThrow(/Already cancelled/);
    await expect(
      dispatchFanoutToolCall(
        client,
        "check_engines",
        { engines: "github" },
        { signal: preAborted.signal }
      )
    ).rejects.toThrow(/Already cancelled/);
    expect(calls).toHaveLength(0);

    // 2. Three mid-flight cancelled searches (during deep read) MUST NOT open GitHub's circuit breaker or cache partial results
    blockDeepRead = true;
    for (let i = 0; i < 3; i++) {
      const ctrl = new AbortController();
      const p = client.webSearch("argon guide", {
        engines: "github",
        deepReadTopN: 1,
        signal: ctrl.signal,
      });
      await deepGate.entered;
      ctrl.abort(new Error(`Cancel #${i + 1}`));
      await expect(p).rejects.toThrow(/Cancel #/);
    }
    expect(await cache.listKeys("search:")).toEqual([]);

    // Next valid call MUST succeed (circuit NOT open!)
    blockDeepRead = false;
    const validRes = await client.webSearch("argon guide", {
      engines: "github",
      deepReadTopN: 1,
    });
    expect(validRes.engineOutcomes[0].ok).toBe(true);
    expect(validRes.engineOutcomes[0].skippedReason).toBeUndefined();
    expect(validRes.results).toHaveLength(1);

    // 3. Three genuine provider failures DO open the circuit breaker on the 4th call
    providerShouldFail = true;
    for (let i = 0; i < 3; i++) {
      const failRes = await client.webSearch(`real-fail-${i}`, {
        engines: "github",
        deepReadTopN: 0,
        forceFresh: true,
      });
      expect(failRes.engineOutcomes[0].ok).toBe(false);
    }
    const fourthRes = await client.webSearch("real-fail-4", {
      engines: "github",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(fourthRes.engineOutcomes[0].skippedReason).toBe("circuit_open");
  });

  it("R11 (P2): shares Stack Exchange method backoff across checkEngines and webSearch on the same client while keeping separate clients isolated", async () => {
    let fakeNow = 1_700_000_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => fakeNow);

    try {
      const fixtureA = createFixtureTransport(() => ({
        contentType: "application/json",
        text: JSON.stringify({
          backoff: 60,
          items: [
            {
              question_id: 101,
              title: "TypeScript Backoff Question",
              link: "https://stackoverflow.com/questions/101/ts",
              score: 12,
              answer_count: 2,
              is_answered: true,
              tags: ["typescript"],
            },
          ],
        }),
      }));

      const fixtureB = createFixtureTransport(() => ({
        contentType: "application/json",
        text: JSON.stringify({
          items: [
            {
              question_id: 202,
              title: "Isolated Second Client Question",
              link: "https://stackoverflow.com/questions/202/ts",
              score: 5,
              answer_count: 1,
              is_answered: true,
              tags: ["typescript"],
            },
          ],
        }),
      }));

      clearStackExchangeMethodCooldowns(fixtureA.transport);
      clearStackExchangeMethodCooldowns(fixtureB.transport);

      const clientA = new FanoutClient({
        transport: fixtureA.transport,
        dom: sharedTestDom,
      });
      const clientB = new FanoutClient({
        transport: fixtureB.transport,
        dom: sharedTestDom,
      });

      // 1st readiness check receives `backoff: 60` (1 transport call)
      const check1 = await clientA.checkEngines({ engines: "stackoverflow" });
      expect(check1.entries[0].status).toBe("healthy");
      expect(fixtureA.calls).toHaveLength(1);

      // Inside 60s window (+15s): 2nd readiness check, a webSearch, and 3rd readiness check MUST all honor backoff (still 1 transport call!)
      fakeNow += 15_000;
      const check2 = await clientA.checkEngines({ engines: "stackoverflow" });
      expect(check2.entries[0].status).toBe("blocked");

      const searchDuringBackoff = await clientA.webSearch("typescript", {
        engines: "stackoverflow",
        deepReadTopN: 0,
        forceFresh: true,
      });
      expect(searchDuringBackoff.engineOutcomes[0].ok).toBe(false);

      const check3 = await clientA.checkEngines({ engines: "stackoverflow" });
      expect(check3.entries[0].status).toBe("blocked");
      expect(fixtureA.calls).toHaveLength(1);

      // Independent Client B with its own transport is NOT throttled by Client A's backoff
      const checkClientB = await clientB.checkEngines({ engines: "stackoverflow" });
      expect(checkClientB.entries[0].status).toBe("healthy");
      expect(fixtureB.calls).toHaveLength(1);

      // Advance clock past 60s backoff window (+50s -> total +65s) -> Client A recovers immediately!
      fakeNow += 50_000;
      const checkRecovered = await clientA.checkEngines({ engines: "stackoverflow" });
      expect(checkRecovered.entries[0].status).toBe("healthy");
      expect(fixtureA.calls).toHaveLength(2);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("R12, R13 & R14 (P2): distinguishes changed equal-sized restored snapshots sharing explicit cacheId, skips no-op deep-read re-indexing while preserving user tags, and stages JS input validation before deletion", async () => {
    // 1. R12: Explicit `cacheId: "library"` hits on identical restored snapshot and misses on equal-sized changed snapshot
    const sharedCache = new MemoryCacheStore();
    const emptyWiki = createFixtureTransport(() => ({
      text: JSON.stringify({ query: { search: [] } }),
    }));

    const snapSourceA = new LocalDocumentIndex();
    snapSourceA.indexDocument({
      title: "Title A Orchard",
      markdown: "Orchard cultivation notes from Snapshot A.",
    });
    const serializedA = snapSourceA.serialize();

    const snapSourceB = new LocalDocumentIndex();
    snapSourceB.indexDocument({
      title: "Title B Orchard",
      markdown: "Orchard harvesting notes from Snapshot B.",
    });
    const serializedB = snapSourceB.serialize();

    const restoredA1 = LocalDocumentIndex.deserialize(serializedA, {
      cacheId: "library",
    });
    const restoredA2 = LocalDocumentIndex.deserialize(serializedA, {
      cacheId: "library",
    });
    const restoredB = LocalDocumentIndex.deserialize(serializedB, {
      cacheId: "library",
    });

    expect(restoredA1.cacheIdentity).toBe(restoredA2.cacheIdentity);
    expect(restoredB.cacheIdentity).not.toBe(restoredA1.cacheIdentity);

    const clientA1 = new FanoutClient({
      transport: emptyWiki.transport,
      dom: sharedTestDom,
      cache: sharedCache,
      localIndex: restoredA1,
    });
    const clientA2 = new FanoutClient({
      transport: emptyWiki.transport,
      dom: sharedTestDom,
      cache: sharedCache,
      localIndex: restoredA2,
    });
    const clientB = new FanoutClient({
      transport: emptyWiki.transport,
      dom: sharedTestDom,
      cache: sharedCache,
      localIndex: restoredB,
    });

    const hitA1 = await clientA1.webSearch("orchard", {
      engines: "wikipedia",
      deepReadTopN: 0,
      includeLocalIndex: true,
    });
    expect(hitA1.results[0].title).toBe("Title A Orchard");

    // Identical restored snapshot hits shared cache
    const hitA2 = await clientA2.webSearch("orchard", {
      engines: "wikipedia",
      deepReadTopN: 0,
      includeLocalIndex: true,
    });
    expect(hitA2.fromCache).toBe(true);
    expect(hitA2.results[0].title).toBe("Title A Orchard");

    // Equal-sized changed snapshot MUST miss and return Title B Orchard!
    const hitB = await clientB.webSearch("orchard", {
      engines: "wikipedia",
      deepReadTopN: 0,
      includeLocalIndex: true,
    });
    expect(hitB.fromCache).toBe(false);
    expect(hitB.results[0].title).toBe("Title B Orchard");

    // 2. R13: Repeating identical 1-hit deep-read hybrid search stabilizes without churning revision or losing user tags
    let ghProviderCalls = 0;
    let pageCalls = 0;
    const r13Transport = createFixtureTransport((req) => {
      if (req.url.includes("api.github.com")) {
        ghProviderCalls += 1;
        return {
          contentType: "application/json",
          text: JSON.stringify({
            total_count: 1,
            incomplete_results: false,
            items: [
              {
                html_url: "https://docs.example.org/hybrid-doc",
                full_name: "argon/hybrid-doc",
                description: "Hybrid caching target",
                stargazers_count: 50,
                language: "TypeScript",
              },
            ],
          }),
        };
      }
      pageCalls += 1;
      return {
        contentType: "text/html; charset=utf-8",
        text: makeHtmlArticle("Hybrid Doc", [
          "Stable deep-read technical content about deterministic hybrid caching.",
        ]),
      };
    });

    const r13Index = new LocalDocumentIndex();
    const r13Client = new FanoutClient({
      transport: r13Transport.transport,
      dom: sharedTestDom,
      localIndex: r13Index,
      autoIndexFetchedPages: true,
    });

    // First call populates index (`rev: 0 -> 1`) and caches page (`pageCalls: 1`)
    await r13Client.webSearch("deterministic hybrid caching", {
      engines: "github",
      deepReadTopN: 1,
      includeLocalIndex: true,
    });
    expect(r13Index.revision).toBe(1);
    expect(pageCalls).toBe(1);

    // Attach custom user tags to the indexed document; subsequent automatic deep-read fetches MUST preserve them!
    const existingHybridDoc = r13Index.getDocument("https://docs.example.org/hybrid-doc")!;
    r13Index.indexDocument({
      url: existingHybridDoc.url,
      title: existingHybridDoc.title,
      siteName: existingHybridDoc.siteName,
      markdown: existingHybridDoc.markdown,
      tags: ["pinned-by-user"],
    });
    const stabilizedRev = r13Index.revision;

    // 2nd search caches under stabilized revision without incrementing revision; 3rd & 4th searches are 100% cache HITS!
    const s2 = await r13Client.webSearch("deterministic hybrid caching", {
      engines: "github",
      deepReadTopN: 1,
      includeLocalIndex: true,
    });
    expect(s2.fromCache).toBe(false);
    expect(r13Index.revision).toBe(stabilizedRev);
    const providerCallsAfterStabilize = ghProviderCalls;

    const s3 = await r13Client.webSearch("deterministic hybrid caching", {
      engines: "github",
      deepReadTopN: 1,
      includeLocalIndex: true,
    });
    const s4 = await r13Client.webSearch("deterministic hybrid caching", {
      engines: "github",
      deepReadTopN: 1,
      includeLocalIndex: true,
    });
    expect(s3.fromCache).toBe(true);
    expect(s4.fromCache).toBe(true);
    expect(ghProviderCalls).toBe(providerCallsAfterStabilize);
    expect(pageCalls).toBe(1);
    expect(r13Index.revision).toBe(stabilizedRev);
    expect(r13Index.getDocument("https://docs.example.org/hybrid-doc")?.tags).toEqual([
      "pinned-by-user",
    ]);

    // Actual content edit DOES increment revision and invalidate the hybrid search cache
    r13Index.indexDocument({
      url: "https://docs.example.org/hybrid-doc",
      title: "Hybrid Doc Edited",
      markdown: "Updated content invalidating previous hybrid search cache.",
      tags: ["pinned-by-user"],
    });
    expect(r13Index.revision).toBe(stabilizedRev + 1);
    const s5 = await r13Client.webSearch("deterministic hybrid caching", {
      engines: "github",
      deepReadTopN: 1,
      includeLocalIndex: true,
    });
    expect(s5.fromCache).toBe(false);

    // 3. R14: Invalid JavaScript input (non-array tags on same ID AND conflicting canonical URL) leaves index 100% intact
    const r14Idx = new LocalDocumentIndex();
    r14Idx.indexDocument({
      id: "local://doc-one",
      url: "https://docs.example.org/r14",
      title: "Protected Document",
      markdown: "Original valid document content for R14 verification.",
      tags: ["safe"],
    });
    const snapBefore = JSON.stringify(r14Idx.serialize().documents);
    const revBefore = r14Idx.revision;

    // Invalid tags updating same ID
    expect(() =>
      r14Idx.indexDocument({
        id: "local://doc-one",
        url: "https://docs.example.org/r14",
        title: "Broken Update",
        markdown: "Broken",
        tags: "not-an-array" as unknown as string[],
      })
    ).toThrow(TypeError);

    // Invalid tags on a DIFFERENT ID with conflicting canonicalUrl
    expect(() =>
      r14Idx.indexDocument({
        id: "local://doc-two",
        url: "https://docs.example.org/r14",
        title: "Conflicting Broken Update",
        markdown: "Broken",
        tags: [123] as unknown as string[],
      })
    ).toThrow(TypeError);

    expect(r14Idx.size).toBe(1);
    expect(r14Idx.revision).toBe(revBefore);
    expect(r14Idx.getDocument("https://docs.example.org/r14")?.title).toBe(
      "Protected Document"
    );
    expect(r14Idx.search("Original valid document content").results).toHaveLength(1);
    expect(JSON.stringify(r14Idx.serialize().documents)).toBe(snapBefore);

    // Valid replacement still works cleanly
    r14Idx.indexDocument({
      id: "local://doc-two",
      url: "https://docs.example.org/r14",
      title: "Valid Replacement",
      markdown: "Clean replacement body.",
      tags: ["updated"],
    });
    expect(r14Idx.size).toBe(1);
    expect(r14Idx.revision).toBe(revBefore + 1);
    expect(r14Idx.getDocument("https://docs.example.org/r14")?.title).toBe(
      "Valid Replacement"
    );
  });

  it("R15 (P2): detects direct CLI execution across symlinks via realpathSync, runs --check-config & stdio handshake, and keeps module import side-effect free", async () => {
    expect(FANOUT_VERSION).toBe("1.1.4");
    const builtCli = resolve(process.cwd(), "dist/cli/fanout-mcp.js");

    // Importing the MCP module as a library has zero startup side effects and returns false when argv[1] is Vitest
    expect(isCliEntrypoint(pathToFileURL(builtCli).href, process.argv[1])).toBe(false);
    expect(isCliEntrypoint(pathToFileURL(builtCli).href, builtCli)).toBe(true);

    const tmpDir = mkdtempSync(join(tmpdir(), "fanout-r15-bin-"));
    const symlinkBin = join(tmpDir, "fanout-mcp-link.mjs");
    let createdSymlink = false;
    try {
      try {
        symlinkSync(builtCli, symlinkBin, "file");
        createdSymlink = true;
      } catch {
        // Unprivileged Windows without Developer Mode may disallow file symlinks
        createdSymlink = false;
      }

      const targetLauncher = createdSymlink ? symlinkBin : builtCli;
      if (createdSymlink) {
        expect(isCliEntrypoint(pathToFileURL(builtCli).href, symlinkBin)).toBe(true);
      }

      // 1. Execute `--check-config --json` via launcher
      const cfgOut = await new Promise<{ code: number | null; stdout: string }>(
        (res, rej) => {
          const proc = spawn(process.execPath, [targetLauncher, "--check-config", "--json"], {
            cwd: process.cwd(),
            stdio: ["ignore", "pipe", "pipe"],
          });
          let out = "";
          proc.stdout.on("data", (c: Buffer) => {
            out += c.toString("utf8");
          });
          proc.on("error", rej);
          proc.on("close", (code) => res({ code, stdout: out }));
        }
      );
      expect(cfgOut.code).toBe(0);
      expect(JSON.parse(cfgOut.stdout)).toMatchObject({ ok: true, enginesCount: 14 });

      // 2. Perform stdio MCP initialize handshake via launcher
      const child = spawn(process.execPath, [targetLauncher], {
        cwd: process.cwd(),
        stdio: ["pipe", "pipe", "pipe"],
      });
      try {
        const parser = new StdioRpcFrameParser();
        const firstReply = await new Promise<Record<string, unknown>>((res, rej) => {
          const timer = setTimeout(() => rej(new Error("MCP handshake timed out")), 5000);
          child.stdout.on("data", (chunk: Buffer) => {
            const frames = parser.push(chunk);
            if (frames.length > 0) {
              clearTimeout(timer);
              res(JSON.parse(frames[0].rawJson) as Record<string, unknown>);
            }
          });
          child.stdin.end(
            `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`
          );
        });
        expect(firstReply).toMatchObject({
          jsonrpc: "2.0",
          id: 1,
          result: { serverInfo: { version: "1.1.4" } },
        });
      } finally {
        child.kill();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("R16, R17 & R18 (P3) + Extension Shared Controls: enforces pending-queue semantics on narrow vs wide crawls, preserves Unicode in 240-char local excerpts, rejects fractional tool budgets, and shares UI controls across tabs", async () => {
    // 1. R16: Narrow 3-page chain (`A -> B -> C`) with `maxQueueSize: 1, concurrency: 1, maxDepth: 2, maxPages: 3` succeeds through all 3 pages!
    const chainFixture = createFixtureTransport((req) => {
      if (req.url === "https://chain.example.org/a") {
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle(
            "Chain A",
            ["Step A body."],
            `<nav><a href="https://chain.example.org/b">Next B</a></nav>`
          ),
        };
      }
      if (req.url === "https://chain.example.org/b") {
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle(
            "Chain B",
            ["Step B body."],
            `<nav><a href="https://chain.example.org/c">Next C</a></nav>`
          ),
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: makeHtmlArticle("Chain C", ["Final step C body."]),
      };
    });

    const chainClient = new FanoutClient({
      transport: chainFixture.transport,
      dom: sharedTestDom,
    });
    const narrowRes = await chainClient.webCrawl("https://chain.example.org/a", {
      concurrency: 1,
      maxDepth: 2,
      maxPages: 3,
      maxQueueSize: 1,
      respectRobotsTxt: false,
      autoIndex: false,
    });
    expect(narrowRes.pagesCrawled).toBe(3);
    expect(narrowRes.queuedLinksCount).toBeLessThanOrEqual(1);
    expect(narrowRes.stopReason).toBe("max_pages");

    // Wide page (`A` links to 6 children) with `maxQueueSize: 2, maxPages: 10` caps pending frontier at 2 and reports `queue_limit`
    const wideLinks = Array.from(
      { length: 6 },
      (_, i) => `<a href="https://wide.example.org/p-${i + 1}">P${i + 1}</a>`
    ).join(" ");
    const wideFixture = createFixtureTransport((req) => ({
      contentType: "text/html; charset=utf-8",
      text: makeHtmlArticle(
        `Wide ${req.url}`,
        ["Wide page body."],
        req.url === "https://wide.example.org/" ? `<nav>${wideLinks}</nav>` : ""
      ),
    }));
    const wideClient = new FanoutClient({
      transport: wideFixture.transport,
      dom: sharedTestDom,
    });
    const wideRes = await wideClient.webCrawl("https://wide.example.org/", {
      concurrency: 1,
      maxDepth: 1,
      maxPages: 10,
      maxQueueSize: 2,
      respectRobotsTxt: false,
      autoIndex: false,
    });
    expect(wideRes.pagesCrawled).toBe(3); // 1 seed + 2 pending frontier slots
    expect(wideRes.queuedLinksCount).toBeLessThanOrEqual(2);
    expect(wideRes.stopReason).toBe("queue_limit");

    // 2. R17: Local excerpts never split UTF-16 surrogate pairs when emoji appear before, across, or after index 238..241
    const idx = new LocalDocumentIndex();
    for (const prefixLen of [236, 237, 238, 239, 240, 241]) {
      const doc = idx.indexDocument({
        title: `Emoji Cutoff ${prefixLen}`,
        markdown: `${"a".repeat(prefixLen)}😀🚀 trailing words after non-BMP emoji`,
      });
      expect(
        isWellFormedUnicode(doc.excerpt),
        `ill-formed excerpt at prefixLen=${prefixLen}: ${doc.excerpt}`
      ).toBe(true);
    }
    for (const fmt of ["markdown", "json", "html", "csv", "rss"] as ExportFormat[]) {
      const searchOut = idx.search("trailing words", { format: fmt });
      expect(isWellFormedUnicode(searchOut.formattedOutput)).toBe(true);
    }

    // 3. R18: Tool schemas declare `"integer"` and runtime rejects fractional, zero, negative, and non-finite budgets before dispatch
    for (const toolDef of FANOUT_LLM_TOOLS) {
      const props = toolDef.function.parameters.properties as Record<
        string,
        { type?: string }
      >;
      if (props.max_output_tokens) {
        expect(props.max_output_tokens.type).toBe("integer");
      }
    }

    const r18Fixture = createFixtureTransport(() => ({
      contentType: "text/html; charset=utf-8",
      text: makeHtmlArticle("Hello World", ["hello world paragraph for budget tests."]),
    }));
    const r18Client = new FanoutClient({
      transport: r18Fixture.transport,
      dom: sharedTestDom,
    });

    for (const badTokens of [1.5, 0.5, 0, -4, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        dispatchFanoutToolCall(r18Client, "web_fetch", {
          url: "https://docs.example.org/hello",
          max_output_tokens: badTokens,
        })
      ).rejects.toThrow(TypeError);
      await expect(
        dispatchFanoutToolCall(r18Client, "web_search", {
          query: "hello",
          max_output_tokens: badTokens,
        })
      ).rejects.toThrow(TypeError);
    }
    expect(r18Fixture.calls).toHaveLength(0);

    // Positive 1-token integer budget on Markdown and omitted budgets across all 5 formats work cleanly
    const oneTokMd = await dispatchFanoutToolCall(r18Client, "web_fetch", {
      url: "https://docs.example.org/hello",
      max_output_tokens: 1,
      format: "markdown",
    });
    expect(estimateTokens(oneTokMd)).toBeLessThanOrEqual(1);
    expect(isWellFormedUnicode(oneTokMd)).toBe(true);

    for (const fmt of ["markdown", "json", "html", "csv", "rss"] as ExportFormat[]) {
      const omittedOut = await dispatchFanoutToolCall(r18Client, "web_fetch", {
        url: "https://docs.example.org/hello",
        format: fmt,
      });
      expect(omittedOut.length).toBeGreaterThan(0);
    }

    // 4. Extension Design Note: `#shared-controls` (`#search-fresh` + `#export-format`) sits outside `#search-form` so switching to Reader keeps them visible and active
    const appHtml = readFileSync(resolve(process.cwd(), "extension/app.html"), "utf8");
    const uiDoc = sharedTestDom.parseHtml(appHtml);
    const searchForm = uiDoc.getElementById("search-form")!;
    const sharedControls = uiDoc.getElementById("shared-controls")!;
    expect(sharedControls).not.toBeNull();
    expect(searchForm.contains(uiDoc.getElementById("export-format"))).toBe(false);
    expect(searchForm.contains(uiDoc.getElementById("search-fresh"))).toBe(false);

    const extClient = new FanoutClient({
      transport: r18Fixture.transport,
      dom: sharedTestDom,
    });
    const controller = initExtensionApp(uiDoc, extClient);
    const fmtSelect = uiDoc.getElementById("export-format") as HTMLSelectElement;
    (fmtSelect.querySelector('option[value="json"]') as HTMLOptionElement).selected = true;
    (uiDoc.getElementById("search-fresh") as HTMLInputElement).checked = true;
    (uiDoc.getElementById("tab-reader") as HTMLButtonElement).click();

    // Shared controls remain outside hidden `#search-form` when Reader tab is active
    expect(searchForm.classList.contains("hidden")).toBe(true);
    expect(sharedControls.classList.contains("hidden")).toBe(false);

    (uiDoc.getElementById("reader-url") as HTMLInputElement).value =
      "https://docs.example.org/hello";
    (uiDoc.getElementById("reader-form") as HTMLFormElement).dispatchEvent(
      new (uiDoc.defaultView?.Event ?? Event)("submit")
    );
    await new Promise((r) => setTimeout(r, 20));
    const formatted = controller.getCurrentFormattedText();
    expect(formatted.ext).toBe("json");
    expect(JSON.parse(formatted.text)).toMatchObject({ title: "Hello World" });
  });
});
