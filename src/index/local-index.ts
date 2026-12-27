import { FanoutError } from "../errors.js";
import {
  CACHE_LOAD_DURABLE_SNAPSHOT_SYMBOL,
  CACHE_SAVE_DURABLE_SNAPSHOT_SYMBOL,
  type OrderAwareCacheStore,
} from "../cache/order-tracker.js";
import {
  clipStr,
  escapeCsvCell,
  escapeHtml,
  escapeXml,
  fitItemsWithinTokenBudget,
  fitJsonCollectionWithinTokenBudget,
} from "../export/formatters.js";
import { canonicalizeResourceUrl, normalizeHttpUrl } from "../fusion/canonical-url.js";
import { tokenizeForBm25 } from "../ranker/bm25.js";
import {
  compressDocumentForQuery,
  estimateTokens,
  sliceToCodePointBoundary,
  truncateTextToTokenBudget,
} from "../ranker/compressor.js";
import type {
  CacheStore,
  ExportFormat,
  FetchedDocument,
  IndexedLocalDocument,
  LocalIndexDocumentInput,
  LocalIndexSearchHit,
  LocalIndexSearchOptions,
  LocalIndexSearchResponse,
  SerializedLocalDocumentIndex,
} from "../types.js";

const DEFAULT_PERSIST_CACHE_KEY = "local_index:v1";
const PERSIST_TTL_MS = 365 * 24 * 60 * 60 * 1000; // 1 year

const TITLE_WEIGHT = 2.5;
const TAG_WEIGHT = 1.5;
const SITE_WEIGHT = 1.2;
const BODY_WEIGHT = 1.0;

const SINGLE_CHAR_CJK_RE =
  /^[\p{Script=Han}\p{Script=Katakana}\p{Script=Hiragana}\p{Script=Hangul}]$/u;

const HIRAGANA_SINGLE_PARTICLES = new Set([
  "の",
  "は",
  "が",
  "を",
  "に",
  "で",
  "と",
  "も",
  "へ",
  "や",
  "か",
  "な",
  "ね",
  "よ",
]);

const SINGLE_LETTER_STOPWORDS = new Set(["a", "i"]);

function generateIndexInstanceId(): string {
  const c = (
    globalThis as unknown as {
      crypto?: {
        randomUUID?: () => string;
        getRandomValues?: (buf: Uint8Array) => Uint8Array;
      };
    }
  ).crypto;
  if (typeof c?.randomUUID === "function") {
    return `idx_${c.randomUUID().replace(/-/g, "")}`;
  }
  if (typeof c?.getRandomValues === "function") {
    const bytes = c.getRandomValues(new Uint8Array(12));
    return `idx_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  }
  return `idx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

function slugifyId(text: string): string {
  const clean = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^a-z0-9\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return clean || "doc";
}

function normalizeLocalUri(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^local:\/\//i.test(trimmed)) return null;
  const rest = trimmed.replace(/^(?:local:\/\/)+/i, "").trim();
  return rest ? `local://${rest}` : null;
}

function deriveHostSiteName(urlStr: string): string {
  if (/^local:\/\//i.test(urlStr)) return "local";
  try {
    const parsed = new URL(urlStr);
    return parsed.hostname.replace(/^www\./i, "") || "local";
  } catch {
    return "local";
  }
}

function sanitizeWellFormedText(str: string): string {
  return str.replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g,
    "\uFFFD"
  );
}

function buildExcerpt(markdown: string, maxChars = 240): string {
  const lines = markdown
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^#{1,6}\s/.test(l) && !/^[-*`~]{3,}$/.test(l));
  const joined = sanitizeWellFormedText(
    (lines.join(" ") || markdown.replace(/\s+/g, " ").trim()).replace(/\s+/g, " ")
  );
  if (joined.length <= maxChars) return joined;
  const cut = sliceToCodePointBoundary(joined, Math.max(1, maxChars - 1)).trimEnd();
  return `${cut}…`;
}

function computeDocContentDigest(doc: IndexedLocalDocument): [number, number] {
  const sortedTags = [...doc.tags].sort().join("\u001f");
  const payload = `${doc.id}\u001e${doc.url}\u001e${doc.canonicalUrl}\u001e${doc.title}\u001e${doc.siteName}\u001e${sortedTags}\u001e${
    doc.truncated ? "1" : "0"
  }\u001e${doc.indexedAt}\u001e${doc.markdown}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < payload.length; i++) {
    const code = payload.charCodeAt(i);
    h1 ^= code;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= code + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  h1 ^= h1 >>> 16;
  h2 ^= h2 >>> 13;
  return [h1 >>> 0, h2 >>> 0];
}

function areTagSetsEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  if (setA.size !== b.length) return false;
  for (const item of b) {
    if (!setA.has(item)) return false;
  }
  return true;
}

function cloneIndexedDoc(doc: IndexedLocalDocument): IndexedLocalDocument {
  return {
    ...doc,
    tags: [...doc.tags],
  };
}

function extractStandaloneSingleCharTokens(normalizedText: string): Set<string> {
  const tokens = new Set<string>();
  const matches = normalizedText.match(/[\p{L}\p{N}_+#.-]+/gu);
  if (!matches) return tokens;
  for (const raw of matches) {
    const cleaned = raw.replace(/^[._-]+|[._-]+$/g, "");
    if (Array.from(cleaned).length === 1) {
      tokens.add(cleaned);
    }
  }
  return tokens;
}

interface NormalizedDocSearchFields {
  titleNorm: string;
  titleSingleTokens: Set<string>;
  tagsNorm: string[];
  tagsExact: Set<string>;
  bodyNorm: string;
  bodySingleTokens: Set<string>;
}

function formatLocalSearchOutput(
  base: Omit<LocalIndexSearchResponse, "format" | "formattedOutput">,
  format: ExportFormat,
  maxOutputTokens?: number
): string {
  if (format === "json") {
    const totalMatches = base.results.length;
    return fitJsonCollectionWithinTokenBudget({
      items: base.results,
      maxOutputTokens,
      renderFull: (all) =>
        JSON.stringify({
          query: base.query,
          totalIndexedDocuments: base.totalIndexedDocuments,
          totalMatches,
          returnedResults: all.length,
          budgetTruncated: false,
          results: all,
        }),
      renderClipped: (subset, excerptCap) =>
        JSON.stringify({
          query: clipStr(base.query, Math.max(32, Math.min(120, excerptCap))),
          totalIndexedDocuments: base.totalIndexedDocuments,
          totalMatches,
          returnedResults: subset.length,
          budgetTruncated: true,
          results: subset.map((r) => {
            const rawExcerpt = r.compressedExcerpt || r.excerpt || "";
            const clippedExcerpt = clipStr(rawExcerpt, excerptCap);
            return {
              id: r.id,
              url: r.url,
              canonicalUrl: r.canonicalUrl,
              title: clipStr(r.title, Math.max(24, Math.min(120, excerptCap))),
              siteName: r.siteName,
              tags: r.tags,
              score: r.score,
              indexedAt: r.indexedAt,
              excerpt: clippedExcerpt,
              compressedExcerpt: clippedExcerpt,
            };
          }),
        }),
      minimalFallbacks: [
        JSON.stringify({
          query: clipStr(base.query, 40),
          totalIndexedDocuments: base.totalIndexedDocuments,
          totalMatches,
          returnedResults: 0,
          results: [],
          budgetTruncated: totalMatches > 0,
          budgetExceeded: true,
        }),
        JSON.stringify({
          totalMatches,
          returnedResults: 0,
          results: [],
          budgetTruncated: totalMatches > 0,
          budgetExceeded: true,
        }),
        JSON.stringify({
          totalMatches,
          results: [],
          budgetTruncated: totalMatches > 0,
          budgetExceeded: true,
        }),
        '{"results":[],"budgetExceeded":true}',
      ],
    });
  }

  if (format === "csv") {
    const header = "rank,id,title,url,site_name,score,tags,excerpt";
    return fitItemsWithinTokenBudget(
      base.results,
      "CSV",
      maxOutputTokens,
      (subset) =>
        [
          header,
          ...subset.map((r, idx) =>
            [
              idx + 1,
              escapeCsvCell(r.id),
              escapeCsvCell(r.title),
              escapeCsvCell(r.url),
              escapeCsvCell(r.siteName),
              r.score.toFixed(4),
              escapeCsvCell(r.tags.join(";")),
              escapeCsvCell(r.compressedExcerpt || r.excerpt),
            ].join(",")
          ),
        ].join("\n"),
      () => header
    );
  }

  if (format === "rss") {
    return fitItemsWithinTokenBudget(
      base.results,
      "RSS 2.0",
      maxOutputTokens,
      (subset) => {
        const itemsXml = subset
          .map((r) => {
            const safeLink = normalizeHttpUrl(r.url) ?? "https://localhost/local-index";
            return `<item><title>${escapeXml(r.title)}</title><link>${escapeXml(
              safeLink
            )}</link><description>${escapeXml(
              r.compressedExcerpt || r.excerpt
            )}</description></item>`;
          })
          .join("");
        return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${escapeXml(
          `Local Index Search: ${base.query}`
        )}</title><link>https://localhost/local-index</link><description>${escapeXml(
          `${subset.length} local results for ${base.query}`
        )}</description>${itemsXml}</channel></rss>`;
      },
      () => {
        throw new RangeError(
          `Output token budget (${maxOutputTokens}) is insufficient to serialize a valid RSS 2.0 channel.`
        );
      }
    );
  }

  if (format === "html") {
    return fitItemsWithinTokenBudget(
      base.results,
      "HTML",
      maxOutputTokens,
      (subset) => {
        const cards = subset
          .map((r, idx) => {
            const href = normalizeHttpUrl(r.url);
            const titleHtml = href
              ? `<a href="${escapeHtml(href)}">${escapeHtml(r.title)}</a>`
              : escapeHtml(r.title);
            return `<article><h3>[${idx + 1}] ${titleHtml}</h3><p><small>Score: ${r.score.toFixed(
              4
            )} · Site: ${escapeHtml(r.siteName)}</small></p><p>${escapeHtml(
              r.compressedExcerpt || r.excerpt
            )}</p></article>`;
          })
          .join("");
        return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(
          `Local Search: ${base.query}`
        )}</title></head><body><h1>Local Search: ${escapeHtml(
          base.query
        )}</h1>${cards}</body></html>`;
      },
      () => `<!DOCTYPE html><html><head><title>Local Search</title></head><body></body></html>`
    );
  }

  const lines: string[] = [
    `# Local Index Search: ${base.query}`,
    `*${base.results.length} matches across ${base.totalIndexedDocuments} indexed documents in ${base.elapsedMs}ms*`,
    "",
  ];
  for (let i = 0; i < base.results.length; i++) {
    const r = base.results[i];
    const safeUrl = normalizeHttpUrl(r.url);
    const headingTitle = safeUrl ? `[${r.title}](${safeUrl})` : `${r.title} (\`${r.url}\`)`;
    const tagStr = r.tags.length > 0 ? ` · Tags: ${r.tags.join(", ")}` : "";
    lines.push(
      `### [${i + 1}] ${headingTitle}`,
      `*Score: ${r.score.toFixed(4)} · Site: ${r.siteName}${tagStr}*`,
      "",
      r.compressedExcerpt || r.excerpt || "*(No excerpt)*",
      ""
    );
  }
  const md = lines.join("\n").trim();
  return maxOutputTokens !== undefined ? truncateTextToTokenBudget(md, maxOutputTokens) : md;
}

