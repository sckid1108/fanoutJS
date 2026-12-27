import { FanoutError } from "../errors.js";
import { encodePageNamespacePrefix } from "../cache/order-tracker.js";
import type { CacheStore, FetchTransport } from "../types.js";
import {
  SsrfBlockedError,
  verifySafePublicHttpUrl,
  type SsrfValidationOptions,
} from "./ssrf-guard.js";

export class RobotsBlockedError extends FanoutError {
  public readonly url: string;
  public readonly userAgent: string;
  public readonly matchedRule: string;
  public readonly temporaryOutage: boolean;

  constructor(
    url: string,
    userAgent: string,
    matchedRule: string,
    temporaryOutage = false
  ) {
    super(
      `Blocked by robots.txt for user-agent "${userAgent}" (matched "${matchedRule}"): ${url}`
    );
    this.name = "RobotsBlockedError";
    this.url = url;
    this.userAgent = userAgent;
    this.matchedRule = matchedRule;
    this.temporaryOutage = temporaryOutage;
  }
}

export interface RobotsRule {
  allow: boolean;
  pattern: string;
  normalizedPattern: string;
  specificity: number;
  test(path: string): boolean;
}

export interface RobotsGroup {
  agents: string[];
  rules: RobotsRule[];
  crawlDelaySeconds?: number;
}

export interface ParsedRobotsTxt {
  groups: RobotsGroup[];
  sitemaps: string[];
  /** Populated when /robots.txt is temporarily unreachable (RFC 9309 §2.3.1.4) */
  unreachableReason?: string;
}

export interface RobotsEvaluation {
  allowed: boolean;
  matchedRule?: string;
  matchedAgent?: string;
  crawlDelaySeconds?: number;
  sitemaps: string[];
  temporaryOutage?: boolean;
}

/**
 * RFC 9309 §2.2.2 canonical path & pattern normalizer:
 * 1. Encodes non-ASCII Unicode code points (accented Latin, CJK, emoji, etc.) into uppercase UTF-8 `%XX` octets
 *    so literal `Disallow: /café` and `Disallow: /文書` match `https://example.org/caf%C3%A9` and `/文書` identically.
 * 2. Decodes percent-encoded unreserved ASCII octets (`A-Z`, `a-z`, `0-9`, `-`, `.`, `_`, `~`).
 * 3. Uppercases hex digits in all remaining `%XX` sequences while preserving encoded reserved delimiters
 *    (`%2F` stays distinct from `/`, `%3F` from `?`, `%2A` from `*`, `%24` from `$`).
 */
export function normalizeRobotsPathEncoding(raw: string): string {
  let asciiSafe = "";
  for (const ch of raw) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp > 0x7f) {
      asciiSafe += encodeURIComponent(ch).toUpperCase();
    } else {
      asciiSafe += ch;
    }
  }

  return asciiSafe.replace(/%([0-9a-fA-F]{2})/g, (_full, hex: string) => {
    const code = parseInt(hex, 16);
    const isUnreserved =
      (code >= 0x41 && code <= 0x5a) || // A-Z
      (code >= 0x61 && code <= 0x7a) || // a-z
      (code >= 0x30 && code <= 0x39) || // 0-9
      code === 0x2d || // -
      code === 0x2e || // .
      code === 0x5f || // _
      code === 0x7e; // ~
    if (isUnreserved) {
      return String.fromCharCode(code);
    }
    return `%${hex.toUpperCase()}`;
  });
}

