import { canonicalizeResourceUrl, normalizeHttpUrl } from "../fusion/canonical-url.js";
import type { CacheEntry, CacheStore } from "../types.js";

export const CACHE_RESOLVE_ORDER_DOMAIN_SYMBOL = Symbol.for(
  "argon.fanout.resolveCacheOrderDomainKey"
);

export const CACHE_PEEK_ORDER_DOMAIN_SYMBOL = Symbol.for(
  "argon.fanout.peekCacheOrderDomainKey"
);

export const CACHE_ALLOCATE_WRITE_SEQ_SYMBOL = Symbol.for(
  "argon.fanout.allocateCacheWriteSeq"
);

export const CACHE_BEGIN_PERSISTENT_TICKET_SYMBOL = Symbol.for(
  "argon.fanout.beginPersistentOrderTicket"
);

export const CACHE_FINISH_PERSISTENT_TICKET_SYMBOL = Symbol.for(
  "argon.fanout.finishPersistentOrderTicket"
);

export const CACHE_RECORD_PERSISTENT_INVALIDATION_SYMBOL = Symbol.for(
  "argon.fanout.recordPersistentInvalidation"
);

export const CACHE_CHECK_PERSISTENT_SUPERSEDED_SYMBOL = Symbol.for(
  "argon.fanout.checkPersistentSuperseded"
);

export const CACHE_CONDITIONAL_DELETE_SYMBOL = Symbol.for(
  "argon.fanout.conditionalDeleteAtMostSeq"
);

export const CACHE_SAVE_DURABLE_SNAPSHOT_SYMBOL = Symbol.for(
  "argon.fanout.saveDurableSnapshot"
);

export const CACHE_LOAD_DURABLE_SNAPSHOT_SYMBOL = Symbol.for(
  "argon.fanout.loadDurableSnapshot"
);

export const CACHE_QUERY_URL_DEPENDENTS_SYMBOL = Symbol.for(
  "argon.fanout.queryCacheUrlDependents"
);

export const CACHE_PEEK_ENTRY_META_SYMBOL = Symbol.for(
  "argon.fanout.peekCacheEntryMeta"
);

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

/**
 * Centralized injective percent-encoder for key components and cache namespaces (Ponytail #3, G05 & G08):
 * Preserves `[A-Za-z0-9._~-]` as-is (`"main"` -> `"main"`) while encoding `:`, `|`, `%`, `#`, whitespace,
 * and arbitrary Unicode into uppercase UTF-8 `%XX` sequences so delimiters can never collide or cross prefixes.
 */