export interface LocalIndexCausalTicket {
  readonly seq: number;
  readonly floorSeq: number;
  readonly epoch: number;
  isExpired(): boolean;
  finish(): void;
}

export interface LocalDocumentIndexOptions {
  maxDocuments?: number;
  maxBytes?: number;
  /**
   * Optional explicit cache identity allowing distinct client/runtime instances backed by
   * the same logical index to deliberately share hybrid `webSearch(..., { includeLocalIndex: true })`
   * cache entries. When omitted, each `LocalDocumentIndex` instance gets a unique identity.
   */
  cacheId?: string;
}

/**
 * Pure-TypeScript zero-dependency local full-text inverted index ("Mini-Tantivy").
 *
 * Uses field-weighted Okapi BM25 over `fanoutJS`'s Unicode/CJK-aware tokenizer + stemmer,
 * runs identically in Node.js, browsers, Manifest V3 service workers, WebView2, and TinyJS,
 * and supports atomic JSON / durable `CacheStore` persistence for instant offline retrieval.
 */
export class IndexCapacityError extends FanoutError {
  override readonly name = "IndexCapacityError";
}

export class LocalDocumentIndex {
  private documents = new Map<string, IndexedLocalDocument>();
  private canonicalToId = new Map<string, string>();
  private postings = new Map<string, Map<string, number>>();
  private docTermMaps = new Map<string, Map<string, number>>();
  private docLengths = new Map<string, number>();
  private normalizedFields = new Map<string, NormalizedDocSearchFields>();
  private docWriteSeqs = new Map<string, number>();
  private canonicalWriteSeqs = new Map<string, number>();
  private nextCausalSeq = 1;
  private causalEpoch = 0;
  private nextTicketHandleId = 1;
  private activeCausalTickets = new Map<
    number,
    { floorSeq: number; expiresAt: number; markExpired: () => void }
  >();
  private docDigests = new Map<string, [number, number]>();
  private corpusXor1 = 0;
  private corpusSum1 = 0;
  private corpusXor2 = 0;
  private corpusSum2 = 0;
  private totalDocLength = 0;
  private _revision = 0;
  private readonly instanceId: string;
  private readonly explicitCacheId?: string;

  private readonly maxDocuments: number;
  private readonly maxBytes: number;
  private storedBytes = 0;
  private bytes(doc: IndexedLocalDocument) {
    return new TextEncoder().encode(JSON.stringify(doc)).length;
  }

  constructor(options?: LocalDocumentIndexOptions) {
    this.maxDocuments = options?.maxDocuments ?? 1000;
    this.maxBytes = options?.maxBytes ?? 32 * 1024 * 1024;
    if (![this.maxDocuments, this.maxBytes].every(v => Number.isSafeInteger(v) && v > 0)) throw new RangeError("Invalid local index capacity");
    this.instanceId = generateIndexInstanceId();
    const trimmedCacheId = options?.cacheId?.trim();
    this.explicitCacheId = trimmedCacheId || undefined;
  }

  get size(): number {
    return this.documents.size;
  }

  /** Unique runtime identifier for this `LocalDocumentIndex` instance */
  get indexInstanceId(): string {
    return this.instanceId;
  }

  /** Monotonic mutation counter used to invalidate hybrid search cache scopes on index updates */
  get revision(): number {
    return this._revision;
  }

  /** Monotonic bulk-reset epoch incremented on `clear()` and successful `loadSerialized()` (G02) */
  get epoch(): number {
    return this.causalEpoch;
  }