function compileRobotsRule(allow: boolean, rawPattern: string): RobotsRule | null {
  const trimmed = rawPattern.trim();
  if (!trimmed) {
    return null;
  }
  const normalized = normalizeRobotsPathEncoding(trimmed);
  const hasEndAnchor = normalized.endsWith("$");
  const body = hasEndAnchor ? normalized.slice(0, -1) : normalized;

  const parts = body.split("*");
  // Greedy left-to-right matching is exact for "*" globs and cannot backtrack.
  const test = (path: string): boolean => {
    if (!path.startsWith(parts[0])) return false;
    let pos = parts[0].length;
    if (parts.length === 1) return !hasEndAnchor || pos === path.length;
    const last = parts.length - 1;
    for (let i = 1; i < last; i++) {
      const at = path.indexOf(parts[i], pos);
      if (at === -1) return false;
      pos = at + parts[i].length;
    }
    return hasEndAnchor
      ? path.length - parts[last].length >= pos && path.endsWith(parts[last])
      : path.indexOf(parts[last], pos) !== -1;
  };

  return {
    allow,
    pattern: trimmed,
    normalizedPattern: normalized,
    // RFC 9309 §2.2.2: rule precedence uses normalized octet length of the pattern
    specificity: normalized.length,
    test,
  };
}

function createTemporaryUnreachableRobots(reason: string): ParsedRobotsTxt {
  const denyAllRule = compileRobotsRule(false, "/")!;
  return {
    groups: [
      {
        agents: ["*"],
        rules: [
          {
            ...denyAllRule,
            pattern: `/ (robots.txt ${reason})`,
          },
        ],
      },
    ],
    sitemaps: [],
    unreachableReason: reason,
  };
}

/**
 * Pure-TypeScript RFC 9309 `robots.txt` parser supporting `User-agent`, `Allow`, `Disallow`,
 * `Crawl-delay`, `Sitemap`, `*` wildcards, `$` end-of-path anchors, and UTF-8 / percent-encoded paths.
 */
export function parseRobotsTxt(rawText: string): ParsedRobotsTxt {
  // RFC 9309 §2.3: parse at most the first 500 KiB
  const bounded = rawText.slice(0, 512 * 1024).replace(/^\uFEFF/, "");
  const lines = bounded.split(/\r?\n/);

  const groups: RobotsGroup[] = [];
  const sitemaps: string[] = [];
  const seenSitemaps = new Set<string>();

  let currentGroup: RobotsGroup | null = null;
  let lastLineWasUserAgent = false;

  for (const rawLine of lines) {
    const hashIdx = rawLine.indexOf("#");
    const cleanLine = (hashIdx === -1 ? rawLine : rawLine.slice(0, hashIdx)).trim();
    if (!cleanLine) continue;

    const colonIdx = cleanLine.indexOf(":");
    if (colonIdx === -1) continue;

    const field = cleanLine.slice(0, colonIdx).trim().toLowerCase();
    const value = cleanLine.slice(colonIdx + 1).trim();

    if (field === "sitemap") {
      if (/^https?:\/\//i.test(value) && !seenSitemaps.has(value)) {
        seenSitemaps.add(value);
        sitemaps.push(value);
      }
      continue;
    }

    if (field === "user-agent") {
      const agentToken = value.toLowerCase();
      if (!agentToken) continue;
      if (!currentGroup || !lastLineWasUserAgent) {
        currentGroup = { agents: [agentToken], rules: [] };
        groups.push(currentGroup);
      } else if (!currentGroup.agents.includes(agentToken)) {
        currentGroup.agents.push(agentToken);
      }
      lastLineWasUserAgent = true;
      continue;
    }

    lastLineWasUserAgent = false;
    if (!currentGroup) continue;

    if (field === "allow") {
      const rule = compileRobotsRule(true, value);
      if (rule) currentGroup.rules.push(rule);
    } else if (field === "disallow") {
      // RFC 9309 §2.2.2: empty Disallow value allows everything (no disallow rule emitted)
      if (!value) continue;
      const rule = compileRobotsRule(false, value);
      if (rule) currentGroup.rules.push(rule);
    } else if (field === "crawl-delay") {
      const delay = Number(value);
      if (Number.isFinite(delay) && delay >= 0) {
        currentGroup.crawlDelaySeconds = delay;
      }
    }
  }

  return { groups, sitemaps };
}

/**
 * Evaluates a target URL (or `/path?query`) against a parsed `robots.txt` document following RFC 9309 §2.2:
 * - Specific matching product token groups take precedence over wildcard `*` groups.
 * - Both pattern and URL path+query are canonically UTF-8 percent-normalized.
 * - Longest matching rule pattern wins; `Allow` wins ties of equal length.
 */
