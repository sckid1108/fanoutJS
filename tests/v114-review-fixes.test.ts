import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { initExtensionApp } from "../extension/app.js";
import { CACHE_ALLOCATE_WRITE_SEQ_SYMBOL } from "../src/cache/order-tracker.js";
import { attachMcpStreamServer, runCliCommand } from "../src/cli/fanout-mcp.js";
import {
  ChromeStorageCacheStore,
  DEFAULT_SETTINGS,
  dispatchFanoutToolCall,
  estimateTokens,
  exportSearchResponse,
  FANOUT_VERSION,
  FanoutClient,
  getActiveOrderTrackingStats,
  LocalDocumentIndex,
  MAX_TIMEOUT_MS,
  MemoryCacheStore,
  type CacheEntry,
  type CacheStore,
  type ChromeStorageAreaLike,
  type EngineDefinition,
  type ExportFormat,
  type FetchTransport,
} from "../src/index.js";
import {
  createFixtureTransport,
  makeHtmlArticle,
  sharedTestDom,
} from "./helpers/test-fixtures.js";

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

function createInMemoryChromeArea(backing = new Map<string, unknown>()): ChromeStorageAreaLike {
  return {
    async get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
      if (keys === null || keys === undefined) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of backing.entries()) {
          out[k] = structuredClone(v);
        }
        return out;
      }
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) {
        if (backing.has(k)) {
          out[k] = structuredClone(backing.get(k));
        }
      }
      return out;
    },
    async set(items: Record<string, unknown>): Promise<void> {
      for (const [k, v] of Object.entries(items)) {
        backing.set(k, structuredClone(v));
      }
    },
    async remove(keys: string | string[]): Promise<void> {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        backing.delete(k);
      }
    },
  };
}

function runNodeModuleScript(scriptSource: string): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  return new Promise((resolvePromise, rejectPromise) => {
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
    child.on("error", rejectPromise);
    child.on("close", (code, signal) => {
      resolvePromise({ code, signal, stdout, stderr });
    });
    child.stdin.end(scriptSource);
  });
}