  private getCorpusDigestHex(): string {
    return (
      (this.corpusXor1 >>> 0).toString(16).padStart(8, "0") +
      (this.corpusSum1 >>> 0).toString(16).padStart(8, "0") +
      (this.corpusXor2 >>> 0).toString(16).padStart(8, "0") +
      (this.corpusSum2 >>> 0).toString(16).padStart(8, "0")
    );
  }

  /**
   * Unique identity + size + O(1) incremental content digest isolating independent or mutated snapshots
   * in shared hybrid search caches while allowing identical restored snapshots with a shared `cacheId`
   * to hit cache cleanly across restarts (Finding 2 & R12).
   */
  get cacheIdentity(): string {
    const digest = this.getCorpusDigestHex();
    if (this.explicitCacheId) {
      return `${this.explicitCacheId}:${this.documents.size}#${digest}`;
    }
    return `${this.instanceId}:${this.documents.size}@${this._revision}#${digest}`;
  }

  /**
   * Reserves an index-scoped monotonic ordering token at request admission so multiple
   * `FanoutClient`s sharing one `LocalDocumentIndex` (even with independent `CacheStore`s or
   * caching disabled) order writes in the exact causal scope of this index (F03 & F15).
   */
  beginWriteTicket(leaseMs = 5 * 60 * 1000): LocalIndexCausalTicket {
    const now = Date.now();
    this.sweepExpiredCausalTickets(now);
    const seq = this.nextCausalSeq++;
    const epoch = this.causalEpoch;
    const handleId = this.nextTicketHandleId++;
    const expiresAt = now + Math.max(10, leaseMs);
    let expired = false;
    let finished = false;

    this.activeCausalTickets.set(handleId, {
      floorSeq: seq,
      expiresAt,
      markExpired: () => {
        expired = true;
      },
    });

    return {
      seq,
      floorSeq: seq,
      epoch,
      isExpired: () => {
        if (expired || this.causalEpoch !== epoch) return true;
        if (Date.now() >= expiresAt) {
          expired = true;
          this.activeCausalTickets.delete(handleId);
          this.pruneRetiredCausalSeqs();
          return true;
        }
        return false;
      },
      finish: () => {
        if (finished) return;
        finished = true;
        this.activeCausalTickets.delete(handleId);
        this.pruneRetiredCausalSeqs();
      },
    };
  }

  /**
   * Pins the current index causal floor across async policy validation on a cached read
   * without minting a newer write version for old cached content (F01, F15 & G02).
   */
  beginReadPin(leaseMs = 5 * 60 * 1000): LocalIndexCausalTicket {
    const now = Date.now();
    this.sweepExpiredCausalTickets(now);
    let floorSeq = this.nextCausalSeq - 1;
    for (const rec of this.activeCausalTickets.values()) {
      if (rec.floorSeq > 0 && rec.floorSeq - 1 < floorSeq) {
        floorSeq = rec.floorSeq - 1;
      }
    }
    const epoch = this.causalEpoch;
    const handleId = this.nextTicketHandleId++;
    const expiresAt = now + Math.max(10, leaseMs);
    let expired = false;
    let finished = false;

    this.activeCausalTickets.set(handleId, {
      floorSeq,
      expiresAt,
      markExpired: () => {
        expired = true;
      },
    });

    return {
      seq: 0,
      floorSeq,
      epoch,
      isExpired: () => {
        if (expired || this.causalEpoch !== epoch) return true;
        if (Date.now() >= expiresAt) {
          expired = true;
          this.activeCausalTickets.delete(handleId);
          this.pruneRetiredCausalSeqs();
          return true;
        }
        return false;
      },
      finish: () => {
        if (finished) return;
        finished = true;
        this.activeCausalTickets.delete(handleId);
        this.pruneRetiredCausalSeqs();
      },
    };
  }

  private sweepExpiredCausalTickets(now: number): void {
    for (const [id, rec] of this.activeCausalTickets.entries()) {
      if (rec.expiresAt <= now) {
        rec.markExpired();
        this.activeCausalTickets.delete(id);
      }
    }
  }

  /**
   * Retires causal removal/invalidation sequence markers once no older in-flight index
   * writer or cached-read pin can still arrive, preventing unbounded URL accumulation (F15).
   */
  private pruneRetiredCausalSeqs(): void {
    this.sweepExpiredCausalTickets(Date.now());
    if (this.activeCausalTickets.size === 0) {
      this.canonicalWriteSeqs.clear();
      return;
    }
    let minActiveFloor = Infinity;
    for (const rec of this.activeCausalTickets.values()) {
      if (rec.floorSeq < minActiveFloor) {
        minActiveFloor = rec.floorSeq;
      }
    }
    for (const [canon, seq] of this.canonicalWriteSeqs.entries()) {
      if (seq < minActiveFloor && !this.canonicalToId.has(canon)) {
        this.canonicalWriteSeqs.delete(canon);
      }
    }
  }

  getCausalTrackingStats(): {
    activeTickets: number;
    trackedDocSeqs: number;
    trackedCanonicalSeqs: number;
  } {
    this.pruneRetiredCausalSeqs();
    return {
      activeTickets: this.activeCausalTickets.size,
      trackedDocSeqs: this.docWriteSeqs.size,
      trackedCanonicalSeqs: this.canonicalWriteSeqs.size,
    };
  }

  /**
   * Records a causal removal/invalidation sequence on a URL so older in-flight page fetches
   * or paused cached reads cannot publish withdrawn content into the local index after a newer removal (R03, F01, F15 & G01).
   * When the caller already holds an admission `writeSeq`, preserves that exact admission order rather than
   * allocating a newer completion sequence that would block newer already-admitted requests (G01).
   */
  recordCausalInvalidation(urlOrId: string, writeSeq?: number, writeEpoch?: number): void {
    const trimmed = urlOrId.trim();
    if (!trimmed) return;
    if (writeEpoch !== undefined && writeEpoch !== this.causalEpoch) {
      return;
    }
    this.sweepExpiredCausalTickets(Date.now());
    const httpUrl = normalizeHttpUrl(trimmed);
    const canon = httpUrl ? canonicalizeResourceUrl(httpUrl) : normalizeLocalUri(trimmed) ?? trimmed;
    const hasExistingEntry = this.canonicalToId.has(canon) || this.documents.has(trimmed);

    // Avoid allocating markers on an empty/unaffected index when no pending writers exist (F15)
    if (!hasExistingEntry && this.activeCausalTickets.size === 0) {
      return;
    }

    const hasAdmissionSeq =
      typeof writeSeq === "number" && Number.isFinite(writeSeq) && writeSeq > 0;
    const effectiveSeq = hasAdmissionSeq ? writeSeq : this.nextCausalSeq++;
    if (effectiveSeq >= this.nextCausalSeq) {
      this.nextCausalSeq = effectiveSeq + 1;
    }

    if (this.activeCausalTickets.size > 0) {
      const prev = this.canonicalWriteSeqs.get(canon) ?? 0;
      if (effectiveSeq > prev) {
        this.canonicalWriteSeqs.set(canon, effectiveSeq);
      }
    } else {
      this.canonicalWriteSeqs.delete(canon);
    }
  }

  /**
   * Shared bulk-reset boundary for `clear()` and validated `loadSerialized()` (Ponytail #2 & G02):
   * retires all earlier in-flight index write tickets and read pins, advances `causalEpoch`,
   * and stamps any replacement documents at a monotonic causal floor so earlier requests cannot
   * overwrite the replacement index while newly admitted requests proceed normally.
   */
  private advanceCausalResetBoundary(stampReplacementDocs: boolean): void {
    this.causalEpoch += 1;
    const boundarySeq = this.nextCausalSeq++;
    for (const rec of this.activeCausalTickets.values()) {
      rec.markExpired();
    }
    this.activeCausalTickets.clear();
    this.canonicalWriteSeqs.clear();
    this.docWriteSeqs.clear();
    if (stampReplacementDocs) {
      for (const docId of this.documents.keys()) {
        this.docWriteSeqs.set(docId, boundarySeq);
      }
    }
  }