export function evaluateRobotsTxt(
  parsed: ParsedRobotsTxt,
  targetUrl: string,
  userAgent = "fanoutjs"
): RobotsEvaluation {
  let rawPathAndQuery: string;
  if (targetUrl.startsWith("/")) {
    const hashIdx = targetUrl.indexOf("#");
    rawPathAndQuery = hashIdx === -1 ? targetUrl : targetUrl.slice(0, hashIdx);
  } else {
    const u = new URL(targetUrl);
    rawPathAndQuery = `${u.pathname || "/"}${u.search}`;
  }
  const pathAndQuery = normalizeRobotsPathEncoding(rawPathAndQuery || "/");

  const normalizedProduct = userAgent
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-].*$/, "");

  let bestAgentLength = 0;
  const specificGroups: RobotsGroup[] = [];
  const wildcardGroups: RobotsGroup[] = [];

  for (const group of parsed.groups) {
    for (const agent of group.agents) {
      if (agent === "*") {
        wildcardGroups.push(group);
        continue;
      }
      const cleanAgent = agent.replace(/[^a-z0-9_-].*$/, "");
      if (cleanAgent && normalizedProduct.startsWith(cleanAgent)) {
        if (cleanAgent.length > bestAgentLength) {
          bestAgentLength = cleanAgent.length;
          specificGroups.length = 0;
          specificGroups.push(group);
        } else if (cleanAgent.length === bestAgentLength && !specificGroups.includes(group)) {
          specificGroups.push(group);
        }
      }
    }
  }

  const activeGroups = specificGroups.length > 0 ? specificGroups : wildcardGroups;
  if (activeGroups.length === 0) {
    return { allowed: true, sitemaps: parsed.sitemaps };
  }

  const mergedRules: RobotsRule[] = [];
  let crawlDelaySeconds: number | undefined;
  const matchedAgent = specificGroups.length > 0 ? normalizedProduct : "*";

  for (const g of activeGroups) {
    mergedRules.push(...g.rules);
    if (
      g.crawlDelaySeconds !== undefined &&
      (crawlDelaySeconds === undefined || g.crawlDelaySeconds > crawlDelaySeconds)
    ) {
      crawlDelaySeconds = g.crawlDelaySeconds;
    }
  }

  let winner: RobotsRule | null = null;
  for (const rule of mergedRules) {
    if (!rule.test(pathAndQuery)) continue;
    if (!winner) {
      winner = rule;
    } else if (rule.specificity > winner.specificity) {
      winner = rule;
    } else if (rule.specificity === winner.specificity && rule.allow && !winner.allow) {
      // RFC 9309 §2.2.2: Allow takes precedence over Disallow on equal rule length
      winner = rule;
    }
  }

  if (!winner) {
    return {
      allowed: true,
      matchedAgent,
      crawlDelaySeconds,
      sitemaps: parsed.sitemaps,
    };
  }

  return {
    allowed: winner.allow,
    matchedRule: `${winner.allow ? "Allow" : "Disallow"}: ${winner.pattern}`,
    matchedAgent,
    crawlDelaySeconds,
    sitemaps: parsed.sitemaps,
  };
}

interface CachedOriginRobots {
  rawText: string;
  unavailableAllowAll: boolean;
  expiresAt: number;
}

const ROBOTS_CACHE_TTL_MS = 60 * 60 * 1000;
const ROBOTS_STALE_FALLBACK_TTL_MS = 24 * 60 * 60 * 1000;
const ROBOTS_MAX_BYTES = 512 * 1024;

class RobotsCache extends Map<string, CachedOriginRobots> {
  override set(key: string, entry: CachedOriginRobots) {
    const now = Date.now();
    for (const [k, v] of this) if (v.expiresAt <= now) this.delete(k);
    this.delete(key);
    if (this.size >= 128) this.delete(this.keys().next().value!);
    return super.set(key, entry);
  }
}

