import {
  IsomorphicDomParser,
  type ChromeStorageAreaLike,
  type FetchTransport,
  type TransportRequest,
  type TransportResponse,
} from "../../src/index.js";

export const sharedTestDom = await IsomorphicDomParser.create();

export interface MockTransportReply {
  ok?: boolean;
  status?: number;
  statusText?: string;
  finalUrl?: string;
  contentType?: string;
  headers?: Record<string, string>;
  text?: string;
  truncated?: boolean;
  byteLength?: number;
  elapsedMs?: number;
}

export function createFixtureTransport(
  handler: (req: TransportRequest) => MockTransportReply | Promise<MockTransportReply>
): {
  transport: FetchTransport;
  calls: string[];
  requests: TransportRequest[];
} {
  const calls: string[] = [];
  const requests: TransportRequest[] = [];

  const transport: FetchTransport = {
    name: "fixture-transport",
    async request(req: TransportRequest): Promise<TransportResponse> {
      if (req.signal?.aborted) {
        throw req.signal.reason instanceof Error
          ? req.signal.reason
          : new Error("Transport request aborted");
      }
      calls.push(req.url);
      requests.push(req);
      const reply = await handler(req);
      const status = reply.status ?? 200;
      const text = reply.text ?? "";
      return {
        ok: reply.ok ?? (status >= 200 && status < 300),
        status,
        statusText: reply.statusText ?? (status === 200 ? "OK" : `HTTP ${status}`),
        finalUrl: reply.finalUrl ?? req.url,
        contentType: reply.contentType ?? "application/json; charset=utf-8",
        headers: reply.headers ?? {},
        text,
        truncated: reply.truncated ?? false,
        byteLength: reply.byteLength ?? Buffer.byteLength(text, "utf8"),
        elapsedMs: reply.elapsedMs ?? 2,
      };
    },
  };

  return { transport, calls, requests };
}

export function makeHtmlArticle(
  title: string,
  paragraphs: string[],
  extraBodyHtml = ""
): string {
  const body = paragraphs.map((p) => `<p>${p}</p>`).join("\n");
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${title}</title></head>
<body>
  <main>
    <article>
      <h1>${title}</h1>
      ${body}
      ${extraBodyHtml}
    </article>
  </main>
</body>
</html>`;
}

export interface InstrumentedStorageArea {
  storage: ChromeStorageAreaLike;
  backing: Map<string, unknown>;
  stats: {
    fullGetCalls: number;
    targetedGetCalls: number;
    setCalls: number;
    removeCalls: number;
  };
  resetStats(): void;
  setRejectWrites(rejectMessage: string | null): void;
}

export function createInstrumentedChromeStorage(
  initial?: Record<string, unknown>
): InstrumentedStorageArea {
  const backing = new Map<string, unknown>(Object.entries(initial ?? {}));
  let rejectMessage: string | null = null;
  const stats = {
    fullGetCalls: 0,
    targetedGetCalls: 0,
    setCalls: 0,
    removeCalls: 0,
  };

  const storage: ChromeStorageAreaLike = {
    async get(keys?: string | string[] | null): Promise<Record<string, unknown>> {
      if (keys === null || keys === undefined) {
        stats.fullGetCalls += 1;
        const out: Record<string, unknown> = {};
        for (const [k, v] of backing.entries()) {
          out[k] = structuredClone(v);
        }
        return out;
      }
      stats.targetedGetCalls += 1;
      const keyList = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of keyList) {
        if (backing.has(k)) {
          out[k] = structuredClone(backing.get(k));
        }
      }
      return out;
    },
    async set(items: Record<string, unknown>): Promise<void> {
      stats.setCalls += 1;
      if (rejectMessage) {
        throw new Error(rejectMessage);
      }
      for (const [k, v] of Object.entries(items)) {
        backing.set(k, structuredClone(v));
      }
    },
    async remove(keys: string | string[]): Promise<void> {
      stats.removeCalls += 1;
      const keyList = Array.isArray(keys) ? keys : [keys];
      for (const k of keyList) {
        backing.delete(k);
      }
    },
  };

  return {
    storage,
    backing,
    stats,
    resetStats() {
      stats.fullGetCalls = 0;
      stats.targetedGetCalls = 0;
      stats.setCalls = 0;
      stats.removeCalls = 0;
    },
    setRejectWrites(msg: string | null) {
      rejectMessage = msg;
    },
  };
}