  clear(): void {
    if (this.documents.size > 0) {
      this._revision += 1;
    }
    this.documents.clear();
    this.storedBytes = 0;
    this.canonicalToId.clear();
    this.postings.clear();
    this.docTermMaps.clear();
    this.docLengths.clear();
    this.normalizedFields.clear();
    this.docDigests.clear();
    this.corpusXor1 = 0;
    this.corpusSum1 = 0;
    this.corpusXor2 = 0;
    this.corpusSum2 = 0;
    this.totalDocLength = 0;
    this.advanceCausalResetBoundary(false);
  }

  /**
   * Indexes or updates a document in the inverted index:
   * - Validates and stages all fields and tags BEFORE mutating existing records (R14).
   * - Skips no-op updates when search-relevant content and tags are unchanged (R13).
   * - Rejects older out-of-order automatic writes via causal `writeSeq` per canonical document (R03).
   * - Preserves canonical `local://...` identities across repeated serialize/restore cycles (Finding 13).
   * - Never overwrites an existing complete (`truncated !== true`) document with an incomplete (`truncated === true`) response (Finding 8).
   */
  indexDocument(input: LocalIndexDocumentInput): IndexedLocalDocument {
    return this.upsertDocumentInternal(input, { preserveExistingTagsWhenOmitted: false });
  }

  private upsertDocumentInternal(
    input: LocalIndexDocumentInput,
    opts: { preserveExistingTagsWhenOmitted: boolean }
  ): IndexedLocalDocument {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("LocalDocumentIndex.indexDocument requires a document object.");
    }
    if (typeof input.title !== "string" || typeof input.markdown !== "string") {
      throw new TypeError(
        "LocalDocumentIndex.indexDocument requires string title and markdown fields."
      );
    }
    if (input.id !== undefined && typeof input.id !== "string") {
      throw new TypeError("LocalDocumentIndex.indexDocument: optional id must be a string.");
    }
    if (input.url !== undefined && typeof input.url !== "string") {
      throw new TypeError("LocalDocumentIndex.indexDocument: optional url must be a string.");
    }
    if (input.siteName !== undefined && typeof input.siteName !== "string") {
      throw new TypeError(
        "LocalDocumentIndex.indexDocument: optional siteName must be a string."
      );
    }
    if (
      input.tags !== undefined &&
      (!Array.isArray(input.tags) || !input.tags.every((t) => typeof t === "string"))
    ) {
      throw new TypeError(
        "LocalDocumentIndex.indexDocument: optional tags must be an array of strings."
      );
    }
    if (
      input.indexedAt !== undefined &&
      (typeof input.indexedAt !== "number" || !Number.isFinite(input.indexedAt))
    ) {
      throw new TypeError(
        "LocalDocumentIndex.indexDocument: optional indexedAt must be a finite number."
      );
    }
    if (input.truncated !== undefined && typeof input.truncated !== "boolean") {
      throw new TypeError(
        "LocalDocumentIndex.indexDocument: optional truncated must be a boolean."
      );
    }
    if (
      input.writeSeq !== undefined &&
      (typeof input.writeSeq !== "number" || !Number.isFinite(input.writeSeq) || input.writeSeq < 0)
    ) {
      throw new TypeError(
        "LocalDocumentIndex.indexDocument: optional writeSeq must be a non-negative finite number."
      );
    }

    const title = input.title.trim();
    const markdown = input.markdown.trim();
    if (!title && !markdown) {
      throw new Error(
        "LocalDocumentIndex.indexDocument requires a non-empty title or markdown body."
      );
    }

    const normalizedHttp = input.url ? normalizeHttpUrl(input.url) : null;
    const normalizedLocalUrl = !normalizedHttp ? normalizeLocalUri(input.url) : null;
    const rawId = typeof input.id === "string" ? input.id.trim() : "";
    const normalizedLocalId = normalizeLocalUri(rawId);

    const canonicalUrl = normalizedHttp
      ? canonicalizeResourceUrl(normalizedHttp)
      : normalizedLocalUrl ??
        normalizedLocalId ??
        `local://${rawId || slugifyId(title || markdown.slice(0, 48))}`;
    const url = normalizedHttp ?? canonicalUrl;
    const id = rawId ? normalizedLocalId ?? rawId : canonicalUrl;
    const isTruncated = input.truncated === true;
    const incomingSeq =
      typeof input.writeSeq === "number" && input.writeSeq > 0 ? input.writeSeq : undefined;

    const existingDirect = this.documents.get(id);
    const existingByCanonId = this.canonicalToId.get(canonicalUrl);
    const existingByCanonDoc =
      existingByCanonId !== undefined ? this.documents.get(existingByCanonId) : undefined;
    const primaryExisting = existingDirect ?? existingByCanonDoc;

    // Causal writeSeq ordering check across direct ID, canonical URL aliases, and tombstones (R03)
    if (incomingSeq !== undefined) {
      const seqDirect = existingDirect ? this.docWriteSeqs.get(existingDirect.id) ?? 0 : 0;
      const seqCanonDoc = existingByCanonDoc
        ? this.docWriteSeqs.get(existingByCanonDoc.id) ?? 0
        : 0;
      const seqCanonFloor = this.canonicalWriteSeqs.get(canonicalUrl) ?? 0;
      const highestKnownSeq = Math.max(seqDirect, seqCanonDoc, seqCanonFloor);
      if (highestKnownSeq > incomingSeq) {
        if (primaryExisting) {
          return cloneIndexedDoc(primaryExisting);
        }
        // Superseded by a newer causal invalidation/removal; return synthetic snapshot without mutating index
        return {
          id,
          url,
          canonicalUrl,
          title: title || url,
          siteName: (input.siteName ?? "").trim() || deriveHostSiteName(url),
          markdown,
          excerpt: buildExcerpt(markdown || title || url),
          tags: input.tags ? input.tags.map((t) => t.trim()).filter(Boolean) : [],
          tokenCount: estimateTokens(markdown || title || url),
          indexedAt: input.indexedAt ?? Date.now(),
          ...(isTruncated ? { truncated: true } : {}),
        };
      }
    }

    // Never allow a partial/truncated refresh to overwrite an already-indexed complete document (Finding 8)
    if (isTruncated) {
      if (existingDirect && !existingDirect.truncated) {
        return cloneIndexedDoc(existingDirect);
      }
      if (existingByCanonDoc && !existingByCanonDoc.truncated) {
        return cloneIndexedDoc(existingByCanonDoc);
      }
    }

    const rawTagsSource =
      input.tags !== undefined
        ? input.tags
        : opts.preserveExistingTagsWhenOmitted && primaryExisting
        ? primaryExisting.tags
        : [];
    const tags = Array.from(
      new Set(rawTagsSource.map((t) => t.trim()).filter((t) => t.length > 0))
    );
    const siteName = (input.siteName ?? "").trim() || deriveHostSiteName(url);
    const effectiveTitle = title || url;
    const nextIndexedAt =
      typeof input.indexedAt === "number" && Number.isFinite(input.indexedAt)
        ? input.indexedAt
        : Date.now();