export class RobotsTxtPolicy {
  private readonly memCache = new RobotsCache();
  private readonly lastGoodFallback = new RobotsCache();
  private readonly inFlight = new Map<string, Promise<ParsedRobotsTxt | null>>();

  async getOriginRobots(
    originUrl: string,
    deps: {
      transport: FetchTransport;
      cache?: CacheStore;
      cacheNamespace?: string;
      timeoutMs?: number;
      ssrfOptions?: SsrfValidationOptions;
      /** When true (non-enforced sitemap discovery only), returns null instead of temporary deny on unreachable */
      bestEffortDiscoveryOnly?: boolean;
      signal?: AbortSignal;
    }
  ): Promise<ParsedRobotsTxt | null> {
    if (deps.signal?.aborted) {
      throw deps.signal.reason instanceof Error
        ? deps.signal.reason
        : new Error("Request aborted");
    }
    const parsedOrigin = new URL(originUrl);
    const origin = `${parsedOrigin.protocol}//${parsedOrigin.host}`;
    const robotsUrl = `${origin}/robots.txt`;

    await verifySafePublicHttpUrl(robotsUrl, deps.ssrfOptions);

    const now = Date.now();
    const memHit = this.memCache.get(origin);
    if (memHit && memHit.expiresAt > now) {
      return memHit.unavailableAllowAll ? null : parseRobotsTxt(memHit.rawText);
    }

    const nsPrefix = encodePageNamespacePrefix(deps.cacheNamespace);
    const storageKey = `robots:${nsPrefix}${origin}`;

    if (deps.cache) {
      try {
        const stored = await deps.cache.get<{ rawText: string; unavailableAllowAll: boolean }>(
          storageKey
        );
        if (stored && stored.expiresAt > now) {
          const rec: CachedOriginRobots = {
            rawText: stored.value.rawText,
            unavailableAllowAll: stored.value.unavailableAllowAll,
            expiresAt: stored.expiresAt,
          };
          this.memCache.set(origin, rec);
          this.lastGoodFallback.set(origin, {
            ...rec,
            expiresAt: now + ROBOTS_STALE_FALLBACK_TTL_MS,
          });
          return stored.value.unavailableAllowAll
            ? null
            : parseRobotsTxt(stored.value.rawText);
        }
      } catch {
        // ignore optional cache read error
      }
    }

    const handleUnreachable = (reason: string): ParsedRobotsTxt | null => {
      if (deps.bestEffortDiscoveryOnly) {
        return null;
      }
      // RFC 9309 §2.3.1.4: reuse a known prior cached policy if within fallback window; otherwise temporarily disallow
      const fallback = this.lastGoodFallback.get(origin);
      if (fallback && fallback.expiresAt > Date.now()) {
        return fallback.unavailableAllowAll ? null : parseRobotsTxt(fallback.rawText);
      }
      return createTemporaryUnreachableRobots(reason);
    };

    const canShareInFlight = !deps.bestEffortDiscoveryOnly && !deps.signal;
    const existingFlight = canShareInFlight ? this.inFlight.get(origin) : undefined;
    if (existingFlight) {
      return existingFlight;
    }

    const task = (async (): Promise<ParsedRobotsTxt | null> => {
      try {
        const res = await deps.transport.request({
          url: robotsUrl,
          timeoutMs: Math.min(deps.timeoutMs ?? 6000, 8000),
          maxBytes: ROBOTS_MAX_BYTES,
          allowPrivateNetworks: deps.ssrfOptions?.blockPrivateNetworks === false,
          headers: { Accept: "text/plain, */*;q=0.5" },
          signal: deps.signal,
        });
        if (deps.signal?.aborted) {
          throw deps.signal.reason instanceof Error
            ? deps.signal.reason
            : new Error("Request aborted");
        }
        await verifySafePublicHttpUrl(res.finalUrl || robotsUrl, deps.ssrfOptions);

        const expiresAt = Date.now() + ROBOTS_CACHE_TTL_MS;
        // RFC 9309 §2.3.1.3: 4xx (except 408 Request Timeout & 429 Too Many Requests) means missing rules -> allow all
        if (
          res.status >= 400 &&
          res.status < 500 &&
          res.status !== 429 &&
          res.status !== 408
        ) {
          const rec: CachedOriginRobots = {
            rawText: "",
            unavailableAllowAll: true,
            expiresAt,
          };
          this.memCache.set(origin, rec);
          this.lastGoodFallback.set(origin, {
            ...rec,
            expiresAt: Date.now() + ROBOTS_STALE_FALLBACK_TTL_MS,
          });
          if (deps.cache) {
            try {
              await deps.cache.set({
                key: storageKey,
                normalizedQuery: robotsUrl,
                tokens: [],
                value: { rawText: "", unavailableAllowAll: true },
                createdAt: Date.now(),
                expiresAt,
                hits: 0,
              });
            } catch {
              // ignore cache write failure
            }
          }
          return null;
        }

        if (!res.ok) {
          // RFC 9309 §2.3.1.4: HTTP 408, 429, or 5xx -> temporarily unreachable (never cached so recovery is immediate)
          return handleUnreachable(`HTTP ${res.status}`);
        }

        const rec: CachedOriginRobots = {
          rawText: res.text,
          unavailableAllowAll: false,
          expiresAt,
        };
        this.memCache.set(origin, rec);
        this.lastGoodFallback.set(origin, {
          ...rec,
          expiresAt: Date.now() + ROBOTS_STALE_FALLBACK_TTL_MS,
        });
        if (deps.cache) {
          try {
            await deps.cache.set({
              key: storageKey,
              normalizedQuery: robotsUrl,
              tokens: [],
              value: { rawText: res.text, unavailableAllowAll: false },
              createdAt: Date.now(),
              expiresAt,
              hits: 0,
            });
          } catch {
            // ignore cache write failure
          }
        }
        return parseRobotsTxt(res.text);
      } catch (err) {
        if (
          deps.signal?.aborted ||
          (err as { name?: string })?.name === "AbortError" ||
          err instanceof SsrfBlockedError ||
          (err as Error)?.name === "SsrfBlockedError"
        ) {
          throw err;
        }
        const detail = err instanceof Error ? err.message : String(err);
        // RFC 9309 §2.3.1.4: network error / timeout fetching robots.txt must NOT silently grant access when enforced
        return handleUnreachable(`unreachable: ${detail}`);
      } finally {
        if (canShareInFlight) {
          this.inFlight.delete(origin);
        }
      }
    })();

    if (canShareInFlight) {
      this.inFlight.set(origin, task);
    }
    return task;
  }

