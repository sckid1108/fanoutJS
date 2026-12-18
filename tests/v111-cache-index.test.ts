import { build as esbuildBuild } from "esbuild";
import { MessageChannel, Worker } from "node:worker_threads";
import { describe, expect, it } from "vitest";
import {
  ChromeStorageCacheStore,
  computeParaphraseSimilarity,
  extractQuerySignatureTokens,
  FanoutClient,
  LocalDocumentIndex,
  MemoryCacheStore,
  RobotsBlockedError,
  SsrfBlockedError,
} from "../src/index.js";
import {
  createFixtureTransport,
  createInstrumentedChromeStorage,
  makeHtmlArticle,
  sharedTestDom,
} from "./helpers/test-fixtures.js";

describe("v1.1.1 Cache, Policy & Local Index Regressions (Findings 1, 2, 3, 7, 8, 12, 13, 24 + Ponytail Tracks C, D, E)", () => {
  it("Finding 1 (P1): prevents older successful or deleting requests from overwriting newer cached page/search results across independent worker runtimes with Web Locks", async () => {
    const workerHarnessTs = `
      import { DOMParser } from "linkedom";
      import { parentPort, workerData } from "node:worker_threads";
      import {
        ChromeStorageCacheStore,
        FanoutClient,
        IsomorphicDomParser,
      } from "./src/index.ts";

      const { storagePort } = workerData;
      let rpcId = 1;
      const pendingRpc = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
      const pendingLocks = new Map<number, { acquired: () => void }>();

      storagePort.on("message", (msg: {
        id: number;
        kind?: string;
        result?: unknown;
        error?: string;
      }) => {
        if (msg.kind === "lock_acquired") {
          const lockWaiter = pendingLocks.get(msg.id);
          pendingLocks.delete(msg.id);
          lockWaiter?.acquired();
          return;
        }
        const entry = pendingRpc.get(msg.id);
        if (!entry) return;
        pendingRpc.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error));
        else entry.resolve(msg.result);
      });

      const callHost = (op: string, payload: unknown): Promise<unknown> =>
        new Promise((resolve, reject) => {
          const id = rpcId++;
          pendingRpc.set(id, { resolve, reject });
          storagePort.postMessage({ id, op, payload });
        });

      // Install cross-worker Web Locks API coordinator (navigator.locks.request)
      Object.defineProperty(globalThis, "navigator", {
        configurable: true,
        value: {
          locks: {
            async request<T>(
              name: string,
              _opts: { mode?: "exclusive" | "shared" },
              callback: () => Promise<T> | T
            ): Promise<T> {
              const lockReqId = rpcId++;
              await new Promise<void>((resolve) => {
                pendingLocks.set(lockReqId, { acquired: resolve });
                storagePort.postMessage({ id: lockReqId, op: "lock_acquire", payload: { name } });
              });
              try {
                return await callback();
              } finally {
                await callHost("lock_release", { name, lockReqId });
              }
            },
          },
        },
      });

      const remoteStorage = {
        get: (keys?: string | string[] | null) =>
          callHost("get", keys ?? null) as Promise<Record<string, unknown>>,
        set: (items: Record<string, unknown>) =>
          callHost("set", items) as Promise<void>,
        remove: (keys: string | string[]) =>
          callHost("remove", keys) as Promise<void>,
      };

      const gates = new Map<string, () => void>();
      let currentPlan: {
        holdGateId?: string;
        mode: "page_ok" | "page_410" | "search_hit" | "search_empty";
        label?: string;
        callCount: number;
      } = { mode: "page_ok", callCount: 0 };

      const transport = {
        name: "worker-fixture-transport",
        async request(req: { url: string }) {
          currentPlan.callCount += 1;
          const gateId = currentPlan.holdGateId;
          if (gateId) {
            currentPlan.holdGateId = undefined;
            parentPort?.postMessage({ type: "entered", gateId });
            await new Promise<void>((res) => {
              gates.set(gateId, res);
            });
          }

          if (currentPlan.mode === "search_hit") {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              finalUrl: req.url,
              contentType: "application/json",
              headers: {},
              text: JSON.stringify({
                query: {
                  search: [
                    {
                      pageid: 1,
                      title: currentPlan.label ?? "Default Hit",
                      snippet: "Cross-worker search verification snippet.",
                    },
                  ],
                },
              }),
              truncated: false,
              byteLength: 160,
              elapsedMs: 1,
            };
          }
          if (currentPlan.mode === "search_empty") {
            return {
              ok: true,
              status: 200,
              statusText: "OK",
              finalUrl: req.url,
              contentType: "application/json",
              headers: {},
              text: JSON.stringify({ query: { search: [] } }),
              truncated: false,
              byteLength: 32,
              elapsedMs: 1,
            };
          }
          if (currentPlan.mode === "page_410") {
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
          const lbl = currentPlan.label ?? "v0";
          return {
            ok: true,
            status: 200,
            statusText: "OK",
            finalUrl: req.url,
            contentType: "text/html; charset=utf-8",
            headers: {},
            text: \`<html><head><title>\${lbl}</title></head><body><article><h1>\${lbl}</h1><p>Body for version \${lbl} with enough narrative text for clean article extraction.</p></article></body></html>\`,
            truncated: false,
            byteLength: 220,
            elapsedMs: 1,
          };
        },
      };

      const client = new FanoutClient({
        transport,
        dom: new IsomorphicDomParser(DOMParser as unknown as typeof globalThis.DOMParser),
        cache: new ChromeStorageCacheStore({
          namespace: "finding1_ns:",
          storage: remoteStorage,
        }),
      });

      parentPort?.on("message", async (cmd: Record<string, unknown>) => {
        if (cmd.action === "release" && typeof cmd.gateId === "string") {
          const fn = gates.get(cmd.gateId);
          gates.delete(cmd.gateId);
          fn?.();
          return;
        }
        currentPlan = {
          holdGateId: typeof cmd.holdGateId === "string" ? cmd.holdGateId : undefined,
          mode: cmd.mode as "page_ok" | "page_410" | "search_hit" | "search_empty",
          label: typeof cmd.label === "string" ? cmd.label : undefined,
          callCount: 0,
        };

        try {
          if (cmd.op === "fetch") {
            const doc = await client.webFetch(String(cmd.url), {
              forceFresh: Boolean(cmd.forceFresh),
            });
            parentPort?.postMessage({
              type: "done",
              reqId: cmd.reqId,
              ok: true,
              fromCache: doc.fromCache,
              title: doc.title,
              providerCalls: currentPlan.callCount,
            });
          } else {
            const res = await client.webSearch(String(cmd.query), {
              engines: "wikipedia",
              deepReadTopN: 0,
              forceFresh: Boolean(cmd.forceFresh),
            });
            parentPort?.postMessage({
              type: "done",
              reqId: cmd.reqId,
              ok: true,
              fromCache: res.fromCache,
              titles: res.results.map((r) => r.title),
              providerCalls: currentPlan.callCount,
            });
          }
        } catch (err) {
          parentPort?.postMessage({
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
    const activeLocks = new Set<string>();
    const lockQueues = new Map<string, Array<() => void>>();

    const attachHostPort = (port: MessageChannel["port1"]): void => {
      port.on("message", (msg: { id: number; op: string; payload: unknown }) => {
        try {
          if (msg.op === "lock_acquire") {
            const { name } = msg.payload as { name: string };
            const grant = () => {
              activeLocks.add(name);
              port.postMessage({ id: msg.id, kind: "lock_acquired" });
            };
            if (!activeLocks.has(name)) {
              grant();
            } else {
              const q = lockQueues.get(name) ?? [];
              q.push(grant);
              lockQueues.set(name, q);
            }
            return;
          }
          if (msg.op === "lock_release") {
            const { name } = msg.payload as { name: string };
            const q = lockQueues.get(name);
            const next = q?.shift();
            if (next) {
              if (q && q.length === 0) lockQueues.delete(name);
              next();
            } else {
              activeLocks.delete(name);
            }
            port.postMessage({ id: msg.id, result: undefined });
            return;
          }
          if (msg.op === "get") {
            const keys = msg.payload as string | string[] | null;
            if (keys === null || keys === undefined) {
              port.postMessage({
                id: msg.id,
                result: Object.fromEntries(sharedBacking.entries()),
              });
              return;
            }
            const list = Array.isArray(keys) ? keys : [keys];
            const out: Record<string, unknown> = {};
            for (const k of list) {
              if (sharedBacking.has(k)) out[k] = structuredClone(sharedBacking.get(k));
            }
            port.postMessage({ id: msg.id, result: out });
            return;
          }
          if (msg.op === "set") {
            for (const [k, v] of Object.entries(msg.payload as Record<string, unknown>)) {
              sharedBacking.set(k, structuredClone(v));
            }
            port.postMessage({ id: msg.id, result: undefined });
            return;
          }
          if (msg.op === "remove") {
            const keys = msg.payload as string | string[];
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) sharedBacking.delete(k);
            port.postMessage({ id: msg.id, result: undefined });
          }
        } catch (err) {
          port.postMessage({
            id: msg.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    };

    const spawnWorker = () => {
      const ch = new MessageChannel();
      attachHostPort(ch.port1);
      const worker = new Worker(workerCode, {
        eval: true,
        workerData: { storagePort: ch.port2 },
        transferList: [ch.port2],
      });
      let seq = 1;
      const doneMap = new Map<number, (v: Record<string, unknown>) => void>();
      const gateMap = new Map<string, () => void>();

      worker.on("message", (msg: Record<string, unknown>) => {
        if (msg.type === "entered" && typeof msg.gateId === "string") {
          const g = gateMap.get(msg.gateId);
          gateMap.delete(msg.gateId);
          g?.();
        } else if (msg.type === "done" && typeof msg.reqId === "number") {
          const d = doneMap.get(msg.reqId);
          doneMap.delete(msg.reqId);
          d?.(msg);
        }
      });

      return {
        worker,
        port: ch.port1,
        send(cmd: Record<string, unknown>, holdGateId?: string) {
          const reqId = seq++;
          const entered = holdGateId
            ? new Promise<void>((r) => gateMap.set(holdGateId, r))
            : Promise.resolve();
          const done = new Promise<Record<string, unknown>>((r) => doneMap.set(reqId, r));
          worker.postMessage({ ...cmd, reqId, holdGateId });
          return { entered, done };
        },
        release(gateId: string) {
          worker.postMessage({ action: "release", gateId });
        },
      };
    };

    const w1 = spawnWorker();
    const w2 = spawnWorker();

    try {
      // 1. Exact Reviewer Page Probe: seed v0 -> start older v1 refresh & pause -> complete newer v2 refresh -> resume v1 -> next read MUST return v2!
      const pageUrl = "https://docs.example.org/finding1-page";
      const seedPage = await w1.send({
        op: "fetch",
        url: pageUrl,
        mode: "page_ok",
        label: "v0",
      }).done;
      expect(seedPage.title).toBe("v0");

      const slowV1 = w1.send(
        { op: "fetch", url: pageUrl, mode: "page_ok", label: "v1", forceFresh: true },
        "page_v1_gate"
      );
      await slowV1.entered;

      const fastV2 = await w2.send({
        op: "fetch",
        url: pageUrl,
        mode: "page_ok",
        label: "v2",
        forceFresh: true,
      }).done;
      expect(fastV2.title).toBe("v2");

      w1.release("page_v1_gate");
      const v1Done = await slowV1.done;
      expect(v1Done.ok).toBe(true);

      const pageReadAfter = await w2.send({
        op: "fetch",
        url: pageUrl,
        mode: "page_ok",
        label: "unexpected-live",
      }).done;
      expect(pageReadAfter.fromCache).toBe(true);
      expect(pageReadAfter.providerCalls).toBe(0);
      expect(pageReadAfter.title).toBe("v2");

      // 2. Older Page 410 deletion racing newer v3 success -> v3 survives!
      const slow410 = w1.send(
        { op: "fetch", url: pageUrl, mode: "page_410", forceFresh: true },
        "page_old_410"
      );
      await slow410.entered;

      const fastV3 = await w2.send({
        op: "fetch",
        url: pageUrl,
        mode: "page_ok",
        label: "v3",
        forceFresh: true,
      }).done;
      expect(fastV3.title).toBe("v3");

      w1.release("page_old_410");
      const old410Done = await slow410.done;
      expect(old410Done.ok).toBe(false);

      const pageAfterOld410 = await w1.send({
        op: "fetch",
        url: pageUrl,
        mode: "page_ok",
        label: "unexpected-live",
      }).done;
      expect(pageAfterOld410.fromCache).toBe(true);
      expect(pageAfterOld410.providerCalls).toBe(0);
      expect(pageAfterOld410.title).toBe("v3");

      // 3. Exact Reviewer Search Probe: seed s0 -> pause older s1 refresh -> complete newer s2 refresh -> resume s1 -> next read returns s2!
      const searchQ = "distributed consensus ordering";
      await w1.send({
        op: "search",
        query: searchQ,
        mode: "search_hit",
        label: "Search v0",
      }).done;

      const slowS1 = w1.send(
        {
          op: "search",
          query: searchQ,
          mode: "search_hit",
          label: "Search v1",
          forceFresh: true,
        },
        "search_s1_gate"
      );
      await slowS1.entered;

      const fastS2 = await w2.send({
        op: "search",
        query: searchQ,
        mode: "search_hit",
        label: "Search v2",
        forceFresh: true,
      }).done;
      expect(fastS2.titles).toEqual(["Search v2 — Wikipedia"]);

      w1.release("search_s1_gate");
      await slowS1.done;

      const searchReadAfter = await w1.send({
        op: "search",
        query: searchQ,
        mode: "search_hit",
        label: "Unexpected Live",
      }).done;
      expect(searchReadAfter.fromCache).toBe(true);
      expect(searchReadAfter.providerCalls).toBe(0);
      expect(searchReadAfter.titles).toEqual(["Search v2 — Wikipedia"]);

      // 4. Older empty search invalidation racing newer Search v3 success -> Search v3 survives!
      const slowEmptySearch = w1.send(
        { op: "search", query: searchQ, mode: "search_empty", forceFresh: true },
        "search_old_empty"
      );
      await slowEmptySearch.entered;

      await w2.send({
        op: "search",
        query: searchQ,
        mode: "search_hit",
        label: "Search v3",
        forceFresh: true,
      }).done;

      w1.release("search_old_empty");
      await slowEmptySearch.done;

      const searchAfterOldEmpty = await w2.send({
        op: "search",
        query: searchQ,
        mode: "search_hit",
        label: "Unexpected Live",
      }).done;
      expect(searchAfterOldEmpty.fromCache).toBe(true);
      expect(searchAfterOldEmpty.providerCalls).toBe(0);
      expect(searchAfterOldEmpty.titles).toEqual(["Search v3 — Wikipedia"]);
    } finally {
      w1.port.close();
      w2.port.close();
      await Promise.all([w1.worker.terminate(), w2.worker.terminate()]);
    }
  }, 20000);

  it("Ponytail Track D: performs targeted key reads on warm ChromeStorageCacheStore misses instead of repeated full-backend scans", async () => {
    const inst = createInstrumentedChromeStorage();
    const store = new ChromeStorageCacheStore({
      namespace: "track_d:",
      storage: inst.storage,
    });
    const { transport } = createFixtureTransport(() => ({
      contentType: "text/html; charset=utf-8",
      text: makeHtmlArticle("Warm Store Page", [
        "Initial warm-up document stored inside ChromeStorageCacheStore.",
      ]),
    }));
    const client = new FanoutClient({ transport, dom: sharedTestDom, cache: store });

    // First cold request runs one-time legacy upgrade + backend ID bootstrap
    await client.webFetch("https://docs.example.org/warm-1");
    inst.resetStats();

    // Warm page hit uses strictly targeted reads (0 full-backend scans)
    const warmHit = await client.webFetch("https://docs.example.org/warm-1");
    expect(warmHit.fromCache).toBe(true);
    expect(inst.stats.fullGetCalls).toBe(0);
    expect(inst.stats.targetedGetCalls).toBeGreaterThan(0);

    // Warm page miss + write uses targeted reads for all clock & worker metadata, reserving full scans strictly for variant prefix & LRU eviction (<= 2 vs 6 in v1.1.0)
    inst.resetStats();
    await client.webFetch("https://docs.example.org/warm-2");
    expect(inst.stats.fullGetCalls).toBeLessThanOrEqual(2);
    expect(inst.stats.targetedGetCalls).toBeGreaterThan(0);
  });

  it("Finding 2 (P1): isolates hybrid web+local search cache entries across independent equal-size equal-revision LocalDocumentIndex instances while supporting deliberate sharing", async () => {
    const sharedCache = new MemoryCacheStore();
    const { transport } = createFixtureTransport(() => ({
      text: JSON.stringify({ query: { search: [] } }),
    }));

    const indexA = new LocalDocumentIndex();
    indexA.indexDocument({
      title: "Amber",
      markdown: "Historic orchards flourished across the Amber valley.",
    });

    const indexB = new LocalDocumentIndex();
    indexB.indexDocument({
      title: "Blue",
      markdown: "Mountain orchards thrived beside the Blue river.",
    });

    // Both indexes have identical size === 1 and revision === 1
    expect(indexA.size).toBe(1);
    expect(indexB.size).toBe(1);
    expect(indexA.revision).toBe(indexB.revision);

    const clientA = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: sharedCache,
      localIndex: indexA,
    });
    const clientB = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: sharedCache,
      localIndex: indexB,
    });

    const resA = await clientA.webSearch("orchards", {
      engines: "wikipedia",
      deepReadTopN: 0,
      includeLocalIndex: true,
    });
    expect(resA.results.map((r) => r.title)).toEqual(["Amber"]);

    // Client B MUST return its own "Blue" document, never Client A's "Amber"!
    const resB = await clientB.webSearch("orchards", {
      engines: "wikipedia",
      deepReadTopN: 0,
      includeLocalIndex: true,
    });
    expect(resB.fromCache).toBe(false);
    expect(resB.results.map((r) => r.title)).toEqual(["Blue"]);

    // Mutating indexB invalidates Client B's hybrid search cache
    indexB.indexDocument({
      title: "Cobalt",
      markdown: "Cobalt orchards expanded along the terraced hillside orchards.",
    });
    const resBUpdated = await clientB.webSearch("orchards", {
      engines: "wikipedia",
      deepReadTopN: 0,
      includeLocalIndex: true,
    });
    expect(resBUpdated.fromCache).toBe(false);
    expect(resBUpdated.results.map((r) => r.title)).toContain("Cobalt");

    // Deliberately sharing the SAME index instance hits the shared cache
    const clientBPeer = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: sharedCache,
      localIndex: indexB,
    });
    const resPeer = await clientBPeer.webSearch("orchards", {
      engines: "wikipedia",
      deepReadTopN: 0,
      includeLocalIndex: true,
    });
    expect(resPeer.fromCache).toBe(true);
    expect(resPeer.results.map((r) => r.title)).toEqual(
      resBUpdated.results.map((r) => r.title)
    );
  });

  it("Finding 3 (P1): revalidates cached page finalUrl against active robots.txt, user-agent, private-network, allowlist, and DNS policies", async () => {
    const sharedCache = new MemoryCacheStore();
    const { transport } = createFixtureTransport((req) => {
      if (req.url === "https://public.example.org/robots.txt") {
        return {
          contentType: "text/plain; charset=utf-8",
          text: [
            "User-agent: StrictBot",
            "Disallow: /restricted",
            "",
            "User-agent: *",
            "Disallow: /admin-only",
          ].join("\n"),
        };
      }
      if (req.url === "https://public.example.org/jump-restricted") {
        return {
          contentType: "text/html; charset=utf-8",
          finalUrl: "https://public.example.org/restricted/guide",
          text: makeHtmlArticle("Restricted Redirected Guide", [
            "Content located at /restricted/guide after an upstream HTTP redirect.",
          ]),
        };
      }
      if (req.url === "https://public.example.org/jump-lan") {
        return {
          contentType: "text/html; charset=utf-8",
          finalUrl: "http://192.168.10.25/internal-doc",
          text: makeHtmlArticle("Internal LAN Document", [
            "Private network documentation cached during a LAN-enabled request.",
          ]),
        };
      }
      return { status: 404, text: "Not found" };
    });

    const client = new FanoutClient({ transport, dom: sharedTestDom, cache: sharedCache });

    // 1. Cache redirected page with robots enforcement disabled
    const cachedUnrestricted = await client.webFetch(
      "https://public.example.org/jump-restricted",
      { respectRobotsTxt: false }
    );
    expect(cachedUnrestricted.title).toBe("Restricted Redirected Guide");

    // 2. Permissive user-agent ("PermissiveBot") allows /restricted/guide and can reuse cache
    const allowedAgentHit = await client.webFetch(
      "https://public.example.org/jump-restricted",
      { respectRobotsTxt: true, robotsUserAgent: "PermissiveBot" }
    );
    expect(allowedAgentHit.fromCache).toBe(true);

    // 3. Stricter user-agent ("StrictBot") disallows finalUrl `/restricted/guide` -> MUST throw RobotsBlockedError!
    await expect(
      client.webFetch("https://public.example.org/jump-restricted", {
        respectRobotsTxt: true,
        robotsUserAgent: "StrictBot",
      })
    ).rejects.toThrow(RobotsBlockedError);

    // 4. Cache redirected private-LAN page with allowPrivateNetworks: true, then fetch with default strict SSRF -> MUST throw SsrfBlockedError!
    const lanDoc = await client.webFetch("https://public.example.org/jump-lan", {
      allowPrivateNetworks: true,
    });
    expect(lanDoc.title).toBe("Internal LAN Document");

    await expect(
      client.webFetch("https://public.example.org/jump-lan", {
        allowPrivateNetworks: false,
      })
    ).rejects.toThrow(SsrfBlockedError);

    // 5. DNS policy change (rebinding on finalUrl host) also blocks cached hit
    const rebindClient = new FanoutClient({
      transport,
      dom: sharedTestDom,
      cache: sharedCache,
      dnsLookup: async (host) =>
        host === "public.example.org" ? ["127.0.0.1"] : ["93.184.216.34"],
    });
    await expect(
      rebindClient.webFetch("https://public.example.org/jump-restricted", {
        respectRobotsTxt: false,
      })
    ).rejects.toThrow(SsrfBlockedError);
  });

  it("Finding 7 (P1): preserves last committed LocalDocumentIndex snapshot on oversized or quota-rejected saves and isolates durable snapshots from disposable LRU cache eviction", async () => {
    const inst = createInstrumentedChromeStorage();
    const store = new ChromeStorageCacheStore({
      namespace: "finding7_ns:",
      storage: inst.storage,
      maxEntries: 2,
      maxEntryBytes: 2_500,
      maxSnapshotBytes: 3_000,
      maxTotalBytes: 20_000,
    });

    const idx = new LocalDocumentIndex();
    idx.indexDocument({
      url: "https://handbook.example.org/v1",
      title: "Committed Baseline Snapshot",
      markdown: "Essential engineering runbook that must never be lost on failed save.",
    });

    // 1. Save valid baseline snapshot (below maxSnapshotBytes) and verify reload
    await idx.saveToCacheStore(store, "primary_index");
    const restored1 = new LocalDocumentIndex();
    expect(await restored1.loadFromCacheStore(store, "primary_index")).toBe(true);
    expect(restored1.size).toBe(1);
    expect(restored1.search("Essential engineering runbook").results[0].title).toBe(
      "Committed Baseline Snapshot"
    );

    // 2. Flood disposable LRU cache (maxEntries: 2) with 6 cache entries -> durable snapshot MUST survive!
    for (let i = 0; i < 6; i++) {
      await store.set({
        key: `disposable:${i}`,
        normalizedQuery: `disposable:${i}`,
        tokens: [],
        value: `payload-${i}`,
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        hits: 0,
      });
    }
    const afterLruChurn = new LocalDocumentIndex();
    expect(await afterLruChurn.loadFromCacheStore(store, "primary_index")).toBe(true);
    expect(afterLruChurn.size).toBe(1);

    // 3. Add a large document pushing snapshot above maxSnapshotBytes (3,000 bytes) -> save MUST reject AND baseline remains recoverable!
    idx.indexDocument({
      url: "https://handbook.example.org/huge",
      title: "Oversized Addition",
      markdown: "X".repeat(6_000),
    });
    await expect(idx.saveToCacheStore(store, "primary_index")).rejects.toThrow(
      /exceeds storage limit/i
    );

    const recoveredAfterOversize = new LocalDocumentIndex();
    expect(await recoveredAfterOversize.loadFromCacheStore(store, "primary_index")).toBe(
      true
    );
    expect(recoveredAfterOversize.size).toBe(1);
    expect(
      recoveredAfterOversize.search("Essential engineering runbook").results[0].title
    ).toBe("Committed Baseline Snapshot");

    // 4. Simulate storage quota write rejection on an otherwise within-limit update -> rejects AND previous snapshot survives!
    const smallUpdateIdx = new LocalDocumentIndex();
    smallUpdateIdx.indexDocument({
      url: "https://handbook.example.org/v2",
      title: "Second Valid Snapshot",
      markdown: "Small update within byte limit.",
    });
    inst.setRejectWrites("QUOTA_BYTES quota exceeded");
    await expect(smallUpdateIdx.saveToCacheStore(store, "primary_index")).rejects.toThrow(
      /QUOTA_BYTES/
    );
    inst.setRejectWrites(null);

    const recoveredAfterQuotaError = new LocalDocumentIndex();
    expect(
      await recoveredAfterQuotaError.loadFromCacheStore(store, "primary_index")
    ).toBe(true);
    expect(recoveredAfterQuotaError.size).toBe(1);
    expect(
      recoveredAfterQuotaError.search("Essential engineering runbook").results[0].title
    ).toBe("Committed Baseline Snapshot");
  });

  it("Finding 8 (P1): preserves complete indexed documents when truncated reads arrive across webFetch, deep webSearch, and webCrawl, and tracks truncated crawl pages explicitly", async () => {
    let returnTruncated = false;
    let docRevision = 1;

    const { transport } = createFixtureTransport((req) => {
      if (req.url.includes("wikipedia.org")) {
        return {
          text: JSON.stringify({
            query: {
              search: [
                {
                  pageid: 9,
                  title: "Telemetry Spec",
                  snippet: "Telemetry specification",
                },
              ],
            },
          }),
        };
      }
      if (req.url === "https://docs.example.org/partial-only") {
        return {
          contentType: "text/html; charset=utf-8",
          truncated: true,
          text: makeHtmlArticle("Newly Encountered Partial Doc", [
            "Opening paragraph present before byte cap cutoff.",
          ]),
        };
      }
      if (returnTruncated) {
        return {
          contentType: "text/html; charset=utf-8",
          truncated: true,
          text: makeHtmlArticle("Complete Telemetry Guide", [
            "Opening summary only; cut off before the ending section.",
          ]),
        };
      }
      const endingPhrase =
        docRevision === 1
          ? "zebrafish telemetry finale"
          : "quasar navigation epilogue";
      return {
        contentType: "text/html; charset=utf-8",
        truncated: false,
        text: makeHtmlArticle(`Complete Telemetry Guide v${docRevision}`, [
          "Comprehensive telemetry guide body covering architecture and protocols.",
          `Distinctive final verification phrase: ${endingPhrase}.`,
        ]),
      };
    });

    const localIndex = new LocalDocumentIndex();
    const client = new FanoutClient({
      transport,
      dom: sharedTestDom,
      localIndex,
      autoIndexFetchedPages: true,
    });

    // 1. Index full document via webFetch and confirm distinctive final phrase is searchable
    const fullDoc = await client.webFetch("https://docs.example.org/telemetry");
    expect(fullDoc.truncated).toBe(false);
    expect(localIndex.search("zebrafish telemetry finale").results).toHaveLength(1);

    // 2. Force a truncated webFetch refresh -> MUST NOT clobber the complete indexed copy!
    returnTruncated = true;
    const partialDoc = await client.webFetch("https://docs.example.org/telemetry", {
      forceFresh: true,
    });
    expect(partialDoc.truncated).toBe(true);
    expect(localIndex.search("zebrafish telemetry finale").results).toHaveLength(1);

    // 3. Direct LocalDocumentIndex.indexFetchedDocument with a truncated doc also preserves existing complete doc
    localIndex.indexFetchedDocument(partialDoc);
    expect(localIndex.search("zebrafish telemetry finale").results).toHaveLength(1);

    // 4. Crawl encountering a truncated page reports truncatedPages === 1 and page.truncated === true and skips default autoIndex clobbering
    const crawlPartial = await client.webCrawl("https://docs.example.org/telemetry", {
      maxPages: 1,
      maxDepth: 0,
      forceFresh: true,
      respectRobotsTxt: false,
      autoIndex: true,
    });
    expect(crawlPartial.truncatedPages).toBe(1);
    expect(crawlPartial.pages[0].truncated).toBe(true);
    expect(localIndex.search("zebrafish telemetry finale").results).toHaveLength(1);

    // Newly encountered truncated page is NOT auto-indexed by default
    const freshPartial = await client.webFetch("https://docs.example.org/partial-only");
    expect(freshPartial.truncated).toBe(true);
    expect(localIndex.getDocument("https://docs.example.org/partial-only")).toBeNull();

    // 5. Later complete revision DOES replace the previous complete copy (distinctive v1 token "zebrafish" disappears while v2 token "quasar" appears)
    returnTruncated = false;
    docRevision = 2;
    const updatedFull = await client.webFetch("https://docs.example.org/telemetry", {
      forceFresh: true,
    });
    expect(updatedFull.truncated).toBe(false);
    expect(localIndex.search("zebrafish").results).toHaveLength(0);
    expect(localIndex.search("quasar navigation epilogue").results).toHaveLength(1);
  });

  it("Finding 12 (P2): rejects one-sided content-token similarity shortcuts on constrained queries in both directions while keeping matching constraint-only and genuine paraphrases", async () => {
    const sigQuotedOnly = extractQuerySignatureTokens('"project"');
    const sigQuotedPlusTerm = extractQuerySignatureTokens('"project" economics');
    expect(computeParaphraseSimilarity(sigQuotedOnly, sigQuotedPlusTerm)).toBe(0);
    expect(computeParaphraseSimilarity(sigQuotedPlusTerm, sigQuotedOnly)).toBe(0);

    const sigSiteOnly = extractQuerySignatureTokens("site:docs.example.org");
    const sigSitePlusTerm = extractQuerySignatureTokens("site:docs.example.org telescope");
    expect(computeParaphraseSimilarity(sigSiteOnly, sigSitePlusTerm)).toBe(0);
    expect(computeParaphraseSimilarity(sigSitePlusTerm, sigSiteOnly)).toBe(0);

    // Matching constraint-only queries remain equivalent (score 1.0)
    expect(
      computeParaphraseSimilarity(
        extractQuerySignatureTokens("site:docs.example.org"),
        extractQuerySignatureTokens("site:docs.example.org")
      )
    ).toBe(1);

    // End-to-end webSearch cache verification: more specific query MUST contact provider
    const { transport, calls } = createFixtureTransport((req) => {
      const q = new URL(req.url).searchParams.get("srsearch") ?? "";
      return {
        text: JSON.stringify({
          query: {
            search: [{ pageid: 1, title: `Result for ${q}`, snippet: `Snippet for ${q}` }],
          },
        }),
      };
    });
    const client = new FanoutClient({ transport, dom: sharedTestDom });

    const r1 = await client.webSearch("site:docs.example.org", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(r1.fromCache).toBe(false);

    const r2 = await client.webSearch("site:docs.example.org telescope", {
      engines: "wikipedia",
      deepReadTopN: 0,
    });
    expect(r2.fromCache).toBe(false);
    expect(calls).toHaveLength(2);
    expect(r2.results[0].title).toContain("telescope");
  });

  it("Finding 13 (P2): preserves canonical local:// identities across multiple save/load cycles and validates loadSerialized all-or-nothing without destroying active data", async () => {
    const store = new MemoryCacheStore();
    const idx = new LocalDocumentIndex();

    const genDoc = idx.indexDocument({
      title: "Amber Runbook",
      markdown: "Generated local slug document for persistence round-trips.",
      tags: ["ops", "amber"],
    });
    const explicitDoc = idx.indexDocument({
      id: "custom-architecture-note",
      title: "Explicit Local ID Note",
      markdown: "Document with caller-provided local ID.",
      tags: ["arch"],
    });
    const httpDoc = idx.indexDocument({
      url: "https://docs.example.org/guide",
      title: "HTTP Guide",
      markdown: "Standard HTTPS URL document in the same index.",
      tags: ["web"],
    });

    expect(genDoc.url).toBe("local://amber-runbook");
    expect(explicitDoc.url).toBe("local://custom-architecture-note");
    expect(httpDoc.url).toBe("https://docs.example.org/guide");

    // Perform 3 consecutive save -> load cycles; local:// URLs must NEVER double-prefix to local://local://...
    let current = idx;
    for (let cycle = 1; cycle <= 3; cycle++) {
      await current.saveToCacheStore(store, "cycle_snap");
      const next = new LocalDocumentIndex();
      expect(await next.loadFromCacheStore(store, "cycle_snap")).toBe(true);
      expect(next.size).toBe(3);

      const urls = next
        .listDocuments()
        .map((d) => d.url)
        .sort();
      expect(urls).toEqual([
        "https://docs.example.org/guide",
        "local://amber-runbook",
        "local://custom-architecture-note",
      ]);
      for (const d of next.listDocuments()) {
        expect(d.url.startsWith("local://local://")).toBe(false);
        expect(d.canonicalUrl.startsWith("local://local://")).toBe(false);
      }
      current = next;
    }

    // All-or-nothing loadSerialized: malformed 2nd record MUST throw AND leave all 3 existing docs intact & searchable!
    const malformedPayload = {
      version: 1,
      exportedAt: Date.now(),
      documents: [
        {
          id: "local://valid-temp",
          url: "local://valid-temp",
          canonicalUrl: "local://valid-temp",
          title: "Valid First Record",
          markdown: "Should never partially commit.",
          indexedAt: Date.now(),
        },
        {
          id: "broken-second-record",
          url: "local://broken",
          // Missing required string `title` and `markdown`
          title: 12345,
          markdown: null,
        },
      ],
    } as unknown as ReturnType<LocalDocumentIndex["serialize"]>;

    expect(() => current.loadSerialized(malformedPayload)).toThrow();
    expect(current.size).toBe(3);
    expect(current.search("Generated local slug document").results[0]?.url).toBe(
      "local://amber-runbook"
    );
    expect(current.search("Document with caller-provided local ID", { tags: ["arch"] }).results[0]?.url).toBe(
      "local://custom-architecture-note"
    );
    expect(current.search("Standard HTTPS URL document", { tags: ["web"] }).results[0]?.url).toBe(
      "https://docs.example.org/guide"
    );
  });

  it("Finding 24 (P3) & Ponytail Track E: finds exact and token single-character Latin ('C', 'R') and CJK ('本' -> '本日') documents while excluding unrelated control documents", () => {
    const idx = new LocalDocumentIndex();
    idx.indexDocument({
      url: "https://lang.example.org/c",
      title: "C",
      markdown: "Systems programming language created by Dennis Ritchie.",
    });
    idx.indexDocument({
      url: "https://lang.example.org/r",
      title: "R",
      markdown: "Statistical computing and graphics programming environment.",
    });
    idx.indexDocument({
      url: "https://jp.example.org/today",
      title: "本日のリリースノート",
      markdown: "本日の更新内容とメンテナンス予定について説明します。",
    });
    idx.indexDocument({
      url: "https://control.example.org/control",
      title: "Control Systems Engineering",
      markdown: "Architecture and feedback regulation for industrial robotics.",
    });

    const cHits = idx.search("C");
    expect(cHits.results.map((r) => r.title)).toEqual(["C"]);

    const rHits = idx.search("R");
    expect(rHits.results.map((r) => r.title)).toEqual(["R"]);

    const kanjiSingleHits = idx.search("本");
    expect(kanjiSingleHits.results.map((r) => r.url)).toEqual([
      "https://jp.example.org/today",
    ]);

    const kanjiMultiHits = idx.search("本日");
    expect(kanjiMultiHits.results.map((r) => r.url)).toEqual([
      "https://jp.example.org/today",
    ]);
  });
});