    // Skip equivalent no-op index writes so repeated deep reads of unchanged cached pages
    // never churn `_revision` or defeat hybrid search caching (R13)
    const singleConflictOnly =
      !existingDirect ||
      !existingByCanonDoc ||
      existingDirect.id === existingByCanonDoc.id;
    if (
      singleConflictOnly &&
      primaryExisting &&
      primaryExisting.id === id &&
      primaryExisting.url === url &&
      primaryExisting.canonicalUrl === canonicalUrl &&
      primaryExisting.title === effectiveTitle &&
      primaryExisting.siteName === siteName &&
      primaryExisting.markdown === markdown &&
      Boolean(primaryExisting.truncated) === isTruncated &&
      areTagSetsEqual(primaryExisting.tags, tags)
    ) {
      // Preserve `primaryExisting.indexedAt` on a true content/metadata no-op so tie-break
      // ranking order never diverges from `cacheIdentity` (R13 & F14).
      if (incomingSeq !== undefined) {
        if (incomingSeq >= this.nextCausalSeq) {
          this.nextCausalSeq = incomingSeq + 1;
        }
        this.docWriteSeqs.set(primaryExisting.id, incomingSeq);
        if (this.activeCausalTickets.size > 0) {
          this.canonicalWriteSeqs.set(canonicalUrl, incomingSeq);
        }
      }
      return cloneIndexedDoc(primaryExisting);
    }

    const doc: IndexedLocalDocument = {
      id,
      url,
      canonicalUrl,
      title: effectiveTitle,
      siteName,
      markdown,
      excerpt: buildExcerpt(markdown || effectiveTitle),
      tags,
      tokenCount: estimateTokens(markdown || effectiveTitle),
      indexedAt: nextIndexedAt,
      ...(isTruncated ? { truncated: true } : {}),
    };

    // Reject before replacement. Never discard a user-saved document to admit a crawl.
    const replaced = new Set([existingDirect, existingByCanonDoc].filter((x): x is IndexedLocalDocument => !!x));
    let projected = this.storedBytes + this.bytes(doc);
    for (const old of replaced) projected -= this.bytes(old);
    const nextCount = this.documents.size - replaced.size + 1;
    if (projected > Math.max(this.storedBytes, this.maxBytes) || nextCount > Math.max(this.documents.size, this.maxDocuments)) {
      throw new IndexCapacityError("Local index capacity exceeded");
    }
    // Now that ALL validation and derived fields succeeded without throwing, atomically replace any prior record (R14)
    if (this.documents.has(id)) {
      this.removeByIdInternal(id);
    }
    if (existingByCanonId !== undefined && this.documents.has(existingByCanonId)) {
      this.removeByIdInternal(existingByCanonId);
    }