  async checkUrl(
    targetUrl: string,
    deps: {
      transport: FetchTransport;
      cache?: CacheStore;
      cacheNamespace?: string;
      timeoutMs?: number;
      userAgent?: string;
      ssrfOptions?: SsrfValidationOptions;
      signal?: AbortSignal;
    }
  ): Promise<RobotsEvaluation> {
    const parsed = await this.getOriginRobots(targetUrl, deps);
    if (!parsed) {
      return { allowed: true, sitemaps: [] };
    }
    const evaluated = evaluateRobotsTxt(parsed, targetUrl, deps.userAgent ?? "fanoutjs");
    return parsed.unreachableReason
      ? { ...evaluated, temporaryOutage: true }
      : evaluated;
  }

  async assertAllowed(
    targetUrl: string,
    deps: {
      transport: FetchTransport;
      cache?: CacheStore;
      cacheNamespace?: string;
      timeoutMs?: number;
      userAgent?: string;
      ssrfOptions?: SsrfValidationOptions;
      signal?: AbortSignal;
    }
  ): Promise<RobotsEvaluation> {
    const agent = deps.userAgent ?? "fanoutjs";
    const ev = await this.checkUrl(targetUrl, { ...deps, userAgent: agent });
    if (!ev.allowed) {
      throw new RobotsBlockedError(
        targetUrl,
        agent,
        ev.matchedRule ?? "Disallow",
        Boolean(ev.temporaryOutage)
      );
    }
    return ev;
  }
}