describe("v1.1.4 Review & Repair Plan Regressions (G01–G18)", () => {
  it("G01 (P1): preserves newer successful index writes when an older HTTP 404/410/451 settles before or after in empty and seeded indexes while keeping newer-removal-wins", async () => {
    expect(FANOUT_VERSION).toBe("2.0.0");

    for (const removalStatus of [404, 410, 451] as const) {
      for (const seeded of [false, true] as const) {
        for (const order of ["older_fails_first", "newer_succeeds_first"] as const) {
          const targetUrl = `https://docs.example.org/g01-${removalStatus}-${
            seeded ? "seeded" : "empty"
          }-${order}`;
          const gateA = createGate();
          const gateB = createGate();
          let callNum = 0;

          const transport: FetchTransport = {
            name: "g01-transport",
            async request(req) {
              callNum += 1;
              const myCall = callNum;
              if (myCall === 1 && seeded) {
                return {
                  ok: true,
                  status: 200,
                  statusText: "OK",
                  finalUrl: req.url,
                  contentType: "text/html; charset=utf-8",
                  headers: {},
                  text: makeHtmlArticle("older record", [
                    "Prepopulated baseline indexed text before overlapping requests.",
                  ]),
                  truncated: false,
                  byteLength: 220,
                  elapsedMs: 1,
                };
              }
              const isOlderReqA = seeded ? myCall === 2 : myCall === 1;
              if (isOlderReqA) {
                gateA.markEntered();
                await gateA.wait;
                return {
                  ok: false,
                  status: removalStatus,
                  statusText: "Removed",
                  finalUrl: req.url,
                  contentType: "text/plain; charset=utf-8",
                  headers: {},
                  text: "Removed",
                  truncated: false,
                  byteLength: 7,
                  elapsedMs: 2,
                };
              }
              if ((seeded && myCall === 3) || (!seeded && myCall === 2)) {
                gateB.markEntered();
                await gateB.wait;
                return {
                  ok: true,
                  status: 200,
                  statusText: "OK",
                  finalUrl: req.url,
                  contentType: "text/html; charset=utf-8",
                  headers: {},
                  text: makeHtmlArticle("newer success", [
                    "Republished authoritative article body token-newer-g01.",
                  ]),
                  truncated: false,
                  byteLength: 230,
                  elapsedMs: 2,
                };
              }
              throw new Error(`Unexpected extra network request #${myCall}`);
            },
          };

          const cache = new MemoryCacheStore();
          const localIndex = new LocalDocumentIndex();
          const client = new FanoutClient({
            transport,
            dom: sharedTestDom,
            cache,
            localIndex,
            autoIndexFetchedPages: true,
          });

          if (seeded) {
            const initDoc = await client.webFetch(targetUrl, { forceFresh: true });
            expect(initDoc.title).toBe("older record");
            expect(localIndex.getDocument(targetUrl)?.title).toBe("older record");
          }

          // Start older request A (will return 404/410/451), then newer request B (will return 200 "newer success")
          const reqA = client.webFetch(targetUrl, { forceFresh: true });
          await gateA.entered;
          const reqB = client.webFetch(targetUrl, { forceFresh: true });
          await gateB.entered;

          if (order === "older_fails_first") {
            gateA.release();
            await expect(reqA).rejects.toThrow(new RegExp(`HTTP ${removalStatus}`));
            gateB.release();
            const docB = await reqB;
            expect(docB.title).toBe("newer success");
          } else {
            gateB.release();
            const docB = await reqB;
            expect(docB.title).toBe("newer success");
            gateA.release();
            await expect(reqA).rejects.toThrow(new RegExp(`HTTP ${removalStatus}`));
          }

          // Inspect BOTH localIndex and page cache BEFORE any subsequent read could repair them
          expect(localIndex.getDocument(targetUrl)?.title).toBe("newer success");
          expect(localIndex.search("token-newer-g01").results).toHaveLength(1);
          const cachedKeys = await cache.listKeys("page:");
          expect(cachedKeys).toHaveLength(1);
          const storedEntry = await cache.get<{ title: string }>(cachedKeys[0]);
          expect(storedEntry?.value.title).toBe("newer success");
        }
      }
    }

    // Control: Newer removal (request B = 410) MUST still block older in-flight 200 (request A = 200) from entering empty index
    const controlUrl = "https://docs.example.org/g01-newer-removal-wins";
    const older200Gate = createGate();
    const newer410Gate = createGate();
    let ctrlCall = 0;
    const ctrlIndex = new LocalDocumentIndex();
    const ctrlClient = new FanoutClient({
      dom: sharedTestDom,
      localIndex: ctrlIndex,
      autoIndexFetchedPages: true,
      transport: {
        name: "g01-control",
        async request(req) {
          ctrlCall += 1;
          if (ctrlCall === 1) {
            older200Gate.markEntered();
            await older200Gate.wait;
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              finalUrl: req.url,
              contentType: "text/html; charset=utf-8",
              headers: {},
              text: makeHtmlArticle("stale older 200", [
                "Obsolete body that started before newer 410 removal.",
              ]),
              truncated: false,
              byteLength: 210,
              elapsedMs: 2,
            };
          }
          newer410Gate.markEntered();
          await newer410Gate.wait;
          return {
            ok: false,
            status: 410,
            statusText: "Gone",
            finalUrl: req.url,
            contentType: "text/plain",
            headers: {},
            text: "Gone",
            truncated: false,
            byteLength: 4,
            elapsedMs: 1,
          };
        },
      },
    });

    const pOlder200 = ctrlClient.webFetch(controlUrl, { forceFresh: true });
    await older200Gate.entered;
    const pNewer410 = ctrlClient.webFetch(controlUrl, { forceFresh: true });
    await newer410Gate.entered;

    newer410Gate.release();
    await expect(pNewer410).rejects.toThrow(/HTTP 410/);
    older200Gate.release();
    const olderDoc = await pOlder200;
    expect(olderDoc.title).toBe("stale older 200");
    expect(ctrlIndex.getDocument(controlUrl)).toBeNull();
  });

  it("G02 (P1): treats clear() and validated loadSerialized() as causal boundaries retiring earlier direct reads, cached hits, deep reads, and crawls while preserving active work on failed restores", async () => {
    const restoredIdxSource = new LocalDocumentIndex();
    for (const mode of ["direct", "cached_hit", "deep_read", "crawl"] as const) {
      restoredIdxSource.indexDocument({
        url: `https://docs.example.org/g02-${mode}`,
        title: `restored-${mode}`,
        markdown: `Restored authoritative library record for ${mode}.`,
      });
    }
    const validSnapshot = restoredIdxSource.serialize();

    for (const boundaryOp of ["clear", "restore"] as const) {
      for (const mode of ["direct", "cached_hit", "deep_read", "crawl"] as const) {
        const pageUrl = `https://docs.example.org/g02-${mode}`;
        const holdGate = createGate();
        let pauseDns = false;
        let phase: "seed_cache" | "in_flight" | "post_boundary" =
          mode === "cached_hit" ? "seed_cache" : "in_flight";

        const dnsLookup = async () => {
          if (pauseDns) {
            pauseDns = false;
            holdGate.markEntered();
            await holdGate.wait;
          }
          return ["93.184.216.34"];
        };

        const cache = new MemoryCacheStore();
        const localIndex = new LocalDocumentIndex();
        const customSearchEngine: EngineDefinition = {
          id: "github",
          label: "G02 GitHub Fixture",
          kind: "open_api",
          categories: ["it"],
          weight: 1.1,
          agentSafe: true,
          requiresKey: false,
          supportsSafeSearch: false,
          async search() {
            return [
              {
                engine: "github",
                rank: 1,
                url: pageUrl,
                title: "Hit",
                snippet: "Snippet",
                category: "it",
              },
            ];
          },
        };

        const { transport } = createFixtureTransport(async (req) => {
          if (req.url.endsWith("/robots.txt")) {
            return { status: 404, statusText: "Not Found", text: "" };
          }
          if (phase === "seed_cache") {
            return {
              contentType: "text/html; charset=utf-8",
              finalUrl: pageUrl,
              text: makeHtmlArticle("pre-seeded-cache", [
                "Pre-seeded cached body before boundary reset.",
              ]),
            };
          }
          if (phase === "in_flight") {
            holdGate.markEntered();
            await holdGate.wait;
            return {
              contentType: "text/html; charset=utf-8",
              finalUrl: pageUrl,
              text: makeHtmlArticle("in-flight-older", [
                "In-flight response admitted before clear or restore.",
              ]),
            };
          }
          return {
            contentType: "text/html; charset=utf-8",
            finalUrl: pageUrl,
            text: makeHtmlArticle("admitted-after-boundary", [
              "Freshly admitted fetch started after replacement.",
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
          extraEngines: [customSearchEngine],
        });

        if (mode === "cached_hit") {
          await client.webFetch(pageUrl, { forceFresh: true });
          localIndex.removeDocument(pageUrl);
          phase = "in_flight";
          pauseDns = true;
        }

        const pendingOp =
          mode === "direct"
            ? client.webFetch(pageUrl, { forceFresh: true })
            : mode === "cached_hit"
            ? client.webFetch(pageUrl, { forceFresh: false })
            : mode === "deep_read"
            ? client.webSearch("g02 query", {
                engines: "github",
                deepReadTopN: 1,
                forceFresh: true,
              })
            : client.webCrawl(pageUrl, {
                maxPages: 1,
                maxDepth: 0,
                autoIndex: true,
                forceFresh: true,
              });

        await holdGate.entered;

        // 1. A rejected restore MUST leave active work and existing data intact
        localIndex.indexDocument({
          url: "https://docs.example.org/surviving-seed",
          title: "surviving-seed",
          markdown: "Must survive rejected loadSerialized.",
        });
        expect(() =>
          localIndex.loadSerialized({
            version: 1,
            savedAt: Date.now(),
            documents: [{ title: 123 as unknown as string, markdown: "bad" } as never],
          })
        ).toThrow();
        expect(localIndex.getDocument("https://docs.example.org/surviving-seed")?.title).toBe(
          "surviving-seed"
        );

        // 2. Apply actual clear() or validated loadSerialized() boundary while pendingOp is still paused
        if (boundaryOp === "clear") {
          localIndex.clear();
        } else {
          localIndex.loadSerialized(validSnapshot);
        }

        // Release older operation: caller still receives its result cleanly without mutating replacement index
        holdGate.release();
        await pendingOp;

        if (boundaryOp === "clear") {
          expect(localIndex.size).toBe(0);
          expect(localIndex.getDocument(pageUrl)).toBeNull();
        } else {
          expect(localIndex.getDocument(pageUrl)?.title).toBe(`restored-${mode}`);
        }

        // 3. A new fetch admitted AFTER the boundary updates the replacement index normally
        phase = "post_boundary";
        const afterDoc = await client.webFetch(pageUrl, { forceFresh: true });
        expect(afterDoc.title).toBe("admitted-after-boundary");
        expect(localIndex.getDocument(pageUrl)?.title).toBe("admitted-after-boundary");
      }
    }
  });

  it("G03 (P1): resumes MCP draining after fast-lane cancellation so a ping or request in the same open-input chunk responds without stalling", async () => {
    const slowToolGate = createGate();
    const { transport } = createFixtureTransport(async (req) => {
      if (req.url.includes("hold-tool")) {
        slowToolGate.markEntered();
        await slowToolGate.wait;
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: makeHtmlArticle("MCP Page", ["Readable MCP test body content."]),
      };
    });
    const client = new FanoutClient({
      transport,
      dom: sharedTestDom,
    });

    // 1. Exact G03 two-line write with input kept open (no EOF, no extra ping 57)
    {
      const input = new PassThrough();
      const output = new PassThrough();
      const srv = attachMcpStreamServer(client, input, output);
      let rawOut = "";
      let notifyLine!: () => void;
      const gotReply56 = new Promise<void>((r) => {
        notifyLine = r;
      });
      output.on("data", (chunk: Buffer) => {
        rawOut += chunk.toString("utf8");
        if (rawOut.includes('"id":56')) {
          notifyLine();
        }
      });

      input.write(
        '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":55}}\n' +
          '{"jsonrpc":"2.0","id":56,"method":"ping"}\n'
      );

      await Promise.race([
        gotReply56,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("Timed out waiting for ping 56 on open stream")), 1000)
        ),
      ]);
      const parsed56 = JSON.parse(rawOut.trim());
      expect(parsed56).toEqual({ jsonrpc: "2.0", id: 56, result: {} });
      expect(srv.getStats().queuedRequests).toBe(0);

      // Follow up with cancellation + tools/list in one chunk on the same still-open stream
      rawOut = "";
      let notifyToolsList!: () => void;
      const gotReply58 = new Promise<void>((r) => {
        notifyToolsList = r;
      });
      output.on("data", () => {
        if (rawOut.includes('"id":58')) {
          notifyToolsList();
        }
      });
      input.write(
        '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":57}}\n' +
          '{"jsonrpc":"2.0","id":58,"method":"tools/list"}\n'
      );
      await Promise.race([
        gotReply58,
        new Promise<never>((_, rej) =>
          setTimeout(() => rej(new Error("Timed out waiting for tools/list 58")), 1000)
        ),
      ]);
      expect(JSON.parse(rawOut.trim()).id).toBe(58);

      input.end();
      await srv.closed;
    }

    // 2. Live cancellation of active tool (id 1) + queued tool (id 2) in one write with slow output consumer
    {
      const input = new PassThrough();
      let holdWriteCb: (() => void) | null = null;
      const writtenFrames: string[] = [];
      const output = new Writable({
        highWaterMark: 1,
        write(chunk, _enc, cb) {
          writtenFrames.push(chunk.toString("utf8"));
          if (holdWriteCb === null) {
            holdWriteCb = () => cb();
          } else {
            cb();
          }
        },
      });
      const srv = attachMcpStreamServer(client, input, output, {
        maxConcurrentRequests: 1,
        maxPendingRequests: 4,
      });

      input.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "web_fetch", arguments: { url: "https://docs.example.org/hold-tool" } },
        }) + "\n"
      );
      await slowToolGate.entered;

      // Cancel live request 1 and immediately request fanout_status (id 2) in one write while input stays open
      input.write(
        '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}\n' +
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "fanout_status", arguments: {} },
          }) +
          "\n"
      );
      slowToolGate.release();

      await vi.waitFor(() => {
        expect(writtenFrames.some((f) => f.includes('"id":2'))).toBe(true);
      });
      expect(writtenFrames.some((f) => f.includes('"id":1'))).toBe(false);
      (holdWriteCb as (() => void) | null)?.();
      input.end();
      await srv.closed;
    }
  });

  it("G04 (P1): shuts down cleanly on MCP input stream errors when idle, active, queued, and paired with output failure in an isolated child process without global exception handlers", async () => {
    // Deliberately attach ZERO process.on('uncaughtException') handlers so any unhandled 'error' crashes the child with non-zero exit code!
    const childScript = `
      import { DOMParser } from "linkedom";
      import { PassThrough, Writable } from "node:stream";
      import { attachMcpStreamServer } from "./dist/cli/fanout-mcp.js";
      import { FanoutClient, IsomorphicDomParser } from "./dist/index.js";

      let releaseSlow;
      let markSlowStarted;
      const resetSlow = () => {
        const started = new Promise((r) => { markSlowStarted = r; });
        const gate = new Promise((r) => { releaseSlow = r; });
        return { started, gate };
      };
      let currentGate = resetSlow();

      const client = new FanoutClient({
        dom: new IsomorphicDomParser(DOMParser),
        transport: {
          name: "g04-transport",
          async request(req, _ctx) {
            markSlowStarted();
            if (req.signal) {
              await new Promise((res, rej) => {
                if (req.signal.aborted) return rej(req.signal.reason || new Error("aborted"));
                req.signal.addEventListener("abort", () => rej(req.signal.reason || new Error("aborted")), { once: true });
                currentGate.gate.then(res);
              });
            } else {
              await currentGate.gate;
            }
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
      });

      const slowCall = (id) => JSON.stringify({
        jsonrpc: "2.0",
        id,
        method: "tools/call",
        params: { name: "web_fetch", arguments: { url: "https://docs.example.org/g04-" + id } },
      }) + "\\n";

      // 1. Idle input failure
      {
        const input = new PassThrough();
        const output = new PassThrough();
        let closedNotifications = 0;
        const srv = attachMcpStreamServer(client, input, output);
        srv.closed.then(() => { closedNotifications += 1; });
        input.destroy(new Error("injected idle input failure"));
        await srv.closed;
        await new Promise((r) => setImmediate(r));
        if (closedNotifications !== 1 || srv.getStats().activeRequests !== 0 || srv.getStats().queuedRequests !== 0) {
          throw new Error("Idle input failure invariant violated");
        }
      }

      // 2. Active tool + queued work input failure
      {
        currentGate = resetSlow();
        const input = new PassThrough();
        const output = new PassThrough();
        let closedNotifications = 0;
        const srv = attachMcpStreamServer(client, input, output, { maxConcurrentRequests: 1, maxPendingRequests: 4 });
        srv.closed.then(() => { closedNotifications += 1; });
        input.write(slowCall(1) + slowCall(2));
        await currentGate.started;
        if (srv.getStats().activeRequests !== 1 || srv.getStats().queuedRequests !== 1) {
          throw new Error("Expected 1 active and 1 queued before input failure");
        }
        input.destroy(new Error("injected active+queued input failure"));
        await srv.closed;
        await new Promise((r) => setImmediate(r));
        if (closedNotifications !== 1 || srv.getStats().activeRequests !== 0 || srv.getStats().queuedRequests !== 0) {
          throw new Error("Active+queued input failure left live requests");
        }
      }

      // 3. Simultaneous input failure during an output failure
      {
        const input = new PassThrough();
        const output = new Writable({
          write(_c, _e, cb) {
            setImmediate(() => cb(new Error("injected output failure")));
          },
        });
        let closedNotifications = 0;
        const srv = attachMcpStreamServer(client, input, output);
        srv.closed.then(() => { closedNotifications += 1; });
        input.write(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" }) + "\\n");
        input.destroy(new Error("injected concurrent input failure"));
        await srv.closed;
        await new Promise((r) => setImmediate(r));
        if (closedNotifications !== 1 || srv.getStats().activeRequests !== 0 || srv.getStats().queuedRequests !== 0) {
          throw new Error("Concurrent input+output failure invariant violated");
        }
      }

      // 4. Ordinary EOF draining still completes normally
      {
        const input = new PassThrough();
        const output = new PassThrough();
        let outText = "";
        output.on("data", (c) => { outText += c.toString("utf8"); });
        const srv = attachMcpStreamServer(client, input, output);
        input.end(JSON.stringify({ jsonrpc: "2.0", id: 77, method: "ping" }) + "\\n");
        await srv.closed;
        if (!outText.includes('"id":77')) {
          throw new Error("Ordinary EOF failed to drain ping 77");
        }
      }

      process.stdout.write("G04_CHILD_OK\\n");
    `;

    const res = await runNodeModuleScript(childScript);
    expect(res.stderr).toBe("");
    expect(res.signal).toBeNull();
    expect(res.code).toBe(0);
    expect(res.stdout.trim()).toBe("G04_CHILD_OK");
  });

  it("G05 (P2): isolates durable snapshot names containing ::ptr, ::slot:, and length prefixes in both save orders and upgrades legacy snapshot formats without deleting sibling pointers", async () => {
    const trickyKeys = [
      "book",
      "book::ptr",
      "book::slot:gen1",
      "4:book",
      "#v2:4%book::ptr",
      "custom:index:alpha",
    ];

    for (const orderedKeys of [trickyKeys, [...trickyKeys].reverse()]) {
      const store = new ChromeStorageCacheStore({
        namespace: "fanout_cache:",
        storage: createInMemoryChromeArea(),
      });

      for (const k of orderedKeys) {
        const idx = new LocalDocumentIndex();
        idx.indexDocument({
          title: `Title for ${k}`,
          markdown: `Body stored under logical snapshot key ${k}.`,
        });
        await idx.saveToCacheStore(store, k);
      }

      // Every single logical key MUST load back its own exact document
      for (const k of orderedKeys) {
        const reader = new LocalDocumentIndex();
        const loaded = await reader.loadFromCacheStore(store, k);
        expect(loaded).toBe(true);
        expect(reader.listDocuments()[0]?.title).toBe(`Title for ${k}`);
      }
    }

    // Legacy upgrade isolation: seed a legacy v1.1.3 "book" (`::ptr` + `::slot:`), a legacy v1.1.1 "v111", and a pre-v1.1.1 "pre111",
    // then save "book::ptr" in v1.1.4 and confirm "book", "v111", and "pre111" ALL load intact!
    const backing = new Map<string, unknown>();
    const area = createInMemoryChromeArea(backing);
    const store = new ChromeStorageCacheStore({
      namespace: "fanout_cache:",
      storage: area,
    });
    const mkPayload = (title: string) => {
      const i = new LocalDocumentIndex();
      i.indexDocument({ title, markdown: `${title} body` });
      return i.serialize();
    };
    const now = Date.now();
    const exp = now + 86_400_000;

    // Seed v1.1.3 "book" pointer + slot
    const snapPrefix = "fanout_snap:13:fanout_cache:";
    backing.set(`${snapPrefix}book::slot:legacy_g1`, {
      key: "book",
      normalizedQuery: "book",
      tokens: [],
      value: mkPayload("Legacy v1.1.3 Book"),
      createdAt: now,
      expiresAt: exp,
      hits: 0,
      snapshotGen: "legacy_g1",
    });
    backing.set(`${snapPrefix}book::ptr`, {
      activeSlotFk: `${snapPrefix}book::slot:legacy_g1`,
      gen: "legacy_g1",
      key: "book",
      createdAt: now,
    });

    // Seed v1.1.1 direct snapshot "v111"
    backing.set(`${snapPrefix}v111`, {
      key: "v111",
      normalizedQuery: "v111",
      tokens: [],
      value: mkPayload("Legacy v1.1.1 Direct"),
      createdAt: now,
      expiresAt: exp,
      hits: 0,
    });

    // Seed pre-v1.1.1 ordinary cache entry "pre111"
    backing.set("fanout_ns:13:fanout_cache:pre111", {
      key: "pre111",
      normalizedQuery: "pre111",
      tokens: [],
      value: mkPayload("Legacy Pre-v1.1.1 Ordinary"),
      createdAt: now,
      expiresAt: exp,
      hits: 0,
    });

    // Saving "book::ptr" MUST NOT delete "book"'s legacy v1.1.3 pointer (`${snapPrefix}book::ptr`)!
    const bookPtrIdx = new LocalDocumentIndex();
    bookPtrIdx.indexDocument({ title: "New Book Ptr", markdown: "Distinct book::ptr snapshot" });
    await bookPtrIdx.saveToCacheStore(store, "book::ptr");

    for (const [k, expectedTitle] of [
      ["book::ptr", "New Book Ptr"],
      ["book", "Legacy v1.1.3 Book"],
      ["v111", "Legacy v1.1.1 Direct"],
      ["pre111", "Legacy Pre-v1.1.1 Ordinary"],
    ] as const) {
      const checkIdx = new LocalDocumentIndex();
      expect(await checkIdx.loadFromCacheStore(store, k)).toBe(true);
      expect(checkIdx.listDocuments()[0]?.title).toBe(expectedTitle);
    }
  });

  it("G06 (P2): never returns false during a concurrent durable snapshot replacement and reports a storage error if an unchanged pointer references a missing slot", async () => {
    const backing = new Map<string, unknown>();
    const baseArea = createInMemoryChromeArea(backing);
    let pauseNextSlotRead = false;
    let failNextPointerCommit = false;
    let slotReadGate = createGate();

    const gatedArea: ChromeStorageAreaLike = {
      async get(keys) {
        const single = typeof keys === "string" ? keys : Array.isArray(keys) && keys.length === 1 ? keys[0] : null;
        if (pauseNextSlotRead && single && single.includes("::slot:")) {
          pauseNextSlotRead = false;
          slotReadGate.markEntered();
          await slotReadGate.wait;
        }
        return baseArea.get(keys);
      },
      async set(items) {
        if (failNextPointerCommit && Object.keys(items).some((k) => k.endsWith("::ptr"))) {
          failNextPointerCommit = false;
          throw new Error("Injected pointer commit failure");
        }
        return baseArea.set(items);
      },
      async remove(keys) {
        return baseArea.remove(keys);
      },
    };

    const writerStore = new ChromeStorageCacheStore({ namespace: "g06:", storage: gatedArea });
    const readerStore = new ChromeStorageCacheStore({ namespace: "g06:", storage: gatedArea });

    const firstIdx = new LocalDocumentIndex();
    firstIdx.indexDocument({ title: "first", markdown: "First committed generation." });
    await firstIdx.saveToCacheStore(writerStore, "lib");

    // 1. Overlapping successful replacement ("first" -> "second") while load is paused right before reading old slot
    slotReadGate = createGate();
    pauseNextSlotRead = true;
    const overlappingReader = new LocalDocumentIndex();
    const loadPromise = overlappingReader.loadFromCacheStore(readerStore, "lib");
    await slotReadGate.entered;

    const secondIdx = new LocalDocumentIndex();
    secondIdx.indexDocument({ title: "second", markdown: "Second committed generation." });
    await secondIdx.saveToCacheStore(writerStore, "lib");

    slotReadGate.release();
    const loadedDuringSuccess = await loadPromise;
    expect(loadedDuringSuccess).toBe(true);
    expect(overlappingReader.listDocuments()[0]?.title).toBe("second");

    // 2. Overlapping failed replacement ("second" -> rejected "third") while load is paused before reading slot
    slotReadGate = createGate();
    pauseNextSlotRead = true;
    const failedReplReader = new LocalDocumentIndex();
    const loadDuringFailPromise = failedReplReader.loadFromCacheStore(readerStore, "lib");
    await slotReadGate.entered;

    const thirdIdx = new LocalDocumentIndex();
    thirdIdx.indexDocument({ title: "third", markdown: "Uncommitted third generation." });
    failNextPointerCommit = true;
    await expect(thirdIdx.saveToCacheStore(writerStore, "lib")).rejects.toThrow(
      /Injected pointer commit failure/
    );

    slotReadGate.release();
    expect(await loadDuringFailPromise).toBe(true);
    expect(failedReplReader.listDocuments()[0]?.title).toBe("second");

    // 3. Broken storage where the active slot disappears while the pointer remains unchanged MUST throw an Error (not return false)
    for (const k of Array.from(backing.keys())) {
      if (k.includes("::slot:")) {
        backing.delete(k);
      }
    }
    const brokenReader = new LocalDocumentIndex();
    await expect(brokenReader.loadFromCacheStore(readerStore, "lib")).rejects.toThrow(
      /active slot .* is missing/
    );
  });

  it("G07 (P2): verifies durable snapshot key, generation, and payload fingerprint on load, preserves existing loaded docs on corruption, and verifies custom 5-method CacheStore commits", async () => {
    const backing = new Map<string, unknown>();
    const area = createInMemoryChromeArea(backing);
    const store = new ChromeStorageCacheStore({ namespace: "g07:", storage: area });

    const baseline = new LocalDocumentIndex();
    baseline.indexDocument({
      url: "https://docs.example.org/g07",
      title: "old",
      markdown: "Trusted saved markdown body.",
    });
    await baseline.saveToCacheStore(store, "checked");

    const slotEntryKey = Array.from(backing.keys()).find((k) => k.includes("::slot:"))!;
    expect(slotEntryKey).toBeDefined();
    const cleanSlotSnapshot = structuredClone(backing.get(slotEntryKey)) as Record<string, unknown>;

    for (const tamperKind of ["title", "body", "key", "generation"] as const) {
      const tampered = structuredClone(cleanSlotSnapshot) as {
        key: string;
        snapshotGen: string;
        value: { documents: Array<{ title: string; markdown: string }> };
      };
      if (tamperKind === "title") {
        tampered.value.documents[0].title = "modified";
      } else if (tamperKind === "body") {
        tampered.value.documents[0].markdown = "Silently altered stored body.";
      } else if (tamperKind === "key") {
        tampered.key = "different_logical_key";
      } else {
        tampered.snapshotGen = "forged_generation";
      }
      backing.set(slotEntryKey, tampered);

      const targetIdx = new LocalDocumentIndex();
      targetIdx.indexDocument({
        title: "already-loaded",
        markdown: "Existing in-memory library must survive rejected corrupt load.",
      });
      await expect(targetIdx.loadFromCacheStore(store, "checked")).rejects.toThrow(
        /integrity check failed/
      );
      expect(targetIdx.size).toBe(1);
      expect(targetIdx.listDocuments()[0]?.title).toBe("already-loaded");
    }

    // Restore untampered slot -> loads cleanly
    backing.set(slotEntryKey, structuredClone(cleanSlotSnapshot));
    const okReader = new LocalDocumentIndex();
    expect(await okReader.loadFromCacheStore(store, "checked")).toBe(true);
    expect(okReader.listDocuments()[0]?.title).toBe("old");

    // Custom 5-method CacheStore read-back verification: a lossy adapter that accepts staging but ignores live key replacement MUST reject
    const fiveMethodMap = new Map<string, CacheEntry<unknown>>();
    let ignoreLiveReplacement = false;
    const lossyFiveMethodStore: CacheStore = {
      async get<T>(k: string) {
        return (fiveMethodMap.get(k) as CacheEntry<T> | undefined) ?? null;
      },
      async set<T>(entry: CacheEntry<T>) {
        if (ignoreLiveReplacement && !entry.key.includes("::stage:")) {
          return; // Silently drop final live key commit!
        }
        fiveMethodMap.set(entry.key, structuredClone(entry as CacheEntry<unknown>));
      },
      async listKeys(prefix?: string) {
        return Array.from(fiveMethodMap.keys()).filter((k) => !prefix || k.startsWith(prefix));
      },
      async delete(k: string) {
        fiveMethodMap.delete(k);
      },
      async clear() {
        fiveMethodMap.clear();
      },
    };

    await baseline.saveToCacheStore(lossyFiveMethodStore, "custom_five");
    const updated = new LocalDocumentIndex();
    updated.indexDocument({ title: "new", markdown: "Replacement for 5-method store." });
    ignoreLiveReplacement = true;
    await expect(updated.saveToCacheStore(lossyFiveMethodStore, "custom_five")).rejects.toThrow(
      /failed to verify committed LocalDocumentIndex snapshot/
    );
  });

  it("G08 (P2): isolates cache namespaces containing colons, pipes, percent signs, Unicode, and unscoped keys during page replacement and HTTP 410 removal", async () => {
    const sharedStore = new MemoryCacheStore(500);
    const sharedUrl = "https://docs.example.org/g08-shared-doc";
    const namespaces: Array<string | undefined> = [
      undefined,
      "team",
      "team:beta",
      "team|beta",
      "team%beta",
      "team%25beta",
      "équipe:α|β%1",
    ];

    let activeVersion = "v1-initial";
    let return410 = false;
    let transportPageFetches = 0;

    const customEngine: EngineDefinition = {
      id: "github",
      label: "G08 GitHub",
      kind: "open_api",
      categories: ["it"],
      weight: 1.1,
      agentSafe: true,
      requiresKey: false,
      supportsSafeSearch: false,
      cacheKey: "g08-shared-engine",
      async search() {
        return [
          {
            engine: "github",
            rank: 1,
            url: sharedUrl,
            title: `Search ${activeVersion}`,
            snippet: `Snippet ${activeVersion}`,
            category: "it",
          },
        ];
      },
    };

    const { transport } = createFixtureTransport((req) => {
      transportPageFetches += 1;
      if (return410) {
        return { status: 410, statusText: "Gone", finalUrl: sharedUrl, text: "Gone" };
      }
      return {
        contentType: "text/html; charset=utf-8",
        finalUrl: sharedUrl,
        text: makeHtmlArticle(`Doc ${activeVersion}`, [
          `Body content for ${activeVersion} across shared store namespaces.`,
        ]),
      };
    });

    const clients = new Map<string, FanoutClient>();
    for (const ns of namespaces) {
      const label = ns ?? "<unscoped>";
      const c = new FanoutClient({
        transport,
        dom: sharedTestDom,
        cache: sharedStore,
        cacheNamespace: ns,
        extraEngines: [customEngine],
      });
      clients.set(label, c);
      const s = await c.webSearch("g08 isolation query", {
        engines: "github",
        deepReadTopN: 1,
      });
      expect(s.fromCache).toBe(false);
      expect(s.results[0].compressedExcerpt).toContain("v1-initial");
    }

    // Force a replacement under `"team"` (`200 v2-team-refresh`)
    activeVersion = "v2-team-refresh";
    const teamClient = clients.get("team")!;
    const refreshedTeamPage = await teamClient.webFetch(sharedUrl, { forceFresh: true });
    expect(refreshedTeamPage.title).toBe("Doc v2-team-refresh");

    // Force an authoritative 410 removal under `"team"` as well
    return410 = true;
    await expect(teamClient.webFetch(sharedUrl, { forceFresh: true })).rejects.toThrow(/410/);
    return410 = false;

    // Every OTHER namespace (`<unscoped>`, `team:beta`, `team|beta`, `team%beta`, `team%25beta`, `équipe:α|β%1`)
    // MUST still hit both its cached page AND its cached deep-read search with zero new network fetches!
    const fetchesBeforeVerify = transportPageFetches;
    for (const ns of namespaces) {
      if (ns === "team") continue;
      const c = clients.get(ns ?? "<unscoped>")!;
      const pageHit = await c.webFetch(sharedUrl);
      expect(pageHit.fromCache).toBe(true);
      expect(pageHit.title).toBe("Doc v1-initial");

      const searchHit = await c.webSearch("g08 isolation query", {
        engines: "github",
        deepReadTopN: 1,
      });
      expect(searchHit.fromCache).toBe(true);
      expect(searchHit.results[0].compressedExcerpt).toContain("v1-initial");
    }
    expect(transportPageFetches).toBe(fetchesBeforeVerify);
  });

  it("G09 (P2): preserves offline local_index while excluding withdrawn (410) offline excerpts from live hybrid deep reads and labeling temporary (503) offline fallbacks across all exports", async () => {
    const mergedUrl = "https://docs.example.org/g09-merged";
    const webOnlyUrl = "https://docs.example.org/g09-web-only";
    const localOnlyUrl = "https://docs.example.org/g09-local-only";

    let liveMode: "ok_200" | "gone_410" | "outage_503" = "ok_200";

    const githubEngine: EngineDefinition = {
      id: "github",
      label: "G09 GitHub",
      kind: "open_api",
      categories: ["it"],
      weight: 1.15,
      agentSafe: true,
      requiresKey: false,
      supportsSafeSearch: false,
      async search() {
        return [
          {
            engine: "github",
            rank: 1,
            url: mergedUrl,
            title: "Orchard Cultivation Reference",
            snippet: "Current live provider listing for orchard reference.",
            category: "it",
          },
          {
            engine: "github",
            rank: 2,
            url: webOnlyUrl,
            title: "Web Only Orchard Note",
            snippet: "Secondary web-only orchard snippet.",
            category: "it",
          },
        ];
      },
    };

    const { transport } = createFixtureTransport((req) => {
      if (liveMode === "gone_410") {
        return { status: 410, statusText: "Gone", finalUrl: req.url, text: "Gone" };
      }
      if (liveMode === "outage_503") {
        return {
          status: 503,
          statusText: "Service Unavailable",
          finalUrl: req.url,
          text: "Temporarily down",
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        finalUrl: req.url,
        text: makeHtmlArticle("Current Orchard Guide", [
          req.url === mergedUrl
            ? "Today orchard fresh live edition published after revision."
            : "Live web-only orchard chapter content.",
        ]),
      };
    });

    const localIndex = new LocalDocumentIndex();
    // Seed offline copy with "yesterday orchard obsolete" + a local-only note
    localIndex.indexDocument({
      url: mergedUrl,
      title: "Saved Orchard Copy",
      markdown: "yesterday orchard obsolete paragraph from earlier crawl.",
    });
    localIndex.indexDocument({
      url: localOnlyUrl,
      title: "Offline Field Notebook",
      markdown: "Local-only orchard field observations stored offline.",
    });

    const client = new FanoutClient({
      transport,
      dom: sharedTestDom,
      localIndex,
      autoIndexFetchedPages: false,
      settings: { cache: { ...DEFAULT_SETTINGS.cache, enabled: false } },
      extraEngines: [githubEngine],
    });

    // 1. HTTP 200: merged hit uses fresh live page text ("Today orchard fresh live edition")
    liveMode = "ok_200";
    const res200 = await client.webSearch("orchard", {
      engines: "github",
      includeLocalIndex: true,
      deepReadTopN: 2,
    });
    const merged200 = res200.results.find((r) => r.url === mergedUrl)!;
    expect(merged200.engines).toEqual(expect.arrayContaining(["github", "local_index"]));
    expect(merged200.liveFetchStatus).toBe("ok");
    expect(merged200.excerptSource).toBe("live_page");
    expect(merged200.compressedExcerpt).toContain("Today orchard fresh live edition");
    expect(merged200.compressedExcerpt).not.toContain("yesterday orchard obsolete");
    const localHit200 = res200.results.find((r) => r.url === localOnlyUrl)!;
    expect(localHit200.excerptSource).toBe("local_index");

    // 2. HTTP 410: authoritative removal MUST preserve offline localSearch, emit warning + provenance, and exclude "yesterday orchard obsolete" across ALL 5 exports
    liveMode = "gone_410";
    const res410 = await client.webSearch("orchard", {
      engines: "github",
      includeLocalIndex: true,
      deepReadTopN: 2,
    });
    const merged410 = res410.results.find((r) => r.url === mergedUrl)!;
    expect(merged410.liveFetchStatus).toBe("removed");
    expect(merged410.excerptSource).toBe("web_snippet");
    expect(merged410.compressedExcerpt).toBeUndefined();
    expect(res410.warnings?.some((w) => w.includes("410"))).toBe(true);
    expect(res410.synthesizedContextMarkdown).not.toContain("yesterday orchard obsolete");
    for (const fmt of ["markdown", "json", "html", "csv", "rss"] as ExportFormat[]) {
      const exported = exportSearchResponse(res410, fmt);
      expect(exported).not.toContain("yesterday orchard obsolete");
    }
    // Offline library itself remains intact for offline localSearch!
    expect(client.localSearch("orchard").results.some((r) => r.excerpt.includes("yesterday orchard obsolete"))).toBe(
      true
    );

    // 3. HTTP 503: temporary outage emits warning, marks `unavailable`, and clearly labels the saved offline fallback copy
    liveMode = "outage_503";
    const res503 = await client.webSearch("orchard", {
      engines: "github",
      includeLocalIndex: true,
      deepReadTopN: 2,
    });
    const merged503 = res503.results.find((r) => r.url === mergedUrl)!;
    expect(merged503.liveFetchStatus).toBe("unavailable");
    expect(merged503.excerptSource).toBe("local_index_fallback");
    expect(merged503.compressedExcerpt).toContain("Offline saved copy");
    expect(merged503.compressedExcerpt).toContain("yesterday orchard obsolete");
    expect(res503.warnings?.some((w) => w.includes("503"))).toBe(true);
    const webOnly503 = res503.results.find((r) => r.url === webOnlyUrl)!;
    expect(webOnly503.liveFetchStatus).toBe("unavailable");
    expect(webOnly503.excerptSource).toBe("web_snippet");
  });

  it("G10 (P2): budgets JSON wrappers and shortens excerpts before dropping top matches in web_crawl and local_search while distinguishing true zero matches from budget exhaustion", async () => {
    const longRepeatedBody = "orchard apple fruit. ".repeat(1400);
    const singleLongUrl = "https://docs.example.org/g10-single-long";
    const seedUrl = "https://docs.example.org/g10-long-orchard";
    const secondUrl = "https://docs.example.org/g10-short-pear";

    const { transport } = createFixtureTransport((req) => {
      if (req.url.endsWith("/robots.txt")) {
        return { status: 404, statusText: "Not Found", text: "" };
      }
      if (req.url === singleLongUrl) {
        return {
          contentType: "text/plain; charset=utf-8",
          finalUrl: singleLongUrl,
          text: longRepeatedBody,
        };
      }
      if (req.url === seedUrl) {
        return {
          contentType: "text/html; charset=utf-8",
          finalUrl: seedUrl,
          text: `<html><head><title>Long Orchard Harvest</title></head><body><main><h1>Long Orchard Harvest</h1><p>${longRepeatedBody}</p><p><a href="${secondUrl}">Pear Note</a></p></main></body></html>`,
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        finalUrl: secondUrl,
        text: makeHtmlArticle("Short Pear Orchard", [
          "Concise orchard companion note mentioning crisp autumn pears.",
        ]),
      };
    });

    const client = new FanoutClient({
      transport,
      dom: sharedTestDom,
    });

    // 1. Exact G10 reproduction: single long page via `web_crawl` tool and `local_search` tool at default tool budget (1800 tokens)
    const crawlToolJson = await dispatchFanoutToolCall(client, "web_crawl", {
      url: singleLongUrl,
      max_pages: 1,
      max_depth: 0,
      format: "json",
    });
    expect(estimateTokens(crawlToolJson)).toBeLessThanOrEqual(1800);
    const parsedCrawlDefault = JSON.parse(crawlToolJson) as {
      pagesCrawled: number;
      pagesIndexed: number;
      totalRankedPages: number;
      returnedPages: number;
      budgetTruncated: boolean;
      pages: Array<{ url: string; excerpt: string }>;
    };
    expect(parsedCrawlDefault.pagesCrawled).toBe(1);
    expect(parsedCrawlDefault.pagesIndexed).toBe(1);
    expect(parsedCrawlDefault.returnedPages).toBe(1);
    expect(parsedCrawlDefault.budgetTruncated).toBe(true);
    expect(parsedCrawlDefault.pages).toHaveLength(1);
    expect(parsedCrawlDefault.pages[0].excerpt).toContain("orchard apple fruit");

    const localToolJson = await dispatchFanoutToolCall(client, "local_search", {
      query: "orchard",
      format: "json",
    });
    expect(estimateTokens(localToolJson)).toBeLessThanOrEqual(1800);
    const parsedLocalDefault = JSON.parse(localToolJson) as {
      totalIndexedDocuments: number;
      totalMatches: number;
      returnedResults: number;
      budgetTruncated: boolean;
      results: Array<{ url: string; excerpt: string }>;
    };
    expect(parsedLocalDefault.totalIndexedDocuments).toBe(1);
    expect(parsedLocalDefault.totalMatches).toBe(1);
    expect(parsedLocalDefault.returnedResults).toBe(1);
    expect(parsedLocalDefault.results).toHaveLength(1);
    expect(parsedLocalDefault.results[0].excerpt).toContain("orchard apple fruit");

    // 2. Mixed-length results at a smaller usable budget (160 tokens): preserves top item within token limit
    await client.webCrawl(seedUrl, { maxPages: 2, maxDepth: 1, format: "json", maxOutputTokens: 160 }).then((r) => {
      expect(estimateTokens(r.formattedOutput)).toBeLessThanOrEqual(160);
      const p = JSON.parse(r.formattedOutput);
      expect(p.totalRankedPages).toBe(2);
      expect(p.pages.length).toBeGreaterThanOrEqual(1);
      expect(p.budgetTruncated).toBe(true);
    });
    const smallLocal = client.localSearch("orchard", { format: "json", maxOutputTokens: 160 });
    expect(estimateTokens(smallLocal.formattedOutput)).toBeLessThanOrEqual(160);
    const parsedSmallLocal = JSON.parse(smallLocal.formattedOutput);
    expect(parsedSmallLocal.totalMatches).toBe(3);
    expect(parsedSmallLocal.results.length).toBeGreaterThanOrEqual(1);
    expect(parsedSmallLocal.budgetTruncated).toBe(true);

    // 3. Minimal envelope (24 tokens) vs true zero matches: model can reliably tell truncation apart from no evidence
    const tinyLocal = client.localSearch("orchard", { format: "json", maxOutputTokens: 24 });
    expect(estimateTokens(tinyLocal.formattedOutput)).toBeLessThanOrEqual(24);
    const parsedTinyLocal = JSON.parse(tinyLocal.formattedOutput);
    expect(parsedTinyLocal.budgetExceeded).toBe(true);
    expect(parsedTinyLocal.budgetTruncated).toBe(true);
    expect(parsedTinyLocal.totalMatches).toBe(3);

    const zeroMatchLocal = client.localSearch("zzzz-unmatched-quantum-term", {
      format: "json",
      maxOutputTokens: 160,
    });
    const parsedZero = JSON.parse(zeroMatchLocal.formattedOutput);
    expect(parsedZero.totalMatches).toBe(0);
    expect(parsedZero.returnedResults).toBe(0);
    expect(parsedZero.budgetTruncated).toBe(false);
    expect(parsedZero.budgetExceeded).toBeUndefined();
    expect(parsedZero.results).toEqual([]);
  });

  it("G11 (P2): rejects maintenance pages, changed selectors, and challenges in HTML scrapers while allowing authoritative empty SERPs to retire prior cached hits", async () => {
    let mojeekMode: "hit" | "maintenance" | "changed_selectors" | "challenge" | "known_empty" =
      "hit";

    const { transport } = createFixtureTransport(() => {
      if (mojeekMode === "hit") {
        return {
          contentType: "text/html; charset=utf-8",
          text: `<html><head><title>Mojeek Search</title></head><body>
            <ul class="results-standard">
              <li><h2><a class="title" href="https://example.org/mojeek-guide">Mojeek Seeded Guide</a></h2><p class="s">Authoritative seeded Mojeek search hit.</p></li>
            </ul>
          </body></html>`,
        };
      }
      if (mojeekMode === "maintenance") {
        return {
          contentType: "text/html; charset=utf-8",
          text: `<html><head><title>Service Maintenance</title></head><body><h1>Service Maintenance</h1><p>Our service will return soon.</p></body></html>`,
        };
      }
      if (mojeekMode === "changed_selectors") {
        return {
          contentType: "text/html; charset=utf-8",
          text: `<html><head><title>query - Mojeek</title></head><body>
            <form action="/search"><input name="q" value="mojeek seeded topic" /></form>
            <section class="brand-new-unrecognized-grid"><div class="card-v9">Some redesigned card</div></section>
          </body></html>`,
        };
      }
      if (mojeekMode === "challenge") {
        return {
          contentType: "text/html; charset=utf-8",
          text: `<html><head><title>Just a moment...</title></head><body><div class="cf-turnstile" data-sitekey="abc"></div></body></html>`,
        };
      }
      return {
        contentType: "text/html; charset=utf-8",
        text: `<html><head><title>mojeek seeded topic - Mojeek</title></head><body>
          <form action="/search"><input name="q" value="mojeek seeded topic" /></form>
          <div class="results"><p class="results-none">No results for mojeek seeded topic.</p></div>
        </body></html>`,
      };
    });

    const cache = new MemoryCacheStore();
    const client = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache,
    });

    // 1. Seed valid Mojeek result
    const seeded = await client.webSearch("mojeek seeded topic", {
      engines: "mojeek",
      deepReadTopN: 0,
    });
    expect(seeded.results).toHaveLength(1);
    expect(await cache.listKeys("search:")).toHaveLength(1);

    // 2. Maintenance response, changed selectors, and anti-bot challenge MUST report engine failure and preserve the cached hit!
    for (const nonAuthoritativeMode of ["maintenance", "changed_selectors", "challenge"] as const) {
      mojeekMode = nonAuthoritativeMode;
      client.registry.resetCircuitBreakers();
      const attempt = await client.webSearch("mojeek seeded topic", {
        engines: "mojeek",
        deepReadTopN: 0,
        forceFresh: true,
      });
      expect(attempt.engineOutcomes[0].ok).toBe(false);
      expect(await cache.listKeys("search:")).toHaveLength(1);

      const cachedCheck = await client.webSearch("mojeek seeded topic", {
        engines: "mojeek",
        deepReadTopN: 0,
      });
      expect(cachedCheck.fromCache).toBe(true);
      expect(cachedCheck.results[0].title).toBe("Mojeek Seeded Guide");
    }

    // 3. Authoritative provider-specific no-results page (`known_empty`) succeeds with 0 hits and retires the prior cached answer
    mojeekMode = "known_empty";
    client.registry.resetCircuitBreakers();
    const emptyRefresh = await client.webSearch("mojeek seeded topic", {
      engines: "mojeek",
      deepReadTopN: 0,
      forceFresh: true,
    });
    expect(emptyRefresh.engineOutcomes[0].ok).toBe(true);
    expect(emptyRefresh.results).toHaveLength(0);
    expect(await cache.listKeys("search:")).toHaveLength(0);
  });

  it("G12 (P2): preserves currency symbols, percentages, and bipolar +/- supplies as distinct constraints in approximate lookup and invalidation while keeping genuine paraphrases", async () => {
    let providerCalls = 0;
    let returnEmpty = false;

    const customWiki: EngineDefinition = {
      id: "wikipedia",
      label: "G12 Wiki",
      kind: "open_api",
      categories: ["general"],
      weight: 1.1,
      agentSafe: true,
      requiresKey: false,
      supportsSafeSearch: false,
      async search(q) {
        providerCalls += 1;
        if (returnEmpty) return [];
        return [
          {
            engine: "wikipedia",
            rank: 1,
            url: `https://example.org/q/${encodeURIComponent(q)}`,
            title: `Answer for ${q}`,
            snippet: `Exact provider response for ${q}`,
            category: "general",
          },
        ];
      },
    };

    const client = new FanoutClient({
      dom: sharedTestDom,
      extraEngines: [customWiki],
    });

    const distinctPairs: Array<[string, string]> = [
      ["price under $100", "price under €100"],
      ["tablets under $100", "tablets under £100"],
      ["keyboards under $100", "keyboards under 100"],
      ["5% concentration", "5 concentration"],
      ["voltage ±12V", "voltage 12V"],
      ["supply +/-12V", "supply +12V"],
    ];

    for (const [qA, qB] of distinctPairs) {
      const before = providerCalls;
      const resA = await client.webSearch(qA, { allowParaphraseCache: true, engines: "wikipedia", deepReadTopN: 0 });
      const resB = await client.webSearch(qB, { allowParaphraseCache: true, engines: "wikipedia", deepReadTopN: 0 });
      expect(resA.fromCache).toBe(false);
      expect(resB.fromCache).toBe(false);
      expect(resB.results[0].title).toBe(`Answer for ${qB}`);
      expect(providerCalls).toBe(before + 2);
    }

    // Empty refresh on `price under €100` MUST NOT evict `price under $100`
    returnEmpty = true;
    await client.webSearch("price under €100", {
      allowParaphraseCache: true, engines: "wikipedia",
      deepReadTopN: 0,
      forceFresh: true,
    });
    returnEmpty = false;
    const callsBeforeUsdCheck = providerCalls;
    const usdStillCached = await client.webSearch("price under $100", {
      allowParaphraseCache: true, engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(usdStillCached.fromCache).toBe(true);
    expect(usdStillCached.results[0].title).toBe("Answer for price under $100");
    expect(providerCalls).toBe(callsBeforeUsdCheck);

    // Positive control: genuine paraphrase sharing the exact same `$100` constraint STILL hits semantic cache!
    await client.webSearch("how to find monitors under $100", {
      allowParaphraseCache: true, engines: "wikipedia",
      deepReadTopN: 0,
    });
    const callsBeforeParaphrase = providerCalls;
    const paraphraseHit = await client.webSearch("find monitors under $100", {
      allowParaphraseCache: true, engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(paraphraseHit.fromCache).toBe(true);
    expect(paraphraseHit.cacheMatchType).toBe("semantic");
    expect(providerCalls).toBe(callsBeforeParaphrase);
  });

  it("G13 (P2): avoids rereading unrelated cached page bodies on cold insertions and replacements at 0, 25, and 100 entries while preserving alias replacement and 410 eviction", async () => {
    const largeBody = "hello ".repeat(2000);

    for (const existingCount of [0, 25, 100] as const) {
      const store = new MemoryCacheStore(300);
      let liveBodyVersion = "v1";
      const { transport } = createFixtureTransport((req) => ({
        contentType: "text/html; charset=utf-8",
        finalUrl: req.url,
        text: makeHtmlArticle(`Page ${req.url} ${liveBodyVersion}`, [largeBody]),
      }));

      const client = new FanoutClient({
        transport,
        dom: sharedTestDom,
        cache: store,
        autoIndexFetchedPages: false,
      });

      for (let i = 0; i < existingCount; i++) {
        await client.webFetch(`https://docs.example.org/seeded-${i}`);
      }

      // Instrument `store.get` for 1 cold unseen URL insertion AND 1 existing-page replacement
      const origGet = store.get.bind(store);
      let getCalls = 0;
      let markdownCharsRead = 0;
      store.get = (async <T>(key: string): Promise<CacheEntry<T> | null> => {
        getCalls += 1;
        const entry = await origGet<T>(key);
        const md = (entry?.value as { markdown?: unknown } | undefined)?.markdown;
        if (typeof md === "string") {
          markdownCharsRead += md.length;
        }
        return entry;
      }) as typeof store.get;

      // 1. Cold insertion of an unseen URL: MUST NOT read any of the `existingCount` seeded page bodies!
      await client.webFetch("https://docs.example.org/brand-new-unseen");
      expect(getCalls).toBe(1);
      expect(markdownCharsRead).toBe(0);

      // 2. Replacement of 1 existing URL (when `existingCount > 0`): reads zero unrelated pages!
      if (existingCount > 0) {
        getCalls = 0;
        markdownCharsRead = 0;
        liveBodyVersion = "v2-updated";
        await client.webFetch("https://docs.example.org/seeded-0", { forceFresh: true });
        expect(getCalls).toBe(0);
        expect(markdownCharsRead).toBe(0);
      }
    }

    // Control: Redirect alias eviction, 410 removal, and unrelated deep-search survival across ChromeStorageCacheStore handles
    const backing = new Map<string, unknown>();
    const storeA = new ChromeStorageCacheStore({
      namespace: "g13_ext:",
      storage: createInMemoryChromeArea(backing),
    });
    const storeB = new ChromeStorageCacheStore({
      namespace: "g13_ext:",
      storage: createInMemoryChromeArea(backing),
    });
    const aliasUrl = "https://docs.example.org/g13-alias";
    const destUrl = "https://docs.example.org/g13-dest";
    const unrelatedUrl = "https://docs.example.org/g13-unrelated";
    let destStatus = 200;
    let destText = "version-one";

    const customGit: EngineDefinition = {
      id: "github",
      label: "G13 Git",
      kind: "open_api",
      categories: ["it"],
      weight: 1.1,
      agentSafe: true,
      requiresKey: false,
      supportsSafeSearch: false,
      cacheKey: "g13-git",
      async search(q) {
        const u = q.includes("unrelated") ? unrelatedUrl : destUrl;
        return [{ engine: "github", rank: 1, url: u, title: q, snippet: q, category: "it" }];
      },
    };

    const { transport } = createFixtureTransport((req) => {
      if (req.url === unrelatedUrl) {
        return {
          contentType: "text/html; charset=utf-8",
          finalUrl: unrelatedUrl,
          text: makeHtmlArticle("Unrelated Doc", ["Unrelated stable body."]),
        };
      }
      if (destStatus === 410) {
        return { status: 410, statusText: "Gone", finalUrl: destUrl, text: "Gone" };
      }
      return {
        contentType: "text/html; charset=utf-8",
        finalUrl: destUrl,
        text: makeHtmlArticle(`Dest ${destText}`, [`Destination content ${destText}.`]),
      };
    });

    const clientA = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: storeA,
      extraEngines: [customGit],
    });
    const clientB = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: storeB,
      extraEngines: [customGit],
    });

    await clientA.webFetch(aliasUrl);
    await clientA.webSearch("dest topic", { engines: "github", deepReadTopN: 1 });
    await clientA.webSearch("unrelated topic", { engines: "github", deepReadTopN: 1 });

    // Handle B refreshes destUrl -> aliasUrl and dependent "dest topic" search are invalidated while "unrelated topic" search stays cached!
    destText = "version-two";
    await clientB.webFetch(destUrl, { forceFresh: true });
    const aliasAfterReplace = await clientA.webFetch(aliasUrl);
    expect(aliasAfterReplace.fromCache).toBe(false);
    expect(aliasAfterReplace.title).toBe("Dest version-two");
    const unrelatedSearchHit = await clientA.webSearch("unrelated topic", {
      engines: "github",
      deepReadTopN: 1,
    });
    expect(unrelatedSearchHit.fromCache).toBe(true);

    // Handle B sees 410 on destUrl -> aliasUrl is also evicted!
    destStatus = 410;
    await expect(clientB.webFetch(destUrl, { forceFresh: true })).rejects.toThrow(/410/);
    await expect(clientA.webFetch(aliasUrl)).rejects.toThrow(/410/);
  });

  it("G14 (P2): releases search and reader order tickets cleanly when cancelled before allocation, during sequence allocation, during provider work, or during publication", async () => {
    const cache = new MemoryCacheStore();
    let activeAbortDuringAlloc: AbortController | null = null;
    const origAlloc = cache[CACHE_ALLOCATE_WRITE_SEQ_SYMBOL].bind(cache);
    cache[CACHE_ALLOCATE_WRITE_SEQ_SYMBOL] = () => {
      const seq = origAlloc();
      if (activeAbortDuringAlloc) {
        activeAbortDuringAlloc.abort(new Error("Cancelled during sequence allocation"));
      }
      return seq;
    };

    const providerGate = createGate();
    let holdProvider = false;
    let providerCalls = 0;

    const customEngine: EngineDefinition = {
      id: "wikipedia",
      label: "G14 Wiki",
      kind: "open_api",
      categories: ["general"],
      weight: 1.1,
      agentSafe: true,
      requiresKey: false,
      supportsSafeSearch: false,
      async search(_q, ctx) {
        providerCalls += 1;
        if (holdProvider) {
          providerGate.markEntered();
          await new Promise<void>((res, rej) => {
            if (ctx.signal?.aborted) return rej(ctx.signal.reason);
            ctx.signal?.addEventListener("abort", () => rej(ctx.signal?.reason), { once: true });
            void providerGate.wait.then(res);
          });
        }
        return [
          {
            engine: "wikipedia",
            rank: 1,
            url: "https://docs.example.org/g14-page",
            title: "G14 Hit",
            snippet: "Snippet",
            category: "general",
          },
        ];
      },
    };

    const pubGate = createGate();
    let holdPageFetchForPub = false;
    const { transport } = createFixtureTransport(async (req) => {
      if (holdPageFetchForPub) {
        pubGate.markEntered();
        await pubGate.wait;
      }
      return {
        contentType: "text/html; charset=utf-8",
        finalUrl: req.url,
        text: makeHtmlArticle("G14 Page", ["Readable G14 body."]),
      };
    });

    const client = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache,
      extraEngines: [customEngine],
    });

    // 1. Pre-aborted signal before allocation
    const preAborted = new AbortController();
    preAborted.abort(new Error("Pre-aborted"));
    await expect(
      client.webSearch("g14 pre", { engines: "wikipedia", signal: preAborted.signal })
    ).rejects.toThrow(/Pre-aborted/);
    expect(getActiveOrderTrackingStats(cache).activeInFlight).toBe(0);

    // 2. Exact G14 reproduction: 4 consecutive searches cancelled INSIDE sequence allocation while returning a valid seq
    for (let i = 0; i < 4; i++) {
      const ac = new AbortController();
      activeAbortDuringAlloc = ac;
      await expect(
        client.webSearch(`g14 alloc cancel ${i}`, {
          engines: "wikipedia",
          deepReadTopN: 0,
          signal: ac.signal,
        })
      ).rejects.toThrow(/Cancelled during sequence allocation/);
    }
    activeAbortDuringAlloc = null;
    expect(providerCalls).toBe(0);
    expect(getActiveOrderTrackingStats(cache).activeInFlight).toBe(0);

    // 3. Cancelled during provider work
    holdProvider = true;
    const providerAc = new AbortController();
    const duringProvider = client.webSearch("g14 provider cancel", {
      engines: "wikipedia",
      deepReadTopN: 0,
      signal: providerAc.signal,
    });
    await providerGate.entered;
    providerAc.abort(new Error("Cancelled in provider"));
    providerGate.release();
    await expect(duringProvider).rejects.toThrow(/Cancelled in provider/);
    holdProvider = false;
    expect(getActiveOrderTrackingStats(cache).activeInFlight).toBe(0);

    // 4. Cancelled during deep-read / publication stage
    holdPageFetchForPub = true;
    const pubAc = new AbortController();
    const duringPub = client.webSearch("g14 pub cancel", {
      engines: "wikipedia",
      deepReadTopN: 1,
      signal: pubAc.signal,
    });
    await pubGate.entered;
    pubAc.abort(new Error("Cancelled during deep-read publication"));
    pubGate.release();
    await expect(duringPub).rejects.toThrow(/Cancelled during deep-read publication/);
    holdPageFetchForPub = false;
    expect(getActiveOrderTrackingStats(cache).activeInFlight).toBe(0);
  });

  it("G15 (P2): bounds queued MCP work during output backpressure identically across one large chunk and 160 small chunks while keeping cancellations responsive", async () => {
    const runSequence = async (mode: "single_large_chunk" | "many_small_chunks") => {
      const client = new FanoutClient({ dom: sharedTestDom });
      const input = new PassThrough();
      const pendingWriteCallbacks: Array<() => void> = [];
      const outputChunks: string[] = [];

      const output = new Writable({
        highWaterMark: 1,
        write(chunk, _enc, cb) {
          outputChunks.push(chunk.toString("utf8"));
          pendingWriteCallbacks.push(cb);
        },
      });

      const srv = attachMcpStreamServer(client, input, output, {
        maxConcurrentRequests: 1,
        maxPendingRequests: 2,
      });

      const lines: string[] = [];
      for (let id = 1; id <= 160; id++) {
        lines.push(JSON.stringify({ jsonrpc: "2.0", id, method: "tools/list" }) + "\n");
        if (id === 10) {
          // Cancel buffered request #8 while output is blocked
          lines.push(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/cancelled",
              params: { requestId: 8 },
            }) + "\n"
          );
        }
      }

      if (mode === "single_large_chunk") {
        input.write(lines.join(""));
      } else {
        for (const line of lines) {
          input.write(line);
        }
      }

      // Allow first microtask turn so request 3's -32000 response hits output backpressure
      await new Promise((r) => setImmediate(r));

      const blockedStats = srv.getStats();
      expect(blockedStats.activeRequests + blockedStats.queuedRequests).toBeLessThanOrEqual(2);
      expect(blockedStats.queuedRequests).toBeLessThanOrEqual(2);
      expect(blockedStats.bufferedInputBytes).toBeGreaterThan(0);

      // Drain all held output callbacks until stream completes
      input.end();
      while (true) {
        let progressed = false;
        while (pendingWriteCallbacks.length > 0) {
          progressed = true;
          const cb = pendingWriteCallbacks.shift()!;
          cb();
        }
        await new Promise((r) => setImmediate(r));
        const st = srv.getStats();
        if (
          pendingWriteCallbacks.length === 0 &&
          st.activeRequests === 0 &&
          st.queuedRequests === 0 &&
          st.bufferedInputBytes === 0
        ) {
          break;
        }
        if (!progressed) {
          await new Promise((r) => setTimeout(r, 5));
        }
      }
      await srv.closed;

      const parsedResponses = outputChunks
        .join("")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => JSON.parse(l) as { id: number; result?: unknown; error?: { code: number } });

      const seenIds = new Set<number>();
      let accepted = 0;
      let rejectedBusy = 0;
      for (const r of parsedResponses) {
        expect(seenIds.has(r.id)).toBe(false);
        seenIds.add(r.id);
        if (r.result) accepted += 1;
        else if (r.error?.code === -32000) rejectedBusy += 1;
      }

      // Request #8 was cancelled before admission -> zero response for ID 8; all other 159 IDs accounted for once!
      expect(seenIds.has(8)).toBe(false);
      expect(seenIds.size).toBe(159);
      expect(accepted + rejectedBusy).toBe(159);
      return { accepted, rejectedBusy, seenSize: seenIds.size };
    };

    const largeRes = await runSequence("single_large_chunk");
    const smallRes = await runSequence("many_small_chunks");
    expect(largeRes.seenSize).toBe(159);
    expect(smallRes.seenSize).toBe(159);
  });

  it("G16 (P2): rejects unknown CLI flags, missing operands, conflicting modes, and malformed or out-of-range integer timeouts before touching files or probing engines", async () => {
    let checkEnginesCalled = 0;
    const recordingClient = {
      async checkEngines() {
        checkEnginesCalled += 1;
        return {
          generatedAt: Date.now(),
          canaryQuery: "typescript",
          totalChecked: 0,
          healthyCount: 0,
          emptyCount: 0,
          degradedCount: 0,
          blockedCount: 0,
          errorCount: 0,
          entries: [],
          formattedTable: "OK",
        };
      },
    } as unknown as FanoutClient;

    const malformedCases: string[][] = [
      ["--check-config", "--config"],
      ["--check-config", "--confg", "not-real.yml"],
      ["--check-config", "settings.yml", "--config", "settings.yml"],
      ["--check-config", "--timeout", "3000"],
      ["--check-config", "--check-engines"],
      ["--check-engines", "--timeout"],
      ["--check-engines", "--timeout", "abc"],
      ["--check-engines", "--timeout", "2s"],
      ["--check-engines", "--timeout", "0"],
      ["--check-engines", "--timeout", "-10"],
      ["--check-engines", "--timeout", String(MAX_TIMEOUT_MS + 1)],
      ["--check-engines", "--preset", "nonexistent_preset"],
      ["--unknown-flag"],
      ["unexpected-positional.yml"],
      ["--json"],
    ];

    for (const badArgs of malformedCases) {
      let stdout = "";
      let stderr = "";
      const code = await runCliCommand(
        badArgs,
        {
          stdout: (s) => {
            stdout += s;
          },
          stderr: (s) => {
            stderr += s;
          },
        },
        recordingClient
      );
      expect(code).toBe(1);
      expect(stdout).toBe("");
      expect(stderr).toMatch(/CLI Error:/);
    }
    expect(checkEnginesCalled).toBe(0);

    // Positive controls: --help, default --check-config, positional --check-config, --config, and valid --check-engines
    let helpOut = "";
    expect(
      await runCliCommand(["--help"], {
        stdout: (s) => {
          helpOut += s;
        },
        stderr: () => {},
      })
    ).toBe(0);
    expect(helpOut).toContain("fanout-mcp");

    const explicitSettingsPath = resolve(process.cwd(), "settings.yml");
    for (const validCfgArgs of [
      ["--check-config", "--json"],
      ["--check-config", explicitSettingsPath, "--json"],
      ["--check-config", "--config", explicitSettingsPath, "--json"],
    ]) {
      let out = "";
      let err = "";
      const code = await runCliCommand(validCfgArgs, {
        stdout: (s) => {
          out += s;
        },
        stderr: (s) => {
          err += s;
        },
      });
      expect(err).toBe("");
      expect(code).toBe(0);
      expect(JSON.parse(out)).toMatchObject({ ok: true, enginesCount: 14 });
    }

    let diagOut = "";
    const diagCode = await runCliCommand(
      ["--check-engines", "--preset", "agent", "--timeout", "4000", "--json"],
      {
        stdout: (s) => {
          diagOut += s;
        },
        stderr: () => {},
      },
      recordingClient
    );
    expect(diagCode).toBe(0);
    expect(checkEnginesCalled).toBe(1);
    expect(JSON.parse(diagOut)).toMatchObject({ canaryQuery: "typescript" });
  });

  it("G17 (P3): enforces robots.txt Crawl-delay per origin in webCrawl using a controlled clock while respecting AbortSignal cancellation and crawl deadlines", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-17T12:00:00Z"));
      const pageRequestTimes: Array<{ url: string; at: number }> = [];

      const { transport } = createFixtureTransport((req) => {
        if (req.url.endsWith("/robots.txt")) {
          return {
            contentType: "text/plain; charset=utf-8",
            text: "User-agent: *\nAllow: /\nCrawl-delay: 2\n",
          };
        }
        pageRequestTimes.push({ url: req.url, at: Date.now() });
        if (req.url === "https://paced.example.org/docs") {
          return {
            contentType: "text/html; charset=utf-8",
            finalUrl: req.url,
            text: `<html><head><title>Seed</title></head><body><main><h1>Seed</h1><p>Seed article text.</p><a href="https://paced.example.org/docs/child">Child</a></main></body></html>`,
          };
        }
        return {
          contentType: "text/html; charset=utf-8",
          finalUrl: req.url,
          text: makeHtmlArticle("Child", ["Child article text paced by Crawl-delay."]),
        };
      });

      const client = new FanoutClient({
        transport,
        dom: sharedTestDom,
        settings: { cache: { ...DEFAULT_SETTINGS.cache, enabled: false } },
      });

      // 1. Seed request starts immediately; child request waits for full 2,000 ms Crawl-delay
      const crawlPromise = client.webCrawl("https://paced.example.org/docs", {
        maxPages: 2,
        maxDepth: 1,
        concurrency: 1,
        maxDurationMs: 10_000,
      });

      await vi.advanceTimersByTimeAsync(50);
      expect(pageRequestTimes).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(1900);
      // At 1,950 ms (< 2,000 ms Crawl-delay), child request MUST still be waiting
      expect(pageRequestTimes).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(100);
      const completed = await crawlPromise;
      expect(completed.pagesCrawled).toBe(2);
      expect(pageRequestTimes).toHaveLength(2);
      expect(pageRequestTimes[1].at - pageRequestTimes[0].at).toBeGreaterThanOrEqual(2000);

      // 2. Crawl deadline (`maxDurationMs: 1000` < `Crawl-delay: 2000`) stops cleanly without waiting past deadline
      const tightResPromise = client.webCrawl("https://paced.example.org/docs", {
        maxPages: 2,
        maxDepth: 1,
        maxDurationMs: 1000,
        forceFresh: true,
      });
      await vi.advanceTimersByTimeAsync(50);
      const tightRes = await tightResPromise;
      expect(tightRes.pagesCrawled).toBe(1);
      expect(tightRes.stopReason).toBe("timeout");

      // 3. AbortSignal cancels immediately while waiting inside Crawl-delay timer
      const ac = new AbortController();
      const abortCrawl = client.webCrawl("https://paced.example.org/docs", {
        maxPages: 2,
        maxDepth: 1,
        maxDurationMs: 10_000,
        forceFresh: true,
        signal: ac.signal,
      });
      const abortAssertion = expect(abortCrawl).rejects.toThrow(/Cancelled during crawl delay/);
      await vi.advanceTimersByTimeAsync(50);
      ac.abort(new Error("Cancelled during crawl delay"));
      await abortAssertion;
    } finally {
      vi.useRealTimers();
    }
  });

  it("G18 (P3): labels combinedScore as Score rather than RRF in extension result cards when rrfScore and combinedScore differ", async () => {
    const htmlPath = resolve(process.cwd(), "extension/app.html");
    const uiDoc = sharedTestDom.parseHtml(readFileSync(htmlPath, "utf8"));

    const oneHitGithub: EngineDefinition = {
      id: "github",
      label: "GitHub Fixture",
      kind: "open_api",
      categories: ["it"],
      weight: 1.1,
      agentSafe: true,
      requiresKey: false,
      supportsSafeSearch: false,
      async search() {
        return [
          {
            engine: "github",
            rank: 1,
            url: "https://github.com/argon/fanoutjs",
            title: "argon/fanoutjs — Zero-Key Search & Reader",
            snippet: "TypeScript metasearch fusion and Readability Markdown extractor.",
            category: "it",
          },
        ];
      },
    };

    const client = new FanoutClient({
      dom: sharedTestDom,
      extraEngines: [oneHitGithub],
    });

    const directRes = await client.webSearch("fanoutjs metasearch", {
      engines: "github",
      deepReadTopN: 0,
    });
    expect(directRes.results[0].rrfScore).not.toBe(directRes.results[0].combinedScore);
    const expectedCombined = directRes.results[0].combinedScore.toFixed(4);

    initExtensionApp(uiDoc, client);
    const searchQuery = uiDoc.getElementById("search-query") as HTMLInputElement;
    const searchEngines = uiDoc.getElementById("search-engines") as HTMLInputElement;
    const searchDeep = uiDoc.getElementById("search-deep") as HTMLInputElement;
    const searchForm = uiDoc.getElementById("search-form") as HTMLFormElement;

    searchQuery.value = "fanoutjs metasearch";
    searchEngines.value = "github";
    searchDeep.checked = false;
    searchForm.dispatchEvent(new (uiDoc.defaultView?.Event ?? Event)("submit"));
    await new Promise((r) => setTimeout(r, 25));

    const metaText = uiDoc.querySelector(".hit-meta")?.textContent ?? "";
    expect(metaText).toContain(`Score ${expectedCombined}`);
    expect(metaText).not.toContain(`RRF ${expectedCombined}`);
  });
});