    this.insertIndexedDocInternal(doc);
    const appliedSeq = incomingSeq ?? this.nextCausalSeq++;
    if (appliedSeq >= this.nextCausalSeq) {
      this.nextCausalSeq = appliedSeq + 1;
    }
    this.docWriteSeqs.set(doc.id, appliedSeq);
    if (this.activeCausalTickets.size > 0) {
      this.canonicalWriteSeqs.set(canonicalUrl, appliedSeq);
    }
    this._revision += 1;
    return cloneIndexedDoc(doc);
  }

  /**
   * Unified eligibility check and index publication helper shared across live fetches,
   * direct cached hits, deep-read hits, and crawl leaf hits (Ponytail Track 2, F01, F03 & F15).
   */
  tryPublishFetchedDocument(
    doc: FetchedDocument,
    options?: {
      allowPartialIndex?: boolean;
      writeSeq?: number;
      writeEpoch?: number;
      fromCache?: boolean;
      originIndexId?: string;
      originIndexSeq?: number;
      originIndexEpoch?: number;
      admissionFloorSeq?: number;
      admissionEpoch?: number;
      tags?: string[];
    }
  ): { accepted: boolean; document: IndexedLocalDocument | null } {
    const allowPartial = Boolean(options?.allowPartialIndex);
    if (doc.truncated && !allowPartial) {
      return {
        accepted: false,
        document: this.getDocument(doc.finalUrl || doc.url),
      };
    }

    const targetUrl = doc.finalUrl || doc.url;
    const normalizedHttp = normalizeHttpUrl(targetUrl);
    const canon = normalizedHttp
      ? canonicalizeResourceUrl(normalizedHttp)
      : normalizeLocalUri(targetUrl) ?? targetUrl;

    const existingId = this.canonicalToId.get(canon);
    const existingDoc = existingId ? this.documents.get(existingId) : undefined;

    // Reject operations admitted before an intervening `clear()` or `loadSerialized()` boundary (G02)
    if (
      (options?.writeEpoch !== undefined && options.writeEpoch !== this.causalEpoch) ||
      (options?.admissionEpoch !== undefined && options.admissionEpoch !== this.causalEpoch)
    ) {
      return {
        accepted: false,
        document: existingDoc ? cloneIndexedDoc(existingDoc) : null,
      };
    }

    const existingDocSeq = existingDoc ? this.docWriteSeqs.get(existingDoc.id) ?? 0 : 0;
    const tombstoneSeq = this.canonicalWriteSeqs.get(canon) ?? 0;
    const highestKnownSeq = Math.max(existingDocSeq, tombstoneSeq);

    let effectiveWriteSeq: number | undefined;

    if (options?.fromCache) {
      // Reject if any newer write or removal occurred on this canonical target after the cached read began (F01)
      if (
        typeof options.admissionFloorSeq === "number" &&
        highestKnownSeq > options.admissionFloorSeq
      ) {
        return {
          accepted: false,
          document: existingDoc ? cloneIndexedDoc(existingDoc) : null,
        };
      }

      const hasComparableOriginVersion =
        options.originIndexId === this.instanceId &&
        (options.originIndexEpoch === undefined ||
          options.originIndexEpoch === this.causalEpoch) &&
        typeof options.originIndexSeq === "number" &&
        options.originIndexSeq > 0;

      if (hasComparableOriginVersion) {
        if (highestKnownSeq > options.originIndexSeq!) {
          return {
            accepted: false,
            document: existingDoc ? cloneIndexedDoc(existingDoc) : null,
          };
        }
        // Keep the originating entry's exact version; never mint a new version for old cached content (F01)
        effectiveWriteSeq = options.originIndexSeq;
      } else {
        // Unversioned/foreign cached entry: never replace an existing live-versioned or newer indexed record (F01)
        if (tombstoneSeq > 0) {
          return { accepted: false, document: null };
        }
        if (
          existingDoc &&
          (existingDocSeq > 0 || existingDoc.indexedAt >= doc.fetchedAt)
        ) {
          return {
            accepted: false,
            document: cloneIndexedDoc(existingDoc),
          };
        }
        effectiveWriteSeq =
          typeof options.admissionFloorSeq === "number" && options.admissionFloorSeq > 0
            ? options.admissionFloorSeq
            : undefined;
      }
    } else {
      effectiveWriteSeq = options?.writeSeq;
      if (effectiveWriteSeq !== undefined && highestKnownSeq > effectiveWriteSeq) {
        return {
          accepted: false,
          document: existingDoc ? cloneIndexedDoc(existingDoc) : null,
        };
      }
    }

    const beforeRev = this._revision;
    const beforeSize = this.documents.size;
    let saved: IndexedLocalDocument;
    try {
      saved = this.upsertDocumentInternal(
      {
        url: targetUrl,
        title: doc.title,
        markdown: doc.markdown,
        siteName: doc.siteName ?? undefined,
        tags: options?.tags,
        indexedAt: doc.fetchedAt,
        truncated: doc.truncated,
        writeSeq: effectiveWriteSeq,
      },
      { preserveExistingTagsWhenOmitted: true }
    );

    } catch (err) {
      if (err instanceof IndexCapacityError) return { accepted: false, document: null };
      throw err;
    }
    if (beforeSize === 0 && this.documents.size === 0) {
      return { accepted: false, document: null };
    }
    return {
      accepted: this._revision > beforeRev,
      document: saved,
    };
  }

  /**
   * Indexes a `FetchedDocument`.
   * - Preserves user-assigned tags when `tags` is omitted (`R13`).
   * - Skips no-op writes when content is unchanged (`R13`).
   * - Enforces causal `options.writeSeq` so stale slow fetches cannot overwrite newer indexed versions (`R03`).
   * - Never overwrites an existing complete copy with a partial response (`Finding 8`).
   */
  indexFetchedDocument(
    doc: FetchedDocument,
    tags?: string[],
    options?: { skipIfTruncated?: boolean; writeSeq?: number }
  ): IndexedLocalDocument | null {
    return this.tryPublishFetchedDocument(doc, {
      allowPartialIndex: options?.skipIfTruncated === false,
      writeSeq: options?.writeSeq,
      tags,
    }).document;
  }

  indexBatch(inputs: LocalIndexDocumentInput[]): IndexedLocalDocument[] {
    return inputs.map((item) => this.indexDocument(item));
  }

  removeDocument(idOrUrl: string): boolean {
    const key = idOrUrl.trim();
    if (!key) return false;
    this.sweepExpiredCausalTickets(Date.now());

    const finalizeRemoval = (removedCanon: string): void => {
      const rmSeq = this.nextCausalSeq++;
      if (this.activeCausalTickets.size > 0) {
        this.canonicalWriteSeqs.set(removedCanon, rmSeq);
      } else {
        this.canonicalWriteSeqs.delete(removedCanon);
      }
      this._revision += 1;
    };

    const directDoc = this.documents.get(key);
    if (directDoc) {
      const removedCanon = directDoc.canonicalUrl;
      this.removeByIdInternal(key);
      finalizeRemoval(removedCanon);
      return true;
    }
    const httpUrl = normalizeHttpUrl(key);
    const canon = httpUrl ? canonicalizeResourceUrl(httpUrl) : normalizeLocalUri(key) ?? key;
    const mappedId = this.canonicalToId.get(canon);
    if (mappedId) {
      const mappedDoc = this.documents.get(mappedId);
      if (mappedDoc) {
        const removedCanon = mappedDoc.canonicalUrl;
        this.removeByIdInternal(mappedId);
        finalizeRemoval(removedCanon);
        return true;
      }
    }
    return false;
  }

  getDocument(idOrUrl: string): IndexedLocalDocument | null {
    const key = idOrUrl.trim();
    if (!key) return null;
    const direct = this.documents.get(key);
    if (direct) return cloneIndexedDoc(direct);
    const httpUrl = normalizeHttpUrl(key);
    const canon = httpUrl ? canonicalizeResourceUrl(httpUrl) : normalizeLocalUri(key) ?? key;
    const mappedId = this.canonicalToId.get(canon);
    if (mappedId) {
      const found = this.documents.get(mappedId);
      if (found) return cloneIndexedDoc(found);
    }
    return null;
  }

  listDocuments(): IndexedLocalDocument[] {
    return Array.from(this.documents.values())
      .sort((a, b) =>
        b.indexedAt !== a.indexedAt ? b.indexedAt - a.indexedAt : a.id.localeCompare(b.id)
      )
      .map(cloneIndexedDoc);
  }

  /**
   * Offline zero-network query search using field-weighted Okapi BM25 + pre-normalized phrase
   * and meaningful single-character Latin/CJK matching + query-focused sentence compression.
   */
  search(query: string, options?: LocalIndexSearchOptions): LocalIndexSearchResponse {
    const t0 = Date.now();
    const trimmedQuery = query.trim();
    if (!trimmedQuery) {
      throw new Error("Local index search query must not be empty.");
    }

    const format: ExportFormat = options?.format ?? "markdown";
    const maxResults =
      options?.maxResults !== undefined ? Math.max(0, options.maxResults) : 8;
    const fullResults = Boolean(options?.fullResults);
    const maxOutputTokens = options?.maxOutputTokens;

    const filterPrefix = options?.urlPrefix?.trim();
    const filterSite = options?.siteName?.trim().toLowerCase();
    const filterTags =
      options?.tags && options.tags.length > 0
        ? new Set(options.tags.map((t) => t.trim().toLowerCase()).filter(Boolean))
        : null;

    const matchesFilters = (doc: IndexedLocalDocument): boolean => {
      if (
        filterPrefix &&
        !doc.url.startsWith(filterPrefix) &&
        !doc.canonicalUrl.startsWith(filterPrefix)
      ) {
        return false;
      }
      if (filterSite && doc.siteName.toLowerCase() !== filterSite) {
        return false;
      }
      if (filterTags) {
        const docTagSet = new Set(doc.tags.map((t) => t.toLowerCase()));
        for (const reqTag of filterTags) {
          if (!docTagSet.has(reqTag)) return false;
        }
      }
      return true;
    };

    const N = this.documents.size;
    if (N === 0 || maxResults === 0) {
      const emptyBase: Omit<LocalIndexSearchResponse, "format" | "formattedOutput"> = {
        query: trimmedQuery,
        totalIndexedDocuments: N,
        results: [],
        synthesizedContextMarkdown: "",
        estimatedTokens: 0,
        elapsedMs: Date.now() - t0,
      };
      const formattedOutput = formatLocalSearchOutput(emptyBase, format, maxOutputTokens);
      return {
        ...emptyBase,
        estimatedTokens: estimateTokens(formattedOutput),
        format,
        formattedOutput,
      };
    }

    const queryTokens = Array.from(new Set(tokenizeForBm25(trimmedQuery)));
    const normalizedPhrase = trimmedQuery.normalize("NFKC").toLowerCase();
    const phraseCodePoints = Array.from(normalizedPhrase);
    const k1 = 1.5;
    const b = 0.75;
    const avgDl = this.totalDocLength > 0 ? this.totalDocLength / N : 1;

    const candidateScores = new Map<string, number>();

    for (const qt of queryTokens) {
      const termPostings = this.postings.get(qt);
      if (!termPostings || termPostings.size === 0) continue;
      const nQt = termPostings.size;
      const idf = Math.log(1 + (N - nQt + 0.5) / (nQt + 0.5));

      for (const [docId, weightedTf] of termPostings.entries()) {
        const doc = this.documents.get(docId);
        if (!doc || !matchesFilters(doc)) continue;
        const dl = this.docLengths.get(docId) ?? 1;
        const denom = weightedTf + k1 * (1 - b + b * (dl / avgDl));
        const termScore = idf * ((weightedTf * (k1 + 1)) / denom);
        candidateScores.set(docId, (candidateScores.get(docId) ?? 0) + termScore);
      }
    }

    // Fast pre-normalized phrase & single-character fallback (Ponytail Track E & Finding 24)
    if (phraseCodePoints.length >= 2) {
      for (const [docId, doc] of this.documents.entries()) {
        if (!matchesFilters(doc)) continue;
        const norm = this.normalizedFields.get(docId);
        if (!norm) continue;
        let bonus = 0;
        if (norm.titleNorm.includes(normalizedPhrase)) {
          bonus += 2.0;
        }
        if (norm.tagsNorm.some((tag) => tag.includes(normalizedPhrase))) {
          bonus += 1.5;
        }
        if (norm.bodyNorm.includes(normalizedPhrase)) {
          bonus += 1.25;
        }
        if (bonus > 0) {
          candidateScores.set(docId, (candidateScores.get(docId) ?? 0) + bonus);
        }
      }
    } else if (phraseCodePoints.length === 1) {
      const singleChar = phraseCodePoints[0];
      const isCjkChar =
        SINGLE_CHAR_CJK_RE.test(singleChar) && !HIRAGANA_SINGLE_PARTICLES.has(singleChar);
      const isMeaningfulIdentifier =
        !isCjkChar &&
        /^[\p{L}\p{N}]$/u.test(singleChar) &&
        !SINGLE_LETTER_STOPWORDS.has(singleChar);

      for (const [docId, doc] of this.documents.entries()) {
        if (!matchesFilters(doc)) continue;
        const norm = this.normalizedFields.get(docId);
        if (!norm) continue;

        let bonus = 0;
        if (norm.titleNorm === singleChar) {
          // Exact single-character title match (`"C"`, `"R"`, `"A"`, `"本"`) always matches
          bonus += 3.5;
        } else if (isCjkChar) {
          if (norm.titleNorm.includes(singleChar)) bonus += 2.2;
          if (norm.tagsNorm.some((tag) => tag.includes(singleChar))) bonus += 1.5;
          if (norm.bodyNorm.includes(singleChar)) bonus += 1.25;
        } else if (isMeaningfulIdentifier) {
          if (norm.titleSingleTokens.has(singleChar)) bonus += 2.2;
          if (norm.tagsExact.has(singleChar)) bonus += 1.5;
          if (norm.bodySingleTokens.has(singleChar)) bonus += 1.0;
        } else if (norm.tagsExact.has(singleChar)) {
          bonus += 1.5;
        }

        if (bonus > 0) {
          candidateScores.set(docId, (candidateScores.get(docId) ?? 0) + bonus);
        }
      }
    }

    const sortedCandidates = Array.from(candidateScores.entries())
      .filter(([, score]) => score > 0)
      .sort((a, b) => {
        if (b[1] !== a[1]) return b[1] - a[1];
        const docA = this.documents.get(a[0])!;
        const docB = this.documents.get(b[0])!;
        if (docB.indexedAt !== docA.indexedAt) {
          return docB.indexedAt - docA.indexedAt;
        }
        return docA.id.localeCompare(docB.id);
      })
      .slice(0, maxResults);

    const totalBudget = maxOutputTokens ?? 1200;
    const perHitBudget = Math.max(
      60,
      Math.floor(totalBudget / Math.max(1, sortedCandidates.length))
    );

    const hits: LocalIndexSearchHit[] = sortedCandidates.map(([docId, score]) => {
      const doc = this.documents.get(docId)!;
      const compressedExcerpt = fullResults
        ? doc.markdown || doc.excerpt
        : compressDocumentForQuery(doc.markdown || doc.excerpt, trimmedQuery, perHitBudget);
      return {
        id: doc.id,
        url: doc.url,
        canonicalUrl: doc.canonicalUrl,
        title: doc.title,
        siteName: doc.siteName,
        tags: [...doc.tags],
        score: Number(score.toFixed(6)),
        excerpt: doc.excerpt,
        compressedExcerpt,
        indexedAt: doc.indexedAt,
      };
    });

    const contextBlocks = hits.map(
      (h, idx) => `[${idx + 1}] ${h.title} (${h.url})\n${h.compressedExcerpt || h.excerpt}`
    );
    const rawJoined = contextBlocks.join("\n\n");
    const synthesizedContextMarkdown =
      maxOutputTokens !== undefined
        ? truncateTextToTokenBudget(rawJoined, maxOutputTokens)
        : rawJoined;

    const base: Omit<LocalIndexSearchResponse, "format" | "formattedOutput"> = {
      query: trimmedQuery,
      totalIndexedDocuments: N,
      results: hits,
      synthesizedContextMarkdown,
      estimatedTokens: 0,
      elapsedMs: Date.now() - t0,
    };

    const formattedOutput = formatLocalSearchOutput(base, format, maxOutputTokens);
    return {
      ...base,
      estimatedTokens: estimateTokens(formattedOutput),
      format,
      formattedOutput,
    };
  }

  serialize(): SerializedLocalDocumentIndex {
    return {
      version: 1,
      savedAt: Date.now(),
      documents: this.listDocuments(),
    };
  }

  /**
   * Atomically validates and builds a full replacement index before committing it to `this`
   * so any malformed record throws without clearing or corrupting active index data (Finding 13).
   */
  loadSerialized(data: SerializedLocalDocumentIndex): void {
    if (!data || typeof data !== "object" || data.version !== 1 || !Array.isArray(data.documents)) {
      throw new Error("Invalid SerializedLocalDocumentIndex payload.");
    }

    // Restore older snapshots in full, then enforce the configured limits on growth.
    const staged = new LocalDocumentIndex({
      maxDocuments: Math.max(this.maxDocuments, data.documents.length),
      maxBytes: Number.MAX_SAFE_INTEGER
    });
    for (let i = 0; i < data.documents.length; i++) {
      const rawDoc = data.documents[i] as Partial<IndexedLocalDocument> | null | undefined;
      if (!rawDoc || typeof rawDoc !== "object" || Array.isArray(rawDoc)) {
        throw new Error(
          `Invalid document at index ${i} in SerializedLocalDocumentIndex: expected an object.`
        );
      }
      if (typeof rawDoc.title !== "string" || typeof rawDoc.markdown !== "string") {
        throw new Error(
          `Invalid document at index ${i} in SerializedLocalDocumentIndex: string title and markdown are required.`
        );
      }
      if (rawDoc.id !== undefined && typeof rawDoc.id !== "string") {
        throw new Error(
          `Invalid document at index ${i} in SerializedLocalDocumentIndex: id must be a string.`
        );
      }
      if (rawDoc.url !== undefined && typeof rawDoc.url !== "string") {
        throw new Error(
          `Invalid document at index ${i} in SerializedLocalDocumentIndex: url must be a string.`
        );
      }
      if (rawDoc.siteName !== undefined && typeof rawDoc.siteName !== "string") {
        throw new Error(
          `Invalid document at index ${i} in SerializedLocalDocumentIndex: siteName must be a string.`
        );
      }
      if (
        rawDoc.tags !== undefined &&
        (!Array.isArray(rawDoc.tags) || !rawDoc.tags.every((t) => typeof t === "string"))
      ) {
        throw new Error(
          `Invalid document at index ${i} in SerializedLocalDocumentIndex: tags must be an array of strings.`
        );
      }
      if (
        rawDoc.indexedAt !== undefined &&
        (typeof rawDoc.indexedAt !== "number" || !Number.isFinite(rawDoc.indexedAt))
      ) {
        throw new Error(
          `Invalid document at index ${i} in SerializedLocalDocumentIndex: indexedAt must be a finite number.`
        );
      }

      staged.indexDocument({
        id: rawDoc.id,
        url: rawDoc.url,
        title: rawDoc.title,
        markdown: rawDoc.markdown,
        siteName: rawDoc.siteName,
        tags: rawDoc.tags ? [...rawDoc.tags] : [],
        indexedAt: rawDoc.indexedAt ?? Date.now(),
        truncated: rawDoc.truncated === true,
      });
    }

    // All records validated cleanly — commit replacement atomically and advance causal reset boundary (G02 & Ponytail #2)
    this.storedBytes = staged.storedBytes;
    this.documents = staged.documents;
    this.canonicalToId = staged.canonicalToId;
    this.postings = staged.postings;
    this.docTermMaps = staged.docTermMaps;
    this.docLengths = staged.docLengths;
    this.normalizedFields = staged.normalizedFields;
    this.docDigests = staged.docDigests;
    this.corpusXor1 = staged.corpusXor1;
    this.corpusSum1 = staged.corpusSum1;
    this.corpusXor2 = staged.corpusXor2;
    this.corpusSum2 = staged.corpusSum2;
    this.totalDocLength = staged.totalDocLength;
    this.advanceCausalResetBoundary(true);
    this._revision += 1;
  }

  static deserialize(
    data: SerializedLocalDocumentIndex,
    options?: LocalDocumentIndexOptions
  ): LocalDocumentIndex {
    const idx = new LocalDocumentIndex(options);
    idx.loadSerialized(data);
    return idx;
  }

  /**
   * Persists the index as a durable snapshot (separate from disposable cache eviction).
   * Preserves any previously committed snapshot until the replacement write is confirmed,
   * and throws an explicit `Error` when capacity or quota prevents persistence (Finding 7).
   */
  async saveToCacheStore(cache: CacheStore, key = DEFAULT_PERSIST_CACHE_KEY): Promise<void> {
    const now = Date.now();
    const payload = this.serialize();
    const entry = {
      key,
      normalizedQuery: key,
      tokens: [] as string[],
      value: payload,
      createdAt: now,
      expiresAt: now + PERSIST_TTL_MS,
      hits: 0,
    };

    const durableSave = (cache as OrderAwareCacheStore)[CACHE_SAVE_DURABLE_SNAPSHOT_SYMBOL];
    if (typeof durableSave === "function") {
      await durableSave.call(cache, entry);
      return;
    }

    // Fallback for custom 5-method user CacheStore implementations: stage and verify before committing active key (F12)
    const stageKey = `${key}::stage:${now}_${Math.random().toString(36).slice(2, 8)}`;
    const expectedJson = JSON.stringify(payload);
    await cache.set<SerializedLocalDocumentIndex>({
      ...entry,
      key: stageKey,
      normalizedQuery: stageKey,
    });
    let stageVerified: typeof entry | null = null;
    try {
      stageVerified = await cache.get<SerializedLocalDocumentIndex>(stageKey);
      if (
        !stageVerified ||
        stageVerified.createdAt !== now ||
        !stageVerified.value ||
        JSON.stringify(stageVerified.value) !== expectedJson
      ) {
        throw new Error(
          `CacheStore failed to verify staged LocalDocumentIndex snapshot "${key}"; previous snapshot preserved.`
        );
      }
      await cache.set<SerializedLocalDocumentIndex>(entry);
      const liveVerified = await cache.get<SerializedLocalDocumentIndex>(key);
      if (
        !liveVerified ||
        liveVerified.createdAt !== now ||
        !liveVerified.value ||
        JSON.stringify(liveVerified.value) !== expectedJson
      ) {
        throw new Error(
          `CacheStore failed to verify committed LocalDocumentIndex snapshot "${key}".`
        );
      }
    } finally {
      await cache.delete(stageKey).catch(() => undefined);
    }
  }

  async loadFromCacheStore(cache: CacheStore, key = DEFAULT_PERSIST_CACHE_KEY): Promise<boolean> {
    const durableLoad = (cache as OrderAwareCacheStore)[CACHE_LOAD_DURABLE_SNAPSHOT_SYMBOL];
    const entry =
      typeof durableLoad === "function"
        ? await durableLoad.call(cache, key)
        : await cache.get<SerializedLocalDocumentIndex>(key);
    if (!entry || entry.expiresAt <= Date.now() || !entry.value) {
      return false;
    }
    this.loadSerialized(entry.value as SerializedLocalDocumentIndex);
    return true;
  }

  private insertIndexedDocInternal(doc: IndexedLocalDocument): void {
    const termWeights = new Map<string, number>();
    let weightedLength = 0;

    const addFieldTokens = (text: string, weight: number): void => {
      const tokens = tokenizeForBm25(text);
      for (const tok of tokens) {
        termWeights.set(tok, (termWeights.get(tok) ?? 0) + weight);
        weightedLength += weight;
      }
    };

    addFieldTokens(doc.title, TITLE_WEIGHT);
    if (doc.tags.length > 0) {
      addFieldTokens(doc.tags.join(" "), TAG_WEIGHT);
    }
    if (doc.siteName) {
      addFieldTokens(doc.siteName, SITE_WEIGHT);
    }
    addFieldTokens(doc.markdown, BODY_WEIGHT);

    const titleNorm = doc.title.normalize("NFKC").toLowerCase();
    const tagsNorm = doc.tags.map((t) => t.normalize("NFKC").toLowerCase());
    const bodyNorm = doc.markdown.normalize("NFKC").toLowerCase();

    this.normalizedFields.set(doc.id, {
      titleNorm,
      titleSingleTokens: extractStandaloneSingleCharTokens(titleNorm),
      tagsNorm,
      tagsExact: new Set(tagsNorm),
      bodyNorm,
      bodySingleTokens: extractStandaloneSingleCharTokens(bodyNorm),
    });

    const digest = computeDocContentDigest(doc);
    this.docDigests.set(doc.id, digest);
    this.corpusXor1 = (this.corpusXor1 ^ digest[0]) >>> 0;
    this.corpusSum1 = (this.corpusSum1 + digest[0]) >>> 0;
    this.corpusXor2 = (this.corpusXor2 ^ digest[1]) >>> 0;
    this.corpusSum2 = (this.corpusSum2 + digest[1]) >>> 0;

    const effectiveLength = Math.max(1, weightedLength);
    this.storedBytes += this.bytes(doc);
    this.documents.set(doc.id, doc);
    this.canonicalToId.set(doc.canonicalUrl, doc.id);
    this.docTermMaps.set(doc.id, termWeights);
    this.docLengths.set(doc.id, effectiveLength);
    this.totalDocLength += effectiveLength;

    for (const [term, tf] of termWeights.entries()) {
      let bucket = this.postings.get(term);
      if (!bucket) {
        bucket = new Map<string, number>();
        this.postings.set(term, bucket);
      }
      bucket.set(doc.id, tf);
    }
  }

  private removeByIdInternal(docId: string): void {
    const existing = this.documents.get(docId);
    if (!existing) return;

    const termMap = this.docTermMaps.get(docId);
    if (termMap) {
      for (const term of termMap.keys()) {
        const bucket = this.postings.get(term);
        if (bucket) {
          bucket.delete(docId);
          if (bucket.size === 0) {
            this.postings.delete(term);
          }
        }
      }
      this.docTermMaps.delete(docId);
    }

    const digest = this.docDigests.get(docId);
    if (digest) {
      this.docDigests.delete(docId);
      this.corpusXor1 = (this.corpusXor1 ^ digest[0]) >>> 0;
      this.corpusSum1 = (this.corpusSum1 - digest[0]) >>> 0;
      this.corpusXor2 = (this.corpusXor2 ^ digest[1]) >>> 0;
      this.corpusSum2 = (this.corpusSum2 - digest[1]) >>> 0;
    }
    this.docWriteSeqs.delete(docId);

    const dl = this.docLengths.get(docId) ?? 0;
    this.docLengths.delete(docId);
    this.normalizedFields.delete(docId);
    this.totalDocLength = Math.max(0, this.totalDocLength - dl);
    this.canonicalToId.delete(existing.canonicalUrl);
    this.storedBytes -= this.bytes(existing);
    this.documents.delete(docId);
    if (this.documents.size === 0) {
      this.totalDocLength = 0;
      this.corpusXor1 = 0;
      this.corpusSum1 = 0;
      this.corpusXor2 = 0;
      this.corpusSum2 = 0;
    }
  }
}
