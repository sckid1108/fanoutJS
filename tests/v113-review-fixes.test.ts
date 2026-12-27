import { build as esbuildBuild } from "esbuild";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { MessageChannel, Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import { initExtensionApp } from "../extension/app.js";
import { attachMcpStreamServer } from "../src/cli/fanout-mcp.js";
import {
  ChromeStorageCacheStore,
  DEFAULT_SETTINGS,
  estimateTokens,
  exportFetchedDocument,
  exportSearchResponse,
  FANOUT_VERSION,
  FanoutClient,
  LocalDocumentIndex,
  MemoryCacheStore,
  type CacheEntry,
  type CacheStore,
  type EngineDefinition,
  type ExportFormat,
  type FetchedDocument,
} from "../src/index.js";
import {
  createFixtureTransport,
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

describe("v1.1.3 Review & Repair Plan Regressions (F01–F18)", () => {
  it("F01 (P1): prevents delayed cache hits (direct reads, deep reads, and crawl leaves) from overwriting newer indexed pages or resurrecting removed pages", async () => {
    expect(FANOUT_VERSION).toBe("2.0.0");

    for (const mode of ["direct", "deep_search", "crawl_leaf"] as const) {
      for (const newerAction of ["replace_200", "remove_doc", "remove_410"] as const) {
        const pageUrl = `https://docs.example.org/f01-${mode}-${newerAction}`;
        let servePhase: "before" | "after" | "gone_410" = "before";
        let holdDnsOnNextCheck = false;
        let activeDnsGate = createGate();

        const dnsLookup = async (hostname: string) => {
          if (holdDnsOnNextCheck && hostname === "docs.example.org") {
            holdDnsOnNextCheck = false;
            activeDnsGate.markEntered();
            await activeDnsGate.wait;
          }
          return ["93.184.216.34"];
        };

        const baseCache = new MemoryCacheStore();
        let armDnsHoldOnCacheHit = false;
        const cache: CacheStore = Object.assign(
          {
            async get<T>(key: string) {
              const hit = await baseCache.get<T>(key);
              if (hit && armDnsHoldOnCacheHit) {
                armDnsHoldOnCacheHit = false;
                holdDnsOnNextCheck = true;
              }
              return hit;
            },
            set: <T>(e: CacheEntry<T>) => baseCache.set(e),
            delete: (k: string) => baseCache.delete(k),
            listKeys: (p?: string) => baseCache.listKeys(p),
            clear: () => baseCache.clear(),
          },
          {
            [Symbol.for("argon.fanout.allocateCacheWriteSeq")]: () =>
              (baseCache as unknown as Record<symbol, () => number>)[
                Symbol.for("argon.fanout.allocateCacheWriteSeq")
              ](),
            [Symbol.for("argon.fanout.conditionalDeleteAtMostSeq")]: (
              k: string,
              maxSeq: number
            ) =>
              (
                baseCache as unknown as Record<
                  symbol,
                  (key: string, maxWriteSeq: number) => Promise<boolean>
                >
              )[Symbol.for("argon.fanout.conditionalDeleteAtMostSeq")](k, maxSeq),
          }
        );
        const localIndex = new LocalDocumentIndex();
        const { transport } = createFixtureTransport((req) => {
          if (req.url.includes("api.github.com")) {
            return {
              contentType: "application/json",
              text: JSON.stringify({
                total_count: 1,
                incomplete_results: false,
                items: [
                  {
                    html_url: pageUrl,
                    full_name: "argon/f01-doc",
                    description: "F01 deep-read fixture",
                    stargazers_count: 10,
                    language: "TypeScript",
                  },
                ],
              }),
            };
          }
          if (servePhase === "gone_410") {
            return { status: 410, statusText: "Gone", text: "Gone" };
          }
          const label = servePhase === "before" ? "before" : "after";
          const keyword = servePhase === "before" ? "alphaoldtoken" : "omeganewtoken";
          return {
            contentType: "text/html; charset=utf-8",
            text: makeHtmlArticle(label, [
              `Authoritative ${label} body containing ${keyword} verification prose.`,
            ]),
          };
        });

        const client = new FanoutClient({
          transport,
          dom: sharedTestDom,
          cache,
          localIndex,
          autoIndexFetchedPages: true,
          dnsLookup,
        });

        // 1. Seed "before" into cache (and into localIndex except in `remove_410` where we also remove it so index starts clean before 410)
        const seeded = await client.webFetch(pageUrl);
        expect(seeded.title).toBe("before");
        expect(localIndex.getDocument(pageUrl)?.title).toBe("before");
        if (newerAction === "remove_410") {
          expect(localIndex.removeDocument(pageUrl)).toBe(true);
          expect(localIndex.size).toBe(0);
        }

        // 2. Start ordinary cached read (`direct`, `deep_search`, or `crawl_leaf`) and pause inside DNS policy check strictly AFTER cache read copies "before"
        activeDnsGate = createGate();
        armDnsHoldOnCacheHit = true;

        const delayedReadPromise =
          mode === "direct"
            ? client.webFetch(pageUrl)
            : mode === "deep_search"
            ? client.webSearch("verification prose", {
                engines: "github",
                deepReadTopN: 1,
                forceFresh: false,
              })
            : client.webCrawl(pageUrl, {
                maxDepth: 0,
                maxPages: 1,
                forceFresh: false,
                respectRobotsTxt: false,
                autoIndex: true,
              });

        await activeDnsGate.entered;

        // 3. Complete newer live write or removal while the cached read is paused in DNS
        if (newerAction === "replace_200") {
          servePhase = "after";
          const freshDoc = await client.webFetch(pageUrl, { forceFresh: true });
          expect(freshDoc.title).toBe("after");
        } else if (newerAction === "remove_doc") {
          expect(localIndex.removeDocument(pageUrl)).toBe(true);
        } else {
          servePhase = "gone_410";
          await expect(client.webFetch(pageUrl, { forceFresh: true })).rejects.toThrow(/410/);
        }

        // 4. Release the paused cached read and inspect physical cache + index IMMEDIATELY before another read
        activeDnsGate.release();
        const delayedOutcome = await delayedReadPromise;
        if (mode === "crawl_leaf") {
          expect((delayedOutcome as Awaited<ReturnType<FanoutClient["webCrawl"]>>).pagesIndexed).toBe(
            0
          );
        }

        const pageKeys = await cache.listKeys("page:");
        if (newerAction === "replace_200") {
          expect(pageKeys).toHaveLength(1);
          const storedEntry = await cache.get<FetchedDocument>(pageKeys[0]);
          expect(storedEntry?.value.title).toBe("after");
          expect(localIndex.getDocument(pageUrl)?.title).toBe("after");
          expect(localIndex.search("omeganewtoken").results).toHaveLength(1);
          expect(localIndex.search("alphaoldtoken").results).toHaveLength(0);
        } else {
          expect(localIndex.getDocument(pageUrl)).toBeNull();
          expect(localIndex.size).toBe(0);
          expect(localIndex.search("alphaoldtoken").results).toHaveLength(0);
          if (newerAction === "remove_410") {
            expect(pageKeys).toEqual([]);
          }
        }
      }
    }
  });

  it("F02 (P1): invalidates older redirect-alias variants across extraction settings, namespaces, and workers when the destination refreshes (200/410) while preserving 503 and distinct URLs", async () => {
    const urlA = "https://docs.example.org/alias-a";
    const urlC = "https://docs.example.org/alias-c";
    const urlB = "https://docs.example.org/dest-b";
    const urlDistinctVariant = "https://docs.example.org/dest-b?edition=2";

    let destMode: "apples" | "pears" | "gone_410" | "outage_503" = "apples";
    const sharedCache = new MemoryCacheStore();
    const localIndex = new LocalDocumentIndex();

    const { transport, calls } = createFixtureTransport((req) => {
      if (req.url === urlDistinctVariant) {
        return {
          contentType: "text/html; charset=utf-8",
          finalUrl: urlDistinctVariant,
          text: makeHtmlArticle("distinct edition two", [
            "Separate URL query variant that must stay cached independently.",
          ]),
        };
      }
      if (destMode === "outage_503") {
        return { status: 503, statusText: "Service Unavailable", text: "Temporary outage" };
      }
      if (destMode === "gone_410") {
        return {
          status: 410,
          statusText: "Gone",
          finalUrl: urlB,
          text: "Withdrawn",
        };
      }
      const fruit = destMode;
      return {
        contentType: "text/html; charset=utf-8",
        finalUrl: urlB,
        text: makeHtmlArticle(fruit, [
          `Canonical destination B body serving ${fruit} harvest notes.`,
        ]),
      };
    });

    const mainClient = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: sharedCache,
      cacheNamespace: "main",
      localIndex,
      autoIndexFetchedPages: true,
    });
    const otherNsClient = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: sharedCache,
      cacheNamespace: "other",
    });

    // Seed A -> B (includeLinks: true), C -> B (includeLinks: false), distinct variant B?edition=2, and A -> B in "other" namespace
    expect((await mainClient.webFetch(urlA, { includeLinks: true })).title).toBe("apples");
    expect((await mainClient.webFetch(urlC, { includeLinks: false })).title).toBe("apples");
    expect((await mainClient.webFetch(urlDistinctVariant)).title).toBe("distinct edition two");
    expect((await otherNsClient.webFetch(urlA)).title).toBe("apples");
    expect(calls).toHaveLength(4);

    // 1. Transient 503 on B MUST preserve A, C, distinct variant, and other namespace
    destMode = "outage_503";
    await expect(mainClient.webFetch(urlB, { forceFresh: true })).rejects.toThrow(/503/);
    expect(calls).toHaveLength(5);
    expect((await mainClient.webFetch(urlA, { includeLinks: true })).fromCache).toBe(true);
    expect((await mainClient.webFetch(urlC, { includeLinks: false })).fromCache).toBe(true);
    expect(calls).toHaveLength(5);

    // 2. Refresh B with 200 "pears" -> A and C in "main" MUST be invalidated so reading A/C fetches "pears" and never restores "apples" to index
    destMode = "pears";
    const refreshedB = await mainClient.webFetch(urlB, { forceFresh: true });
    expect(refreshedB.title).toBe("pears");
    expect(localIndex.getDocument(urlB)?.title).toBe("pears");

    // Distinct URL variant and other namespace remain cached untouched
    const checkVariant = await mainClient.webFetch(urlDistinctVariant);
    expect(checkVariant.fromCache).toBe(true);
    expect(checkVariant.title).toBe("distinct edition two");
    const checkOtherNs = await otherNsClient.webFetch(urlA);
    expect(checkOtherNs.fromCache).toBe(true);
    expect(checkOtherNs.title).toBe("apples");

    // Subsequent ordinary reads of A and C in "main" MUST miss old "apples", fetch "pears", and keep "pears" in localIndex
    const readAAfter200 = await mainClient.webFetch(urlA, { includeLinks: true });
    expect(readAAfter200.fromCache).toBe(false);
    expect(readAAfter200.title).toBe("pears");
    const readCAfter200 = await mainClient.webFetch(urlC, { includeLinks: false });
    expect(readCAfter200.fromCache).toBe(false);
    expect(readCAfter200.title).toBe("pears");
    expect(localIndex.getDocument(urlB)?.title).toBe("pears");
    expect(localIndex.search("apples").results).toHaveLength(0);

    // 3. Refresh B with 410 Gone -> A, C, and B in "main" all disappear while distinct variant and "other" namespace survive
    destMode = "gone_410";
    await expect(mainClient.webFetch(urlB, { forceFresh: true })).rejects.toThrow(/410/);
    const mainKeysAfter410 = await sharedCache.listKeys("page:ns=main:");
    expect(mainKeysAfter410).toHaveLength(1);
    expect(mainKeysAfter410[0]).toContain(urlDistinctVariant);
    expect(await sharedCache.listKeys("page:ns=other:")).toHaveLength(1);
    await expect(mainClient.webFetch(urlA, { includeLinks: true })).rejects.toThrow(/410/);

    // 4. Cross-worker verification: Worker 1 caches A -> B ("apples"), Worker 2 refreshes B with 410, Worker 1 reads A -> gets 410 (not stale cache)
    const workerScript = `
      import { DOMParser } from "linkedom";
      import { parentPort, workerData } from "node:worker_threads";
      import { ChromeStorageCacheStore, FanoutClient, IsomorphicDomParser } from "./src/index.ts";

      const { port } = workerData;
      let rpcId = 1;
      const pending = new Map();
      port.on("message", (m) => {
        const p = pending.get(m.id);
        if (!p) return;
        pending.delete(m.id);
        if (m.error) p.reject(new Error(m.error));
        else p.resolve(m.result);
      });
      const callHost = (op, payload) =>
        new Promise((res, rej) => {
          const id = rpcId++;
          pending.set(id, { resolve: res, reject: rej });
          port.postMessage({ id, op, payload });
        });

      const storage = {
        get: (keys) => callHost("get", keys ?? null),
        set: (items) => callHost("set", items),
        remove: (keys) => callHost("remove", keys),
      };

      let mode = "apples";
      const transport = {
        name: "f02-worker-transport",
        async request() {
          if (mode === "gone") {
            return {
              ok: false,
              status: 410,
              statusText: "Gone",
              finalUrl: "${urlB}",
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
            finalUrl: "${urlB}",
            contentType: "text/html; charset=utf-8",
            headers: {},
            text: \`<html><head><title>\${mode}</title></head><body><article><h1>\${mode}</h1><p>Worker alias content \${mode}.</p></article></body></html>\`,
            truncated: false,
            byteLength: 140,
            elapsedMs: 1,
          };
        },
      };

      const client = new FanoutClient({
        transport,
        dom: new IsomorphicDomParser(DOMParser),
        cache: new ChromeStorageCacheStore({ namespace: "f02_w:", storage }),
      });

      parentPort?.on("message", async (cmd) => {
        mode = cmd.mode;
        try {
          const d = await client.webFetch(cmd.url, { forceFresh: Boolean(cmd.forceFresh) });
          parentPort?.postMessage({ reqId: cmd.reqId, ok: true, fromCache: d.fromCache, title: d.title });
        } catch (e) {
          parentPort?.postMessage({ reqId: cmd.reqId, ok: false, error: String(e) });
        }
      });
    `;

    const builtWorker = await esbuildBuild({
      stdin: { contents: workerScript, resolveDir: process.cwd(), loader: "ts" },
      bundle: true,
      platform: "node",
      format: "cjs",
      write: false,
    });
    const backing = new Map<string, unknown>();
    const spawnWorker = () => {
      const ch = new MessageChannel();
      ch.port1.on("message", (msg: { id: number; op: string; payload: unknown }) => {
        if (msg.op === "get") {
          const keys = msg.payload as string | string[] | null;
          const out: Record<string, unknown> = {};
          if (keys === null) {
            for (const [k, v] of backing.entries()) out[k] = structuredClone(v);
          } else {
            for (const k of Array.isArray(keys) ? keys : [keys]) {
              if (backing.has(k)) out[k] = structuredClone(backing.get(k));
            }
          }
          ch.port1.postMessage({ id: msg.id, result: out });
        } else if (msg.op === "set") {
          for (const [k, v] of Object.entries(msg.payload as Record<string, unknown>)) {
            backing.set(k, structuredClone(v));
          }
          ch.port1.postMessage({ id: msg.id, result: undefined });
        } else if (msg.op === "remove") {
          const ks = msg.payload as string | string[];
          for (const k of Array.isArray(ks) ? ks : [ks]) backing.delete(k);
          ch.port1.postMessage({ id: msg.id, result: undefined });
        }
      });
      const worker = new Worker(builtWorker.outputFiles[0].text, {
        eval: true,
        workerData: { port: ch.port2 },
        transferList: [ch.port2],
      });
      let nextReq = 1;
      const send = (cmd: { url: string; mode: string; forceFresh?: boolean }) =>
        new Promise<{ ok: boolean; fromCache?: boolean; title?: string; error?: string }>(
          (res, rej) => {
            const reqId = nextReq++;
            const onMsg = (m: { reqId: number; ok: boolean; fromCache?: boolean; title?: string; error?: string }) => {
              if (m.reqId === reqId) {
                worker.off("message", onMsg);
                res(m);
              }
            };
            worker.on("message", onMsg);
            worker.once("error", rej);
            worker.postMessage({ ...cmd, reqId });
          }
        );
      return { worker, port: ch.port1, send };
    };

    const w1 = spawnWorker();
    const w2 = spawnWorker();
    try {
      expect(await w1.send({ url: urlA, mode: "apples" })).toMatchObject({
        ok: true,
        title: "apples",
      });
      expect(await w2.send({ url: urlB, mode: "gone", forceFresh: true })).toMatchObject({
        ok: false,
      });
      const w1After410 = await w1.send({ url: urlA, mode: "gone" });
      expect(w1After410.ok).toBe(false);
    } finally {
      w1.port.close();
      w2.port.close();
      await Promise.all([w1.worker.terminate(), w2.worker.terminate()]);
    }
  });

  it("F03 (P1): orders updates to a shared LocalDocumentIndex across independent client caches, recreated clients, shared caches, and disabled caches", async () => {
    for (const cacheConfig of ["distinct", "shared", "disabled"] as const) {
      const targetUrl = `https://docs.example.org/f03-${cacheConfig}`;
      const sharedIndex = new LocalDocumentIndex();
      const sharedStore = new MemoryCacheStore();

      let currentLabel = "init";
      let gateForLabel: { match: string; gate: ReturnType<typeof createGate> } | null = null;

      const { transport } = createFixtureTransport(async () => {
        const snapLabel = currentLabel;
        if (gateForLabel && gateForLabel.match === snapLabel) {
          const g = gateForLabel.gate;
          gateForLabel = null;
          g.markEntered();
          await g.wait;
        }
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle(snapLabel, [
            `Shared index content version ${snapLabel} for F03 verification.`,
          ]),
        };
      });

      const makeClient = () =>
        new FanoutClient({
          transport,
          dom: sharedTestDom,
          cache: cacheConfig === "shared" ? sharedStore : new MemoryCacheStore(),
          localIndex: sharedIndex,
          autoIndexFetchedPages: true,
          settings: {
            cache: {
              ...DEFAULT_SETTINGS.cache,
              enabled: cacheConfig !== "disabled",
            },
          },
        });

      const clientA = makeClient();
      const clientB = makeClient();

      // 1. Complete 4 forced reads through A (advancing A's store sequence to 4)
      for (let i = 1; i <= 4; i++) {
        currentLabel = `A-v${i}`;
        await clientA.webFetch(targetUrl, { forceFresh: true });
      }
      expect(sharedIndex.getDocument(targetUrl)?.title).toBe("A-v4");

      // 2. B's very first read (store sequence 1 in distinct mode!) MUST update the shared index
      currentLabel = "B-v1";
      const docB1 = await clientB.webFetch(targetUrl, { forceFresh: true });
      expect(docB1.title).toBe("B-v1");
      expect(sharedIndex.getDocument(targetUrl)?.title).toBe("B-v1");

      // 3. Recreated brand-new client C MUST also update the shared index
      const clientC = makeClient();
      currentLabel = "C-v1";
      await clientC.webFetch(targetUrl, { forceFresh: true });
      expect(sharedIndex.getDocument(targetUrl)?.title).toBe("C-v1");

      // 4. Overlapping reads Order 1: A admitted first (slow), B admitted second (fast) -> B wins
      const gateA = createGate();
      gateForLabel = { match: "A-slow", gate: gateA };
      currentLabel = "A-slow";
      const slowA = clientA.webFetch(targetUrl, { forceFresh: true });
      await gateA.entered;

      currentLabel = "B-newer";
      await clientB.webFetch(targetUrl, { forceFresh: true });
      gateA.release();
      await slowA;
      expect(sharedIndex.getDocument(targetUrl)?.title).toBe("B-newer");

      // 5. Overlapping reads Order 2: B admitted first (slow), A admitted second (fast) -> A wins
      const gateB = createGate();
      gateForLabel = { match: "B-slow", gate: gateB };
      currentLabel = "B-slow";
      const slowB = clientB.webFetch(targetUrl, { forceFresh: true });
      await gateB.entered;

      currentLabel = "A-newest";
      await clientA.webFetch(targetUrl, { forceFresh: true });
      gateB.release();
      await slowB;
      expect(sharedIndex.getDocument(targetUrl)?.title).toBe("A-newest");
    }
  });

  it("F04 (P1): handles synchronous and deferred MCP write-callback errors, explicit stream destruction, EOF, and close during pending failing writes in a child process without crashing", async () => {
    const childProbeMjs = `
      import { DOMParser } from "linkedom";
      import { PassThrough, Writable } from "node:stream";
      import { attachMcpStreamServer } from "./dist/cli/fanout-mcp.js";
      import { FanoutClient, IsomorphicDomParser } from "./dist/index.js";

      let uncaughtCount = 0;
      process.on("uncaughtException", (err) => {
        uncaughtCount += 1;
        console.error("UNCAUGHT:", err);
      });
      process.on("unhandledRejection", (err) => {
        uncaughtCount += 1;
        console.error("UNHANDLED_REJECTION:", err);
      });

      const client = new FanoutClient({
        transport: {
          name: "f04-transport",
          async request(req) {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              finalUrl: req.url,
              contentType: "text/html",
              headers: {},
              text: "<html><head><title>OK</title></head><body><p>OK</p></body></html>",
              truncated: false,
              byteLength: 66,
              elapsedMs: 1,
            };
          },
        },
        dom: new IsomorphicDomParser(DOMParser),
      });

      const reqLine = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\\n";

      // 1. Deferred write-callback error via setImmediate (exact F04 crash trigger)
      {
        const input = new PassThrough();
        const output = new Writable({
          write(_chunk, _enc, cb) {
            setImmediate(() => cb(new Error("deferred EPIPE failure")));
          },
        });
        let closedCount = 0;
        const srv = attachMcpStreamServer(client, input, output);
        void srv.closed.then(() => {
          closedCount += 1;
        });
        input.write(reqLine);
        await srv.closed;
        await new Promise((r) => setImmediate(r));
        if (closedCount !== 1 || srv.getStats().activeRequests !== 0 || srv.getStats().queuedRequests !== 0) {
          throw new Error("Deferred callback error left invalid server state");
        }
      }

      // 2. Synchronous write-callback error
      {
        const input = new PassThrough();
        const output = new Writable({
          write(_chunk, _enc, cb) {
            cb(new Error("synchronous EPIPE failure"));
          },
        });
        const srv = attachMcpStreamServer(client, input, output);
        input.write(reqLine);
        await srv.closed;
        await new Promise((r) => setImmediate(r));
        if (srv.getStats().activeRequests !== 0 || srv.getStats().queuedRequests !== 0) {
          throw new Error("Synchronous callback error left stranded tasks");
        }
      }

      // 3. Explicit output.destroy(err)
      {
        const input = new PassThrough();
        const output = new Writable({
          write(_chunk, _enc, _cb) {
            setImmediate(() => output.destroy(new Error("explicit destroy")));
          },
        });
        const srv = attachMcpStreamServer(client, input, output);
        input.write(reqLine);
        await srv.closed;
        await new Promise((r) => setImmediate(r));
      }

      // 4. Input EOF normal completion
      {
        const input = new PassThrough();
        const output = new PassThrough();
        output.resume();
        const srv = attachMcpStreamServer(client, input, output);
        input.end(reqLine);
        await srv.closed;
      }

      // 5. Explicit close() during a pending write whose callback subsequently fails with an error
      {
        const input = new PassThrough();
        let pendingCb = null;
        let markWriteStarted;
        const writeStarted = new Promise((r) => {
          markWriteStarted = r;
        });
        const output = new Writable({
          write(_chunk, _enc, cb) {
            pendingCb = cb;
            markWriteStarted();
          },
        });
        const srv = attachMcpStreamServer(client, input, output);
        input.write(reqLine);
        await writeStarted;
        await srv.close();
        pendingCb(new Error("late write failure after explicit close"));
        await new Promise((r) => setImmediate(r));
      }

      if (uncaughtCount !== 0) {
        process.exit(2);
      }
      process.stdout.write("F04_CHILD_OK\\n");
    `;

    const outcome = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
      (res, rej) => {
        const child = spawn(process.execPath, ["--input-type=module", "-"], {
          cwd: process.cwd(),
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (c: Buffer) => {
          stdout += c.toString("utf8");
        });
        child.stderr.on("data", (c: Buffer) => {
          stderr += c.toString("utf8");
        });
        child.on("error", rej);
        child.on("close", (code) => res({ code, stdout, stderr }));
        child.stdin.end(childProbeMjs);
      }
    );

    expect(outcome.stderr).toBe("");
    expect(outcome.code).toBe(0);
    expect(outcome.stdout.trim()).toBe("F04_CHILD_OK");
  });

  it("F05 (P2): invalidates cached deep-read search responses when an embedded page is removed (410) across all exports while preserving unrelated searches and 503 outages", async () => {
    const withdrawnUrl = "https://docs.example.org/f05-withdrawn";
    const healthyUrl = "https://docs.example.org/f05-healthy";
    let withdrawnStatus: 200 | 503 | 410 = 200;

    const cache = new MemoryCacheStore();
    const { transport } = createFixtureTransport((req) => {
      if (req.url.includes("api.github.com")) {
        const isUnrelated = req.url.includes("unrelated");
        return {
          contentType: "application/json",
          text: JSON.stringify({
            total_count: 1,
            incomplete_results: false,
            items: [
              {
                html_url: isUnrelated ? healthyUrl : withdrawnUrl,
                full_name: isUnrelated ? "argon/healthy" : "argon/withdrawn",
                description: isUnrelated
                  ? "Unrelated healthy repo"
                  : "Repo linking to target article",
                stargazers_count: 42,
                language: "TypeScript",
              },
            ],
          }),
        };
      }
      if (req.url === healthyUrl) {
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle("Healthy Page", [
            "Evergreen healthy content about resilient systems.",
          ]),
        };
      }
      if (withdrawnStatus === 503) {
        return { status: 503, statusText: "Service Unavailable", text: "Retry later" };
      }
      if (withdrawnStatus === 410) {
        return { status: 410, statusText: "Gone", text: "Gone" };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: makeHtmlArticle("Withdrawn Secret Article", [
          "CONFIDENTIAL-WITHDRAWN-PARAGRAPH-7788 that must disappear on 410.",
        ]),
      };
    });

    const client = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache,
      autoIndexFetchedPages: false,
    });

    const initialSearch = await client.webSearch("target article", {
      engines: "github",
      deepReadTopN: 1,
    });
    expect(initialSearch.results[0].fetchedMarkdown).toContain(
      "CONFIDENTIAL-WITHDRAWN-PARAGRAPH-7788"
    );

    await client.webSearch("unrelated repo", {
      engines: "github",
      deepReadTopN: 1,
    });

    // Temporary 503 outage MUST preserve the cached deep-read search
    withdrawnStatus = 503;
    await expect(client.webFetch(withdrawnUrl, { forceFresh: true })).rejects.toThrow(/503/);
    const during503 = await client.webSearch("target article", {
      engines: "github",
      deepReadTopN: 1,
    });
    expect(during503.fromCache).toBe(true);

    // Authoritative 410 removal MUST evict the page AND purge dependent cached deep-read search summaries
    withdrawnStatus = 410;
    await expect(client.webFetch(withdrawnUrl, { forceFresh: true })).rejects.toThrow(/410/);

    // Unrelated cached search remains warm in cache
    const unrelatedHit = await client.webSearch("unrelated repo", {
      engines: "github",
      deepReadTopN: 1,
    });
    expect(unrelatedHit.fromCache).toBe(true);

    // Target search misses stale cache and omits withdrawn page content across structured results, context, and all 5 export formats
    const after410 = await client.webSearch("target article", {
      engines: "github",
      deepReadTopN: 1,
    });
    expect(after410.fromCache).toBe(false);
    expect(after410.results[0].fetchedMarkdown).toBeUndefined();
    expect(after410.results[0].compressedExcerpt ?? "").not.toContain(
      "CONFIDENTIAL-WITHDRAWN-PARAGRAPH-7788"
    );
    expect(after410.synthesizedContextMarkdown).not.toContain(
      "CONFIDENTIAL-WITHDRAWN-PARAGRAPH-7788"
    );

    const formats: ExportFormat[] = ["markdown", "json", "html", "csv", "rss"];
    for (const fmt of formats) {
      expect(exportSearchResponse(after410, fmt)).not.toContain(
        "CONFIDENTIAL-WITHDRAWN-PARAGRAPH-7788"
      );
    }
  });

  it("F06 (P2): distinguishes internal provider AbortError from caller cancellation and genuine empty results in webSearch and checkEngines", async () => {
    let adapterMode: "hit" | "internal_abort" | "hang_for_cancel" | "empty" = "hit";
    const cancelGate = createGate();

    const customEngine: EngineDefinition = {
      id: "github",
      label: "Custom GitHub Test Adapter",
      kind: "open_api",
      categories: ["it"],
      weight: 1.1,
      agentSafe: true,
      requiresKey: false,
      supportsSafeSearch: false,
      async search(_q, ctx) {
        if (adapterMode === "internal_abort") {
          throw new DOMException("adapter stopped internally", "AbortError");
        }
        if (adapterMode === "hang_for_cancel") {
          cancelGate.markEntered();
          await new Promise<never>((_, rej) => {
            ctx.signal?.addEventListener(
              "abort",
              () =>
                rej(
                  ctx.signal?.reason instanceof Error
                    ? ctx.signal.reason
                    : new DOMException("Caller cancelled", "AbortError")
                ),
              { once: true }
            );
          });
        }
        if (adapterMode === "empty") {
          return [];
        }
        return [
          {
            engine: "github",
            rank: 1,
            url: "https://github.com/argon/fanout-js",
            title: "argon/fanout-js",
            snippet: "Seeded good result",
            category: "it",
          },
        ];
      },
    };

    const cache = new MemoryCacheStore();
    const { transport } = createFixtureTransport(() => ({ text: "{}" }));
    const client = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache,
      extraEngines: [customEngine],
    });

    // 1. Seed good 1-hit search
    const seeded = await client.webSearch("fanout", {
      engines: "github",
      deepReadTopN: 0,
    });
    expect(seeded.results).toHaveLength(1);

    // 2. Internal adapter AbortError (no caller cancellation) -> failed outcome, cache entry survives, readiness reports "error"
    adapterMode = "internal_abort";
    const failedRefresh = await client.webSearch("fanout", {
      engines: "github",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(failedRefresh.results).toEqual([]);
    expect(failedRefresh.engineOutcomes).toHaveLength(1);
    expect(failedRefresh.engineOutcomes[0].ok).toBe(false);

    const cachedAfterInternalAbort = await client.webSearch("fanout", {
      engines: "github",
      deepReadTopN: 0,
    });
    expect(cachedAfterInternalAbort.fromCache).toBe(true);
    expect(cachedAfterInternalAbort.results).toHaveLength(1);

    const readiness = await client.checkEngines({ engines: ["github"] });
    expect(readiness.errorCount).toBe(1);
    expect(readiness.entries[0].status).toBe("error");

    // 3. Real caller cancellation -> rejects, never trips circuit breaker, cache entry still survives
    adapterMode = "hang_for_cancel";
    const healthBeforeCancel = client
      .getStatus()
      .enginesHealth.find((h) => h.id === "github")!;
    const ac = new AbortController();
    const cancelledSearch = client.webSearch("fanout", {
      engines: "github",
      deepReadTopN: 0,
      forceFresh: true,
      signal: ac.signal,
    });
    await cancelGate.entered;
    ac.abort(new DOMException("User aborted search", "AbortError"));
    await expect(cancelledSearch).rejects.toThrow(/User aborted search/);

    const healthAfterCancel = client
      .getStatus()
      .enginesHealth.find((h) => h.id === "github")!;
    expect(healthAfterCancel.consecutiveFailures).toBe(
      healthBeforeCancel.consecutiveFailures
    );
    expect(
      (await client.webSearch("fanout", { engines: "github", deepReadTopN: 0 })).fromCache
    ).toBe(true);

    // 4. Genuine empty response -> authoritative eviction of prior cached result
    adapterMode = "empty";
    const genuineEmpty = await client.webSearch("fanout", {
      engines: "github",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(genuineEmpty.engineOutcomes[0]).toMatchObject({ ok: true, hitCount: 0 });
    expect(await cache.listKeys("search:")).toEqual([]);
  });

  it("F07 (P2): rejects malformed GitHub envelopes (missing, null, or wrong-type items) while keeping incomplete_results partial handling and authoritative valid empty arrays", async () => {
    let payload: unknown = {
      total_count: 1,
      incomplete_results: false,
      items: [
        {
          html_url: "https://github.com/argon/fanout-js",
          full_name: "argon/fanout-js",
          description: "Valid repository fixture",
          stargazers_count: 99,
          language: "TypeScript",
        },
      ],
    };

    const cache = new MemoryCacheStore();
    const { transport } = createFixtureTransport(() => ({
      contentType: "application/json",
      text: JSON.stringify(payload),
    }));
    const client = new FanoutClient({ transport, dom: sharedTestDom, cache });

    // Seed valid populated response
    const initial = await client.webSearch("argon fanout", {
      engines: "github",
      deepReadTopN: 0,
    });
    expect(initial.results).toHaveLength(1);

    const validPayload = {
      total_count: 1,
      incomplete_results: false,
      items: [
        {
          html_url: "https://github.com/argon/fanout-js",
          full_name: "argon/fanout-js",
          description: "Valid repository fixture",
          stargazers_count: 99,
          language: "TypeScript",
        },
      ],
    };

    // Malformed envelopes MUST report provider error (`ok: false`) and preserve seeded cache entry
    for (const malformed of [
      { total_count: 5 },
      { total_count: 5, items: null },
      { total_count: 5, items: "not-an-array" },
      { total_count: 5, items: { bad: true } },
    ]) {
      payload = validPayload;
      const stepCache = new MemoryCacheStore();
      const stepClient = new FanoutClient({ transport, dom: sharedTestDom, cache: stepCache });
      expect(
        (await stepClient.webSearch("argon fanout", { engines: "github", deepReadTopN: 0 }))
          .results
      ).toHaveLength(1);

      payload = malformed;
      const res = await stepClient.webSearch("argon fanout", {
        engines: "github",
        deepReadTopN: 0,
        forceFresh: true,
      });
      expect(res.engineOutcomes[0].ok).toBe(false);
      expect(await stepCache.listKeys("search:")).toHaveLength(1);
    }

    // `incomplete_results: true` with empty items MUST report partialFailure and preserve seeded cache entry
    payload = { total_count: 0, incomplete_results: true, items: [] };
    const incompleteRes = await client.webSearch("argon fanout", {
      engines: "github",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(incompleteRes.engineOutcomes[0].ok).toBe(true);
    expect(incompleteRes.engineOutcomes[0].partialFailure).toBe(true);
    expect(await cache.listKeys("search:")).toHaveLength(1);

    // Only a complete valid empty `items: []` envelope invalidates the cached hit
    payload = { total_count: 0, incomplete_results: false, items: [] };
    const validEmpty = await client.webSearch("argon fanout", {
      engines: "github",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(validEmpty.engineOutcomes[0]).toMatchObject({ ok: true, hitCount: 0 });
    expect(validEmpty.engineOutcomes[0].partialFailure).toBeUndefined();
    expect(await cache.listKeys("search:")).toEqual([]);
  });

  it("F08 (P2): enforces public webFetch timeoutMs and prompt cancellation across initial, redirect/final, and cached DNS policy checks without late network or index activity", async () => {
    // 1. Delayed initial DNS check (`timeoutMs: 20` while DNS gate is held -> rejects promptly with 0 transport calls)
    {
      const dnsGate = createGate();
      const localIndex = new LocalDocumentIndex();
      const { transport, calls } = createFixtureTransport(() => ({
        contentType: "text/html",
        text: makeHtmlArticle("Should Never Fetch", ["Unreachable"]),
      }));
      const client = new FanoutClient({
        transport,
        dom: sharedTestDom,
        localIndex,
        autoIndexFetchedPages: true,
        dnsLookup: async () => {
          dnsGate.markEntered();
          await dnsGate.wait;
          return ["93.184.216.34"];
        },
      });

      const t0 = Date.now();
      await expect(
        client.webFetch("https://initial.example.org/doc", { timeoutMs: 20 })
      ).rejects.toThrow(/timeout/i);
      expect(Date.now() - t0).toBeLessThan(120);
      dnsGate.release();
      await new Promise((r) => setTimeout(r, 15));
      expect(calls).toHaveLength(0);
      expect(localIndex.size).toBe(0);
    }

    // 2. Delayed final redirect DNS check -> rejects promptly and performs zero late cache/index writes when DNS later resolves
    {
      const finalDnsGate = createGate();
      const cache = new MemoryCacheStore();
      const localIndex = new LocalDocumentIndex();
      const { transport } = createFixtureTransport(() => ({
        contentType: "text/html",
        finalUrl: "https://dest.example.org/final",
        text: makeHtmlArticle("Redirected Page", ["Body after redirect"]),
      }));
      const client = new FanoutClient({
        transport,
        dom: sharedTestDom,
        cache,
        localIndex,
        autoIndexFetchedPages: true,
        dnsLookup: async (host) => {
          if (host === "dest.example.org") {
            finalDnsGate.markEntered();
            await finalDnsGate.wait;
          }
          return ["93.184.216.34"];
        },
      });

      const t0 = Date.now();
      await expect(
        client.webFetch("https://start.example.org/go", { timeoutMs: 25 })
      ).rejects.toThrow(/timeout/i);
      expect(Date.now() - t0).toBeLessThan(120);
      finalDnsGate.release();
      await new Promise((r) => setTimeout(r, 15));
      expect(await cache.listKeys("page:")).toEqual([]);
      expect(localIndex.size).toBe(0);
    }

    // 3. Cached read timeout AND mid-DNS caller cancellation
    {
      let blockDns = false;
      let activeGate = createGate();
      const cache = new MemoryCacheStore();
      const localIndex = new LocalDocumentIndex();
      const { transport } = createFixtureTransport(() => ({
        contentType: "text/html",
        text: makeHtmlArticle("Cached F08 Doc", ["Cached body for F08 policy timeout check."]),
      }));
      const client = new FanoutClient({
        transport,
        dom: sharedTestDom,
        cache,
        localIndex,
        autoIndexFetchedPages: false,
        dnsLookup: async () => {
          if (blockDns) {
            activeGate.markEntered();
            await activeGate.wait;
          }
          return ["93.184.216.34"];
        },
      });

      await client.webFetch("https://cached.example.org/page");

      const autoIndexClient = new FanoutClient({
        transport,
        dom: sharedTestDom,
        cache,
        localIndex,
        autoIndexFetchedPages: true,
        dnsLookup: async () => {
          if (blockDns) {
            activeGate.markEntered();
            await activeGate.wait;
          }
          return ["93.184.216.34"];
        },
      });

      // Cached read timeout
      blockDns = true;
      activeGate = createGate();
      await expect(
        autoIndexClient.webFetch("https://cached.example.org/page", { timeoutMs: 20 })
      ).rejects.toThrow(/timeout/i);
      activeGate.release();
      await new Promise((r) => setTimeout(r, 15));
      expect(localIndex.size).toBe(0);

      // Prompt caller cancellation during gated DNS lookup
      activeGate = createGate();
      const ac = new AbortController();
      const pendingCancel = autoIndexClient.webFetch("https://cached.example.org/page", {
        timeoutMs: 5000,
        signal: ac.signal,
      });
      await activeGate.entered;
      const cancelStart = Date.now();
      ac.abort(new Error("Caller aborted DNS lookup"));
      await expect(pendingCancel).rejects.toThrow(/Caller aborted DNS lookup/);
      expect(Date.now() - cancelStart).toBeLessThan(60);
      activeGate.release();
      await new Promise((r) => setTimeout(r, 15));
      expect(localIndex.size).toBe(0);
    }
  });

  it("F09 (P2): bounds crawl leaf reads, ticket reservation, and slow storage writes within maxDurationMs and conditionally undoes only its own late write", async () => {
    const pageUrl = "https://docs.example.org/f09-leaf";
    const { transport } = createFixtureTransport(() => ({
      contentType: "text/html; charset=utf-8",
      text: makeHtmlArticle("Slow Crawl Page", [
        "Crawl page body tested against storage deadline enforcement.",
      ]),
    }));

    // 1. Gated leaf cache read exceeds maxDurationMs (40ms) -> settles promptly with `timeout` and 0 pages
    {
      const base = new MemoryCacheStore();
      const seedClient = new FanoutClient({ transport, dom: sharedTestDom, cache: base });
      await seedClient.webFetch(pageUrl);

      const readGate = createGate();
      const slowReadCache: CacheStore = {
        async get<T>(key: string) {
          readGate.markEntered();
          await readGate.wait;
          return base.get<T>(key);
        },
        set: (e) => base.set(e),
        delete: (k) => base.delete(k),
        listKeys: (p) => base.listKeys(p),
        clear: () => base.clear(),
      };

      const localIndex = new LocalDocumentIndex();
      const crawlClient = new FanoutClient({
        transport,
        dom: sharedTestDom,
        cache: slowReadCache,
        localIndex,
      });

      const t0 = Date.now();
      const res = await crawlClient.webCrawl(pageUrl, {
        maxDepth: 0,
        maxPages: 1,
        maxDurationMs: 40,
        respectRobotsTxt: false,
        autoIndex: true,
      });
      expect(Date.now() - t0).toBeLessThan(130);
      expect(res.stopReason).toBe("timeout");
      expect(res.pagesCrawled).toBe(0);
      expect(res.pagesIndexed).toBe(0);
      readGate.release();
      await new Promise((r) => setTimeout(r, 15));
      expect(localIndex.size).toBe(0);
    }

    // 2. Gated ticket allocation exceeds maxDurationMs (40ms) -> settles promptly with `timeout`
    {
      const allocGate = createGate();
      const base = new MemoryCacheStore();
      const slowAllocCache = Object.assign(
        {
          get: <T>(k: string) => base.get<T>(k),
          set: <T>(e: CacheEntry<T>) => base.set(e),
          delete: (k: string) => base.delete(k),
          listKeys: (p?: string) => base.listKeys(p),
          clear: () => base.clear(),
        },
        {
          [Symbol.for("argon.fanout.allocateCacheWriteSeq")]: async () => {
            allocGate.markEntered();
            await allocGate.wait;
            return 1;
          },
        }
      );

      const localIndex = new LocalDocumentIndex();
      const crawlClient = new FanoutClient({
        transport,
        dom: sharedTestDom,
        cache: slowAllocCache,
        localIndex,
      });

      const t0 = Date.now();
      const res = await crawlClient.webCrawl(pageUrl, {
        maxDepth: 0,
        maxPages: 1,
        forceFresh: true,
        maxDurationMs: 40,
        respectRobotsTxt: false,
        autoIndex: true,
      });
      expect(Date.now() - t0).toBeLessThan(130);
      expect(res.stopReason).toBe("timeout");
      expect(res.pagesCrawled).toBe(0);
      allocGate.release();
      await new Promise((r) => setTimeout(r, 15));
      expect(localIndex.size).toBe(0);
    }

    // 3. Gated `cache.set` write: (a) late write alone is conditionally undone, (b) concurrent newer result survives untouched!
    for (const hasConcurrentNewerWrite of [false, true]) {
      const base = new MemoryCacheStore();
      const setGate = createGate();
      let gateFirstWrite = true;

      const slowWriteCache: CacheStore = Object.assign(
        {
          get: <T>(k: string) => base.get<T>(k),
          async set<T>(entry: CacheEntry<T>) {
            if (gateFirstWrite) {
              gateFirstWrite = false;
              setGate.markEntered();
              await setGate.wait;
            }
            return base.set(entry);
          },
          delete: (k: string) => base.delete(k),
          listKeys: (p?: string) => base.listKeys(p),
          clear: () => base.clear(),
        },
        {
          [Symbol.for("argon.fanout.allocateCacheWriteSeq")]: () =>
            (base as unknown as Record<symbol, () => number>)[
              Symbol.for("argon.fanout.allocateCacheWriteSeq")
            ](),
          [Symbol.for("argon.fanout.conditionalDeleteAtMostSeq")]: (
            k: string,
            maxSeq: number
          ) =>
            (
              base as unknown as Record<
                symbol,
                (key: string, maxWriteSeq: number) => Promise<boolean>
              >
            )[Symbol.for("argon.fanout.conditionalDeleteAtMostSeq")](k, maxSeq),
        }
      );

      let currentDocTitle = "Late Timed-Out Crawl";
      const dynamicFixture = createFixtureTransport(() => ({
        contentType: "text/html; charset=utf-8",
        text: makeHtmlArticle(currentDocTitle, [`Body for ${currentDocTitle}`]),
      }));

      const crawlIndex = new LocalDocumentIndex();
      const crawlClient = new FanoutClient({
        transport: dynamicFixture.transport,
        dom: sharedTestDom,
        cache: slowWriteCache,
        localIndex: crawlIndex,
      });

      const t0 = Date.now();
      const crawlRes = await crawlClient.webCrawl(pageUrl, {
        maxDepth: 0,
        maxPages: 1,
        forceFresh: true,
        maxDurationMs: 45,
        respectRobotsTxt: false,
        autoIndex: true,
      });
      expect(Date.now() - t0).toBeLessThan(140);
      expect(crawlRes.stopReason).toBe("timeout");
      expect(crawlRes.pagesCrawled).toBe(0);
      expect(crawlRes.pagesIndexed).toBe(0);

      if (hasConcurrentNewerWrite) {
        currentDocTitle = "Concurrent Newer Direct Fetch";
        const directClient = new FanoutClient({
          transport: dynamicFixture.transport,
          dom: sharedTestDom,
          cache: slowWriteCache,
        });
        const newer = await directClient.webFetch(pageUrl, { forceFresh: true });
        expect(newer.title).toBe("Concurrent Newer Direct Fetch");
      }

      // Now release the late timed-out crawl's pending cache.set
      setGate.release();
      await new Promise((r) => setTimeout(r, 20));

      // Crawl must NEVER publish late into crawlIndex
      expect(crawlIndex.size).toBe(0);

      const remainingKeys = await base.listKeys("page:");
      if (hasConcurrentNewerWrite) {
        expect(remainingKeys).toHaveLength(1);
        const kept = await base.get<FetchedDocument>(remainingKeys[0]);
        expect(kept?.value.title).toBe("Concurrent Newer Direct Fetch");
      } else {
        expect(remainingKeys).toEqual([]);
      }
    }
  });

  it("F10 (P2): rejects cancelled page and search (exact and semantic) cache hits with zero fallback requests and zero index updates", async () => {
    const pageUrl = "https://docs.example.org/f10-cached";
    const backing = new MemoryCacheStore();
    let abortOnGet: AbortController | null = null;

    const abortingCache: CacheStore = {
      async get<T>(key: string) {
        const hit = await backing.get<T>(key);
        if (hit && abortOnGet) {
          const ac = abortOnGet;
          abortOnGet = null;
          ac.abort(new DOMException("Cancelled mid-cache-hit", "AbortError"));
        }
        return hit;
      },
      set: (e) => backing.set(e),
      delete: (k) => backing.delete(k),
      listKeys: (p) => backing.listKeys(p),
      clear: () => backing.clear(),
    };

    const { transport, calls } = createFixtureTransport((req) => {
      if (req.url.includes("wikipedia.org")) {
        return {
          contentType: "application/json",
          text: JSON.stringify({
            query: {
              search: [
                {
                  pageid: 10,
                  title: "Distributed Systems Guide",
                  snippet: "Consensus protocols overview",
                },
              ],
            },
          }),
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: makeHtmlArticle("Cached F10 Article", [
          "Seeded article content for cancelled cache hit testing.",
        ]),
      };
    });

    // Seed page and search in backing cache without indexing
    const seeder = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: abortingCache,
      autoIndexFetchedPages: false,
    });
    await seeder.webFetch(pageUrl);
    await seeder.webSearch("how to build distributed systems", {
      allowParaphraseCache: true, engines: "wikipedia",
      deepReadTopN: 0,
    });
    const callsAfterSeed = calls.length;

    const localIndex = new LocalDocumentIndex();
    const readerClient = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: abortingCache,
      localIndex,
      autoIndexFetchedPages: true,
    });

    // 1. Cancelled cached page hit (robots disabled, autoIndex enabled)
    const pageAc = new AbortController();
    abortOnGet = pageAc;
    await expect(
      readerClient.webFetch(pageUrl, {
        respectRobotsTxt: false,
        signal: pageAc.signal,
      })
    ).rejects.toThrow(/Cancelled mid-cache-hit/);
    expect(calls).toHaveLength(callsAfterSeed);
    expect(localIndex.size).toBe(0);

    // 2. Cancelled exact search cache hit
    const exactAc = new AbortController();
    abortOnGet = exactAc;
    await expect(
      readerClient.webSearch("how to build distributed systems", {
        allowParaphraseCache: true, engines: "wikipedia",
        deepReadTopN: 0,
        signal: exactAc.signal,
      })
    ).rejects.toThrow(/Cancelled mid-cache-hit/);
    expect(calls).toHaveLength(callsAfterSeed);

    // 3. Cancelled semantic/paraphrase search cache hit ("build distributed systems" matches "how to build distributed systems")
    const semanticAc = new AbortController();
    let abortOnListKeyRead = true;
    const semanticAbortCache: CacheStore = {
      async get<T>(key: string) {
        const hit = await backing.get<T>(key);
        if (hit && abortOnListKeyRead) {
          abortOnListKeyRead = false;
          semanticAc.abort(new DOMException("Cancelled semantic cache hit", "AbortError"));
        }
        return hit;
      },
      set: (e) => backing.set(e),
      delete: (k) => backing.delete(k),
      listKeys: (p) => backing.listKeys(p),
      clear: () => backing.clear(),
    };
    const semanticClient = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: semanticAbortCache,
    });
    await expect(
      semanticClient.webSearch("build distributed systems", {
        allowParaphraseCache: true, engines: "wikipedia",
        deepReadTopN: 0,
        signal: semanticAc.signal,
      })
    ).rejects.toThrow(/Cancelled semantic cache hit/);
    expect(calls).toHaveLength(callsAfterSeed);
  });

  it("F11 (P2): enforces bounded MCP output backpressure across pings, normal calls, malformed frames, and -32000 overload replies while still processing cancellations", async () => {
    const { transport } = createFixtureTransport(() => ({
      contentType: "text/html",
      text: makeHtmlArticle("MCP Doc", ["Content"]),
    }));
    const client = new FanoutClient({ transport, dom: sharedTestDom });

    // 1. 50 pings in a single chunk with withheld first callback -> buffers strictly 1 reply frame (< 160 bytes vs 1,890)
    {
      const input = new PassThrough();
      const chunks: Buffer[] = [];
      let releaseFirst!: () => void;
      let markFirst!: () => void;
      const firstEntered = new Promise<void>((r) => {
        markFirst = r;
      });
      let holdFirst = true;

      const slowOut = new Writable({
        highWaterMark: 1,
        write(chunk, _enc, cb) {
          chunks.push(Buffer.from(chunk));
          if (holdFirst) {
            holdFirst = false;
            releaseFirst = cb;
            markFirst();
            return;
          }
          cb();
        },
      });

      const srv = attachMcpStreamServer(client, input, slowOut, {
        maxConcurrentRequests: 1,
        maxPendingRequests: 2,
      });

      const fiftyPings = Array.from({ length: 50 }, (_, i) =>
        JSON.stringify({ jsonrpc: "2.0", id: i + 1, method: "ping" })
      );
      input.write(fiftyPings.join("\n") + "\n");

      await firstEntered;
      await new Promise((r) => setTimeout(r, 15));

      const bufferedWhileBlocked = chunks.reduce((sum, b) => sum + b.length, 0);
      expect(chunks).toHaveLength(1);
      expect(bufferedWhileBlocked).toBeLessThan(160);

      releaseFirst();
      input.end();
      await srv.closed;

      const replies = Buffer.concat(chunks)
        .toString("utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as { id: number });
      expect(replies).toHaveLength(50);
      expect(new Set(replies.map((r) => r.id)).size).toBe(50);
    }

    // 2. Mixed chunk of normal calls, pings, malformed frames, and -32000 overload replies + mid-backpressure cancellation
    {
      const input = new PassThrough();
      const chunks: Buffer[] = [];
      let releaseFirst!: () => void;
      let markFirst!: () => void;
      const firstEntered = new Promise<void>((r) => {
        markFirst = r;
      });
      let holdFirst = true;

      const slowOut = new Writable({
        highWaterMark: 1,
        write(chunk, _enc, cb) {
          chunks.push(Buffer.from(chunk));
          if (holdFirst) {
            holdFirst = false;
            releaseFirst = cb;
            markFirst();
            return;
          }
          cb();
        },
      });

      const srv = attachMcpStreamServer(client, input, slowOut, {
        maxConcurrentRequests: 1,
        maxPendingRequests: 2,
      });

      const mixedLines: string[] = [];
      for (let i = 1; i <= 20; i++) {
        mixedLines.push(JSON.stringify({ jsonrpc: "2.0", id: i, method: "tools/list" }));
      }
      mixedLines.push("{malformed-json-1");
      mixedLines.push("{malformed-json-2");
      for (let i = 101; i <= 115; i++) {
        mixedLines.push(JSON.stringify({ jsonrpc: "2.0", id: i, method: "ping" }));
      }
      input.write(mixedLines.join("\n") + "\n");

      await firstEntered;
      await new Promise((r) => setTimeout(r, 15));

      const bytesWhileHeld = chunks.reduce((sum, b) => sum + b.length, 0);
      expect(chunks).toHaveLength(1);
      expect(bytesWhileHeld).toBeLessThan(400);

      // Cancel request ID 10 while stream is still blocked -> ID 10 must be cancelled cleanly and produce zero output
      input.write(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 10 },
        }) + "\n"
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(chunks).toHaveLength(1);

      releaseFirst();
      input.end();
      await srv.closed;

      const parsedFrames = Buffer.concat(chunks)
        .toString("utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { id: number | null; result?: unknown; error?: { code: number } });

      // Two malformed frames produce `id: null, error.code: -32700`
      const parseErrors = parsedFrames.filter((f) => f.id === null);
      expect(parseErrors).toHaveLength(2);
      expect(parseErrors.every((e) => e.error?.code === -32700)).toBe(true);

      // Cancelled ID 10 produced 0 replies; every other ID (1..9, 11..20, 101..115 = 34 IDs) produced EXACTLY 1 reply
      const byId = parsedFrames.filter((f) => f.id !== null);
      const ids = byId.map((f) => f.id as number);
      expect(ids).not.toContain(10);
      expect(ids).toHaveLength(34);
      expect(new Set(ids).size).toBe(34);
    }
  });

  it("F12 (P2): keeps durable snapshot save status aligned with what a fresh client loads across pre-write, verification, wrong-generation, pointer-commit, and cleanup failures", async () => {
    const rawBacking: Record<string, unknown> = {};
    let faultMode:
      | "none"
      | "before_write"
      | "during_verify"
      | "wrong_generation"
      | "before_pointer_ack"
      | "during_cleanup" = "none";

    const storage = {
      async get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
        const list = keys === null || keys === undefined ? Object.keys(rawBacking) : Array.isArray(keys) ? keys : [keys];
        if (
          faultMode === "during_verify" &&
          list.length === 1 &&
          list[0].includes("::slot:")
        ) {
          throw new Error("Verification read failed");
        }
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (k in rawBacking) {
            const cloned = structuredClone(rawBacking[k]) as Record<string, unknown>;
            if (
              faultMode === "wrong_generation" &&
              list.length === 1 &&
              k.includes("::slot:")
            ) {
              cloned.snapshotGen = "stale_wrong_generation";
            }
            out[k] = cloned;
          }
        }
        return out;
      },
      async set(items: Record<string, unknown>): Promise<void> {
        const keys = Object.keys(items);
        if (faultMode === "before_write" && keys.some((k) => k.startsWith("fanout_snap:"))) {
          throw new Error("Pre-write storage rejection");
        }
        if (faultMode === "before_pointer_ack" && keys.some((k) => k.endsWith("::ptr"))) {
          throw new Error("Pointer commit rejected before ack");
        }
        for (const [k, v] of Object.entries(items)) {
          rawBacking[k] = structuredClone(v);
        }
      },
      async remove(keys: string | string[]): Promise<void> {
        if (faultMode === "during_cleanup") {
          throw new Error("Post-commit cleanup remove failed");
        }
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          delete rawBacking[k];
        }
      },
    };

    const store = new ChromeStorageCacheStore({
      namespace: "fanout_cache:",
      storage,
    });

    const readFreshLoadedTitle = async (): Promise<string | undefined> => {
      const freshStore = new ChromeStorageCacheStore({
        namespace: "fanout_cache:",
        storage,
      });
      const idx = new LocalDocumentIndex();
      const loaded = await idx.loadFromCacheStore(freshStore);
      return loaded ? idx.listDocuments()[0]?.title : undefined;
    };

    const oldIdx = new LocalDocumentIndex();
    oldIdx.indexDocument({ title: "old", markdown: "Baseline generation old body." });
    await oldIdx.saveToCacheStore(store);
    expect(await readFreshLoadedTitle()).toBe("old");

    // Also seed a legacy duplicate to prove failed verifications never retire legacy duplicates prematurely
    const legacyKey = "fanout_ns:13:fanout_cache:local_index:v1";
    rawBacking[legacyKey] = {
      key: "local_index:v1",
      normalizedQuery: "local_index:v1",
      tokens: [],
      value: oldIdx.serialize(),
      createdAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
      hits: 0,
    };

    const newIdx = new LocalDocumentIndex();
    newIdx.indexDocument({ title: "new", markdown: "Replacement generation new body." });

    for (const rejectingFault of [
      "before_write",
      "during_verify",
      "wrong_generation",
      "before_pointer_ack",
    ] as const) {
      faultMode = rejectingFault;
      await expect(newIdx.saveToCacheStore(store)).rejects.toThrow();
      faultMode = "none";
      expect(await readFreshLoadedTitle()).toBe("old");
      expect(rawBacking[legacyKey]).toBeDefined();
    }

    // Post-commit cleanup failure: pointer commit was acknowledged, so save MUST resolve and fresh client MUST load "new"
    faultMode = "during_cleanup";
    await expect(newIdx.saveToCacheStore(store)).resolves.toBeUndefined();
    faultMode = "none";
    expect(await readFreshLoadedTitle()).toBe("new");
  });

  it("F13 (P2): preserves ordinary cache entries on timeout, permission, and verification errors while evicting disposable entries once on genuine quota errors", async () => {
    const rawBacking: Record<string, unknown> = {};
    let writeError: Error | null = null;
    let failVerifyRead = false;

    const storage = {
      async get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
        const list =
          keys === null || keys === undefined
            ? Object.keys(rawBacking)
            : Array.isArray(keys)
            ? keys
            : [keys];
        if (failVerifyRead && list.length === 1 && list[0].includes("::slot:")) {
          throw new Error("storage verification exceeded time limit");
        }
        const out: Record<string, unknown> = {};
        for (const k of list) {
          if (k in rawBacking) out[k] = structuredClone(rawBacking[k]);
        }
        return out;
      },
      async set(items: Record<string, unknown>): Promise<void> {
        if (writeError && Object.keys(items).some((k) => k.startsWith("fanout_snap:"))) {
          throw writeError;
        }
        for (const [k, v] of Object.entries(items)) {
          rawBacking[k] = structuredClone(v);
        }
      },
      async remove(keys: string | string[]): Promise<void> {
        for (const k of Array.isArray(keys) ? keys : [keys]) {
          delete rawBacking[k];
        }
      },
    };

    const store = new ChromeStorageCacheStore({
      namespace: "fanout_cache:",
      storage,
    });

    // Seed an ordinary entry + a durable snapshot + a legacy custom-key snapshot
    const now = Date.now();
    await store.set({
      key: "page:ordinary-1",
      normalizedQuery: "https://example.org/ordinary",
      tokens: [],
      value: { title: "Ordinary Cached Page" },
      createdAt: now,
      expiresAt: now + 86_400_000,
      hits: 0,
    });

    const baselineIdx = new LocalDocumentIndex();
    baselineIdx.indexDocument({ title: "Durable Baseline", markdown: "Baseline text" });
    await baselineIdx.saveToCacheStore(store, "notes:v1");

    const candidateIdx = new LocalDocumentIndex();
    candidateIdx.indexDocument({ title: "Candidate", markdown: "Candidate text" });

    // 1. Timeout containing the word "exceeded" MUST NOT delete the ordinary entry
    writeError = new Error("storage operation exceeded time limit");
    await expect(candidateIdx.saveToCacheStore(store)).rejects.toThrow(/exceeded time limit/);
    expect(await store.get("page:ordinary-1")).not.toBeNull();

    // 2. Permission error MUST NOT delete the ordinary entry
    writeError = new Error("EACCES: storage permission denied");
    await expect(candidateIdx.saveToCacheStore(store)).rejects.toThrow(/permission denied/);
    expect(await store.get("page:ordinary-1")).not.toBeNull();

    // 3. Verification error MUST NOT delete the ordinary entry
    writeError = null;
    failVerifyRead = true;
    await expect(candidateIdx.saveToCacheStore(store)).rejects.toThrow(/exceeded time limit/);
    failVerifyRead = false;
    expect(await store.get("page:ordinary-1")).not.toBeNull();

    // 4. Genuine quota error evicts disposable ordinary entry once and preserves `notes:v1` durable snapshot
    const quotaErr = new Error("QUOTA_BYTES quota exceeded");
    quotaErr.name = "QuotaExceededError";
    writeError = quotaErr;
    await expect(candidateIdx.saveToCacheStore(store)).rejects.toThrow(/QUOTA_BYTES/);
    expect(await store.get("page:ordinary-1")).toBeNull();

    writeError = null;
    const checkNotes = new LocalDocumentIndex();
    expect(await checkNotes.loadFromCacheStore(store, "notes:v1")).toBe(true);
    expect(checkNotes.listDocuments()[0].title).toBe("Durable Baseline");
  });

  it("F14 (P2): keeps direct local search, cached hybrid search, and fresh hybrid search rankings identical across timestamp-only no-ops and equal-time restores", async () => {
    const emptyWiki = createFixtureTransport(() => ({
      contentType: "application/json",
      text: JSON.stringify({ query: { search: [] } }),
    }));

    const idx = new LocalDocumentIndex();
    idx.indexDocument({
      id: "local://a0",
      title: "Orchard Guide",
      markdown: "Identical orchard pruning manual text.",
      indexedAt: 1,
    });
    idx.indexDocument({
      id: "local://a1",
      title: "Orchard Guide",
      markdown: "Identical orchard pruning manual text.",
      indexedAt: 2,
    });

    const client = new FanoutClient({
      transport: emptyWiki.transport,
      dom: sharedTestDom,
      localIndex: idx,
    });

    const beforeDirect = idx.search("orchard", { maxResults: 2 }).results.map((r) => r.id);
    expect(beforeDirect).toEqual(["local://a1", "local://a0"]);

    const cachedHybridBefore = await client.webSearch("orchard", {
      engines: "wikipedia",
      maxResults: 1,
      deepReadTopN: 0,
      includeLocalIndex: true,
    });
    expect(cachedHybridBefore.results[0].url).toBe("local://a1");

    // Reinsert unchanged `a0` at timestamp 3 -> true no-op preserves ranking timestamp
    idx.indexDocument({
      id: "local://a0",
      title: "Orchard Guide",
      markdown: "Identical orchard pruning manual text.",
      indexedAt: 3,
    });

    const afterDirect = idx.search("orchard", { maxResults: 2 }).results.map((r) => r.id);
    const afterCachedHybrid = await client.webSearch("orchard", {
      engines: "wikipedia",
      maxResults: 1,
      deepReadTopN: 0,
      includeLocalIndex: true,
    });
    const afterFreshHybrid = await client.webSearch("orchard", {
      engines: "wikipedia",
      maxResults: 1,
      deepReadTopN: 0,
      includeLocalIndex: true,
      forceFresh: true,
    });

    expect(afterDirect).toEqual(["local://a1", "local://a0"]);
    expect(afterCachedHybrid.fromCache).toBe(true);
    expect(afterCachedHybrid.results[0].url).toBe("local://a1");
    expect(afterFreshHybrid.fromCache).toBe(false);
    expect(afterFreshHybrid.results[0].url).toBe("local://a1");

    // Equal timestamps in forward, reversed, and deserialized order MUST produce identical deterministic ID tie-breaking
    const forwardIdx = new LocalDocumentIndex();
    forwardIdx.indexDocument({
      id: "local://a0",
      title: "Orchard Guide",
      markdown: "Identical orchard pruning manual text.",
      indexedAt: 10,
    });
    forwardIdx.indexDocument({
      id: "local://a1",
      title: "Orchard Guide",
      markdown: "Identical orchard pruning manual text.",
      indexedAt: 10,
    });

    const reverseIdx = new LocalDocumentIndex();
    reverseIdx.indexDocument({
      id: "local://a1",
      title: "Orchard Guide",
      markdown: "Identical orchard pruning manual text.",
      indexedAt: 10,
    });
    reverseIdx.indexDocument({
      id: "local://a0",
      title: "Orchard Guide",
      markdown: "Identical orchard pruning manual text.",
      indexedAt: 10,
    });

    const restoredReverse = LocalDocumentIndex.deserialize(reverseIdx.serialize());

    expect(forwardIdx.search("orchard").results.map((r) => r.id)).toEqual([
      "local://a0",
      "local://a1",
    ]);
    expect(reverseIdx.search("orchard").results.map((r) => r.id)).toEqual([
      "local://a0",
      "local://a1",
    ]);
    expect(restoredReverse.search("orchard").results.map((r) => r.id)).toEqual([
      "local://a0",
      "local://a1",
    ]);
  });

  it("F15 (P2): does not accumulate removed or failed URLs in LocalDocumentIndex while still blocking an open older writer from restoring removed data", async () => {
    const localIndex = new LocalDocumentIndex();
    const { transport } = createFixtureTransport(() => ({
      status: 410,
      statusText: "Gone",
      text: "Gone",
    }));

    const clientNoAuto = new FanoutClient({
      transport,
      dom: sharedTestDom,
      localIndex,
      autoIndexFetchedPages: false,
    });

    // 1. 100 sequential forced reads returning HTTP 410 with automatic indexing disabled -> 0 retained markers
    for (let i = 0; i < 100; i++) {
      await expect(
        clientNoAuto.webFetch(`https://gone.example.org/item-${i}`, { forceFresh: true })
      ).rejects.toThrow(/410/);
    }
    expect(localIndex.size).toBe(0);
    expect(localIndex.getCausalTrackingStats()).toEqual({
      activeTickets: 0,
      trackedDocSeqs: 0,
      trackedCanonicalSeqs: 0,
    });

    // 2. 100 unique document insertions + removals -> tracking returns to 0
    for (let i = 0; i < 100; i++) {
      const u = `https://docs.example.org/temp-${i}`;
      localIndex.indexDocument({ url: u, title: `Doc ${i}`, markdown: `Body ${i}` });
      expect(localIndex.removeDocument(u)).toBe(true);
    }
    expect(localIndex.size).toBe(0);
    expect(localIndex.getCausalTrackingStats().trackedCanonicalSeqs).toBe(0);
    expect(localIndex.getCausalTrackingStats().trackedDocSeqs).toBe(0);

    // 3. Hold one older writer open on `contestedUrl`, index & remove `contestedUrl`, release older writer -> cannot restore removed doc, then tracking returns to 0
    const contestedUrl = "https://docs.example.org/contested";
    const slowWriterGate = createGate();
    let callIdx = 0;
    const raceFixture = createFixtureTransport(async () => {
      const n = ++callIdx;
      if (n === 1) {
        slowWriterGate.markEntered();
        await slowWriterGate.wait;
        return {
          contentType: "text/html",
          text: makeHtmlArticle("Stale Older Writer", [
            "Stale body that must never restore a removed document.",
          ]),
        };
      }
      return {
        contentType: "text/html",
        text: makeHtmlArticle("Current Doc To Remove", ["Temporary indexed body."]),
      };
    });

    const clientAuto = new FanoutClient({
      transport: raceFixture.transport,
      dom: sharedTestDom,
      localIndex,
      autoIndexFetchedPages: true,
    });

    const olderWriter = clientAuto.webFetch(contestedUrl, { forceFresh: true });
    await slowWriterGate.entered;

    await clientAuto.webFetch(contestedUrl, { forceFresh: true });
    expect(localIndex.getDocument(contestedUrl)?.title).toBe("Current Doc To Remove");
    expect(localIndex.removeDocument(contestedUrl)).toBe(true);
    expect(localIndex.size).toBe(0);
    // Marker stays alive while the older writer is still in flight
    expect(localIndex.getCausalTrackingStats().trackedCanonicalSeqs).toBe(1);

    slowWriterGate.release();
    await olderWriter;

    // Older writer was blocked from restoring removed data AND marker retired upon settlement
    expect(localIndex.size).toBe(0);
    expect(localIndex.getDocument(contestedUrl)).toBeNull();
    expect(localIndex.getCausalTrackingStats()).toEqual({
      activeTickets: 0,
      trackedDocSeqs: 0,
      trackedCanonicalSeqs: 0,
    });
  });

  it("F16 (P3): preserves well-formed UTF-16 across non-BMP emoji cuts in RSS/Atom summaries, provider snippets, and HTML fallback excerpts", async () => {
    const emoji = "🧪"; // 2 UTF-16 code units (\uD83E\uDDEA)

    // 1. RSS & Atom summaries at 598, 599, and 600 ASCII prefix lengths (limit = 600)
    for (const prefixLen of [598, 599, 600]) {
      const summary = `${"a".repeat(prefixLen)}${emoji}trailing`;
      const rssXml = `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>Feed</title><item><title>Entry ${prefixLen}</title><link>https://example.org/e</link><description>${summary}</description></item></channel></rss>`;
      const { transport } = createFixtureTransport(() => ({
        contentType: "application/rss+xml; charset=utf-8",
        text: rssXml,
      }));
      const client = new FanoutClient({ transport, dom: sharedTestDom });
      const doc = await client.webFetch(`https://example.org/feed-${prefixLen}.xml`);
      expect(isWellFormedUnicode(doc.markdown)).toBe(true);
      expect(isWellFormedUnicode(doc.excerpt)).toBe(true);
      for (const fmt of ["markdown", "json", "html", "csv", "rss"] as const) {
        expect(isWellFormedUnicode(exportFetchedDocument(doc, fmt))).toBe(true);
      }
    }

    // 2. arXiv provider snippet at 398, 399, and 400 ASCII prefix lengths (limit = 400)
    for (const prefixLen of [398, 399, 400]) {
      const summary = `${"b".repeat(prefixLen)}${emoji}tail`;
      const atomXml = `<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><entry><id>https://arxiv.org/abs/2501.00${prefixLen}</id><title>Paper ${prefixLen}</title><summary>${summary}</summary></entry></feed>`;
      const { transport } = createFixtureTransport(() => ({
        contentType: "application/atom+xml",
        text: atomXml,
      }));
      const client = new FanoutClient({ transport, dom: sharedTestDom });
      const res = await client.webSearch("quantum", {
        engines: "arxiv",
        deepReadTopN: 0,
      });
      expect(res.results).toHaveLength(1);
      expect(isWellFormedUnicode(res.results[0].snippet)).toBe(true);
      expect(isWellFormedUnicode(res.synthesizedContextMarkdown)).toBe(true);
      expect(isWellFormedUnicode(res.formattedOutput)).toBe(true);
    }

    // 3. HTML Readability & semantic-fallback excerpts at 238, 239, and 240 ASCII prefix lengths (limit = 240)
    for (const prefixLen of [238, 239, 240]) {
      const bodyText = `${"c".repeat(prefixLen)}${emoji}end`;
      // Both Readability path and minimal-fragment semantic-fallback path (`extractReadableHtml` directly)
      const html = `<!doctype html><html><head><title>T</title></head><body><div><span>${bodyText}</span></div></body></html>`;
      const { transport } = createFixtureTransport(() => ({
        contentType: "text/html; charset=utf-8",
        text: html,
      }));
      const client = new FanoutClient({ transport, dom: sharedTestDom });
      const doc = await client.webFetch(`https://example.org/fallback-${prefixLen}`, {
        charThreshold: 50_000,
      });
      expect(isWellFormedUnicode(doc.excerpt)).toBe(true);
      expect(isWellFormedUnicode(doc.markdown)).toBe(true);
    }
  });

  it("F17 (P3): keeps WebSearchResponse JSON token accounting equal to estimateTokens(formattedOutput) across compact/full transition budgets and cache hits", async () => {
    const { transport } = createFixtureTransport(() => ({
      contentType: "application/json",
      text: JSON.stringify({
        total_count: 1,
        incomplete_results: false,
        items: [
          {
            html_url: "https://github.com/argon/fanout-js",
            full_name: "argon/fanout-js",
            description:
              "Zero-key TypeScript metasearch, Readability + Turndown Markdown reader, and BM25 ranker.",
            stargazers_count: 128,
            language: "TypeScript",
            updated_at: "2026-12-01T00:00:00Z",
          },
        ],
      }),
    }));

    const client = new FanoutClient({ transport, dom: sharedTestDom });

    // Discover the exact full-pretty JSON token size for this fixture and sweep +/- 15 tokens across the tier switch
    const unbudgeted = await client.webSearch("fanout typescript", {
      engines: "github",
      deepReadTopN: 0,
      format: "json",
      forceFresh: true,
    });
    const fullTokens = estimateTokens(unbudgeted.formattedOutput);
    expect(unbudgeted.estimatedCompressedTokens).toBe(fullTokens);
    expect(
      (JSON.parse(unbudgeted.formattedOutput) as { estimatedCompressedTokens: number })
        .estimatedCompressedTokens
    ).toBe(fullTokens);

    const sweepStart = Math.max(80, fullTokens - 12);
    const sweepEnd = fullTokens + 8;

    for (let budget = sweepStart; budget <= sweepEnd; budget++) {
      // Live response check
      const live = await client.webSearch("fanout typescript", {
        engines: "github",
        deepReadTopN: 0,
        format: "json",
        maxOutputTokens: budget,
      });
      const measuredLive = estimateTokens(live.formattedOutput);
      expect(measuredLive).toBeLessThanOrEqual(budget);
      expect(live.estimatedCompressedTokens).toBe(measuredLive);
      const parsedLive = JSON.parse(live.formattedOutput) as {
        estimatedCompressedTokens?: number;
        tokenSavingsPct?: number;
      };
      if (parsedLive.estimatedCompressedTokens !== undefined) {
        expect(parsedLive.estimatedCompressedTokens).toBe(measuredLive);
        expect(parsedLive.tokenSavingsPct).toBe(live.tokenSavingsPct);
      }

      // Cache-hit response check at the exact same budget
      const cached = await client.webSearch("fanout typescript", {
        engines: "github",
        deepReadTopN: 0,
        format: "json",
        maxOutputTokens: budget,
      });
      expect(cached.fromCache).toBe(true);
      const measuredCached = estimateTokens(cached.formattedOutput);
      expect(measuredCached).toBeLessThanOrEqual(budget);
      expect(cached.estimatedCompressedTokens).toBe(measuredCached);
      const parsedCached = JSON.parse(cached.formattedOutput) as {
        estimatedCompressedTokens?: number;
        tokenSavingsPct?: number;
      };
      if (parsedCached.estimatedCompressedTokens !== undefined) {
        expect(parsedCached.estimatedCompressedTokens).toBe(measuredCached);
        expect(parsedCached.tokenSavingsPct).toBe(cached.tokenSavingsPct);
      }
    }
  });

  it("F18 (P3): makes extension 'Read Full Markdown' clear focus, switch format to Markdown, and export the full uncompressed article across view, copy, and download", async () => {
    const appHtml = readFileSync(resolve(process.cwd(), "extension/app.html"), "utf8");
    const longArticleUrl = "https://docs.example.org/long-handbook";
    const paragraphs = Array.from(
      { length: 140 },
      (_, idx) =>
        `Section ${idx + 1}: Comprehensive distributed storage architecture reference paragraph covering replication, quorum leases, snapshot isolation, and deterministic recovery verification in production clusters.`
    );
    const longHtml = makeHtmlArticle("Complete Distributed Storage Handbook", paragraphs);

    for (const startingFormat of ["json", "markdown"] as const) {
      const uiDoc = sharedTestDom.parseHtml(appHtml);
      const { transport } = createFixtureTransport((req) => {
        if (req.url.includes("wikipedia.org")) {
          return {
            contentType: "application/json",
            text: JSON.stringify({
              query: {
                search: [
                  {
                    pageid: 1,
                    title: "Long Handbook Entry",
                    snippet: "Link to long handbook",
                  },
                ],
              },
            }),
          };
        }
        return {
          contentType: "text/html; charset=utf-8",
          finalUrl: longArticleUrl,
          text: longHtml,
        };
      });

      const customWikiRedirect: EngineDefinition = {
        id: "wikipedia",
        label: "Wikipedia Fixture",
        kind: "open_api",
        categories: ["general"],
        weight: 1.0,
        agentSafe: true,
        requiresKey: false,
        supportsSafeSearch: false,
        async search() {
          return [
            {
              engine: "wikipedia",
              rank: 1,
              url: longArticleUrl,
              title: "Complete Distributed Storage Handbook",
              snippet: "Full handbook reference",
              category: "general",
            },
          ];
        },
      };

      const client = new FanoutClient({
        transport,
        dom: sharedTestDom,
        extraEngines: [customWikiRedirect],
      });
      const expectedFullDoc = await client.webFetch(longArticleUrl);
      expect(expectedFullDoc.markdown.length).toBeGreaterThan(25_000);

      const controller = initExtensionApp(uiDoc, client);
      const fmtSelect = uiDoc.getElementById("export-format") as HTMLSelectElement;
      (
        fmtSelect.querySelector(`option[value="${startingFormat}"]`) as HTMLOptionElement
      ).selected = true;

      const searchQuery = uiDoc.getElementById("search-query") as HTMLInputElement;
      const searchEngines = uiDoc.getElementById("search-engines") as HTMLInputElement;
      const searchDeep = uiDoc.getElementById("search-deep") as HTMLInputElement;
      const searchForm = uiDoc.getElementById("search-form") as HTMLFormElement;
      const readerFocus = uiDoc.getElementById("reader-focus") as HTMLInputElement;
      const rawOutput = uiDoc.getElementById("raw-output") as HTMLPreElement;
      const copyBtn = uiDoc.getElementById("copy-export-btn") as HTMLButtonElement;
      const downloadBtn = uiDoc.getElementById("download-export-btn") as HTMLButtonElement;

      // Pre-populate readerFocus to verify "Read Full Markdown" explicitly clears it
      readerFocus.value = "stale focus query";

      searchQuery.value = "quorum leases";
      searchEngines.value = "wikipedia";
      searchDeep.checked = false;
      searchForm.dispatchEvent(new (uiDoc.defaultView?.Event ?? Event)("submit"));
      await new Promise((r) => setTimeout(r, 25));

      const readFullBtn = Array.from(uiDoc.querySelectorAll("button")).find((b) =>
        (b.textContent ?? "").includes("Read Full Markdown")
      ) as HTMLButtonElement;
      expect(readFullBtn).toBeDefined();

      // Intercept clipboard & Blob download to verify Copy and Download receive full uncompressed Markdown
      let copiedText = "";
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          clipboard: {
            async writeText(t: string) {
              copiedText = t;
            },
          },
        },
      });

      let downloadedBlob: Blob | null = null;
      const origCreateObjectUrl = URL.createObjectURL;
      const origRevokeObjectUrl = URL.revokeObjectURL;
      URL.createObjectURL = (obj: Blob | MediaSource) => {
        downloadedBlob = obj as Blob;
        return "blob:fanout-test-f18";
      };
      URL.revokeObjectURL = () => {};

      try {
        readFullBtn.click();
        await new Promise((r) => setTimeout(r, 30));

        expect(controller.getActiveMode()).toBe("reader");
        expect(readerFocus.value).toBe("");
        expect(fmtSelect.value).toBe("markdown");

        const currentExport = controller.getCurrentFormattedText();
        expect(currentExport.ext).toBe("md");
        expect(currentExport.mime).toBe("text/markdown");
        expect(currentExport.text.length).toBe(expectedFullDoc.markdown.length);
        expect(currentExport.text).toContain("Section 1:");
        expect(currentExport.text).toContain("Section 140:");
        expect(rawOutput.textContent).toBe(expectedFullDoc.markdown);

        copyBtn.click();
        await new Promise((r) => setTimeout(r, 10));
        expect(copiedText).toBe(expectedFullDoc.markdown);

        downloadBtn.click();
        expect(downloadedBlob).not.toBeNull();
        expect(downloadedBlob!.type).toContain("text/markdown");
        expect(await downloadedBlob!.text()).toBe(expectedFullDoc.markdown);
      } finally {
        URL.createObjectURL = origCreateObjectUrl;
        URL.revokeObjectURL = origRevokeObjectUrl;
        delete (globalThis as { navigator?: unknown }).navigator;
      }
    }
  });

  it("invalidates and rejects cached deep-read search results when an embedded page is refreshed successfully (200 OK) across exact, paraphrase, direct-store, crawl, and zero-page-TTL paths and all export formats", async () => {
    const targetUrl = "https://docs.example.org/deep-refresh-guide";
    const unrelatedUrl = "https://docs.example.org/deep-unrelated-guide";
    const allFormats: ExportFormat[] = ["markdown", "json", "html", "csv", "rss"];

    let currentEditionToken = "OLD-EDITION-ALPHA-101";
    const cache = new MemoryCacheStore();

    const { transport } = createFixtureTransport((req) => {
      if (req.url.includes("api.github.com")) {
        const isUnrelated = req.url.includes("unrelated");
        return {
          contentType: "application/json",
          text: JSON.stringify({
            total_count: 1,
            incomplete_results: false,
            items: [
              {
                html_url: isUnrelated ? unrelatedUrl : targetUrl,
                full_name: isUnrelated ? "argon/unrelated" : "argon/refresh-guide",
                description: isUnrelated
                  ? "Unrelated stable repository"
                  : "Repository pointing to deep-read refresh guide",
                stargazers_count: 77,
                language: "TypeScript",
              },
            ],
          }),
        };
      }
      if (req.url === unrelatedUrl) {
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle("Unrelated Guide", [
            "UNRELATED-STABLE-TOKEN-555 unchanged reference text.",
          ]),
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: makeHtmlArticle(`Guide ${currentEditionToken}`, [
          `Authoritative deployment guide body containing ${currentEditionToken} architecture details.`,
        ]),
      };
    });

    const client = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache,
      autoIndexFetchedPages: false,
    });

    // 1. Seed deep-read search with OLD-EDITION-ALPHA-101 + an unrelated search, and confirm warm cache hit before refresh
    const seeded = await client.webSearch("how to deploy refresh guide", {
      engines: "github",
      deepReadTopN: 1,
    });
    expect(seeded.fromCache).toBe(false);
    expect(seeded.results[0].fetchedMarkdown).toContain("OLD-EDITION-ALPHA-101");

    await client.webSearch("unrelated repository", {
      engines: "github",
      deepReadTopN: 1,
    });

    const warmBeforeRefresh = await client.webSearch("how to deploy refresh guide", {
      engines: "github",
      deepReadTopN: 1,
    });
    expect(warmBeforeRefresh.fromCache).toBe(true);
    expect(warmBeforeRefresh.results[0].fetchedMarkdown).toContain("OLD-EDITION-ALPHA-101");

    // 2. Refresh target page successfully (200 OK) with REFRESHED-EDITION-OMEGA-909
    currentEditionToken = "REFRESHED-EDITION-OMEGA-909";
    const refreshedPage = await client.webFetch(targetUrl, { forceFresh: true });
    expect(refreshedPage.markdown).toContain("REFRESHED-EDITION-OMEGA-909");

    // Unrelated cached search MUST remain warm in cache
    const unrelatedCheck = await client.webSearch("unrelated repository", {
      engines: "github",
      deepReadTopN: 1,
    });
    expect(unrelatedCheck.fromCache).toBe(true);

    // Paraphrase query ("deploy refresh guide") AND exact query MUST miss old cached search and return new content across all exports
    const paraphraseAfter = await client.webSearch("deploy refresh guide", {
      engines: "github",
      deepReadTopN: 1,
    });
    expect(paraphraseAfter.fromCache).toBe(false);
    expect(paraphraseAfter.results[0].fetchedMarkdown).toContain("REFRESHED-EDITION-OMEGA-909");
    expect(paraphraseAfter.results[0].fetchedMarkdown).not.toContain("OLD-EDITION-ALPHA-101");
    expect(paraphraseAfter.results[0].compressedExcerpt).toContain("REFRESHED-EDITION-OMEGA-909");
    expect(paraphraseAfter.results[0].compressedExcerpt).not.toContain("OLD-EDITION-ALPHA-101");
    expect(paraphraseAfter.synthesizedContextMarkdown).toContain("REFRESHED-EDITION-OMEGA-909");
    expect(paraphraseAfter.synthesizedContextMarkdown).not.toContain("OLD-EDITION-ALPHA-101");

    for (const fmt of allFormats) {
      const exportedFromObj = exportSearchResponse(paraphraseAfter, fmt);
      expect(exportedFromObj).toContain("REFRESHED-EDITION-OMEGA-909");
      expect(exportedFromObj).not.toContain("OLD-EDITION-ALPHA-101");

      const directFormatCall = await client.webSearch("how to deploy refresh guide", {
        engines: "github",
        deepReadTopN: 1,
        format: fmt,
      });
      expect(directFormatCall.formattedOutput).toContain("REFRESHED-EDITION-OMEGA-909");
      expect(directFormatCall.formattedOutput).not.toContain("OLD-EDITION-ALPHA-101");
    }

    // 3. Direct CacheStore page replacement (isolating `areSearchDeepReadDepsValid` read-time version comparison without proactive search deletion)
    currentEditionToken = "OUT-OF-BAND-EDITION-SIGMA-303";
    const pageKeys = await cache.listKeys("page:");
    const targetPageKey = pageKeys.find((k) => k.endsWith(`:${targetUrl}`))!;
    expect(targetPageKey).toBeDefined();
    const existingPageEntry = (await cache.get<FetchedDocument>(targetPageKey))!;

    // Mutate ONLY the stored `page:` entry directly in `cache` (leaving `search:` entries physically present in `cache`!)
    await cache.set<FetchedDocument>({
      ...existingPageEntry,
      writeSeq: (existingPageEntry.writeSeq ?? 0) + 1,
      createdAt: existingPageEntry.createdAt + 5,
      value: {
        ...existingPageEntry.value,
        title: "Guide OUT-OF-BAND-EDITION-SIGMA-303",
        markdown:
          "# Guide OUT-OF-BAND-EDITION-SIGMA-303\n\nAuthoritative deployment guide body containing OUT-OF-BAND-EDITION-SIGMA-303 architecture details.",
        textContent:
          "Authoritative deployment guide body containing OUT-OF-BAND-EDITION-SIGMA-303 architecture details.",
        fetchedAt: existingPageEntry.value.fetchedAt + 5,
      },
    });
    // Confirm the cached `search:` entry is still physically in `cache` before `webSearch` runs
    expect((await cache.listKeys("search:")).length).toBeGreaterThan(0);

    const afterDirectStoreUpdate = await client.webSearch("how to deploy refresh guide", {
      engines: "github",
      deepReadTopN: 1,
      format: "json",
    });
    expect(afterDirectStoreUpdate.fromCache).toBe(false);
    expect(afterDirectStoreUpdate.results[0].fetchedMarkdown).toContain(
      "OUT-OF-BAND-EDITION-SIGMA-303"
    );
    expect(afterDirectStoreUpdate.results[0].fetchedMarkdown).not.toContain(
      "REFRESHED-EDITION-OMEGA-909"
    );
    expect(afterDirectStoreUpdate.formattedOutput).toContain("OUT-OF-BAND-EDITION-SIGMA-303");
    expect(afterDirectStoreUpdate.formattedOutput).not.toContain(
      "REFRESHED-EDITION-OMEGA-909"
    );

    // 4. `webCrawl` page refresh AND `ttlCurrentSeconds: 0` (page cache disabled while search cache is enabled)
    currentEditionToken = "CRAWL-REFRESH-EDITION-DELTA-404";
    await client.webCrawl(targetUrl, {
      maxDepth: 0,
      maxPages: 1,
      forceFresh: true,
      respectRobotsTxt: false,
      autoIndex: false,
    });
    const afterCrawlRefresh = await client.webSearch("how to deploy refresh guide", {
      engines: "github",
      deepReadTopN: 1,
    });
    expect(afterCrawlRefresh.fromCache).toBe(false);
    expect(afterCrawlRefresh.results[0].fetchedMarkdown).toContain(
      "CRAWL-REFRESH-EDITION-DELTA-404"
    );

    const zeroPageTtlClient = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: new MemoryCacheStore(),
      settings: {
        cache: {
          ...DEFAULT_SETTINGS.cache,
          enabled: true,
          ttlCurrentSeconds: 0,
          ttlEvergreenSeconds: 3600,
        },
      },
    });
    const seededZeroTtl = await zeroPageTtlClient.webSearch("how to deploy refresh guide", {
      engines: "github",
      deepReadTopN: 1,
    });
    expect(seededZeroTtl.results[0].fetchedMarkdown).toContain(
      "CRAWL-REFRESH-EDITION-DELTA-404"
    );

    currentEditionToken = "ZERO-PAGE-TTL-EDITION-ZETA-606";
    await zeroPageTtlClient.webFetch(targetUrl, { forceFresh: true });
    const afterZeroTtlRefresh = await zeroPageTtlClient.webSearch(
      "how to deploy refresh guide",
      {
        engines: "github",
        deepReadTopN: 1,
      }
    );
    expect(afterZeroTtlRefresh.fromCache).toBe(false);
    expect(afterZeroTtlRefresh.results[0].fetchedMarkdown).toContain(
      "ZERO-PAGE-TTL-EDITION-ZETA-606"
    );
    expect(afterZeroTtlRefresh.formattedOutput).not.toContain(
      "CRAWL-REFRESH-EDITION-DELTA-404"
    );
  });

  it("prevents an older slow deep-read search from caching obsolete or withdrawn page content after a concurrent newer 200 refresh or 410 removal across all five export formats", async () => {
    const allFormats: ExportFormat[] = ["markdown", "json", "html", "csv", "rss"];

    // 1. Concurrent Scenario A (live deep read superseded by newer 200 OK page refresh)
    {
      const pageUrl = "https://docs.example.org/concurrent-deep-200";
      const slowDeepReadGate = createGate();
      let pageFetchCount = 0;
      const cache = new MemoryCacheStore();

      const { transport } = createFixtureTransport(async (req) => {
        if (req.url.includes("api.github.com")) {
          return {
            contentType: "application/json",
            text: JSON.stringify({
              total_count: 1,
              incomplete_results: false,
              items: [
                {
                  html_url: pageUrl,
                  full_name: "argon/concurrent-200",
                  description: "Concurrent 200 refresh fixture",
                  stargazers_count: 33,
                  language: "TypeScript",
                },
              ],
            }),
          };
        }

        const myCall = ++pageFetchCount;
        if (myCall === 1) {
          slowDeepReadGate.markEntered();
          await slowDeepReadGate.wait;
          return {
            contentType: "text/html; charset=utf-8",
            text: makeHtmlArticle("Obsolete Search Copy", [
              "OBSOLETE-SLOWER-SEARCH-100 stale paragraph from delayed deep read.",
            ]),
          };
        }
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle("Newer Refreshed Copy", [
            "NEWER-LIVE-REFRESH-200 authoritative paragraph from concurrent refresh.",
          ]),
        };
      });

      const client = new FanoutClient({
        transport,
        dom: sharedTestDom,
        cache,
        autoIndexFetchedPages: false,
      });

      const olderSearchPromise = client.webSearch("concurrent refresh architecture", {
        engines: "github",
        deepReadTopN: 1,
      });
      await slowDeepReadGate.entered;

      // Newer direct page refresh completes BEFORE the older search's deep read finishes
      const freshDoc = await client.webFetch(pageUrl, { forceFresh: true });
      expect(freshDoc.markdown).toContain("NEWER-LIVE-REFRESH-200");

      // Release older search -> completes for its own caller, MUST NOT cache superseded result
      slowDeepReadGate.release();
      const olderRes = await olderSearchPromise;
      expect(olderRes.results[0].fetchedMarkdown).toContain("OBSOLETE-SLOWER-SEARCH-100");

      // Physical search cache MUST be empty immediately after the superseded search finishes
      expect(await cache.listKeys("search:")).toEqual([]);

      // Subsequent reads across ALL 5 export formats (and paraphrase query) MUST serve NEWER-LIVE-REFRESH-200
      for (const fmt of allFormats) {
        const nextRes = await client.webSearch("concurrent refresh architecture", {
          engines: "github",
          deepReadTopN: 1,
          format: fmt,
        });
        expect(nextRes.results[0].fetchedMarkdown).toContain("NEWER-LIVE-REFRESH-200");
        expect(nextRes.results[0].fetchedMarkdown).not.toContain(
          "OBSOLETE-SLOWER-SEARCH-100"
        );
        expect(nextRes.synthesizedContextMarkdown).toContain("NEWER-LIVE-REFRESH-200");
        expect(nextRes.synthesizedContextMarkdown).not.toContain(
          "OBSOLETE-SLOWER-SEARCH-100"
        );
        expect(nextRes.formattedOutput).toContain("NEWER-LIVE-REFRESH-200");
        expect(nextRes.formattedOutput).not.toContain("OBSOLETE-SLOWER-SEARCH-100");
      }
    }

    // 2. Concurrent Scenario B (live deep read superseded by newer HTTP 410 Gone removal)
    {
      const pageUrl = "https://docs.example.org/concurrent-deep-410";
      const slowDeepReadGate = createGate();
      let pageFetchCount = 0;
      const cache = new MemoryCacheStore();

      const { transport } = createFixtureTransport(async (req) => {
        if (req.url.includes("api.github.com")) {
          return {
            contentType: "application/json",
            text: JSON.stringify({
              total_count: 1,
              incomplete_results: false,
              items: [
                {
                  html_url: pageUrl,
                  full_name: "argon/concurrent-410",
                  description: "Concurrent 410 removal fixture",
                  stargazers_count: 19,
                  language: "TypeScript",
                },
              ],
            }),
          };
        }

        const myCall = ++pageFetchCount;
        if (myCall === 1) {
          slowDeepReadGate.markEntered();
          await slowDeepReadGate.wait;
          return {
            contentType: "text/html; charset=utf-8",
            text: makeHtmlArticle("Withdrawn Search Copy", [
              "WITHDRAWN-SLOWER-SEARCH-410 paragraph that was removed concurrently.",
            ]),
          };
        }
        return {
          status: 410,
          statusText: "Gone",
          text: "Gone",
        };
      });

      const client = new FanoutClient({
        transport,
        dom: sharedTestDom,
        cache,
        autoIndexFetchedPages: false,
      });

      const olderSearchPromise = client.webSearch("concurrent withdrawn architecture", {
        engines: "github",
        deepReadTopN: 1,
      });
      await slowDeepReadGate.entered;

      // Newer forced fetch observes HTTP 410 Gone BEFORE the older search's deep read finishes
      await expect(client.webFetch(pageUrl, { forceFresh: true })).rejects.toThrow(/410/);

      // Release older search -> MUST NOT cache the withdrawn deep-read response
      slowDeepReadGate.release();
      await olderSearchPromise;

      expect(await cache.listKeys("page:")).toEqual([]);
      expect(await cache.listKeys("search:")).toEqual([]);

      // Subsequent reads across ALL 5 export formats MUST NOT replay WITHDRAWN-SLOWER-SEARCH-410
      for (const fmt of allFormats) {
        const nextRes = await client.webSearch("concurrent withdrawn architecture", {
          engines: "github",
          deepReadTopN: 1,
          format: fmt,
        });
        expect(nextRes.fromCache).toBe(false);
        expect(nextRes.results[0].fetchedMarkdown).toBeUndefined();
        expect(nextRes.results[0].compressedExcerpt ?? "").not.toContain(
          "WITHDRAWN-SLOWER-SEARCH-410"
        );
        expect(nextRes.synthesizedContextMarkdown).not.toContain(
          "WITHDRAWN-SLOWER-SEARCH-410"
        );
        expect(nextRes.formattedOutput).not.toContain("WITHDRAWN-SLOWER-SEARCH-410");
        expect(exportSearchResponse(nextRes, fmt)).not.toContain(
          "WITHDRAWN-SLOWER-SEARCH-410"
        );
      }
    }

    // 3. Concurrent Scenario C (cached-hit deep read paused in DNS while newer 200 or 410 completes)
    for (const newerOutcome of ["200", "410"] as const) {
      const pageUrl = `https://docs.example.org/concurrent-cached-hit-${newerOutcome}`;
      let phase: "seed" | "newer" = "seed";
      let pauseNextDns = false;
      const dnsGate = createGate();
      const cache = new MemoryCacheStore();

      const { transport } = createFixtureTransport((req) => {
        if (req.url.includes("api.github.com")) {
          return {
            contentType: "application/json",
            text: JSON.stringify({
              total_count: 1,
              incomplete_results: false,
              items: [
                {
                  html_url: pageUrl,
                  full_name: "argon/dns-race",
                  description: "DNS-paused cached deep read fixture",
                  stargazers_count: 12,
                  language: "TypeScript",
                },
              ],
            }),
          };
        }
        if (phase === "newer" && newerOutcome === "410") {
          return { status: 410, statusText: "Gone", text: "Gone" };
        }
        const token =
          phase === "seed" ? "CACHED-SEED-BEFORE-DNS" : "FRESH-AFTER-DNS-RACE-200";
        return {
          contentType: "text/html; charset=utf-8",
          text: makeHtmlArticle(token, [`Body containing ${token} details.`]),
        };
      });

      const client = new FanoutClient({
        transport,
        dom: sharedTestDom,
        cache,
        autoIndexFetchedPages: false,
        dnsLookup: async () => {
          if (pauseNextDns) {
            pauseNextDns = false;
            dnsGate.markEntered();
            await dnsGate.wait;
          }
          return ["93.184.216.34"];
        },
      });

      // Seed initial page in cache
      await client.webFetch(pageUrl);

      // Start search whose deep read hits the cached page and pauses inside DNS validation
      pauseNextDns = true;
      const olderSearch = client.webSearch("dns paused deep read", {
        engines: "github",
        deepReadTopN: 1,
      });
      await dnsGate.entered;

      phase = "newer";
      if (newerOutcome === "200") {
        await client.webFetch(pageUrl, { forceFresh: true });
      } else {
        await expect(client.webFetch(pageUrl, { forceFresh: true })).rejects.toThrow(/410/);
      }

      dnsGate.release();
      await olderSearch;

      // Stale cached-hit search MUST NOT have been written to search cache
      expect(await cache.listKeys("search:")).toEqual([]);
    }
  });
});