export function encodeKeyComponent(raw: string): string {
  if (!raw) return "";
  if (/^[A-Za-z0-9._~-]+$/.test(raw)) {
    return raw;
  }
  const bytes = UTF8_ENCODER.encode(raw);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    const isUnreserved =
      (b >= 0x41 && b <= 0x5a) ||
      (b >= 0x61 && b <= 0x7a) ||
      (b >= 0x30 && b <= 0x39) ||
      b === 0x2d ||
      b === 0x2e ||
      b === 0x5f ||
      b === 0x7e;
    if (isUnreserved) {
      out += String.fromCharCode(b);
    } else {
      out += `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

export function decodeKeyComponent(encoded: string): string | undefined {
  if (!encoded) return undefined;
  if (!encoded.includes("%")) return encoded;
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i++) {
    const ch = encoded.charCodeAt(i);
    if (ch === 0x25) {
      if (i + 2 >= encoded.length) return undefined;
      const hex = encoded.slice(i + 1, i + 3);
      if (!/^[0-9A-Fa-f]{2}$/.test(hex)) return undefined;
      bytes.push(Number.parseInt(hex, 16));
      i += 2;
    } else {
      bytes.push(ch & 0xff);
    }
  }
  return UTF8_DECODER.decode(new Uint8Array(bytes));
}

export function encodeCacheNamespaceToken(namespace?: string): string {
  if (!namespace) return "";
  return `ns=${encodeKeyComponent(namespace)}`;
}

export function encodePageNamespacePrefix(namespace?: string): string {
  const tok = encodeCacheNamespaceToken(namespace);
  return tok ? `${tok}:` : "";
}

export function encodeSearchNamespacePrefix(namespace?: string): string {
  const tok = encodeCacheNamespaceToken(namespace);
  return tok ? `search:${tok}|` : "search:";
}

export function decodePageNamespacePrefix(nsPrefix: string): string | undefined {
  if (!nsPrefix) return undefined;
  if (!nsPrefix.startsWith("ns=") || !nsPrefix.endsWith(":")) return undefined;
  const inner = nsPrefix.slice(3, -1);
  if (!inner || inner.includes(":")) return undefined;
  return decodeKeyComponent(inner);
}

// 0 = disabled, 1 = legacy inline images, 2 = structured page images.
const PAGE_EXTRACT_SEGMENT_RE = /^ct=\d+:links=[01]:imgs=[012]:/;
const SEARCH_SCOPE_REST_RE = /^(?:(?:standard|verified)\|v2(?:r[34])?-(?:exact|similar)\|)?[^|]*\|(?:adaptive-v2(?:-live)?:[^|]*\|)?(?:fixed-list\|)?lang=/;

export function isKeyInPageNamespace(key: string, nsPrefix: string): boolean {
  if (nsPrefix) {
    const fullPrefix = `page:${nsPrefix}`;
    if (!key.startsWith(fullPrefix)) return false;
    // Reject ambiguous legacy keys such as `page:ns=team:beta:ct=...` when checking `ns=team:` (G08)
    return PAGE_EXTRACT_SEGMENT_RE.test(key.slice(fullPrefix.length));
  }
  if (!key.startsWith("page:") || key.startsWith("page:ns=")) return false;
  return PAGE_EXTRACT_SEGMENT_RE.test(key.slice(5));
}

export function isKeyInSearchNamespace(key: string, namespace?: string): boolean {
  if (namespace) {
    const fullPrefix = encodeSearchNamespacePrefix(namespace);
    if (!key.startsWith(fullPrefix)) return false;
    // Reject ambiguous legacy keys such as `search:ns=team|beta|...` when checking `team` (G08)
    return SEARCH_SCOPE_REST_RE.test(key.slice(fullPrefix.length));
  }
  if (!key.startsWith("search:") || key.startsWith("search:ns=")) return false;
  return SEARCH_SCOPE_REST_RE.test(key.slice(7));
}

/**
 * Extracts canonical HTTP(S) URLs referenced by a `page:` or `search:` cache entry without
 * copying Markdown bodies, powering O(1) reverse-index dependent lookups (G13).
 */
export function extractCanonicalUrlsForCacheEntry(entry: CacheEntry<unknown>): string[] {
  const key = entry.key;
  if (typeof key !== "string") return [];
  if (key.startsWith("page:")) {
    const out = new Set<string>();
    const val = entry.value as { url?: string; finalUrl?: string } | null | undefined;
    const reqNorm = normalizeHttpUrl(val?.url ?? entry.normalizedQuery ?? "");
    if (reqNorm) out.add(canonicalizeResourceUrl(reqNorm));
    const finalNorm = normalizeHttpUrl(val?.finalUrl ?? "");
    if (finalNorm) out.add(canonicalizeResourceUrl(finalNorm));
    return Array.from(out);
  }
  if (key.startsWith("search:")) {
    const out = new Set<string>();
    const val = entry.value as
      | {
          _deepReadDeps?: Array<{ requestedCanon?: string; finalCanon?: string }>;
          results?: Array<{
            url?: string;
            canonicalUrl?: string;
            fetchedMarkdown?: string;
          }>;
        }
      | null
      | undefined;
    if (Array.isArray(val?._deepReadDeps)) {
      for (const dep of val!._deepReadDeps) {
        if (typeof dep?.requestedCanon === "string" && dep.requestedCanon) {
          out.add(dep.requestedCanon);
        }
        if (typeof dep?.finalCanon === "string" && dep.finalCanon) {
          out.add(dep.finalCanon);
        }
      }
    }
    if (Array.isArray(val?.results)) {
      for (const hit of val!.results) {
        if (!hit || hit.fetchedMarkdown === undefined) continue;
        if (typeof hit.canonicalUrl === "string" && hit.canonicalUrl) {
          out.add(hit.canonicalUrl);
        }
        const norm = hit.url ? normalizeHttpUrl(hit.url) : null;
        if (norm) out.add(canonicalizeResourceUrl(norm));
      }
    }
    return Array.from(out);
  }
  return [];
}

const GLOBAL_ORDER_REGISTRY_SYMBOL = Symbol.for(
  "argon.fanout.cacheOrderRegistry"
);

/** Safety ceiling (5 minutes) so an abandoned never-settling custom transport promise cannot pin records forever */
const MAX_IN_FLIGHT_LEASE_MS = 5 * 60 * 1000;

export type PersistentInvalidationRecord =
  | {
      kind: "search";
      seq: number;
      scopePrefix: string;
      exactKey: string;
      tokens: string[];
      threshold: number;
    }
  | {
      kind: "page_url";
      seq: number;
      urlScopeKey: string;
    }
  | {
      kind: "key";
      seq: number;
      key: string;
    };

export type PersistentSupersedeQuery =
  | {
      kind: "search";
      seq: number;
      scopePrefix: string;
      exactKey: string;
      tokens: string[];
    }
  | {
      kind: "page";
      seq: number;
      urlScopeKey: string;
      canonUrlScopeKey?: string;
      cacheKey: string;
    };

export interface OrderAwareCacheStore extends CacheStore {
  [CACHE_RESOLVE_ORDER_DOMAIN_SYMBOL]?(): Promise<string> | string;
  [CACHE_PEEK_ORDER_DOMAIN_SYMBOL]?(): string | undefined;
  [CACHE_ALLOCATE_WRITE_SEQ_SYMBOL]?(): Promise<number> | number;
  [CACHE_BEGIN_PERSISTENT_TICKET_SYMBOL]?(
    leaseMs: number
  ): Promise<{ seq: number; expiresAt: number }>;
  [CACHE_FINISH_PERSISTENT_TICKET_SYMBOL]?(seq: number): Promise<void>;
  [CACHE_RECORD_PERSISTENT_INVALIDATION_SYMBOL]?(
    rec: PersistentInvalidationRecord
  ): Promise<void>;
  [CACHE_CHECK_PERSISTENT_SUPERSEDED_SYMBOL]?(
    query: PersistentSupersedeQuery
  ): Promise<boolean>;
  [CACHE_CONDITIONAL_DELETE_SYMBOL]?(
    key: string,
    maxWriteSeq: number
  ): Promise<boolean>;
  [CACHE_SAVE_DURABLE_SNAPSHOT_SYMBOL]?<T>(
    entry: CacheEntry<T>
  ): Promise<void>;
  [CACHE_LOAD_DURABLE_SNAPSHOT_SYMBOL]?<T>(
    key: string
  ): Promise<CacheEntry<T> | null>;
  [CACHE_QUERY_URL_DEPENDENTS_SYMBOL]?(
    targetCanons: ReadonlySet<string>
  ): Promise<string[]>;
  [CACHE_PEEK_ENTRY_META_SYMBOL]?(
    key: string
  ): Promise<{ writeSeq: number; createdAt: number; expiresAt: number } | null>;
}

/**
 * Atomically deletes `key` only if its stored `writeSeq` is `<= maxWriteSeq`
 * (owned inside the storage lock when supported by the `CacheStore`).
 */
export async function deleteCacheEntryIfAtMostSeq(
  cache: CacheStore,
  key: string,
  maxWriteSeq: number
): Promise<boolean> {
  const store = cache as OrderAwareCacheStore;
  const hook = store[CACHE_CONDITIONAL_DELETE_SYMBOL];
  if (typeof hook === "function") {
    return hook.call(store, key, maxWriteSeq);
  }
  const existing = await cache.get<unknown>(key);
  if (!existing) return false;
  if (maxWriteSeq > 0 && (existing.writeSeq ?? 0) > maxWriteSeq) {
    return false;
  }
  await cache.delete(key);
  return true;
}

export interface CompletedSearchOrderOp {
  seq: number;
  exactKey: string;
  tokens: string[];
  isEmpty: boolean;
  threshold: number;
}

export interface RequestOrderTicket {
  readonly seq: number;
  readonly domain: CacheOrderDomain;
  isExpired(): boolean;
  recordPersistentInvalidation(rec: PersistentInvalidationRecord): Promise<void>;
  isPersistentlySuperseded(query: PersistentSupersedeQuery): Promise<boolean>;
  finish(): Promise<void>;
}

interface InFlightRecord {
  expiresAt: number;
  markExpired(): void;
}

interface GlobalOrderRegistry {
  namedDomains: Map<string, CacheOrderDomain>;
  ephemeralDomains: WeakMap<object, CacheOrderDomain>;
  storeArrivalQueues: WeakMap<object, Promise<void>>;
}

function getGlobalOrderRegistry(): GlobalOrderRegistry {
  const g = globalThis as unknown as Record<symbol, GlobalOrderRegistry | undefined>;
  let reg = g[GLOBAL_ORDER_REGISTRY_SYMBOL];
  if (!reg) {
    reg = {
      namedDomains: new Map(),
      ephemeralDomains: new WeakMap(),
      storeArrivalQueues: new WeakMap(),
    };
    g[GLOBAL_ORDER_REGISTRY_SYMBOL] = reg;
  }
  return reg;
}

/**
 * Serializes initial cache-read + ticket-allocation steps for calls made synchronously on the
 * same `CacheStore` instance so an earlier call awaiting a cache miss never gets a higher
 * sequence number than a synchronous `forceFresh` call on the same client, without blocking
 * network requests or independent storage backends.
 */
export function runInStoreArrivalOrder<T>(
  cache: CacheStore | object,
  step: () => Promise<T>
): Promise<T> {
  const anchor = cache as CacheStore;
  const reg = getGlobalOrderRegistry();
  const prev = reg.storeArrivalQueues.get(anchor) ?? Promise.resolve();
  const current = prev.then(step, step);
  const settled = current.then(
    () => undefined,
    () => undefined
  );
  reg.storeArrivalQueues.set(anchor, settled);
  void settled.then(() => {
    if (reg.storeArrivalQueues.get(anchor) === settled) {
      reg.storeArrivalQueues.delete(anchor);
    }
  });
  return current;
}

/**
 * Coordinates causal request ordering across all clients sharing a `CacheStore` or persistent
 * storage backend + namespace (including across isolated JS Workers / MV3 extension contexts),
 * while retiring all tracking records once older in-flight requests drain.
 */
export class CacheOrderDomain {
  private readonly registry: GlobalOrderRegistry;
  private readonly namedKey?: string;
  private localNextSeq = 1;
  private readonly inFlight = new Map<number, InFlightRecord>();
  private activeExclusiveCount = 0;
  private exclusiveChain: Promise<void> = Promise.resolve();
  private ticketAllocChain: Promise<void> = Promise.resolve();

  public readonly latestKeySeq = new Map<string, number>();
  public readonly recentSearchOps = new Map<string, CompletedSearchOrderOp[]>();
  public readonly latestUrlInvalidationSeq = new Map<string, number>();

  constructor(registry: GlobalOrderRegistry, namedKey?: string) {
    this.registry = registry;
    this.namedKey = namedKey;
  }

  async beginRequest(
    cache: CacheStore,
    leaseMs = MAX_IN_FLIGHT_LEASE_MS
  ): Promise<RequestOrderTicket> {
    if (this.namedKey !== undefined) {
      this.registry.namedDomains.set(this.namedKey, this);
    }

    const allocate = async (): Promise<RequestOrderTicket> => {
      const store = cache as OrderAwareCacheStore;
      const beginPersistent = store[CACHE_BEGIN_PERSISTENT_TICKET_SYMBOL];
      const allocHook = store[CACHE_ALLOCATE_WRITE_SEQ_SYMBOL];
      const clampedLeaseMs = Math.max(10, leaseMs);

      let seq: number;
      let expiresAt: number;

      if (typeof beginPersistent === "function") {
        const res = await beginPersistent.call(store, clampedLeaseMs);
        seq = res.seq;
        expiresAt = res.expiresAt;
        if (seq >= this.localNextSeq) {
          this.localNextSeq = seq + 1;
        }
      } else if (typeof allocHook === "function") {
        const allocated = await allocHook.call(store);
        if (allocated >= this.localNextSeq) {
          this.localNextSeq = allocated + 1;
        }
        seq = allocated;
        expiresAt = Date.now() + clampedLeaseMs;
      } else {
        seq = this.localNextSeq++;
        expiresAt = Date.now() + clampedLeaseMs;
      }

      this.sweepExpiredLeases(Date.now());
      let expired = false;
      let finished = false;

      this.inFlight.set(seq, {
        expiresAt,
        markExpired: () => {
          expired = true;
        },
      });

      return {
        seq,
        domain: this,
        isExpired: () => {
          if (expired) return true;
          if (Date.now() >= expiresAt) {
            expired = true;
            this.inFlight.delete(seq);
            return true;
          }
          return false;
        },
        recordPersistentInvalidation: async (rec) => {
          const hook = store[CACHE_RECORD_PERSISTENT_INVALIDATION_SYMBOL];
          if (typeof hook === "function") {
            try {
              await hook.call(store, rec);
            } catch {
              // Optional storage metadata write failure must never mask search/fetch result
            }
          }
        },
        isPersistentlySuperseded: async (query) => {
          const hook = store[CACHE_CHECK_PERSISTENT_SUPERSEDED_SYMBOL];
          if (typeof hook === "function") {
            try {
              return await hook.call(store, query);
            } catch {
              return false;
            }
          }
          return false;
        },
        finish: async () => {
          if (finished) return;
          finished = true;
          this.inFlight.delete(seq);
          this.pruneRetired();
          const finishHook = store[CACHE_FINISH_PERSISTENT_TICKET_SYMBOL];
          if (typeof finishHook === "function") {
            try {
              await finishHook.call(store, seq);
            } catch {
              // Optional persistent lease cleanup failure must never throw from finally
            }
          }
        },
      };
    };

    const prev = this.ticketAllocChain;
    const current = prev.then(allocate, allocate);
    this.ticketAllocChain = current.then(
      () => undefined,
      () => undefined
    );
    return current;
  }

  runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    if (this.namedKey !== undefined) {
      this.registry.namedDomains.set(this.namedKey, this);
    }
    this.activeExclusiveCount += 1;
    const prev = this.exclusiveChain;
    const current = prev.then(fn, fn);
    const settled = current.then(
      () => undefined,
      () => undefined
    );
    this.exclusiveChain = settled;
    return current.finally(() => {
      this.activeExclusiveCount -= 1;
      this.pruneRetired();
    });
  }

  recordKeySeq(key: string, seq: number): void {
    const prev = this.latestKeySeq.get(key) ?? 0;
    if (seq > prev) {
      this.latestKeySeq.set(key, seq);
    }
  }

  recordUrlInvalidationSeq(urlScopeKey: string, seq: number): void {
    const prev = this.latestUrlInvalidationSeq.get(urlScopeKey) ?? 0;
    if (seq > prev) {
      this.latestUrlInvalidationSeq.set(urlScopeKey, seq);
    }
  }

  recordSearchMutation(scopePrefix: string, op: CompletedSearchOrderOp): void {
    this.recordKeySeq(op.exactKey, op.seq);
    let list = this.recentSearchOps.get(scopePrefix);
    if (!list) {
      list = [];
      this.recentSearchOps.set(scopePrefix, list);
    }
    list.push(op);
  }

  private sweepExpiredLeases(now: number): void {
    for (const [seq, rec] of this.inFlight.entries()) {
      if (rec.expiresAt <= now) {
        rec.markExpired();
        this.inFlight.delete(seq);
      }
    }
  }

  /**
   * Retires every ordering record whose `seq <= min(inFlight)`:
   * no currently active in-flight or future request can ever observe `record.seq > requestSeq`,
   * and any request whose lease already expired is permanently barred from mutating the cache.
   */
  pruneRetired(): void {
    this.sweepExpiredLeases(Date.now());

    if (this.inFlight.size === 0) {
      if (this.activeExclusiveCount === 0) {
        this.latestKeySeq.clear();
        this.recentSearchOps.clear();
        this.latestUrlInvalidationSeq.clear();
        if (this.namedKey !== undefined) {
          const current = this.registry.namedDomains.get(this.namedKey);
          if (current === this) {
            this.registry.namedDomains.delete(this.namedKey);
          }
        }
      }
      return;
    }

    let minActiveSeq = Infinity;
    for (const s of this.inFlight.keys()) {
      if (s < minActiveSeq) minActiveSeq = s;
    }

    for (const [k, seq] of this.latestKeySeq.entries()) {
      if (seq <= minActiveSeq) {
        this.latestKeySeq.delete(k);
      }
    }
    for (const [k, seq] of this.latestUrlInvalidationSeq.entries()) {
      if (seq <= minActiveSeq) {
        this.latestUrlInvalidationSeq.delete(k);
      }
    }
    for (const [scope, ops] of this.recentSearchOps.entries()) {
      const kept = ops.filter((op) => op.seq > minActiveSeq);
      if (kept.length === 0) {
        this.recentSearchOps.delete(scope);
      } else if (kept.length !== ops.length) {
        this.recentSearchOps.set(scope, kept);
      }
    }
  }

  getStats(): {
    activeInFlight: number;
    trackedKeys: number;
    trackedSearchScopes: number;
    trackedUrls: number;
  } {
    this.pruneRetired();
    return {
      activeInFlight: this.inFlight.size,
      trackedKeys: this.latestKeySeq.size,
      trackedSearchScopes: this.recentSearchOps.size,
      trackedUrls: this.latestUrlInvalidationSeq.size,
    };
  }
}

export async function resolveCacheOrderDomain(
  cache: CacheStore | object
): Promise<CacheOrderDomain> {
  const anchor = cache as CacheStore;
  const registry = getGlobalOrderRegistry();
  const domainHook = (anchor as OrderAwareCacheStore)[
    CACHE_RESOLVE_ORDER_DOMAIN_SYMBOL
  ];
  const namedKey =
    typeof domainHook === "function"
      ? await domainHook.call(anchor)
      : undefined;

  if (namedKey) {
    let domain = registry.namedDomains.get(namedKey);
    if (!domain) {
      domain = new CacheOrderDomain(registry, namedKey);
      registry.namedDomains.set(namedKey, domain);
    }
    return domain;
  }

  let domain = registry.ephemeralDomains.get(anchor);
  if (!domain) {
    domain = new CacheOrderDomain(registry);
    registry.ephemeralDomains.set(anchor, domain);
  }
  return domain;
}

export async function beginCacheWriteOrderTicket(
  cache: CacheStore | object,
  leaseMs = MAX_IN_FLIGHT_LEASE_MS
): Promise<RequestOrderTicket> {
  const anchor = cache as CacheStore;
  const domain = await resolveCacheOrderDomain(anchor);
  return domain.beginRequest(anchor, leaseMs);
}

export function getActiveOrderTrackingStats(cache?: CacheStore): {
  activeInFlight: number;
  trackedKeys: number;
  trackedSearchScopes: number;
  trackedUrls: number;
  activeNamedDomains: number;
} {
  const registry = getGlobalOrderRegistry();
  for (const d of Array.from(registry.namedDomains.values())) {
    d.pruneRetired();
  }
  if (!cache) {
    let activeInFlight = 0;
    let trackedKeys = 0;
    let trackedSearchScopes = 0;
    let trackedUrls = 0;
    for (const d of registry.namedDomains.values()) {
      const s = d.getStats();
      activeInFlight += s.activeInFlight;
      trackedKeys += s.trackedKeys;
      trackedSearchScopes += s.trackedSearchScopes;
      trackedUrls += s.trackedUrls;
    }
    return {
      activeInFlight,
      trackedKeys,
      trackedSearchScopes,
      trackedUrls,
      activeNamedDomains: registry.namedDomains.size,
    };
  }

  const peekHook = (cache as OrderAwareCacheStore)[
    CACHE_PEEK_ORDER_DOMAIN_SYMBOL
  ];
  const peekedKey =
    typeof peekHook === "function" ? peekHook.call(cache) : undefined;
  if (peekedKey) {
    const named = registry.namedDomains.get(peekedKey);
    if (!named) {
      return {
        activeInFlight: 0,
        trackedKeys: 0,
        trackedSearchScopes: 0,
        trackedUrls: 0,
        activeNamedDomains: registry.namedDomains.size,
      };
    }
    const s = named.getStats();
    return {
      ...s,
      activeNamedDomains: registry.namedDomains.size,
    };
  }

  const existingEphemeral = registry.ephemeralDomains.get(cache);
  if (existingEphemeral) {
    const s = existingEphemeral.getStats();
    return {
      ...s,
      activeNamedDomains: registry.namedDomains.size,
    };
  }

  return {
    activeInFlight: 0,
    trackedKeys: 0,
    trackedSearchScopes: 0,
    trackedUrls: 0,
    activeNamedDomains: registry.namedDomains.size,
  };
}
