import type { CacheEntry, CacheStore } from "../types.js";
import {
  CACHE_ALLOCATE_WRITE_SEQ_SYMBOL,
  CACHE_BEGIN_PERSISTENT_TICKET_SYMBOL,
  CACHE_CHECK_PERSISTENT_SUPERSEDED_SYMBOL,
  CACHE_CONDITIONAL_DELETE_SYMBOL,
  CACHE_FINISH_PERSISTENT_TICKET_SYMBOL,
  CACHE_LOAD_DURABLE_SNAPSHOT_SYMBOL,
  CACHE_PEEK_ENTRY_META_SYMBOL,
  CACHE_PEEK_ORDER_DOMAIN_SYMBOL,
  CACHE_QUERY_URL_DEPENDENTS_SYMBOL,
  CACHE_RECORD_PERSISTENT_INVALIDATION_SYMBOL,
  CACHE_RESOLVE_ORDER_DOMAIN_SYMBOL,
  CACHE_SAVE_DURABLE_SNAPSHOT_SYMBOL,
  encodeKeyComponent,
  extractCanonicalUrlsForCacheEntry,
  type PersistentInvalidationRecord,
  type PersistentSupersedeQuery,
} from "./order-tracker.js";
import { computeParaphraseSimilarity } from "./ttl-policy.js";

/**
 * Deep-clones cached payloads on both write and read so caller mutations
 * to returned objects/arrays never corrupt stored cache entries.
 */
export function cloneCachePayload<T>(val: T): T {
  if (val === null || typeof val !== "object") return val;
  if (typeof globalThis.structuredClone === "function") {
    return globalThis.structuredClone(val);
  }
  return JSON.parse(JSON.stringify(val)) as T;
}

/**
 * Bounded LRU in-memory CacheStore (default in Node, tests, and ephemeral sessions).
 * Isolates stored data from caller mutations on both `set()` and `get()`.
 */
export class MemoryCacheStore implements CacheStore {
  private readonly map = new Map<string, CacheEntry<unknown>>();
  private readonly durableSnapshots = new Map<string, CacheEntry<unknown>>();
  private readonly keyToCanons = new Map<string, string[]>();
  private readonly canonToKeys = new Map<string, Set<string>>();
  private readonly maxEntries: number;
  private nextWriteSeq = 1;

  private readonly bytes = new Map<string, number>();
  private storedBytes = 0;
  constructor(maxEntries = 300, private readonly maxBytes = 32 * 1024 * 1024) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) throw new RangeError("Invalid cache byte capacity");
    this.maxEntries = maxEntries;
  }

  private unindexEntryCanons(key: string): void {
    this.storedBytes -= this.bytes.get(key) ?? 0;
    this.bytes.delete(key);
    const prev = this.keyToCanons.get(key);
    if (!prev) return;
    this.keyToCanons.delete(key);
    for (const canon of prev) {
      const bucket = this.canonToKeys.get(canon);
      if (bucket) {
        bucket.delete(key);
        if (bucket.size === 0) {
          this.canonToKeys.delete(canon);
        }
      }
    }
  }

  private indexEntryCanons(entry: CacheEntry<unknown>): void {
    this.unindexEntryCanons(entry.key);
    const canons = extractCanonicalUrlsForCacheEntry(entry);
    if (canons.length === 0) return;
    this.keyToCanons.set(entry.key, canons);
    for (const canon of canons) {
      let bucket = this.canonToKeys.get(canon);
      if (!bucket) {
        bucket = new Set<string>();
        this.canonToKeys.set(canon, bucket);
      }
      bucket.add(entry.key);
    }
  }

  [CACHE_ALLOCATE_WRITE_SEQ_SYMBOL](): number {
    return this.nextWriteSeq++;
  }

  async [CACHE_PEEK_ENTRY_META_SYMBOL](
    key: string
  ): Promise<{ writeSeq: number; createdAt: number; expiresAt: number } | null> {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.unindexEntryCanons(key);
      this.map.delete(key);
      return null;
    }
    return {
      writeSeq: entry.writeSeq ?? 0,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
    };
  }

  async [CACHE_QUERY_URL_DEPENDENTS_SYMBOL](
    targetCanons: ReadonlySet<string>
  ): Promise<string[]> {
    const now = Date.now();
    const matched = new Set<string>();
    for (const canon of targetCanons) {
      const bucket = this.canonToKeys.get(canon);
      if (!bucket) continue;
      for (const k of Array.from(bucket)) {
        const entry = this.map.get(k);
        if (!entry || entry.expiresAt <= now) {
          this.unindexEntryCanons(k);
          if (entry) this.map.delete(k);
          continue;
        }
        matched.add(k);
      }
    }
    return Array.from(matched);
  }

  async [CACHE_CONDITIONAL_DELETE_SYMBOL](
    key: string,
    maxWriteSeq: number
  ): Promise<boolean> {
    const existing = this.map.get(key);
    if (!existing) return false;
    if (maxWriteSeq > 0 && (existing.writeSeq ?? 0) > maxWriteSeq) {
      return false;
    }
    this.unindexEntryCanons(key);
    this.map.delete(key);
    return true;
  }

  async [CACHE_SAVE_DURABLE_SNAPSHOT_SYMBOL]<T>(entry: CacheEntry<T>): Promise<void> {
    this.durableSnapshots.set(
      entry.key,
      cloneCachePayload(entry as CacheEntry<unknown>)
    );
    // Clean up any pre-v1.1.1 legacy fallback entry for the same snapshot key after durable write succeeds
    const existingLegacy = this.map.get(entry.key);
    if (existingLegacy && existingLegacy.key === entry.key && isSerializedIndexSnapshotEntry(existingLegacy)) {
      this.unindexEntryCanons(entry.key);
      this.map.delete(entry.key);
    }
  }

  async [CACHE_LOAD_DURABLE_SNAPSHOT_SYMBOL]<T>(
    key: string
  ): Promise<CacheEntry<T> | null> {
    const snap = this.durableSnapshots.get(key);
    if (snap) {
      if (snap.key !== key) {
        throw new Error(`Durable snapshot "${key}" integrity check failed: mismatched record key.`);
      }
      if (snap.expiresAt <= Date.now()) {
        return null;
      }
      return cloneCachePayload(snap as CacheEntry<T>);
    }
    return this.get<T>(key);
  }

  async get<T>(key: string): Promise<CacheEntry<T> | null> {
    const entry = this.map.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      this.unindexEntryCanons(key);
      this.map.delete(key);
      return null;
    }
    entry.hits += 1;
    this.map.delete(key);
    this.map.set(key, entry);
    return cloneCachePayload(entry as CacheEntry<T>);
  }

  async set<T>(entry: CacheEntry<T>): Promise<void> {
    if (typeof entry.writeSeq === "number" && entry.writeSeq >= this.nextWriteSeq) {
      this.nextWriteSeq = entry.writeSeq + 1;
    }
    const existing = this.map.get(entry.key);
    if (
      typeof entry.writeSeq === "number" &&
      entry.writeSeq > 0 &&
      existing &&
      existing.expiresAt > Date.now() &&
      (existing.writeSeq ?? 0) > entry.writeSeq
    ) {
      return;
    }
    if (this.maxEntries <= 0) {
      this.unindexEntryCanons(entry.key);
      this.map.delete(entry.key);
      return;
    }
    if (this.map.has(entry.key)) {
      this.unindexEntryCanons(entry.key);
      this.map.delete(entry.key);
    } else if (this.map.size >= this.maxEntries) {
      for (const [candidateKey, candidateEntry] of this.map.entries()) {
        if (!isSerializedIndexSnapshotEntry(candidateEntry)) {
          this.unindexEntryCanons(candidateKey);
          this.map.delete(candidateKey);
          break;
        }
      }
    }
    const size = new TextEncoder().encode(JSON.stringify(entry)).length;
    if (size > this.maxBytes) return;
    for (const [k, old] of this.map) {
      if (this.storedBytes + size <= this.maxBytes) break;
      if (!isSerializedIndexSnapshotEntry(old)) {
        this.unindexEntryCanons(k);
        this.map.delete(k);
      }
    }
    if (this.storedBytes + size > this.maxBytes) return;
    const cloned = cloneCachePayload(entry as CacheEntry<unknown>);
    this.map.set(entry.key, cloned);
    this.indexEntryCanons(cloned);
    this.bytes.set(entry.key, size);
    this.storedBytes += size;
  }

  async listKeys(prefix?: string): Promise<string[]> {
    const now = Date.now();
    const keys: string[] = [];
    for (const [k, v] of this.map.entries()) {
      if (v.expiresAt <= now) {
        this.unindexEntryCanons(k);
        this.map.delete(k);
        continue;
      }
      if (!prefix || k.startsWith(prefix)) keys.push(k);
    }
    return keys;
  }

  async delete(key: string): Promise<void> {
    this.unindexEntryCanons(key);
    this.map.delete(key);
  }

  async clear(): Promise<void> {
    this.keyToCanons.clear();
    this.canonToKeys.clear();
    this.map.clear();
    this.bytes.clear();
    this.storedBytes = 0;
  }
}

