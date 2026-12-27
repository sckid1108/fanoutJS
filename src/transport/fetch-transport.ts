import { FANOUT_USER_AGENT } from "../version.js";
import { RedirectNotFollowedError } from "../errors.js";
import {
  isIpLiteralHostname,
  resolveAndValidateConnectAddress,
  SsrfBlockedError,
  verifySafePublicHttpUrl,
  type SsrfValidationOptions,
} from "../security/ssrf-guard.js";
import type { FetchTransport, TransportRequest, TransportResponse } from "../types.js";

export function extractCharsetFromContentType(contentType: string): string {
  const match = contentType.match(
    /(?:^|;)\s*charset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s;"']+))/i
  );
  const raw = (match?.[1] ?? match?.[2] ?? match?.[3] ?? "")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .toLowerCase();
  return raw || "utf-8";
}

const DEFAULT_USER_AGENT = FANOUT_USER_AGENT;

function decodeBody(bytes: Uint8Array, type: string): string {
  let charset = extractCharsetFromContentType(type);
  if (bytes[0] === 0xff && bytes[1] === 0xfe) charset = "utf-16le";
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) charset = "utf-16be";
  else if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) charset = "utf-8";
  else if (!/;\s*charset\s*=/i.test(type)) {
    const head = new TextDecoder().decode(bytes.subarray(0, 1024));
    const xml = head.match(/^\s*<\?xml\s+[^?>]*\bencoding\s*=\s*["']([a-z0-9._-]+)["']/i);
    if (xml) charset = xml[1];
    else if (/html/i.test(type)) charset = head.match(/<meta\b[^>]*?\bcharset\s*=\s*["']?([a-z0-9._-]+)/i)?.[1] ?? charset;
  }
  try { return new TextDecoder(charset).decode(bytes); }
  catch { return new TextDecoder().decode(bytes); }
}

function raceWithAbortSignal<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error("Request aborted")
    );
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(signal.reason instanceof Error ? signal.reason : new Error("Request aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (val) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(err);
      }
    );
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function isBrowserWindowContext(): boolean {
  return typeof window !== "undefined" && typeof window.document !== "undefined";
}

function isNodeRuntime(): boolean {
  const proc = (globalThis as unknown as { process?: { versions?: { node?: string } } })
    .process;
  return Boolean(proc?.versions?.node) && !isBrowserWindowContext();
}

/**
 * Browsers disallow setting forbidden headers like `User-Agent` on `fetch()`,
 * whereas Node/Bun/Deno/txiki allow it.
 */
function sanitizeHeaders(input?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {
    Accept:
      "text/html,application/xhtml+xml,application/xml;q=0.9,application/json;q=0.8,*/*;q=0.7",
    "Accept-Language": "en-US,en;q=0.9",
    ...input,
  };
  if (!isBrowserWindowContext() && !out["User-Agent"] && !out["user-agent"]) {
    out["User-Agent"] = DEFAULT_USER_AGENT;
  } else if (isBrowserWindowContext()) {
    delete out["User-Agent"];
    delete out["user-agent"];
  }
  return out;
}

function stripCrossOriginSensitiveHeaders(
  headers: Record<string, string>,
  fromUrl: string,
  toUrl: string
): Record<string, string> {
  try {
    const a = new URL(fromUrl);
    const b = new URL(toUrl);
    if (a.origin === b.origin) return headers;
  } catch {
    // strip on malformed
  }
  const copy = { ...headers };
  for (const k of Object.keys(copy)) {
    const lower = k.toLowerCase();
    if (lower === "authorization" || lower === "cookie" || lower === "proxy-authorization") {
      delete copy[k];
    }
  }
  return copy;
}

export interface PinnedConnectionRequest {
  url: string;
  parsedUrl: URL;
  pinnedAddress?: string;
  pinnedFamily?: 4 | 6;
  validatedAddresses?: Array<{ address: string; family: 4 | 6 }>;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  maxBytes: number;
  signal: AbortSignal;
}

export interface PinnedConnectionRawResponse {
  status: number;
  statusText: string;
  headers: Record<string, string>;
  finalUrl?: string;
  bodyBytes: Uint8Array;
  truncated: boolean;
}

export type PinnedConnectAdapter = (
  req: PinnedConnectionRequest
) => Promise<PinnedConnectionRawResponse>;

interface NodeNetRuntime {
  dnsLookupAll(hostname: string): Promise<string[]>;
  connectPinned: PinnedConnectAdapter;
}

let cachedNodeNetRuntimePromise: Promise<NodeNetRuntime | null> | null = null;

function loadNodePinnedRuntime(): Promise<NodeNetRuntime | null> {
  if (!isNodeRuntime()) {
    return Promise.resolve(null);
  }
  if (!cachedNodeNetRuntimePromise) {
    cachedNodeNetRuntimePromise = (async (): Promise<NodeNetRuntime | null> => {
      try {
        const importDynamic = (spec: string): Promise<Record<string, unknown>> =>
          import(/* @vite-ignore */ spec) as Promise<Record<string, unknown>>;

        const [dnsMod, httpMod, httpsMod, zlibMod] = await Promise.all([
          importDynamic("node:dns/promises"),
          importDynamic("node:http"),
          importDynamic("node:https"),
          importDynamic("node:zlib"),
        ]);

        const dnsLookupFn = dnsMod.lookup as (
          hostname: string,
          opts: { all: true; verbatim: true }
        ) => Promise<Array<{ address: string; family: number }>>;

        const httpRequest = httpMod.request as typeof import("node:http").request;
        const httpsRequest = httpsMod.request as typeof import("node:https").request;
        const createGunzip = zlibMod.createGunzip as typeof import("node:zlib").createGunzip;
        const createInflate = zlibMod.createInflate as typeof import("node:zlib").createInflate;
        const createBrotliDecompress =
          zlibMod.createBrotliDecompress as typeof import("node:zlib").createBrotliDecompress;

        const connectPinned: PinnedConnectAdapter = (pReq) =>
          new Promise<PinnedConnectionRawResponse>((resolve, reject) => {
            if (pReq.signal.aborted) {
              reject(pReq.signal.reason ?? new Error("Request aborted"));
              return;
            }

            const isHttps = pReq.parsedUrl.protocol === "https:";
            const reqFn = isHttps ? httpsRequest : httpRequest;
            const unbracketedHost = pReq.parsedUrl.hostname
              .replace(/^\[|\]$/g, "")
              .replace(/\.+$/, "");
            const isLiteral = isIpLiteralHostname(unbracketedHost) !== null;

            const outgoingHeaders: Record<string, string> = {
              "Accept-Encoding": "gzip, deflate, br",
              ...pReq.headers,
              Host: pReq.parsedUrl.host,
            };
            if (pReq.body !== undefined && !outgoingHeaders["Content-Length"] && !outgoingHeaders["content-length"]) {
              outgoingHeaders["Content-Length"] = String(
                new TextEncoder().encode(pReq.body).byteLength
              );
            }

            const clientReq = reqFn(
              {
                protocol: pReq.parsedUrl.protocol,
                hostname: unbracketedHost,
                port: pReq.parsedUrl.port || (isHttps ? 443 : 80),
                path: `${pReq.parsedUrl.pathname || "/"}${pReq.parsedUrl.search}`,
                method: pReq.method,
                headers: outgoingHeaders,
                servername: isHttps && !isLiteral ? unbracketedHost : undefined,
                ...{ autoSelectFamily: true },
                lookup: pReq.pinnedAddress
                  ? (_host, lookupOpts, cb) => {
                      const fam =
                        pReq.pinnedFamily ?? (pReq.pinnedAddress!.includes(":") ? 6 : 4);
                      const wantsAll =
                        typeof lookupOpts === "object" &&
                        lookupOpts !== null &&
                        Boolean((lookupOpts as { all?: boolean }).all);
                      if (wantsAll) {
                        (
                          cb as unknown as (
                            err: NodeJS.ErrnoException | null,
                            addrs: Array<{ address: string; family: number }>
                          ) => void
                        )(null, pReq.validatedAddresses ?? [{ address: pReq.pinnedAddress!, family: fam }]);
                      } else {
                        cb(null, pReq.pinnedAddress!, fam);
                      }
                    }
                  : undefined,
              },
              (res) => {
                const headers: Record<string, string> = {};
                for (const [k, val] of Object.entries(res.headers)) {
                  if (Array.isArray(val)) {
                    headers[k.toLowerCase()] = val.join(", ");
                  } else if (typeof val === "string") {
                    headers[k.toLowerCase()] = val;
                  }
                }

                const status = res.statusCode ?? 200;
                const statusText = res.statusMessage ?? "";

                // Do not read body on redirect responses; caller inspects Location header
                if (REDIRECT_STATUSES.has(status) && headers.location) {
                  pReq.signal.removeEventListener("abort", onAbort);
                  resolve({
                    status,
                    statusText,
                    headers,
                    finalUrl: pReq.url,
                    bodyBytes: new Uint8Array(0),
                    truncated: false,
                  });
                  clientReq.destroy();
                  return;
                }

                const encoding = (headers["content-encoding"] ?? "").trim().toLowerCase();
                let stream: NodeJS.ReadableStream = res;
                if (encoding === "gzip" || encoding === "x-gzip") {
                  const gunzip = createGunzip();
                  res.pipe(gunzip);
                  stream = gunzip;
                } else if (encoding === "deflate") {
                  const inflate = createInflate();
                  res.pipe(inflate);
                  stream = inflate;
                } else if (encoding === "br") {
                  const brotli = createBrotliDecompress();
                  res.pipe(brotli);
                  stream = brotli;
                }

                if (stream !== res) {
                  res.on("error", (err) => (stream as unknown as import("node:stream").Duplex).destroy(err));
                }

                const chunks: Uint8Array[] = [];
                let totalBytes = 0;
                let truncated = false;
                let settled = false;

                const finishSuccess = (): void => {
                  if (settled) return;
                  settled = true;
                  pReq.signal.removeEventListener("abort", onAbort);
                  const merged = new Uint8Array(totalBytes);
                  let offset = 0;
                  for (const c of chunks) {
                    merged.set(c, offset);
                    offset += c.byteLength;
                  }
                  resolve({
                    status,
                    statusText,
                    headers,
                    finalUrl: pReq.url,
                    bodyBytes: merged,
                    truncated,
                  });
                };

                stream.on("data", (chunk: Uint8Array) => {
                  if (settled) return;
                  const bytes =
                    chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
                  if (totalBytes + bytes.byteLength > pReq.maxBytes) {
                    const keep = pReq.maxBytes - totalBytes;
                    if (keep > 0) {
                      chunks.push(bytes.subarray(0, keep));
                      totalBytes += keep;
                    }
                    truncated = true;
                    finishSuccess();
                    clientReq.destroy();
                    return;
                  }
                  chunks.push(bytes);
                  totalBytes += bytes.byteLength;
                });

                stream.on("end", finishSuccess);
                stream.on("close", () => {
                  if (truncated) finishSuccess();
                });
                stream.on("error", (err: Error) => {
                  if (settled) return;
                  settled = true;
                  pReq.signal.removeEventListener("abort", onAbort);
                  reject(err);
                });
              }
            );

            const onAbort = (): void => {
              clientReq.destroy(
                pReq.signal.reason instanceof Error
                  ? pReq.signal.reason
                  : new Error("Request aborted")
              );
            };
            pReq.signal.addEventListener("abort", onAbort, { once: true });

            clientReq.on("error", (err) => {
              pReq.signal.removeEventListener("abort", onAbort);
              reject(err);
            });

            if (pReq.body !== undefined) {
              clientReq.write(pReq.body);
            }
            clientReq.end();
          });

        return {
          async dnsLookupAll(hostname: string): Promise<string[]> {
            const records = await dnsLookupFn(hostname, { all: true, verbatim: true });
            return records.map((r) => r.address);
          },
          connectPinned,
        };
      } catch {
        return null;
      }
    })();
  }
  return cachedNodeNetRuntimePromise;
}

export interface NativeFetchTransportOptions extends SsrfValidationOptions {
  maxRedirects?: number;
  /**
   * Optional low-level connection adapter receiving the validated `pinnedAddress` selected
   * at connection time so DNS resolution and socket connection are bound to the same IP.
   */
  pinnedConnectAdapter?: PinnedConnectAdapter;
  /**
   * Automatically use Node.js's connection-pinned `http`/`https` + `dns.lookup` adapter when
   * running in Node without a caller-supplied custom `fetch` implementation (default: true).
   */
  useNodePinnedTransport?: boolean;
}

/**
 * Native HTTP(S) transport with streaming max-byte cutoff, AbortController timeout,
 * hop-by-hop manual redirect validation (rejecting uninspectable browser `opaqueredirect` responses),
 * and connection-time DNS resolution & IP pinning in Node.js (preserving TLS SNI hostname verification).
 *
 * Runtime guarantees:
 * - Node.js (`useNodePinnedTransport: true` default): Resolves DNS once per hop, validates every
 *   candidate A/AAAA record against active SSRF policy, and pins the outbound socket to the validated IP
 *   while preserving TLS SNI & X.509 certificate hostname checks.
 * - Browser / Manifest V3 Extension: Uses `fetch(..., { redirect: "manual" })`; syntactic private/reserved
 *   targets and opaque redirects (`type === "opaqueredirect"`) are rejected before any redirect target is contacted,
 *   while DNS resolution for non-redirected public domains is governed by the browser network stack.
 * - Custom `fetch` / `pinnedConnectAdapter`: Uses manual hop-by-hop redirect validation and pins resolved
 *   addresses whenever `dnsLookup` + `pinnedConnectAdapter` are supplied.
 */
export class NativeFetchTransport implements FetchTransport {
  public readonly name = "native-fetch";
  public readonly supportsRedirectHooks = true;
  private readonly fetchImpl?: typeof fetch;
  private readonly hasCustomFetch: boolean;
  private readonly options: NativeFetchTransportOptions;

  constructor(
    customFetchOrOptions?: typeof fetch | NativeFetchTransportOptions,
    options?: NativeFetchTransportOptions
  ) {
    const isFn = typeof customFetchOrOptions === "function";
    const resolvedOpts = isFn
      ? options
      : (customFetchOrOptions as NativeFetchTransportOptions | undefined) ?? options;
    this.hasCustomFetch = isFn;
    const fn = (isFn ? customFetchOrOptions : undefined) ?? globalThis.fetch;
    if (!resolvedOpts?.pinnedConnectAdapter && typeof fn !== "function") {
      throw new Error("Global fetch() is unavailable; provide a custom fetch implementation.");
    }
    this.fetchImpl = typeof fn === "function" ? fn.bind(globalThis) : undefined;
    this.options = {
      blockPrivateNetworks: resolvedOpts?.blockPrivateNetworks ?? true,
      allowedHosts: resolvedOpts?.allowedHosts,
      dnsLookup: resolvedOpts?.dnsLookup,
      maxRedirects: resolvedOpts?.maxRedirects ?? 10,
      pinnedConnectAdapter: resolvedOpts?.pinnedConnectAdapter,
      useNodePinnedTransport: resolvedOpts?.useNodePinnedTransport ?? !isFn,
    };
  }

  async request(req: TransportRequest): Promise<TransportResponse> {
    if (req.signal?.aborted) {
      throw req.signal.reason instanceof Error
        ? req.signal.reason
        : new Error("Request aborted");
    }

    const timeoutMs = req.timeoutMs ?? 8000;
    const maxBytes = req.maxBytes ?? 2 * 1024 * 1024;
    const maxRedirects = Math.max(0, this.options.maxRedirects ?? 10);
    const effectiveBlockPrivate =
      req.allowPrivateNetworks === true
        ? false
        : this.options.blockPrivateNetworks !== false;

    // Start total wall-clock timer and abort listener BEFORE DNS resolution or runtime loading (R07)
    const startedAt = Date.now();
    const controller = new AbortController();
    const onExternalAbort = (): void => {
      controller.abort(
        req.signal?.reason instanceof Error ? req.signal.reason : new Error("Request aborted")
      );
    };
    req.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const timer = setTimeout(
      () => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)),
      timeoutMs
    );

    try {
      const nodeRuntime =
        !this.options.pinnedConnectAdapter && this.options.useNodePinnedTransport
          ? await raceWithAbortSignal(loadNodePinnedRuntime(), controller.signal)
          : null;

      const activeConnectAdapter =
        this.options.pinnedConnectAdapter ??
        (!this.hasCustomFetch ? nodeRuntime?.connectPinned : undefined);

      const activeDnsLookup =
        this.options.dnsLookup ??
        (activeConnectAdapter && nodeRuntime ? nodeRuntime.dnsLookupAll : undefined);

      const ssrfOpts: SsrfValidationOptions = {
        blockPrivateNetworks: effectiveBlockPrivate,
        allowedHosts: this.options.allowedHosts,
        dnsLookup: activeDnsLookup,
      };

      let currentTarget = await raceWithAbortSignal(
        resolveAndValidateConnectAddress(req.url, ssrfOpts),
        controller.signal
      );
      let currentMethod: "GET" | "POST" = req.method ?? "GET";
      let currentBody: string | undefined = req.body;
      let currentHeaders = sanitizeHeaders(req.headers);

      let redirectsFollowed = 0;

      if (activeConnectAdapter) {
        while (true) {
          const rawRes = await raceWithAbortSignal(
            activeConnectAdapter({
              url: currentTarget.safeHref,
              parsedUrl: currentTarget.parsedUrl,
              pinnedAddress: currentTarget.pinnedAddress,
              pinnedFamily: currentTarget.pinnedFamily,
              validatedAddresses: currentTarget.validatedAddresses,
              method: currentMethod,
              headers: currentHeaders,
              body: currentBody,
              maxBytes,
              signal: controller.signal,
            }),
            controller.signal
          );

          if (REDIRECT_STATUSES.has(rawRes.status)) {
            const location = rawRes.headers.location?.trim();
            if (location) {
              redirectsFollowed += 1;
              if (redirectsFollowed > maxRedirects) {
                throw new Error(
                  `Maximum redirects (${maxRedirects}) exceeded fetching ${req.url}`
                );
              }
              const resolvedNext = new URL(location, currentTarget.safeHref).href;
              const nextTarget = await raceWithAbortSignal(
                resolveAndValidateConnectAddress(resolvedNext, ssrfOpts),
                controller.signal
              );
              if (req.onRedirectHop) {
                await raceWithAbortSignal(
                  Promise.resolve(req.onRedirectHop(nextTarget.safeHref, redirectsFollowed)),
                  controller.signal
                );
              }
              currentHeaders = stripCrossOriginSensitiveHeaders(
                currentHeaders,
                currentTarget.safeHref,
                nextTarget.safeHref
              );
              if (
                rawRes.status === 303 ||
                ((rawRes.status === 301 || rawRes.status === 302) && currentMethod === "POST")
              ) {
                currentMethod = "GET";
                currentBody = undefined;
              }
              currentTarget = nextTarget;
              continue;
            }
          }

          const finalUrl = rawRes.finalUrl || currentTarget.safeHref;
          if (finalUrl !== currentTarget.safeHref) {
            await raceWithAbortSignal(
              verifySafePublicHttpUrl(finalUrl, ssrfOpts),
              controller.signal
            );
          }
          const contentType = rawRes.headers["content-type"] ?? "";
          const text = decodeBody(rawRes.bodyBytes, contentType);
          return {
            ok: rawRes.status >= 200 && rawRes.status < 300,
            status: rawRes.status,
            statusText: rawRes.statusText,
            finalUrl,
            contentType,
            headers: rawRes.headers,
            text,
            truncated: rawRes.truncated,
            byteLength: rawRes.bodyBytes.byteLength,
            elapsedMs: Date.now() - startedAt,
          };
        }
      }

      // Fetch-based execution (custom `fetch` or browser runtime) — ALWAYS uses `redirect: "manual"`
      // so browsers never silently follow redirects to private/disallowed destinations prior to validation.
      let response!: Response;
      while (true) {
        response = await raceWithAbortSignal(
          this.fetchImpl!(currentTarget.safeHref, {
            method: currentMethod,
            headers: currentHeaders,
            body: currentBody,
            redirect: "manual",
            signal: controller.signal,
          }),
          controller.signal
        );

        if (
          response.type === "opaqueredirect" ||
          (response.status === 0 && !response.ok)
        ) {
          throw new RedirectNotFollowedError(currentTarget.safeHref);
        }

        if (REDIRECT_STATUSES.has(response.status)) {
          const location = response.headers.get("location")?.trim();
          if (!location) {
            break;
          }
          try {
            await response.body?.cancel();
          } catch {
            // ignore body cancel
          }
          redirectsFollowed += 1;
          if (redirectsFollowed > maxRedirects) {
            throw new Error(`Maximum redirects (${maxRedirects}) exceeded fetching ${req.url}`);
          }
          const resolvedNext = new URL(location, currentTarget.safeHref).href;
          const nextTarget = await raceWithAbortSignal(
            resolveAndValidateConnectAddress(resolvedNext, ssrfOpts),
            controller.signal
          );
          if (req.onRedirectHop) {
            await raceWithAbortSignal(
              Promise.resolve(req.onRedirectHop(nextTarget.safeHref, redirectsFollowed)),
              controller.signal
            );
          }
          currentHeaders = stripCrossOriginSensitiveHeaders(
            currentHeaders,
            currentTarget.safeHref,
            nextTarget.safeHref
          );
          if (
            response.status === 303 ||
            ((response.status === 301 || response.status === 302) && currentMethod === "POST")
          ) {
            currentMethod = "GET";
            currentBody = undefined;
          }
          currentTarget = nextTarget;
          continue;
        }
        break;
      }

      const finalUrl = response.url || currentTarget.safeHref;
      if (finalUrl !== currentTarget.safeHref) {
        await raceWithAbortSignal(
          verifySafePublicHttpUrl(finalUrl, ssrfOpts),
          controller.signal
        );
      }

      const headers: Record<string, string> = {};
      response.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const contentType = headers["content-type"] ?? "";

      let truncated = false;
      let totalBytes = 0;
      const chunks: Uint8Array[] = [];

      if (response.body && typeof response.body.getReader === "function") {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await raceWithAbortSignal(
            reader.read(),
            controller.signal
          );
          if (done) break;
          if (value) {
            if (totalBytes + value.byteLength > maxBytes) {
              const allowed = maxBytes - totalBytes;
              if (allowed > 0) {
                chunks.push(value.subarray(0, allowed));
                totalBytes += allowed;
              }
              truncated = true;
              try {
                await reader.cancel();
              } catch {
                // ignore stream cancel errors
              }
              break;
            }
            chunks.push(value);
            totalBytes += value.byteLength;
          }
        }
      } else {
        const buf = new Uint8Array(
          await raceWithAbortSignal(response.arrayBuffer(), controller.signal)
        );
        if (buf.byteLength > maxBytes) {
          chunks.push(buf.subarray(0, maxBytes));
          totalBytes = maxBytes;
          truncated = true;
        } else {
          chunks.push(buf);
          totalBytes = buf.byteLength;
        }
      }

      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const c of chunks) {
        merged.set(c, offset);
        offset += c.byteLength;
      }

      const text = decodeBody(merged, contentType);
      return {
        ok: response.ok,
        status: response.status,
        statusText: response.statusText,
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
      req.signal?.removeEventListener("abort", onExternalAbort);
    }
  }
}