export interface ChromeStorageAreaLike {
  get(keys?: string | string[] | null): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

export interface ChromeStorageCacheOptions {
  namespace?: string;
  storage?: ChromeStorageAreaLike;
  maxEntries?: number;
  maxTotalBytes?: number;
  maxEntryBytes?: number;
  maxSnapshotBytes?: number;
}

function isSerializedIndexSnapshotEntry(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const entry = raw as Partial<CacheEntry<unknown>>;
  if (entry.key === "local_index:v1") return true;
  const val = entry.value as Record<string, unknown> | null | undefined;
  return Boolean(
    val &&
      typeof val === "object" &&
      val.version === 1 &&
      (typeof val.savedAt === "number" || typeof val.exportedAt === "number") &&
      Array.isArray(val.documents)
  );
}

function isQuotaStorageError(err: unknown): boolean {
  if (err && typeof err === "object") {
    const rec = err as { name?: unknown; code?: unknown };
    if (
      rec.name === "QuotaExceededError" ||
      rec.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
      rec.code === "ENOSPC" ||
      rec.code === 22 ||
      rec.code === 1014
    ) {
      return true;
    }
  }
  const msg = err instanceof Error ? `${err.name} ${err.message}` : String(err);
  return /\b(?:QuotaExceededError|NS_ERROR_DOM_QUOTA_REACHED|QUOTA_BYTES_PER_ITEM|QUOTA_BYTES|QUOTA_EXCEEDED|ENOSPC)\b|(?:quota\s+exceeded|exceeded\s+(?:the\s+)?quota|storage\s+quota|disk\s+quota|storage\s+full|insufficient\s+storage)/i.test(
    msg
  );
}

function computeSnapshotFingerprint(val: unknown): string {
  try {
    const json = JSON.stringify(val) ?? "";
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    for (let i = 0; i < json.length; i++) {
      const c = json.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= c + ((i & 0xff) << 8);
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    return `${json.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
  } catch {
    return "unserializable";
  }
}
function estimateJsonBytes(val: unknown): number {
  try {
    return JSON.stringify(val).length * 2;
  } catch {
    return Number.MAX_SAFE_INTEGER;
  }
}

const PROCESS_NAMESPACE_QUEUES = new Map<string, Promise<void>>();

interface WebLockManagerLike {
  request<T>(
    name: string,
    options: { mode: "exclusive" | "shared" },
    callback: () => Promise<T>
  ): Promise<T>;
}

function getWebLocksManager(): WebLockManagerLike | undefined {
  const nav = (globalThis as unknown as { navigator?: { locks?: WebLockManagerLike } })
    .navigator;
  return typeof nav?.locks?.request === "function" ? nav.locks : undefined;
}

/**
 * Coordinates cache mutations across:
 * 1. Separate browser/MV3 extension contexts (tabs, offscreen documents, service workers) via Web Locks (`navigator.locks`),
 * 2. Distinct `ChromeStorageAreaLike` handles sharing backing data within the same runtime via a namespace-keyed promise queue.
 */
function runSerializedNamespaceOp<T>(
  namespace: string,
  op: () => Promise<T>
): Promise<T> {
  const runInProcessQueue = (): Promise<T> => {
    const previous = PROCESS_NAMESPACE_QUEUES.get(namespace) ?? Promise.resolve();
    const current = previous.then(op, op);
    const barrier = current.then(
      () => undefined,
      () => undefined
    );
    PROCESS_NAMESPACE_QUEUES.set(namespace, barrier);
    void barrier.then(() => {
      if (PROCESS_NAMESPACE_QUEUES.get(namespace) === barrier) {
        PROCESS_NAMESPACE_QUEUES.delete(namespace);
      }
    });
    return current;
  };

  const webLocks = getWebLocksManager();
  if (webLocks) {
    return webLocks.request(
      `fanout_cache_lock:${namespace}`,
      { mode: "exclusive" },
      runInProcessQueue
    );
  }
  return runInProcessQueue();
}

/**
 * Quota-safe persistent CacheStore backed by `chrome.storage.local` inside the unpacked MV3 extension.
 */
const STORAGE_NAMESPACE_HEADER = "fanout_ns:";
const STORAGE_SNAPSHOT_HEADER = "fanout_snap:";
const STORAGE_META_PREFIX = "__fanout_meta__:";
const STORAGE_META_CLOCK_KEY = "__fanout_meta__:clock";
const GLOBAL_META_CLOCK_LOCK_SYMBOL = Symbol.for("argon.fanout.metaClockBootstrapLock");

interface PersistentBackendClock {
  backendId: string;
  seq: number;
}

const STORAGE_WORKER_LEDGER_PREFIX = "__fanout_meta__:worker:";

interface PersistentWorkerLedger {
  workerId: string;
  maxSeq: number;
  inFlight: Array<{ seq: number; expiresAt: number }>;
  searchInvalidations: Array<{
    seq: number;
    scopePrefix: string;
    exactKey: string;
    tokens: string[];
    threshold: number;
  }>;
  pageUrlInvalidations: Array<{ urlScopeKey: string; seq: number }>;
  keyInvalidations: Array<{ key: string; seq: number }>;
}

const FALLBACK_STORAGE_CLOCKS = new WeakMap<
  ChromeStorageAreaLike,
  PersistentBackendClock
>();

function generateRandomBackendId(): string {
  const c = (
    globalThis as unknown as {
      crypto?: {
        randomUUID?: () => string;
        getRandomValues?: (a: Uint8Array) => Uint8Array;
      };
    }
  ).crypto;
  if (typeof c?.randomUUID === "function") {
    return `b_${c.randomUUID()}`;
  }
  if (typeof c?.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    return `b_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  }
  return `b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function getFallbackStorageClock(area: ChromeStorageAreaLike): PersistentBackendClock {
  let state = FALLBACK_STORAGE_CLOCKS.get(area);
  if (!state) {
    state = { backendId: generateRandomBackendId(), seq: 0 };
    FALLBACK_STORAGE_CLOCKS.set(area, state);
  }
  return state;
}

function runSerializedMetaClockOp<T>(op: () => Promise<T>): Promise<T> {
  const runLocal = (): Promise<T> => {
    const g = globalThis as unknown as Record<symbol, Promise<void> | undefined>;
    const prev = g[GLOBAL_META_CLOCK_LOCK_SYMBOL] ?? Promise.resolve();
    const current = prev.then(op, op);
    g[GLOBAL_META_CLOCK_LOCK_SYMBOL] = current.then(
      () => undefined,
      () => undefined
    );
    return current;
  };
  const webLocks = getWebLocksManager();
  if (webLocks) {
    return webLocks.request(
      "fanout_cache_meta_clock",
      { mode: "exclusive" },
      runLocal
    );
  }
  return runLocal();
}

function encodeStorageNamespacePrefix(namespace: string): string {
  // Length-prefixed encoding (`fanout_ns:<len>:<namespace>`) is prefix-free across ALL namespaces,
  // so `docs:` (`fanout_ns:5:docs:`) can never match or erase entries from `docs:en:` (`fanout_ns:8:docs:en:`).
  return `${STORAGE_NAMESPACE_HEADER}${namespace.length}:${namespace}`;
}

function encodeStorageSnapshotPrefix(namespace: string): string {
  return `${STORAGE_SNAPSHOT_HEADER}${namespace.length}:${namespace}`;
}

export class ChromeStorageCacheStore implements CacheStore {
  private readonly storage: ChromeStorageAreaLike;
  private readonly namespace: string;
  private readonly storagePrefix: string;
  private readonly snapshotPrefix: string;
  private readonly maxEntries: number;
  private readonly maxTotalBytes: number;
  private readonly maxEntryBytes: number;
  private readonly maxSnapshotBytes: number;
  private legacyUpgradeDone = false;
  private clockBootstrapped = false;
  private cachedBackendId?: string;
  private backendIdPromise?: Promise<string>;
  private localFloorSeq = 0;
  private readonly storeInstanceId: string;
  private readonly workerLedgerKey: string;
  private readonly namespaceWorkerLedgerPrefix: string;
  private readonly namespaceWorkerIndexKey: string;
  private localLedgerChain: Promise<void> = Promise.resolve();
  private localLedgerState: PersistentWorkerLedger;

  constructor(
    namespaceOrOpts: string | ChromeStorageCacheOptions = "fanout_cache:",
    customStorage?: ChromeStorageAreaLike
  ) {
    const opts: ChromeStorageCacheOptions =
      typeof namespaceOrOpts === "string"
        ? { namespace: namespaceOrOpts, storage: customStorage }
        : namespaceOrOpts;

    const globalChrome = (
      globalThis as unknown as { chrome?: { storage?: { local?: ChromeStorageAreaLike } } }
    ).chrome;
    const area = opts.storage ?? globalChrome?.storage?.local;
    if (!area) {
      throw new Error("chrome.storage.local is unavailable in this environment.");
    }
    this.storage = area;
    this.namespace = opts.namespace ?? "fanout_cache:";
    this.storagePrefix = encodeStorageNamespacePrefix(this.namespace);
    this.snapshotPrefix = encodeStorageSnapshotPrefix(this.namespace);
    this.maxEntries = opts.maxEntries ?? 120;
    this.maxTotalBytes = opts.maxTotalBytes ?? 3_500_000;
    this.maxEntryBytes = opts.maxEntryBytes ?? 750_000;
    this.maxSnapshotBytes = opts.maxSnapshotBytes ?? this.maxEntryBytes;
    this.storeInstanceId = generateRandomBackendId();
    this.namespaceWorkerLedgerPrefix = `${STORAGE_WORKER_LEDGER_PREFIX}${this.storagePrefix}:`;
    this.workerLedgerKey = `${this.namespaceWorkerLedgerPrefix}${this.storeInstanceId}`;
    this.namespaceWorkerIndexKey = `__fanout_meta__:worker_idx:${this.storagePrefix}`;
    this.localLedgerState = {
      workerId: this.storeInstanceId,
      maxSeq: 0,
      inFlight: [],
      searchInvalidations: [],
      pageUrlInvalidations: [],
      keyInvalidations: [],
    };
  }

  private runLocalLedgerOp<T>(op: () => Promise<T>): Promise<T> {
    const prev = this.localLedgerChain;
    const current = prev.then(op, op);
    this.localLedgerChain = current.then(
      () => undefined,
      () => undefined
    );
    return current;
  }

  private scanMaxWriteSeqFromRecord(all: Record<string, unknown>): number {
    let maxSeq = 0;
    for (const [k, raw] of Object.entries(all)) {
      if (k.startsWith(STORAGE_WORKER_LEDGER_PREFIX)) {
        const ledger = raw as Partial<PersistentWorkerLedger> | undefined;
        if (
          ledger &&
          typeof ledger.maxSeq === "number" &&
          Number.isFinite(ledger.maxSeq) &&
          ledger.maxSeq > maxSeq
        ) {
          maxSeq = ledger.maxSeq;
        }
        continue;
      }
      if (k.startsWith(STORAGE_META_PREFIX)) continue;
      if (raw && typeof raw === "object") {
        const ws = (raw as CacheEntry<unknown>).writeSeq;
        if (typeof ws === "number" && Number.isFinite(ws) && ws > maxSeq) {
          maxSeq = ws;
        }
      }
    }
    return maxSeq;
  }

  private ensureBackendIdentity(): Promise<string> {
    if (this.cachedBackendId) {
      return Promise.resolve(this.cachedBackendId);
    }
    if (!this.backendIdPromise) {
      this.backendIdPromise = runSerializedMetaClockOp(async () => {
        const fallback = getFallbackStorageClock(this.storage);
        try {
          const all = await this.storage.get(null);
          if (
            !this.legacyUpgradeDone &&
            !Object.entries(all).some(([k, raw]) => this.isOwnedLegacyEntry(k, raw))
          ) {
            this.legacyUpgradeDone = true;
          }
          const snapshotMax = this.scanMaxWriteSeqFromRecord(all);
          if (snapshotMax > this.localFloorSeq) {
            this.localFloorSeq = snapshotMax;
          }
          if (snapshotMax > fallback.seq) {
            fallback.seq = snapshotMax;
          }

          const rawClock = all[STORAGE_META_CLOCK_KEY] as
            | Partial<PersistentBackendClock>
            | undefined;
          if (
            rawClock &&
            typeof rawClock.backendId === "string" &&
            rawClock.backendId.length > 0
          ) {
            const storedSeq =
              typeof rawClock.seq === "number" && Number.isFinite(rawClock.seq)
                ? rawClock.seq
                : 0;
            const effectiveSeq = Math.max(storedSeq, snapshotMax);
            if (effectiveSeq > this.localFloorSeq) {
              this.localFloorSeq = effectiveSeq;
            }
            if (effectiveSeq > fallback.seq) {
              fallback.seq = effectiveSeq;
            }
            if (effectiveSeq > storedSeq) {
              try {
                await this.storage.set({
                  [STORAGE_META_CLOCK_KEY]: {
                    backendId: rawClock.backendId,
                    seq: effectiveSeq,
                  } satisfies PersistentBackendClock,
                });
              } catch {
                // ignore optional clock advance failure
              }
            }
            fallback.backendId = rawClock.backendId;
            this.cachedBackendId = rawClock.backendId;
            this.clockBootstrapped = true;
            return rawClock.backendId;
          }

          const newId = fallback.backendId;
          const initSeq = Math.max(fallback.seq, snapshotMax);
          try {
            await this.storage.set({
              [STORAGE_META_CLOCK_KEY]: {
                backendId: newId,
                seq: initSeq,
              } satisfies PersistentBackendClock,
            });
            this.clockBootstrapped = true;
          } catch {
            // Quota pressure during bootstrap: keep fallback identity in RAM without failing caller
          }
          this.cachedBackendId = newId;
          return newId;
        } catch {
          this.cachedBackendId = fallback.backendId;
          return fallback.backendId;
        }
      });
    }
    return this.backendIdPromise;
  }

  private async lockScopeKey(): Promise<string> {
    const backendId = await this.ensureBackendIdentity();
    return `${backendId}::${this.storagePrefix}`;
  }

  [CACHE_PEEK_ORDER_DOMAIN_SYMBOL](): string | undefined {
    return this.cachedBackendId
      ? `${this.cachedBackendId}::${this.storagePrefix}`
      : undefined;
  }

  async [CACHE_RESOLVE_ORDER_DOMAIN_SYMBOL](): Promise<string> {
    return this.lockScopeKey();
  }

  async [CACHE_ALLOCATE_WRITE_SEQ_SYMBOL](): Promise<number> {
    const backendId = await this.ensureBackendIdentity();
    return runSerializedMetaClockOp(async () => {
      const fallback = getFallbackStorageClock(this.storage);
      let persistedSeq = 0;
      let effectiveBackendId = backendId;
      try {
        if (this.clockBootstrapped) {
          const clockRec = await this.storage.get(STORAGE_META_CLOCK_KEY);
          const rawClock = clockRec[STORAGE_META_CLOCK_KEY] as
            | Partial<PersistentBackendClock>
            | undefined;
          if (rawClock && typeof rawClock.seq === "number" && Number.isFinite(rawClock.seq)) {
            persistedSeq = Math.max(persistedSeq, rawClock.seq);
            if (typeof rawClock.backendId === "string" && rawClock.backendId) {
              effectiveBackendId = rawClock.backendId;
              this.cachedBackendId = effectiveBackendId;
            }
          } else {
            const all = await this.storage.get(null);
            persistedSeq = Math.max(persistedSeq, this.scanMaxWriteSeqFromRecord(all));
          }
        } else {
          const all = await this.storage.get(null);
          const snapMax = this.scanMaxWriteSeqFromRecord(all);
          if (snapMax > persistedSeq) persistedSeq = snapMax;
          const rawClock = all[STORAGE_META_CLOCK_KEY] as
            | Partial<PersistentBackendClock>
            | undefined;
          if (rawClock && typeof rawClock.seq === "number" && Number.isFinite(rawClock.seq)) {
            persistedSeq = Math.max(persistedSeq, rawClock.seq);
          }
          if (rawClock && typeof rawClock.backendId === "string" && rawClock.backendId) {
            effectiveBackendId = rawClock.backendId;
            this.cachedBackendId = effectiveBackendId;
          }
          this.clockBootstrapped = true;
        }
      } catch {
        // Storage read failure falls back to in-memory monotonic floor
      }

      const nextSeq = Math.max(persistedSeq, this.localFloorSeq, fallback.seq) + 1;
      this.localFloorSeq = nextSeq;
      fallback.seq = nextSeq;

      try {
        await this.storage.set({
          [STORAGE_META_CLOCK_KEY]: {
            backendId: effectiveBackendId,
            seq: nextSeq,
          } satisfies PersistentBackendClock,
        });
      } catch {
        // Quota pressure must never fail the caller's fetch/search
      }

      return nextSeq;
    });
  }

  private async registerOwnWorkerInIndex(): Promise<void> {
    const scopeKey = await this.lockScopeKey();
    await runSerializedNamespaceOp(`${scopeKey}::worker_idx`, async () => {
      const rec = await this.storage.get(this.namespaceWorkerIndexKey);
      const existing = Array.isArray(rec[this.namespaceWorkerIndexKey])
        ? (rec[this.namespaceWorkerIndexKey] as unknown[]).filter(
            (x): x is string =>
              typeof x === "string" && x.startsWith(this.namespaceWorkerLedgerPrefix)
          )
        : [];
      if (!existing.includes(this.workerLedgerKey)) {
        existing.push(this.workerLedgerKey);
        await this.storage.set({ [this.namespaceWorkerIndexKey]: existing });
      }
    });
  }

  private async loadNamespaceWorkerLedgers(): Promise<Record<string, unknown>> {
    const idxRec = await this.storage.get([
      this.namespaceWorkerIndexKey,
      this.workerLedgerKey,
    ]);
    const rawList = idxRec[this.namespaceWorkerIndexKey];
    const indexedKeys = Array.isArray(rawList)
      ? rawList.filter(
          (x): x is string =>
            typeof x === "string" && x.startsWith(this.namespaceWorkerLedgerPrefix)
        )
      : [];
    const extraKeys = indexedKeys.filter((k) => k !== this.workerLedgerKey);
    const out: Record<string, unknown> = {};
    if (idxRec[this.workerLedgerKey] !== undefined) {
      out[this.workerLedgerKey] = idxRec[this.workerLedgerKey];
    }
    if (extraKeys.length > 0) {
      const extraRec = await this.storage.get(extraKeys);
      for (const k of extraKeys) {
        if (extraRec[k] !== undefined) {
          out[k] = extraRec[k];
        }
      }
    }
    return out;
  }

  async [CACHE_BEGIN_PERSISTENT_TICKET_SYMBOL](
    leaseMs: number
  ): Promise<{ seq: number; expiresAt: number }> {
    const seq = await this[CACHE_ALLOCATE_WRITE_SEQ_SYMBOL]();
    return this.runLocalLedgerOp(async () => {
      const now = Date.now();
      const expiresAt = now + Math.max(10, leaseMs);
      this.localLedgerState.inFlight = this.localLedgerState.inFlight.filter(
        (l) => l.expiresAt > now
      );
      this.localLedgerState.inFlight.push({ seq, expiresAt });
      if (seq > this.localLedgerState.maxSeq) {
        this.localLedgerState.maxSeq = seq;
      }
      try {
        await this.storage.set({
          [this.workerLedgerKey]: cloneCachePayload(this.localLedgerState),
        });
        await this.registerOwnWorkerInIndex();
      } catch {
        // Quota pressure must never block search/fetch execution
      }
      return { seq, expiresAt };
    });
  }

  async [CACHE_RECORD_PERSISTENT_INVALIDATION_SYMBOL](
    rec: PersistentInvalidationRecord
  ): Promise<void> {
    return this.runLocalLedgerOp(async () => {
      if (rec.seq > this.localLedgerState.maxSeq) {
        this.localLedgerState.maxSeq = rec.seq;
      }
      if (rec.kind === "search") {
        this.localLedgerState.searchInvalidations.push({
          seq: rec.seq,
          scopePrefix: rec.scopePrefix,
          exactKey: rec.exactKey,
          tokens: [...rec.tokens],
          threshold: rec.threshold,
        });
      } else if (rec.kind === "page_url") {
        this.localLedgerState.pageUrlInvalidations.push({
          urlScopeKey: rec.urlScopeKey,
          seq: rec.seq,
        });
      } else {
        this.localLedgerState.keyInvalidations.push({
          key: rec.key,
          seq: rec.seq,
        });
      }
      try {
        await this.storage.set({
          [this.workerLedgerKey]: cloneCachePayload(this.localLedgerState),
        });
        await this.registerOwnWorkerInIndex();
      } catch {
        // Quota pressure must never mask caller response
      }
    });
  }

  async [CACHE_CHECK_PERSISTENT_SUPERSEDED_SYMBOL](
    query: PersistentSupersedeQuery
  ): Promise<boolean> {
    let all: Record<string, unknown>;
    try {
      all = await this.loadNamespaceWorkerLedgers();
    } catch {
      return false;
    }

    const now = Date.now();
    const ownRaw = all[this.workerLedgerKey] as
      | Partial<PersistentWorkerLedger>
      | undefined;
    if (ownRaw && Array.isArray(ownRaw.inFlight)) {
      const ownLease = ownRaw.inFlight.find((l) => l.seq === query.seq);
      if (!ownLease || ownLease.expiresAt <= now) {
        return true;
      }
    }

    for (const [k, raw] of Object.entries(all)) {
      if (!k.startsWith(this.namespaceWorkerLedgerPrefix)) continue;
      if (!raw || typeof raw !== "object") continue;
      const ledger = raw as Partial<PersistentWorkerLedger>;

      if (query.kind === "search") {
        if (Array.isArray(ledger.keyInvalidations)) {
          for (const ki of ledger.keyInvalidations) {
            if (ki.seq > query.seq && ki.key === query.exactKey) {
              return true;
            }
          }
        }
        if (Array.isArray(ledger.searchInvalidations)) {
          for (const inv of ledger.searchInvalidations) {
            if (inv.seq <= query.seq) continue;
            if (inv.exactKey === query.exactKey) return true;
            if (
              inv.scopePrefix === query.scopePrefix &&
              query.tokens.length > 0 &&
              Array.isArray(inv.tokens) &&
              inv.tokens.length > 0 &&
              computeParaphraseSimilarity(query.tokens, inv.tokens) >= inv.threshold
            ) {
              return true;
            }
          }
        }
      } else {
        if (Array.isArray(ledger.keyInvalidations)) {
          for (const ki of ledger.keyInvalidations) {
            if (ki.seq > query.seq && ki.key === query.cacheKey) {
              return true;
            }
          }
        }
        if (Array.isArray(ledger.pageUrlInvalidations)) {
          for (const pi of ledger.pageUrlInvalidations) {
            if (
              pi.seq > query.seq &&
              (pi.urlScopeKey === query.urlScopeKey ||
                (query.canonUrlScopeKey !== undefined &&
                  pi.urlScopeKey === query.canonUrlScopeKey))
            ) {
              return true;
            }
          }
        }
      }
    }

    return false;
  }

  async [CACHE_FINISH_PERSISTENT_TICKET_SYMBOL](seq: number): Promise<void> {
    return this.runLocalLedgerOp(async () => {
      const now = Date.now();
      this.localLedgerState.inFlight = this.localLedgerState.inFlight.filter(
        (l) => l.seq !== seq && l.expiresAt > now
      );

      let all: Record<string, unknown> = {};
      try {
        all = await this.loadNamespaceWorkerLedgers();
      } catch {
        return;
      }

      let globalMinActiveSeq = Infinity;
      for (const l of this.localLedgerState.inFlight) {
        if (l.seq < globalMinActiveSeq) globalMinActiveSeq = l.seq;
      }

      for (const [k, raw] of Object.entries(all)) {
        if (!k.startsWith(this.namespaceWorkerLedgerPrefix) || k === this.workerLedgerKey) {
          continue;
        }
        if (!raw || typeof raw !== "object") continue;
        const other = raw as Partial<PersistentWorkerLedger>;
        if (Array.isArray(other.inFlight)) {
          for (const l of other.inFlight) {
            if (typeof l.expiresAt === "number" && l.expiresAt > now && l.seq < globalMinActiveSeq) {
              globalMinActiveSeq = l.seq;
            }
          }
        }
      }

      this.localLedgerState.searchInvalidations =
        this.localLedgerState.searchInvalidations.filter(
          (inv) => inv.seq > globalMinActiveSeq
        );
      this.localLedgerState.pageUrlInvalidations =
        this.localLedgerState.pageUrlInvalidations.filter(
          (pi) => pi.seq > globalMinActiveSeq
        );
      this.localLedgerState.keyInvalidations =
        this.localLedgerState.keyInvalidations.filter(
          (ki) => ki.seq > globalMinActiveSeq
        );

      const keysToRemove: string[] = [];
      const ownIsEmpty =
        this.localLedgerState.inFlight.length === 0 &&
        this.localLedgerState.searchInvalidations.length === 0 &&
        this.localLedgerState.pageUrlInvalidations.length === 0 &&
        this.localLedgerState.keyInvalidations.length === 0;

      if (ownIsEmpty) {
        keysToRemove.push(this.workerLedgerKey);
      } else {
        try {
          await this.storage.set({
            [this.workerLedgerKey]: cloneCachePayload(this.localLedgerState),
          });
        } catch {
          // ignore cleanup write failure
        }
      }

      // Also retire any other worker's ledger key that now has zero active leases and zero needed invalidations
      for (const [k, raw] of Object.entries(all)) {
        if (!k.startsWith(this.namespaceWorkerLedgerPrefix) || k === this.workerLedgerKey) {
          continue;
        }
        if (!raw || typeof raw !== "object") {
          keysToRemove.push(k);
          continue;
        }
        const other = raw as Partial<PersistentWorkerLedger>;
        const hasActiveLease =
          Array.isArray(other.inFlight) &&
          other.inFlight.some((l) => typeof l.expiresAt === "number" && l.expiresAt > now);
        if (hasActiveLease) continue;

        const hasNeededSearchInv =
          Array.isArray(other.searchInvalidations) &&
          other.searchInvalidations.some((inv) => inv.seq > globalMinActiveSeq);
        const hasNeededUrlInv =
          Array.isArray(other.pageUrlInvalidations) &&
          other.pageUrlInvalidations.some((pi) => pi.seq > globalMinActiveSeq);
        const hasNeededKeyInv =
          Array.isArray(other.keyInvalidations) &&
          other.keyInvalidations.some((ki) => ki.seq > globalMinActiveSeq);

        if (!hasNeededSearchInv && !hasNeededUrlInv && !hasNeededKeyInv) {
          keysToRemove.push(k);
        }
      }

      if (keysToRemove.length > 0) {
        try {
          await this.storage.remove(keysToRemove);
          const removedSet = new Set(keysToRemove);
          const scopeKey = await this.lockScopeKey();
          await runSerializedNamespaceOp(`${scopeKey}::worker_idx`, async () => {
            const rec = await this.storage.get(this.namespaceWorkerIndexKey);
            const existing = Array.isArray(rec[this.namespaceWorkerIndexKey])
              ? (rec[this.namespaceWorkerIndexKey] as unknown[]).filter(
                  (x): x is string =>
                    typeof x === "string" &&
                    x.startsWith(this.namespaceWorkerLedgerPrefix) &&
                    !removedSet.has(x)
                )
              : [];
            if (existing.length === 0) {
              await this.storage.remove(this.namespaceWorkerIndexKey);
            } else {
              await this.storage.set({ [this.namespaceWorkerIndexKey]: existing });
            }
          });
        } catch {
          // ignore cleanup remove failure
        }
      }
    });
  }

  private fullKey(key: string): string {
    return `${this.storagePrefix}${key}`;
  }

  private snapshotKey(key: string): string {
    return `${this.snapshotPrefix}${key}`;
  }

  /**
   * Length-delimited, percent-encoded v2 durable snapshot key codec (Ponytail #3 & G05):
   * Separates pointers (`#v2:<len>%<encKey>::ptr`), generation slots (`#v2:<len>%<encKey>::slot:<gen>`),
   * and legacy snapshot records into provably disjoint key spaces even when caller keys contain
   * `::ptr`, `::slot:`, colons, or length prefixes.
   */
  private snapshotV2Base(key: string): string {
    const enc = encodeKeyComponent(key);
    return `${this.snapshotPrefix}#v2:${enc.length}%${enc}`;
  }

  private snapshotV2PtrKey(key: string): string {
    return `${this.snapshotV2Base(key)}::ptr`;
  }

  private snapshotV2SlotPrefix(key: string): string {
    return `${this.snapshotV2Base(key)}::slot:`;
  }

  private snapshotV2SlotKey(key: string, gen: string): string {
    return `${this.snapshotV2SlotPrefix(key)}${gen}`;
  }

  private belongsToNamespace(storageKey: string): boolean {
    return storageKey.startsWith(this.storagePrefix);
  }

  private isOwnedLegacyEntry(storageKey: string, raw: unknown): boolean {
    if (storageKey.startsWith(STORAGE_META_PREFIX)) return false;
    if (storageKey.startsWith(STORAGE_NAMESPACE_HEADER)) return false;
    if (storageKey.startsWith(STORAGE_SNAPSHOT_HEADER)) return false;
    if (!storageKey.startsWith(this.namespace)) return false;
    if (
      raw &&
      typeof raw === "object" &&
      typeof (raw as CacheEntry<unknown>).key === "string"
    ) {
      return storageKey === `${this.namespace}${(raw as CacheEntry<unknown>).key}`;
    }
    return (
      this.namespace === "fanout_cache:" &&
      (!raw || typeof raw !== "object")
    );
  }

  private async ensureLegacyUpgraded(): Promise<void> {
    if (this.legacyUpgradeDone) return;
    const scopeKey = this.cachedBackendId
      ? `${this.cachedBackendId}::${this.storagePrefix}`
      : this.storagePrefix;
    await runSerializedNamespaceOp(scopeKey, async () => {
      if (this.legacyUpgradeDone) return;
      await this.migrateLegacyEntriesInLock();
    });
  }

  private async migrateLegacyEntriesInLock(): Promise<void> {
    const all = await this.storage.get(null);
    const now = Date.now();
    const deadLegacyToRemove: string[] = [];
    const migratable: Array<{
      legacyKey: string;
      targetFk: string;
      entry: CacheEntry<unknown>;
    }> = [];

    for (const [k, raw] of Object.entries(all)) {
      if (!this.isOwnedLegacyEntry(k, raw)) continue;
      if (!raw || typeof raw !== "object") {
        deadLegacyToRemove.push(k);
        continue;
      }
      const entry = raw as CacheEntry<unknown>;
      if (
        typeof entry.key !== "string" ||
        typeof entry.expiresAt !== "number" ||
        entry.expiresAt <= now ||
        this.maxEntries <= 0
      ) {
        deadLegacyToRemove.push(k);
        continue;
      }
      const targetFk = this.fullKey(entry.key);
      if (targetFk in all) {
        // New-format replacement already exists in storage; legacy duplicate is safe to remove
        deadLegacyToRemove.push(k);
        continue;
      }
      const bytes = estimateJsonBytes(entry);
      if (bytes <= this.maxEntryBytes && bytes <= this.maxTotalBytes) {
        migratable.push({
          legacyKey: k,
          targetFk,
          entry: cloneCachePayload(entry),
        });
      } else {
        deadLegacyToRemove.push(k);
      }
    }

    let allCompleted = true;

    // Remove expired/corrupt/already-migrated legacy entries first to free quota before writing replacements
    if (deadLegacyToRemove.length > 0) {
      try {
        await this.storage.remove(deadLegacyToRemove);
      } catch {
        allCompleted = false;
      }
    }

    if (migratable.length > 0) {
      const batchToSet: Record<string, CacheEntry<unknown>> = {};
      for (const m of migratable) {
        batchToSet[m.targetFk] = m.entry;
      }

      let batchStored = false;
      try {
        await this.storage.set(batchToSet);
        batchStored = true;
      } catch {
        batchStored = false;
      }

      if (!batchStored && migratable.length > 1) {
        // Retry individually so partial quota still migrates as many valid entries as possible
        for (const m of migratable) {
          try {
            await this.storage.set({ [m.targetFk]: m.entry });
          } catch {
            allCompleted = false;
          }
        }
      } else if (!batchStored) {
        allCompleted = false;
      }

      // Only delete a valid legacy entry AFTER confirming its new-format replacement is persisted
      let verifyWritten: Record<string, unknown> = {};
      try {
        verifyWritten = await this.storage.get(migratable.map((m) => m.targetFk));
      } catch {
        allCompleted = false;
      }

      const confirmedLegacyToRemove: string[] = [];
      for (const m of migratable) {
        if (verifyWritten[m.targetFk] !== undefined) {
          confirmedLegacyToRemove.push(m.legacyKey);
        } else {
          allCompleted = false;
        }
      }

      if (confirmedLegacyToRemove.length > 0) {
        try {
          await this.storage.remove(confirmedLegacyToRemove);
        } catch {
          allCompleted = false;
        }
        await this.reconcilePostWriteLimits();
      }
    }

    this.legacyUpgradeDone = allCompleted;
  }

  async get<T>(key: string): Promise<CacheEntry<T> | null> {
    const fk = this.fullKey(key);
    let rec = await this.storage.get(fk);
    let entry = rec[fk] as CacheEntry<T> | undefined;
    if (!entry && !this.legacyUpgradeDone) {
      await this.ensureLegacyUpgraded();
      rec = await this.storage.get(fk);
      entry = rec[fk] as CacheEntry<T> | undefined;
      if (!entry) {
        // Fallback to preserved valid legacy entry when a quota failure prevented writing the replacement
        const legacyKey = `${this.namespace}${key}`;
        const legacyRec = await this.storage.get(legacyKey);
        const legacyRaw = legacyRec[legacyKey];
        if (this.isOwnedLegacyEntry(legacyKey, legacyRaw)) {
          entry = legacyRaw as CacheEntry<T>;
        }
      }
    }
    if (!entry) return null;
    if (entry.expiresAt <= Date.now()) {
      // Pure read-only miss on expiry: never delete here or an in-flight read can erase a concurrent refresh.
      return null;
    }
    return cloneCachePayload(entry);
  }

  private async reconcilePostWriteLimits(): Promise<void> {
    const postAll = await this.storage.get(null);
    const now = Date.now();
    const excessOrExpired: string[] = [];
    const active: Array<{ fk: string; createdAt: number; bytes: number }> = [];
    let totalBytes = 0;

    for (const [k, raw] of Object.entries(postAll)) {
      if (isSerializedIndexSnapshotEntry(raw)) {
        // Protect pre-v1.1.1 legacy index snapshots from disposable LRU eviction (R04)
        continue;
      }
      if (this.isOwnedLegacyEntry(k, raw)) {
        const legacyEntry = raw as CacheEntry<unknown> | undefined;
        if (
          !legacyEntry ||
          typeof legacyEntry.key !== "string" ||
          typeof legacyEntry.expiresAt !== "number" ||
          legacyEntry.expiresAt <= now ||
          this.fullKey(legacyEntry.key) in postAll
        ) {
          excessOrExpired.push(k);
          continue;
        }
        const b = estimateJsonBytes(legacyEntry);
        active.push({ fk: k, createdAt: legacyEntry.createdAt ?? 0, bytes: b });
        totalBytes += b;
        continue;
      }
      if (!this.belongsToNamespace(k)) continue;
      const existing = raw as CacheEntry<unknown> | undefined;
      if (!existing || existing.expiresAt <= now) {
        excessOrExpired.push(k);
        continue;
      }
      const b = estimateJsonBytes(existing);
      active.push({ fk: k, createdAt: existing.createdAt ?? 0, bytes: b });
      totalBytes += b;
    }

    // Deterministic total ordering `(createdAt, fk)` guarantees identical eviction decisions even across isolated realms
    active.sort((a, b) =>
      a.createdAt === b.createdAt
        ? a.fk.localeCompare(b.fk)
        : a.createdAt - b.createdAt
    );

    while (
      active.length > 0 &&
      (active.length > this.maxEntries || totalBytes > this.maxTotalBytes)
    ) {
      const oldest = active.shift()!;
      excessOrExpired.push(oldest.fk);
      totalBytes -= oldest.bytes;
    }

    if (excessOrExpired.length > 0) {
      try {
        await this.storage.remove(excessOrExpired);
      } catch {
        // best-effort post-write cap enforcement
      }
    }
  }

  async [CACHE_PEEK_ENTRY_META_SYMBOL](
    key: string
  ): Promise<{ writeSeq: number; createdAt: number; expiresAt: number } | null> {
    const fk = this.fullKey(key);
    const rec = await this.storage.get(fk);
    let entry = rec[fk] as CacheEntry<unknown> | undefined;
    if (!entry && !this.legacyUpgradeDone) {
      const legacyKey = `${this.namespace}${key}`;
      const legRec = await this.storage.get(legacyKey);
      if (this.isOwnedLegacyEntry(legacyKey, legRec[legacyKey])) {
        entry = legRec[legacyKey] as CacheEntry<unknown>;
      }
    }
    if (!entry || entry.expiresAt <= Date.now()) {
      return null;
    }
    return {
      writeSeq: entry.writeSeq ?? 0,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
    };
  }

  async [CACHE_QUERY_URL_DEPENDENTS_SYMBOL](
    targetCanons: ReadonlySet<string>
  ): Promise<string[]> {
    await this.ensureLegacyUpgraded();
    const all = await this.storage.get(null);
    const now = Date.now();
    const seen = new Set<string>();
    const out: string[] = [];

    for (const [fk, raw] of Object.entries(all)) {
      let entry: CacheEntry<unknown> | undefined;
      let logicalKey: string | undefined;
      if (this.belongsToNamespace(fk)) {
        entry = raw as CacheEntry<unknown> | undefined;
        logicalKey = fk.slice(this.storagePrefix.length);
      } else if (!this.legacyUpgradeDone && this.isOwnedLegacyEntry(fk, raw)) {
        entry = raw as CacheEntry<unknown> | undefined;
        logicalKey = typeof entry?.key === "string" ? entry.key : undefined;
      }
      if (
        !entry ||
        !logicalKey ||
        seen.has(logicalKey) ||
        typeof entry.expiresAt !== "number" ||
        entry.expiresAt <= now
      ) {
        continue;
      }
      const canons = extractCanonicalUrlsForCacheEntry(entry);
      for (const c of canons) {
        if (targetCanons.has(c)) {
          seen.add(logicalKey);
          out.push(logicalKey);
          break;
        }
      }
    }
    return out;
  }

  async [CACHE_CONDITIONAL_DELETE_SYMBOL](
    key: string,
    maxWriteSeq: number
  ): Promise<boolean> {
    const fk = this.fullKey(key);
    const legacySameKey = `${this.namespace}${key}`;
    const scopeKey = await this.lockScopeKey();

    return runSerializedNamespaceOp(scopeKey, async () => {
      const keysToCheck = this.legacyUpgradeDone ? [fk] : [fk, legacySameKey];
      const rec = await this.storage.get(keysToCheck);
      const toRemove: string[] = [];

      const modern = rec[fk] as CacheEntry<unknown> | undefined;
      if (modern) {
        if (maxWriteSeq > 0 && (modern.writeSeq ?? 0) > maxWriteSeq) {
          return false;
        }
        toRemove.push(fk);
      }

      if (!this.legacyUpgradeDone && this.isOwnedLegacyEntry(legacySameKey, rec[legacySameKey])) {
        const leg = rec[legacySameKey] as CacheEntry<unknown>;
        if (maxWriteSeq > 0 && (leg.writeSeq ?? 0) > maxWriteSeq) {
          return false;
        }
        toRemove.push(legacySameKey);
      }

      if (toRemove.length === 0) return false;
      await this.storage.remove(toRemove);
      return true;
    });
  }

  async [CACHE_SAVE_DURABLE_SNAPSHOT_SYMBOL]<T>(entry: CacheEntry<T>): Promise<void> {
    const isolated = cloneCachePayload(entry);
    const ptrFk = this.snapshotV2PtrKey(isolated.key);
    const slotPrefix = this.snapshotV2SlotPrefix(isolated.key);
    const legacyDirectFk = this.snapshotKey(isolated.key);
    const legacyV113PtrFk = `${legacyDirectFk}::ptr`;
    const legacyV113SlotPrefix = `${legacyDirectFk}::slot:`;
    const snapBytes = estimateJsonBytes(isolated);
    const effectiveLimit =
      this.maxTotalBytes > 0
        ? Math.min(this.maxSnapshotBytes, this.maxTotalBytes)
        : this.maxSnapshotBytes;

    if (effectiveLimit <= 0 || snapBytes > effectiveLimit) {
      throw new Error(
        `Durable snapshot "${isolated.key}" (${snapBytes} bytes) exceeds storage limit (${effectiveLimit} bytes); previous snapshot preserved.`
      );
    }

    const gen = `${isolated.createdAt}_${Math.random().toString(36).slice(2, 10)}`;
    const newSlotFk = this.snapshotV2SlotKey(isolated.key, gen);
    const expectedFingerprint = computeSnapshotFingerprint(isolated.value);
    const stagedRecord = {
      ...isolated,
      snapshotGen: gen,
      snapshotFingerprint: expectedFingerprint,
    };

    const scopeKey = await this.lockScopeKey();
    return runSerializedNamespaceOp(scopeKey, async () => {
      let quotaCleanupAttempted = false;

      const writeWithQuotaRetry = async (items: Record<string, unknown>): Promise<void> => {
        try {
          await this.storage.set(items);
          return;
        } catch (firstErr) {
          // Strictly reclaim disposable entries ONLY on confirmed storage quota/capacity errors (R04 & F13)
          if (quotaCleanupAttempted || !isQuotaStorageError(firstErr)) {
            throw firstErr instanceof Error ? firstErr : new Error(String(firstErr));
          }
          quotaCleanupAttempted = true;

          let all: Record<string, unknown> = {};
          try {
            all = await this.storage.get(null);
          } catch {
            throw firstErr instanceof Error ? firstErr : new Error(String(firstErr));
          }

          const modernSelfKey = this.fullKey(isolated.key);
          const legacySelfKey = `${this.namespace}${isolated.key}`;
          const disposableKeys = Object.keys(all).filter(
            (k) =>
              k !== modernSelfKey &&
              k !== legacySelfKey &&
              (this.belongsToNamespace(k) || this.isOwnedLegacyEntry(k, all[k])) &&
              !isSerializedIndexSnapshotEntry(all[k])
          );
          if (disposableKeys.length === 0) {
            throw firstErr instanceof Error ? firstErr : new Error(String(firstErr));
          }
          try {
            await this.storage.remove(disposableKeys);
          } catch {
            // ignore eviction error before retry
          }
          await this.storage.set(items);
        }
      };

      const prevPtrRec = await this.storage
        .get(ptrFk)
        .catch(() => ({} as Record<string, unknown>));
      const prevPtr = prevPtrRec[ptrFk] as
        | { activeSlotFk?: string; gen?: string; key?: string }
        | undefined;
      const previousSlotFk =
        prevPtr &&
        typeof prevPtr.activeSlotFk === "string" &&
        prevPtr.activeSlotFk.startsWith(slotPrefix) &&
        (prevPtr.key === undefined || prevPtr.key === isolated.key)
          ? prevPtr.activeSlotFk
          : undefined;

      // Phase 1: Stage candidate snapshot into an isolated v2 generation slot without touching active pointer
      await writeWithQuotaRetry({ [newSlotFk]: stagedRecord });

      // Phase 2: Verify read-back generation and exact payload fingerprint BEFORE advancing active pointer (F12)
      try {
        const verifyRec = await this.storage.get(newSlotFk);
        const readBack = verifyRec[newSlotFk] as
          | (CacheEntry<T> & { snapshotGen?: string; snapshotFingerprint?: string })
          | undefined;
        if (
          !readBack ||
          typeof readBack !== "object" ||
          readBack.snapshotGen !== gen ||
          readBack.key !== isolated.key ||
          readBack.createdAt !== isolated.createdAt ||
          computeSnapshotFingerprint(readBack.value) !== expectedFingerprint
        ) {
          throw new Error(
            `Durable snapshot "${isolated.key}" failed generation/payload verification after write; previous snapshot preserved.`
          );
        }

        // Phase 3 (Single Commit Point): Advance active v2 pointer to verified generation slot
        await writeWithQuotaRetry({
          [ptrFk]: {
            v: 2,
            activeSlotFk: newSlotFk,
            gen,
            key: isolated.key,
            createdAt: isolated.createdAt,
          },
        });
      } catch (err) {
        await this.storage.remove(newSlotFk).catch(() => undefined);
        throw err instanceof Error ? err : new Error(String(err));
      }

      // Phase 4 (Post-Commit Best-Effort Cleanup): Retire owned prior v2 slot and verified legacy records ONLY (G05 & F12)
      try {
        const retireKeys: string[] = [];
        if (previousSlotFk && previousSlotFk !== newSlotFk) {
          retireKeys.push(previousSlotFk);
        }

        const modernOrdinaryFk = this.fullKey(isolated.key);
        const legacyOrdinaryFk = `${this.namespace}${isolated.key}`;
        const legacyCandidates = await this.storage
          .get([legacyV113PtrFk, legacyDirectFk, modernOrdinaryFk, legacyOrdinaryFk])
          .catch(() => ({} as Record<string, unknown>));

        // Verify legacy v1.1.3 pointer + slot belong to this exact logical key before retiring (G05)
        const rawLegPtr = legacyCandidates[legacyV113PtrFk] as
          | { activeSlotFk?: unknown; gen?: unknown; key?: unknown; value?: unknown }
          | undefined;
        if (
          rawLegPtr &&
          typeof rawLegPtr === "object" &&
          rawLegPtr.value === undefined &&
          typeof rawLegPtr.activeSlotFk === "string" &&
          rawLegPtr.activeSlotFk.startsWith(legacyV113SlotPrefix) &&
          (rawLegPtr.key === isolated.key || rawLegPtr.key === undefined)
        ) {
          const legSlotFk = rawLegPtr.activeSlotFk;
          const legSlotRec = await this.storage
            .get(legSlotFk)
            .catch(() => ({} as Record<string, unknown>));
          const legSlot = legSlotRec[legSlotFk] as Partial<CacheEntry<unknown>> | undefined;
          if (!legSlot || legSlot.key === isolated.key) {
            retireKeys.push(legacyV113PtrFk);
            if (legSlot && legSlot.key === isolated.key) {
              retireKeys.push(legSlotFk);
            }
          }
        }

        // Verify legacy v1.1.1/v1.1.2 direct snapshot belongs to this exact logical key and is NOT another key's pointer (G05)
        const rawLegDirect = legacyCandidates[legacyDirectFk] as
          | (Partial<CacheEntry<unknown>> & { activeSlotFk?: unknown })
          | undefined;
        if (
          rawLegDirect &&
          typeof rawLegDirect === "object" &&
          rawLegDirect.activeSlotFk === undefined &&
          "value" in rawLegDirect &&
          rawLegDirect.key === isolated.key
        ) {
          retireKeys.push(legacyDirectFk);
        }

        const modOrd = legacyCandidates[modernOrdinaryFk] as Partial<CacheEntry<unknown>> | undefined;
        if (modOrd && modOrd.key === isolated.key && isSerializedIndexSnapshotEntry(modOrd)) {
          retireKeys.push(modernOrdinaryFk);
        }
        const legOrd = legacyCandidates[legacyOrdinaryFk] as Partial<CacheEntry<unknown>> | undefined;
        if (
          legOrd &&
          legOrd.key === isolated.key &&
          this.isOwnedLegacyEntry(legacyOrdinaryFk, legOrd) &&
          isSerializedIndexSnapshotEntry(legOrd)
        ) {
          retireKeys.push(legacyOrdinaryFk);
        }
        if (retireKeys.length > 0) {
          await this.storage.remove(Array.from(new Set(retireKeys))).catch(() => undefined);
        }
      } catch {
        // Post-commit cleanup is non-fatal
      }
    });
  }

  private validateStagedSnapshotRecord<T>(
    key: string,
    expectedGen: string | undefined,
    requireFingerprint: boolean,
    slotRaw: CacheEntry<T> & { snapshotGen?: unknown; snapshotFingerprint?: unknown }
  ): CacheEntry<T> | null {
    if (!slotRaw || typeof slotRaw !== "object" || Array.isArray(slotRaw)) {
      throw new Error(`Durable snapshot "${key}" integrity check failed: malformed slot record.`);
    }
    if (slotRaw.key !== key) {
      throw new Error(
        `Durable snapshot "${key}" integrity check failed: record key "${String(slotRaw.key)}" does not match.`
      );
    }
    if (expectedGen !== undefined && slotRaw.snapshotGen !== expectedGen) {
      throw new Error(
        `Durable snapshot "${key}" integrity check failed: generation "${String(
          slotRaw.snapshotGen
        )}" does not match pointer generation "${expectedGen}".`
      );
    }
    if (requireFingerprint || slotRaw.snapshotFingerprint !== undefined) {
      if (typeof slotRaw.snapshotFingerprint !== "string" || !slotRaw.snapshotFingerprint) {
        throw new Error(
          `Durable snapshot "${key}" integrity check failed: missing payload fingerprint.`
        );
      }
      const actualFingerprint = computeSnapshotFingerprint(slotRaw.value);
      if (actualFingerprint !== slotRaw.snapshotFingerprint) {
        throw new Error(
          `Durable snapshot "${key}" integrity check failed: payload fingerprint mismatch.`
        );
      }
    }
    if (typeof slotRaw.expiresAt !== "number" || !Number.isFinite(slotRaw.expiresAt)) {
      throw new Error(
        `Durable snapshot "${key}" integrity check failed: invalid expiration timestamp.`
      );
    }
    if (slotRaw.expiresAt <= Date.now()) {
      return null;
    }
    const cleaned = cloneCachePayload(slotRaw);
    delete cleaned.snapshotGen;
    delete cleaned.snapshotFingerprint;
    return cleaned;
  }

  private async tryReadV2DurableSnapshotOnce<T>(
    key: string
  ): Promise<
    | { status: "found"; entry: CacheEntry<T> | null }
    | { status: "absent" }
    | { status: "retry" }
  > {
    const ptrFk = this.snapshotV2PtrKey(key);
    const slotPrefix = this.snapshotV2SlotPrefix(key);
    const ptrRec = await this.storage.get(ptrFk);
    const rawPtr = ptrRec[ptrFk];
    if (rawPtr === undefined) {
      return { status: "absent" };
    }
    if (!rawPtr || typeof rawPtr !== "object" || Array.isArray(rawPtr)) {
      throw new Error(`Durable snapshot "${key}" integrity check failed: corrupt pointer record.`);
    }
    const ptr = rawPtr as {
      activeSlotFk?: unknown;
      gen?: unknown;
      key?: unknown;
    };
    if (
      ptr.key !== key ||
      typeof ptr.gen !== "string" ||
      !ptr.gen ||
      typeof ptr.activeSlotFk !== "string" ||
      !ptr.activeSlotFk.startsWith(slotPrefix) ||
      ptr.activeSlotFk !== this.snapshotV2SlotKey(key, ptr.gen)
    ) {
      throw new Error(
        `Durable snapshot "${key}" integrity check failed: invalid pointer metadata.`
      );
    }

    const slotRec = await this.storage.get(ptr.activeSlotFk);
    const slotRaw = slotRec[ptr.activeSlotFk] as
      | (CacheEntry<T> & { snapshotGen?: unknown; snapshotFingerprint?: unknown })
      | undefined;

    if (slotRaw === undefined) {
      // Distinguish concurrent replacement (`G06`) from an unchanged broken pointer (`G06` & `G07`)
      const recheckRec = await this.storage.get(ptrFk);
      const recheckPtr = recheckRec[ptrFk] as
        | { activeSlotFk?: unknown; gen?: unknown }
        | undefined;
      if (
        recheckPtr &&
        recheckPtr.activeSlotFk === ptr.activeSlotFk &&
        recheckPtr.gen === ptr.gen
      ) {
        throw new Error(
          `Durable snapshot "${key}" storage error: active slot "${ptr.gen}" is missing.`
        );
      }
      return { status: "retry" };
    }

    return {
      status: "found",
      entry: this.validateStagedSnapshotRecord<T>(key, ptr.gen, true, slotRaw),
    };
  }

  async [CACHE_LOAD_DURABLE_SNAPSHOT_SYMBOL]<T>(
    key: string
  ): Promise<CacheEntry<T> | null> {
    // 1. Disjoint v2 pointer + generation slot path with bounded retry + serialized fallback on concurrent replacement (G05, G06 & G07)
    for (let attempt = 0; attempt < 3; attempt++) {
      const v2 = await this.tryReadV2DurableSnapshotOnce<T>(key);
      if (v2.status === "found") {
        return v2.entry;
      }
      if (v2.status === "absent") {
        break;
      }
    }
    {
      const ptrCheck = await this.storage.get(this.snapshotV2PtrKey(key));
      if (ptrCheck[this.snapshotV2PtrKey(key)] !== undefined) {
        const scopeKey = await this.lockScopeKey();
        return runSerializedNamespaceOp(scopeKey, async () => {
          const locked = await this.tryReadV2DurableSnapshotOnce<T>(key);
          if (locked.status === "found") return locked.entry;
          if (locked.status === "absent") return null;
          throw new Error(
            `Durable snapshot "${key}" storage error: unable to resolve consistent generation.`
          );
        });
      }
    }

    // 2. Explicit compatibility path for legacy v1.1.3 (`::ptr` / `::slot:`) and v1.1.1/v1.1.2 direct snapshots (G05 & G07)
    const legacyDirectFk = this.snapshotKey(key);
    const legacyV113PtrFk = `${legacyDirectFk}::ptr`;
    const legacyV113SlotPrefix = `${legacyDirectFk}::slot:`;
    const legRec = await this.storage.get([legacyV113PtrFk, legacyDirectFk]);

    const legPtr = legRec[legacyV113PtrFk] as
      | { activeSlotFk?: unknown; gen?: unknown; key?: unknown; value?: unknown }
      | undefined;
    if (
      legPtr &&
      typeof legPtr === "object" &&
      legPtr.value === undefined &&
      typeof legPtr.activeSlotFk === "string" &&
      legPtr.activeSlotFk.startsWith(legacyV113SlotPrefix)
    ) {
      if (legPtr.key !== undefined && legPtr.key !== key) {
        throw new Error(
          `Durable snapshot "${key}" integrity check failed: legacy pointer key mismatch.`
        );
      }
      const slotFk = legPtr.activeSlotFk;
      const slotRec = await this.storage.get(slotFk);
      const slotRaw = slotRec[slotFk] as
        | (CacheEntry<T> & { snapshotGen?: unknown; snapshotFingerprint?: unknown })
        | undefined;
      if (slotRaw === undefined) {
        // Check if an overlapping save just upgraded this key to v2 while we were reading legacy
        const upgradedV2 = await this.tryReadV2DurableSnapshotOnce<T>(key);
        if (upgradedV2.status === "found") {
          return upgradedV2.entry;
        }
        throw new Error(
          `Durable snapshot "${key}" storage error: referenced legacy slot is missing.`
        );
      }
      const expectedGen = typeof legPtr.gen === "string" ? legPtr.gen : undefined;
      return this.validateStagedSnapshotRecord<T>(
        key,
        expectedGen,
        slotRaw.snapshotFingerprint !== undefined,
        slotRaw
      );
    }

    const legDirect = legRec[legacyDirectFk] as
      | (CacheEntry<T> & {
          activeSlotFk?: unknown;
          snapshotGen?: unknown;
          snapshotFingerprint?: unknown;
        })
      | undefined;
    if (
      legDirect &&
      typeof legDirect === "object" &&
      legDirect.activeSlotFk === undefined &&
      "value" in legDirect
    ) {
      return this.validateStagedSnapshotRecord<T>(
        key,
        undefined,
        legDirect.snapshotFingerprint !== undefined,
        legDirect
      );
    }

    // 3. Backward-compatible fallback for pre-v1.1.1 snapshots stored in ordinary cache namespace
    return this.get<T>(key);
  }

  async set<T>(entry: CacheEntry<T>): Promise<void> {
    const isolated = cloneCachePayload(entry);
    if (typeof isolated.writeSeq === "number" && isolated.writeSeq > this.localFloorSeq) {
      this.localFloorSeq = isolated.writeSeq;
    }
    const fk = this.fullKey(isolated.key);
    const legacySameKey = `${this.namespace}${isolated.key}`;
    const entryBytes = estimateJsonBytes(isolated);
    const scopeKey = await this.lockScopeKey();

    return runSerializedNamespaceOp(scopeKey, async () => {
      const now = Date.now();
      const incomingSeq = typeof isolated.writeSeq === "number" ? isolated.writeSeq : 0;

      // Fast targeted check before oversized deletion or full scan: never overwrite or delete a newer writeSeq!
      const currentRec = await this.storage.get(
        this.legacyUpgradeDone ? [fk] : [fk, legacySameKey]
      );
      const currentModern = currentRec[fk] as CacheEntry<unknown> | undefined;
      const currentLegacy =
        !this.legacyUpgradeDone && this.isOwnedLegacyEntry(legacySameKey, currentRec[legacySameKey])
          ? (currentRec[legacySameKey] as CacheEntry<unknown>)
          : undefined;
      const currentActive =
        currentModern && currentModern.expiresAt > now
          ? currentModern
          : currentLegacy && currentLegacy.expiresAt > now
          ? currentLegacy
          : undefined;

      if (
        incomingSeq > 0 &&
        currentActive &&
        (currentActive.writeSeq ?? 0) > incomingSeq
      ) {
        return;
      }

      if (
        this.maxEntries <= 0 ||
        entryBytes > this.maxEntryBytes ||
        entryBytes > this.maxTotalBytes
      ) {
        // Invalidate any older entry under this key so an oversized refresh never leaves older content cached
        try {
          const toDelete = [fk];
          if (currentLegacy) {
            toDelete.push(legacySameKey);
          }
          await this.storage.remove(toDelete);
        } catch {
          // ignore cleanup failure
        }
        return;
      }

      if (!this.legacyUpgradeDone) {
        await this.migrateLegacyEntriesInLock();
      }

      const all = await this.storage.get(null);
      const latestAfterLock = all[fk] as CacheEntry<unknown> | undefined;
      if (
        incomingSeq > 0 &&
        latestAfterLock &&
        latestAfterLock.expiresAt > now &&
        (latestAfterLock.writeSeq ?? 0) > incomingSeq
      ) {
        return;
      }

      const toRemove: string[] = [];
      const survivors: Array<{ fk: string; createdAt: number; bytes: number }> = [];
      let totalBytes = 0;
      const hasLegacySameKey = this.isOwnedLegacyEntry(
        legacySameKey,
        all[legacySameKey]
      );

      for (const [k, raw] of Object.entries(all)) {
        if (isSerializedIndexSnapshotEntry(raw) && k !== fk && k !== legacySameKey) {
          // Protect pre-v1.1.1 legacy index snapshots from disposable LRU eviction (R04)
          continue;
        }
        if (this.isOwnedLegacyEntry(k, raw)) {
          if (k === legacySameKey) {
            continue;
          }
          const legacyEntry = raw as CacheEntry<unknown> | undefined;
          if (
            !legacyEntry ||
            typeof legacyEntry.key !== "string" ||
            typeof legacyEntry.expiresAt !== "number" ||
            legacyEntry.expiresAt <= now ||
            this.fullKey(legacyEntry.key) in all
          ) {
            toRemove.push(k);
            continue;
          }
          const b = estimateJsonBytes(legacyEntry);
          survivors.push({ fk: k, createdAt: legacyEntry.createdAt ?? 0, bytes: b });
          totalBytes += b;
          continue;
        }
        if (!this.belongsToNamespace(k) || k === fk) continue;
        const existing = raw as CacheEntry<unknown> | undefined;
        if (!existing || existing.expiresAt <= now) {
          toRemove.push(k);
          continue;
        }
        const b = estimateJsonBytes(existing);
        survivors.push({ fk: k, createdAt: existing.createdAt ?? 0, bytes: b });
        totalBytes += b;
      }

      survivors.sort((a, b) =>
        a.createdAt === b.createdAt
          ? a.fk.localeCompare(b.fk)
          : a.createdAt - b.createdAt
      );
      while (
        survivors.length > 0 &&
        (survivors.length + 1 > this.maxEntries || totalBytes + entryBytes > this.maxTotalBytes)
      ) {
        const oldest = survivors.shift()!;
        toRemove.push(oldest.fk);
        totalBytes -= oldest.bytes;
      }

      let evictionClean = true;
      if (toRemove.length > 0) {
        try {
          await this.storage.remove(toRemove);
        } catch {
          evictionClean = false;
        }
      }

      let stored = false;
      try {
        await this.storage.set({ [fk]: isolated });
        stored = true;
      } catch {
        const halfCount = Math.max(1, Math.ceil(survivors.length / 2));
        const emergencyEvict = survivors.slice(0, halfCount).map((s) => s.fk);
        if (emergencyEvict.length > 0) {
          try {
            await this.storage.remove(emergencyEvict);
            await this.storage.set({ [fk]: isolated });
            stored = true;
          } catch {
            // Swallow storage failure so computed search/fetch results still succeed
          }
        }
        if (!stored) {
          try {
            await this.storage.remove(hasLegacySameKey ? [fk, legacySameKey] : fk);
          } catch {
            // ignore cleanup failure
          }
        }
      }

      if (stored) {
        if (hasLegacySameKey) {
          try {
            await this.storage.remove(legacySameKey);
          } catch {
            evictionClean = false;
          }
        }
        if (!evictionClean) {
          await this.reconcilePostWriteLimits();
        }
      }
    });
  }

  async listKeys(prefix?: string): Promise<string[]> {
    await this.ensureLegacyUpgraded();
    const all = await this.storage.get(null);
    const now = Date.now();
    const seen = new Set<string>();
    const out: string[] = [];
    for (const [fk, raw] of Object.entries(all)) {
      if (this.belongsToNamespace(fk)) {
        const entry = raw as CacheEntry<unknown> | undefined;
        if (!entry || entry.expiresAt <= now) {
          continue;
        }
        const logicalKey = fk.slice(this.storagePrefix.length);
        if ((!prefix || logicalKey.startsWith(prefix)) && !seen.has(logicalKey)) {
          seen.add(logicalKey);
          out.push(logicalKey);
        }
      } else if (!this.legacyUpgradeDone && this.isOwnedLegacyEntry(fk, raw)) {
        const entry = raw as CacheEntry<unknown> | undefined;
        if (
          !entry ||
          typeof entry.key !== "string" ||
          typeof entry.expiresAt !== "number" ||
          entry.expiresAt <= now
        ) {
          continue;
        }
        if ((!prefix || entry.key.startsWith(prefix)) && !seen.has(entry.key)) {
          seen.add(entry.key);
          out.push(entry.key);
        }
      }
    }
    return out;
  }

  async delete(key: string): Promise<void> {
    const scopeKey = await this.lockScopeKey();
    return runSerializedNamespaceOp(scopeKey, async () => {
      if (!this.legacyUpgradeDone) {
        await this.migrateLegacyEntriesInLock();
      }
      const toDelete = [this.fullKey(key)];
      if (!this.legacyUpgradeDone) {
        const legacyKey = `${this.namespace}${key}`;
        const legacyRec = await this.storage.get(legacyKey);
        if (this.isOwnedLegacyEntry(legacyKey, legacyRec[legacyKey])) {
          toDelete.push(legacyKey);
        }
      }
      await this.storage.remove(toDelete);
    });
  }

  async clear(): Promise<void> {
    const scopeKey = await this.lockScopeKey();
    return runSerializedNamespaceOp(scopeKey, async () => {
      const all = await this.storage.get(null);
      const keys = Object.keys(all).filter(
        (k) => this.belongsToNamespace(k) || this.isOwnedLegacyEntry(k, all[k])
      );
      if (keys.length > 0) await this.storage.remove(keys);
      this.legacyUpgradeDone = true;
    });
  }
}
