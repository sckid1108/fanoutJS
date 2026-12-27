import { FanoutError, HttpError } from "../errors.js";
import { IsomorphicDomParser } from "./dom-parser.js";
import {
  beginCacheWriteOrderTicket,
  CACHE_PEEK_ENTRY_META_SYMBOL,
  CACHE_QUERY_URL_DEPENDENTS_SYMBOL,
  CacheOrderDomain,
  decodePageNamespacePrefix,
  deleteCacheEntryIfAtMostSeq,
  encodePageNamespacePrefix,
  encodeSearchNamespacePrefix,
  isKeyInPageNamespace,
  isKeyInSearchNamespace,
  type OrderAwareCacheStore,
  type RequestOrderTicket,
  runInStoreArrivalOrder,
} from "../cache/order-tracker.js";
import { cloneCachePayload } from "../cache/stores.js";
import { exportFetchedDocument } from "../export/formatters.js";
import { canonicalizeResourceUrl, normalizeHttpUrl } from "../fusion/canonical-url.js";
import type {
  LocalDocumentIndex,
  LocalIndexCausalTicket,
} from "../index/local-index.js";
import {
  compressDocumentForQuery,
  estimateTokens,
  sliceToCodePointBoundary,
} from "../ranker/compressor.js";
import { RobotsBlockedError, RobotsTxtPolicy } from "../security/robots-txt.js";
import {
  assertSafePublicHttpUrl,
  SsrfBlockedError,
  verifySafePublicHttpUrl,
  type SsrfValidationOptions,
} from "../security/ssrf-guard.js";
import type {
  CacheStore,
  DomParserProvider,
  FanoutSettings,
  FetchedDocument,
  FetchedImage,
  FetchTransport,
  TransportResponse,
  WebFetchOptions,
} from "../types.js";
import { extractReadableHtml } from "./readability-extract.js";
import { htmlToCleanMarkdown } from "./turndown-gfm.js";

export function extractMediaEssence(contentTypeHeader: string): string {
  return (contentTypeHeader.split(";")[0] ?? "").trim().toLowerCase();
}

function sniffMissingMediaEssence(bodyText: string): string {
  const head = bodyText.slice(0, 8192);
  // Strip optional UTF-8 BOM, leading whitespace, and leading HTML/XML comments (`<!-- ... -->`)
  const leading = head
    .replace(/^\uFEFF/, "")
    .trimStart()
    .replace(/^(?:<!--[\s\S]*?-->\s*)+/, "");

  if (/^(?:<\?xml\b|<rss[\s>]|<feed[\s>]|<rdf:rdf[\s>])/i.test(leading)) {
    return "application/xml";
  }

  // Document-level HTML declarations at the start of the payload
  if (/^(?:<!doctype\s+html[\s>]|<(?:html|head|body)\b[^>]*>)/i.test(leading)) {
    return "text/html";
  }

  // Headerless HTML fragment starting directly with a structural tag AND containing a closing HTML tag
  if (
    /^<(?:article|main|section|header|nav|div|h[1-6]|p|ul|ol|table|blockquote)\b[^>]*>/i.test(
      leading
    ) &&
    /<\/(?:article|main|section|header|nav|div|h[1-6]|p|ul|ol|table|blockquote|body|html)\s*>/i.test(
      leading
    )
  ) {
    return "text/html";
  }

  return "text/plain";
}

export class UnsupportedMediaTypeError extends FanoutError {
  public readonly contentType: string;
  public readonly url: string;
  constructor(contentType: string, url: string, detail?: string) {
    super(
      detail ??
        `Unsupported binary or non-readable media type "${contentType || "unknown"}" for ${url}`
    );
    this.name = "UnsupportedMediaTypeError";
    this.contentType = contentType;
    this.url = url;
  }
}

const PLAIN_TEXT_APPLICATION_MEDIA_TYPES = new Set<string>([
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/sql",
  "application/graphql",
]);

const BINARY_APPLICATION_MEDIA_TYPES = new Set<string>([
  "application/pdf",
  "application/x-pdf",
  "application/octet-stream",
  "application/zip",
  "application/x-zip-compressed",
  "application/gzip",
  "application/x-gzip",
  "application/x-tar",
  "application/x-bzip",
  "application/x-bzip2",
  "application/x-7z-compressed",
  "application/x-rar-compressed",
  "application/vnd.rar",
  "application/wasm",
  "application/java-archive",
  "application/msword",
  "application/vnd.ms-excel",
  "application/vnd.ms-powerpoint",
  "application/x-msdownload",
  "application/x-executable",
  "application/x-mach-binary",
  "application/x-sqlite3",
]);

function isExplicitBinaryMediaType(mediaType: string): boolean {
  if (!mediaType) return false;
  if (BINARY_APPLICATION_MEDIA_TYPES.has(mediaType)) return true;
  if (
    mediaType.startsWith("application/vnd.openxmlformats-officedocument.") ||
    mediaType.startsWith("application/vnd.oasis.opendocument.")
  ) {
    return true;
  }
  if (
    mediaType.startsWith("audio/") ||
    mediaType.startsWith("video/") ||
    mediaType.startsWith("font/") ||
    mediaType.startsWith("model/") ||
    mediaType.startsWith("multipart/") ||
    (mediaType.startsWith("image/") && !mediaType.endsWith("+xml"))
  ) {
    return true;
  }
  return false;
}

export function assertNotBinaryBodyPayload(
  contentType: string,
  bodyText: string,
  url: string
): void {
  const head = bodyText.slice(0, 4096);
  const trimmedHead = head.trimStart();
  if (trimmedHead.startsWith("%PDF-")) {
    throw new UnsupportedMediaTypeError(
      contentType || "application/pdf",
      url,
      `Unsupported PDF binary content ("%PDF-") at ${url}`
    );
  }
  // ZIP / DOCX / XLSX / JAR / APK local file, central dir, or empty archive headers
  if (
    head.startsWith("PK\u0003\u0004") ||
    head.startsWith("PK\u0005\u0006") ||
    head.startsWith("PK\u0007\u0008")
  ) {
    throw new UnsupportedMediaTypeError(
      contentType || "application/zip",
      url,
      `Unsupported ZIP/archive binary payload at ${url}`
    );
  }
  // PNG, GIF, ELF, GZIP magic signatures
  if (
    head.startsWith("\u0089PNG\r\n\u001a\n") ||
    head.startsWith("\uFFFD\x50\x4E\x47\r\n\x1a\n") ||
    head.startsWith("GIF87a") ||
    head.startsWith("GIF89a") ||
    head.startsWith("\u007fELF")
  ) {
    throw new UnsupportedMediaTypeError(
      contentType || "application/octet-stream",
      url,
      `Unsupported binary magic header at ${url}`
    );
  }
  if (head.includes("\u0000")) {
    throw new UnsupportedMediaTypeError(
      contentType || "application/octet-stream",
      url,
      `Unsupported binary byte payload (contains NUL bytes) at ${url}`
    );
  }
  if (head.length >= 16) {
    let suspiciousBinaryControls = 0;
    for (let i = 0; i < head.length; i++) {
      const code = head.charCodeAt(i);
      if ((code >= 0x01 && code <= 0x08) || (code >= 0x0e && code <= 0x1f)) {
        suspiciousBinaryControls += 1;
      }
    }
    if (suspiciousBinaryControls >= 4 && suspiciousBinaryControls / head.length > 0.05) {
      throw new UnsupportedMediaTypeError(
        contentType || "application/octet-stream",
        url,
        `Unsupported binary control-byte payload at ${url}`
      );
    }
  }
}

function getXmlBaseAttribute(el: Element): string | undefined {
  const direct = el.getAttribute("xml:base")?.trim();
  if (direct) return direct;
  const nsVal = el.getAttributeNS?.("http://www.w3.org/XML/1998/namespace", "base")?.trim();
  if (nsVal) return nsVal;
  for (const attr of Array.from(el.attributes ?? [])) {
    if (
      attr.name === "xml:base" ||
      (attr.prefix === "xml" && attr.localName === "base")
    ) {
      const trimmed = attr.value.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

/**
 * Computes the effective base URL for an XML element by applying inherited `xml:base`
 * attributes in document-root-to-element order starting from `initialBaseUrl` (W3C XML Base / RFC 4287).
 */
function resolveInheritedXmlBaseUrl(
  el: Element,
  initialBaseUrl?: string
): string | undefined {
  const ancestorsAndSelf: Element[] = [];
  let cursor: Element | null = el;
  while (cursor) {
    ancestorsAndSelf.push(cursor);
    cursor = cursor.parentElement;
  }
  ancestorsAndSelf.reverse();

  let currentBase = initialBaseUrl;
  for (const node of ancestorsAndSelf) {
    const xmlBase = getXmlBaseAttribute(node);
    if (!xmlBase) continue;
    try {
      currentBase = currentBase
        ? new URL(xmlBase, currentBase).href
        : new URL(xmlBase).href;
    } catch {
      // ignore malformed xml:base attribute
    }
  }
  return currentBase;
}

function localTagName(el: Element | null | undefined): string {
  return (el?.nodeName ?? "").toLowerCase().replace(/^.*:/, "");
}

function findDirectChildByLocalName(parent: Element | null | undefined, name: string): Element | null {
  if (!parent) return null;
  for (const child of Array.from(parent.children ?? [])) {
    if (localTagName(child) === name) return child;
  }
  return null;
}

/**
 * Identifies RSS 2.0 (`<rss>` with `<channel>`), Atom (`<feed>`), and RSS 1.0 (`<rdf:RDF>` with `<channel>`),
 * ensuring generic RDF documents (Dublin Core, FOAF, OWL, book metadata) are NOT misclassified as RSS feeds.
 */
function isSyndicationFeedDocument(xmlDoc: Document): boolean {
  const root = xmlDoc.documentElement;
  const rootName = localTagName(root);
  if (rootName === "feed") return true;
  if (rootName === "rss") {
    return Boolean(findDirectChildByLocalName(root, "channel") ?? xmlDoc.querySelector("channel"));
  }
  if (rootName === "rdf") {
    return Boolean(findDirectChildByLocalName(root, "channel"));
  }
  return false;
}

/**
 * Selects the best article URL from an RSS `<item>` or Atom `<entry>`:
 * 1. `<link rel="alternate" href="...">` (preferring HTML types)
 * 2. `<link href="...">` with `rel` omitted (Atom's default `alternate` relation)
 * 3. RSS `<link>https://...</link>` text content
 * 4. Non-metadata `<link href="...">` (excluding `self`, `edit`, `replies`, `enclosure`, `hub`)
 * 5. Fallback `<link href="...">` if only `self` is present
 */
export function pickSyndicationItemLink(item: Element, baseUrl?: string): string {
  const directLinks = Array.from(item.children ?? []).filter((el) => localTagName(el) === "link");
  const linkEls =
    directLinks.length > 0 ? directLinks : Array.from(item.querySelectorAll("link"));

  let bestUrl = "";
  let bestScore = -1;

  for (const el of linkEls) {
    const rawHref = el.getAttribute("href")?.trim();
    const relRaw = el.getAttribute("rel")?.trim().toLowerCase() ?? "";
    const relTokens = relRaw ? relRaw.split(/\s+/) : [];
    const typeRaw = el.getAttribute("type")?.trim().toLowerCase() ?? "";

    let candidateRaw = "";
    let score = 0;

    if (rawHref) {
      candidateRaw = rawHref;
      const isHtmlType = !typeRaw || typeRaw.includes("html");
      if (relTokens.includes("alternate")) {
        score = isHtmlType ? 100 : 92;
      } else if (relTokens.length === 0) {
        // RFC 4287: omitted `rel` on Atom `<link>` defaults to `rel="alternate"`
        score = isHtmlType ? 95 : 88;
      } else if (
        relTokens.some((r) =>
          ["self", "edit", "edit-media", "replies", "enclosure", "hub", "via"].includes(r)
        )
      ) {
        score = 10;
      } else {
        score = 50;
      }
    } else {
      const textLink = el.textContent?.trim() ?? "";
      if (textLink) {
        candidateRaw = textLink;
        score = 80;
      }
    }

    if (!candidateRaw || score <= bestScore) continue;

    let resolved = candidateRaw;
    const effectiveBaseUrl = resolveInheritedXmlBaseUrl(el, baseUrl);
    if (effectiveBaseUrl) {
      try {
        resolved = new URL(candidateRaw, effectiveBaseUrl).href;
      } catch {
        // keep raw candidate for normalizeHttpUrl check
      }
    }
    const validHttp = normalizeHttpUrl(resolved);
    if (validHttp) {
      bestUrl = validHttp;
      bestScore = score;
    }
  }

  return bestUrl;
}

function parseFeedDocumentToMarkdown(
  doc: Document,
  finalUrl: string,
  includeLinks = true
): {
  title: string;
  markdown: string;
  textContent: string;
} {
  const channelEl =
    findDirectChildByLocalName(doc.documentElement, "channel") ??
    doc.querySelector("channel");
  const feedTitle =
    findDirectChildByLocalName(channelEl, "title")?.textContent?.trim() ||
    findDirectChildByLocalName(doc.documentElement, "title")?.textContent?.trim() ||
    doc.querySelector("channel > title, feed > title")?.textContent?.trim() ||
    finalUrl;

  const rawItems = Array.from(doc.querySelectorAll("item, entry"));
  const items = (
    rawItems.length > 0
      ? rawItems
      : Array.from(doc.documentElement?.children ?? []).filter((el) => {
          const n = localTagName(el);
          return n === "item" || n === "entry";
        })
  ).slice(0, 25);

  const lines: string[] = [`# ${feedTitle}`, ""];
  for (const item of items) {
    const title =
      findDirectChildByLocalName(item, "title")?.textContent?.trim() ||
      item.querySelector("title")?.textContent?.trim() ||
      "Untitled";
    const link = includeLinks ? pickSyndicationItemLink(item, finalUrl) : "";
    const pub =
      findDirectChildByLocalName(item, "pubdate")?.textContent?.trim() ||
      findDirectChildByLocalName(item, "published")?.textContent?.trim() ||
      findDirectChildByLocalName(item, "updated")?.textContent?.trim() ||
      findDirectChildByLocalName(item, "date")?.textContent?.trim() ||
      item.querySelector("pubDate, published, updated")?.textContent?.trim() ||
      "";
    const summaryRaw =
      findDirectChildByLocalName(item, "description")?.textContent?.trim() ||
      findDirectChildByLocalName(item, "summary")?.textContent?.trim() ||
      findDirectChildByLocalName(item, "content")?.textContent?.trim() ||
      item.querySelector("description, summary, content")?.textContent?.trim() ||
      "";
    const strippedSummary = summaryRaw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const summaryClean = includeLinks
      ? strippedSummary
      : strippedSummary.replace(/\[([^\]]+)\]\(https?:\/\/[^)\s]+\)/gi, "$1");

    lines.push(link ? `## [${title}](${link})` : `## ${title}`);
    if (pub) lines.push(`*Published: ${pub}*`);
    if (summaryClean) lines.push("", sliceToCodePointBoundary(summaryClean, 600));
    lines.push("");
  }
  const markdown = lines.join("\n").trim();
  return {
    title: feedTitle,
    markdown,
    textContent: markdown.replace(/[#*[\]()]/g, " ").replace(/\s+/g, " ").trim(),
  };
}

export interface CachedPageOriginMeta {
  indexId?: string;
  indexSeq?: number;
  indexEpoch?: number;
  rawDigest?: string;
}

export type StoredCachedFetchedDocument = FetchedDocument & {
  _cacheOrigin?: CachedPageOriginMeta;
};

export interface SearchDeepReadDependency {
  requestedCanon: string;
  finalCanon: string;
  normalizedRequestUrl?: string;
  pageCacheKey: string;
  pageWriteSeq: number;
  pageCreatedAt?: number;
  pageFetchedAt?: number;
  rawDigest?: string;
  wasPageCached: boolean;
  superseded?: boolean;
}

export interface FetchedPageDependencyMeta {
  pageCacheKey: string;
  writeSeq: number;
  createdAt?: number;
  fetchedAt: number;
  rawDigest?: string;
  wasPageCached: boolean;
  superseded: boolean;
}

const FETCHED_PAGE_DEP_META_SYMBOL = Symbol.for(
  "argon.fanout.fetchedPageDependencyMeta"
);

function attachFetchedPageDependencyMeta(
  doc: FetchedDocument,
  meta: FetchedPageDependencyMeta
): FetchedDocument {
  Object.defineProperty(doc, FETCHED_PAGE_DEP_META_SYMBOL, {
    value: meta,
    enumerable: false,
    configurable: true,
  });
  return doc;
}

export function getFetchedPageDependencyMeta(
  doc: FetchedDocument
): FetchedPageDependencyMeta | undefined {
  return (
    doc as FetchedDocument & {
      [FETCHED_PAGE_DEP_META_SYMBOL]?: FetchedPageDependencyMeta;
    }
  )[FETCHED_PAGE_DEP_META_SYMBOL];
}

function computeRawBodyDigest(contentType: string, text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  const header = `${contentType}\u0000`;
  for (let i = 0; i < header.length; i++) {
    const c = header.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x85ebca6b) >>> 0;
  }
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + ((i & 0xff) << 8)), 0x85ebca6b) >>> 0;
  }
  return `${text.length}:${(h1 >>> 0).toString(16)}:${(h2 >>> 0).toString(16)}`;
}

export function stripInternalFetchedDocMeta(doc: FetchedDocument): FetchedDocument {
  const copy = { ...(doc as StoredCachedFetchedDocument) };
  delete copy._cacheOrigin;
  return copy;
}

const RAW_RESPONSE_DIGEST_SYMBOL = Symbol.for("argon.fanout.rawResponseDigest");

type InternalExtractedDocument = FetchedDocument & {
  [RAW_RESPONSE_DIGEST_SYMBOL]?: string;
};

function assertReaderNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Request aborted");
  }
}

export async function raceReaderDeadline<T>(
  work: () => Promise<T>,
  deadlineAt: number,
  totalTimeoutMs: number,
  targetUrl: string,
  signal?: AbortSignal
): Promise<T> {
  assertReaderNotAborted(signal);
  const remainingMs = deadlineAt - Date.now();
  if (remainingMs <= 0) {
    throw new Error(`webFetch timeout (${totalTimeoutMs}ms) exceeded for ${targetUrl}`);
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  const guardPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`webFetch timeout (${totalTimeoutMs}ms) exceeded for ${targetUrl}`));
    }, remainingMs);

    if (signal) {
      onAbort = () => {
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error("Request aborted")
        );
      };
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    }
  });

  try {
    return await Promise.race([work(), guardPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export function isSamePageCacheNamespace(key: string, nsPrefix: string): boolean {
  return isKeyInPageNamespace(key, nsPrefix);
}

export function isSameSearchCacheNamespace(key: string, rawNamespace?: string): boolean {
  return isKeyInSearchNamespace(key, rawNamespace);
}

function rawNamespaceFromNsPrefix(nsPrefix: string): string | undefined {
  return decodePageNamespacePrefix(nsPrefix);
}

export function isPageCacheEntrySupersededInMemory(
  orderDomain: CacheOrderDomain | undefined,
  nsPrefix: string,
  normalizedUrl: string,
  finalUrl: string | undefined,
  cacheKey: string,
  entrySeq: number
): boolean {
  if (!orderDomain) return false;
  const urlKey = `${nsPrefix}${normalizedUrl}`;
  const canonUrl = canonicalizeResourceUrl(finalUrl ?? normalizedUrl);
  const canonKey = `${nsPrefix}${canonUrl}`;
  return (
    (orderDomain.latestKeySeq.get(cacheKey) ?? 0) > entrySeq ||
    (orderDomain.latestKeySeq.get(`canon:${canonKey}`) ?? 0) > entrySeq ||
    (orderDomain.latestUrlInvalidationSeq.get(urlKey) ?? 0) > entrySeq ||
    (orderDomain.latestUrlInvalidationSeq.get(canonKey) ?? 0) > entrySeq
  );
}

function isPageCacheWriteSuperseded(
  orderDomain: CacheOrderDomain | undefined,
  nsPrefix: string,
  normalizedUrl: string,
  finalUrl: string | undefined,
  cacheKey: string,
  requestSeq: number
): boolean {
  if (!orderDomain || requestSeq <= 0) return false;
  return isPageCacheEntrySupersededInMemory(
    orderDomain,
    nsPrefix,
    normalizedUrl,
    finalUrl,
    cacheKey,
    requestSeq
  );
}

function doesCachedSearchDependOnCanonicalUrls(
  rawPayload: unknown,
  targetCanons: ReadonlySet<string>
): boolean {
  if (!rawPayload || typeof rawPayload !== "object") return false;
  const rec = rawPayload as {
    _deepReadDeps?: SearchDeepReadDependency[];
    results?: Array<{
      url?: string;
      canonicalUrl?: string;
      fetchedMarkdown?: string;
    }>;
  };
  if (Array.isArray(rec._deepReadDeps)) {
    for (const dep of rec._deepReadDeps) {
      if (targetCanons.has(dep.finalCanon) || targetCanons.has(dep.requestedCanon)) {
        return true;
      }
    }
  }
  if (Array.isArray(rec.results)) {
    for (const hit of rec.results) {
      if (hit.fetchedMarkdown === undefined) continue;
      if (hit.canonicalUrl && targetCanons.has(hit.canonicalUrl)) {
        return true;
      }
      const norm = hit.url ? normalizeHttpUrl(hit.url) : null;
      if (norm && targetCanons.has(canonicalizeResourceUrl(norm))) {
        return true;
      }
    }
  }
  return false;
}

async function invalidateCachedPageAndDependentEntries(params: {
  cache: CacheStore | undefined;
  cacheEnabled: boolean;
  orderDomain: CacheOrderDomain | undefined;
  maxDeletableSeq: number;
  nsPrefix: string;
  targetUrls: string[];
  targetCanons: ReadonlySet<string>;
  primaryCacheKeys: string[];
}): Promise<void> {
  const {
    cache,
    cacheEnabled,
    orderDomain,
    maxDeletableSeq,
    nsPrefix,
    targetUrls,
    targetCanons,
    primaryCacheKeys,
  } = params;
  if (!cache || !cacheEnabled) return;

  try {
    const directCandidates = new Set<string>(primaryCacheKeys);
    const rawNs = rawNamespaceFromNsPrefix(nsPrefix);
    const queryDependents = (cache as OrderAwareCacheStore)[
      CACHE_QUERY_URL_DEPENDENTS_SYMBOL
    ];

    if (typeof queryDependents === "function") {
      // Fast O(1) / metadata-indexed dependent lookup avoids reading unrelated page/search bodies (G13)
      const depKeys = await queryDependents.call(cache, targetCanons);
      for (const k of depKeys) {
        if (isSamePageCacheNamespace(k, nsPrefix) || isSameSearchCacheNamespace(k, rawNs)) {
          directCandidates.add(k);
        }
      }
      for (const k of directCandidates) {
        if (
          maxDeletableSeq > 0 &&
          orderDomain &&
          (orderDomain.latestKeySeq.get(k) ?? 0) > maxDeletableSeq
        ) {
          continue;
        }
        await deleteCacheEntryIfAtMostSeq(cache, k, maxDeletableSeq);
      }
      return;
    }

    // Fallback for custom 5-method user CacheStore implementations without reverse-index support
    const pagePrefix = `page:${nsPrefix}`;
    const pageKeys = (await cache.listKeys(pagePrefix)).filter((k) =>
      isSamePageCacheNamespace(k, nsPrefix)
    );
    const urlSuffixes = targetUrls.map((u) => `:${u}`);

    const remainingAliasKeys: string[] = [];
    for (const k of pageKeys) {
      let matchedDirectSuffix = false;
      for (const urlSuffix of urlSuffixes) {
        if (!k.endsWith(urlSuffix)) continue;
        const middle = k.slice(pagePrefix.length, k.length - urlSuffix.length);
        if (/^ct=\d+:links=[01]:imgs=[012]$/.test(middle)) {
          directCandidates.add(k);
          matchedDirectSuffix = true;
          break;
        }
      }
      if (!matchedDirectSuffix && !directCandidates.has(k)) {
        remainingAliasKeys.push(k);
      }
    }

    for (const k of directCandidates) {
      if (
        maxDeletableSeq > 0 &&
        orderDomain &&
        (orderDomain.latestKeySeq.get(k) ?? 0) > maxDeletableSeq
      ) {
        continue;
      }
      await deleteCacheEntryIfAtMostSeq(cache, k, maxDeletableSeq);
    }

    // Also evict older redirect-alias variants whose stored final destination matches the removed target (F02)
    for (const k of remainingAliasKeys) {
      if (
        maxDeletableSeq > 0 &&
        orderDomain &&
        (orderDomain.latestKeySeq.get(k) ?? 0) > maxDeletableSeq
      ) {
        continue;
      }
      const entry = await cache.get<StoredCachedFetchedDocument>(k);
      if (!entry) continue;
      if (maxDeletableSeq > 0 && (entry.writeSeq ?? 0) > maxDeletableSeq) {
        continue;
      }
      const entryFinal = normalizeHttpUrl(entry.value?.finalUrl ?? "");
      const entryReq = normalizeHttpUrl(entry.value?.url ?? entry.normalizedQuery ?? "");
      const finalCanon = entryFinal ? canonicalizeResourceUrl(entryFinal) : "";
      const reqCanon = entryReq ? canonicalizeResourceUrl(entryReq) : "";
      if (
        (finalCanon && targetCanons.has(finalCanon)) ||
        (reqCanon && targetCanons.has(reqCanon))
      ) {
        await deleteCacheEntryIfAtMostSeq(cache, k, maxDeletableSeq);
      }
    }

    // Also evict cached deep-read search summaries that embedded the withdrawn page (F05)
    const searchPrefix = encodeSearchNamespacePrefix(rawNs);
    const searchKeys = (await cache.listKeys(searchPrefix)).filter((k) =>
      isSameSearchCacheNamespace(k, rawNs)
    );
    for (const sKey of searchKeys) {
      if (
        maxDeletableSeq > 0 &&
        orderDomain &&
        (orderDomain.latestKeySeq.get(sKey) ?? 0) > maxDeletableSeq
      ) {
        continue;
      }
      const sEntry = await cache.get<unknown>(sKey);
      if (!sEntry) continue;
      if (maxDeletableSeq > 0 && (sEntry.writeSeq ?? 0) > maxDeletableSeq) {
        continue;
      }
      if (doesCachedSearchDependOnCanonicalUrls(sEntry.value, targetCanons)) {
        await deleteCacheEntryIfAtMostSeq(cache, sKey, maxDeletableSeq);
      }
    }
  } catch {
    // Optional cache cleanup failure must never mask HTTP or media-type errors
  }
}

export function isAuthoritativePageRemovalStatus(status: number): boolean {
  return status === 404 || status === 410 || status === 451;
}

export function shouldInvalidateCachedPageOnError(
  err: unknown,
  signal?: AbortSignal
): boolean {
  if (signal?.aborted) {
    return false;
  }
  if (err instanceof UnsupportedMediaTypeError) {
    return true;
  }
  if (err instanceof SsrfBlockedError) {
    return true;
  }
  if (err instanceof RobotsBlockedError) {
    return !err.temporaryOutage;
  }
  return false;
}

export async function applyOrderedPageInvalidation(params: {
  orderTicket: RequestOrderTicket | undefined;
  cache: CacheStore | undefined;
  cacheEnabled: boolean;
  localIndex?: LocalDocumentIndex;
  indexTicket?: LocalIndexCausalTicket;
  indexWriteSeq?: number;
  nsPrefix: string;
  normalizedUrl: string;
  finalUrl?: string;
  primaryCacheKey: string;
}): Promise<void> {
  const {
    orderTicket,
    cache,
    cacheEnabled,
    localIndex,
    indexTicket,
    indexWriteSeq,
    nsPrefix,
    normalizedUrl,
    finalUrl,
    primaryCacheKey,
  } = params;
  if (!orderTicket) return;
  const seq = orderTicket.seq;

  await orderTicket.domain.runExclusive(async () => {
    if (orderTicket.isExpired()) return;

    const safeFinalHttp = finalUrl ? normalizeHttpUrl(finalUrl) : null;
    const reqCanon = canonicalizeResourceUrl(normalizedUrl);
    const finalCanon = safeFinalHttp ? canonicalizeResourceUrl(safeFinalHttp) : reqCanon;
    const targetCanons = new Set<string>([reqCanon, finalCanon]);

    const urlScopeKey = `${nsPrefix}${normalizedUrl}`;
    const reqCanonScopeKey = `${nsPrefix}${reqCanon}`;
    const finalCanonScopeKey = `${nsPrefix}${finalCanon}`;
    const scopeKeys = Array.from(
      new Set<string>([urlScopeKey, reqCanonScopeKey, finalCanonScopeKey])
    );

    for (const sk of scopeKeys) {
      orderTicket.domain.recordUrlInvalidationSeq(sk, seq);
    }

    if (localIndex && (!indexTicket || !indexTicket.isExpired())) {
      const effectiveIndexSeq = indexTicket?.seq ?? indexWriteSeq;
      const effectiveIndexEpoch = indexTicket?.epoch;
      localIndex.recordCausalInvalidation(normalizedUrl, effectiveIndexSeq, effectiveIndexEpoch);
      if (safeFinalHttp && safeFinalHttp !== normalizedUrl) {
        localIndex.recordCausalInvalidation(safeFinalHttp, effectiveIndexSeq, effectiveIndexEpoch);
      }
    }

    if (cache && cacheEnabled) {
      for (const sk of scopeKeys) {
        await orderTicket.recordPersistentInvalidation({
          kind: "page_url",
          seq,
          urlScopeKey: sk,
        });
      }

      const targetUrls = [normalizedUrl];
      const primaryCacheKeys = [primaryCacheKey];
      if (safeFinalHttp && safeFinalHttp !== normalizedUrl) {
        targetUrls.push(safeFinalHttp);
        primaryCacheKeys.push(
          `page:${primaryCacheKey.slice(5, primaryCacheKey.length - normalizedUrl.length - 1)}:${safeFinalHttp}`
        );
      }

      await invalidateCachedPageAndDependentEntries({
        cache,
        cacheEnabled,
        orderDomain: orderTicket.domain,
        maxDeletableSeq: seq,
        nsPrefix,
        targetUrls,
        targetCanons,
        primaryCacheKeys,
      });
    }
  });
}

function doesCachedSearchHaveStaleReplacedPage(
  rawPayload: unknown,
  targetCanons: ReadonlySet<string>,
  incomingRawDigest: string | undefined,
  incomingMarkdown: string,
  forceFresh: boolean | undefined
): boolean {
  if (!rawPayload || typeof rawPayload !== "object") return false;
  const rec = rawPayload as {
    _deepReadDeps?: SearchDeepReadDependency[];
    results?: Array<{
      url?: string;
      canonicalUrl?: string;
      fetchedMarkdown?: string;
    }>;
  };
  if (Array.isArray(rec._deepReadDeps)) {
    for (const dep of rec._deepReadDeps) {
      if (!targetCanons.has(dep.finalCanon) && !targetCanons.has(dep.requestedCanon)) {
        continue;
      }
      if (forceFresh) return true;
      if (
        dep.rawDigest !== undefined &&
        incomingRawDigest !== undefined &&
        dep.rawDigest !== incomingRawDigest
      ) {
        return true;
      }
    }
  }
  if (Array.isArray(rec.results)) {
    for (const hit of rec.results) {
      if (hit.fetchedMarkdown === undefined) continue;
      const matchesCanon =
        (hit.canonicalUrl && targetCanons.has(hit.canonicalUrl)) ||
        (() => {
          const norm = hit.url ? normalizeHttpUrl(hit.url) : null;
          return Boolean(norm && targetCanons.has(canonicalizeResourceUrl(norm)));
        })();
      if (!matchesCanon) continue;
      if (forceFresh || hit.fetchedMarkdown !== incomingMarkdown) {
        return true;
      }
    }
  }
  return false;
}

async function invalidateStaleDestinationAliasesOnReplace(params: {
  cache: CacheStore;
  orderDomain: CacheOrderDomain;
  nsPrefix: string;
  normalizedUrl: string;
  finalCanon: string;
  activeCacheKey: string;
  fetchSeq: number;
  forceFresh?: boolean;
  incomingRawDigest?: string;
  incomingMarkdown: string;
}): Promise<void> {
  const {
    cache,
    orderDomain,
    nsPrefix,
    normalizedUrl,
    finalCanon,
    activeCacheKey,
    fetchSeq,
    forceFresh,
    incomingRawDigest,
    incomingMarkdown,
  } = params;

  try {
    const rawNs = rawNamespaceFromNsPrefix(nsPrefix);
    const targetCanons = new Set<string>([
      canonicalizeResourceUrl(normalizedUrl),
      finalCanon,
    ]);
    const queryDependents = (cache as OrderAwareCacheStore)[
      CACHE_QUERY_URL_DEPENDENTS_SYMBOL
    ];
    // Use O(1) URL-to-key reverse lookup when supported so cold insertions read zero existing page bodies,
    // falling back cleanly to `cache.listKeys()` for custom 5-method stores (G13).
    const candidateKeys =
      typeof queryDependents === "function"
        ? await queryDependents.call(cache, targetCanons)
        : await cache.listKeys();

    for (const k of candidateKeys) {
      if (k === activeCacheKey) continue;
      if ((orderDomain.latestKeySeq.get(k) ?? 0) > fetchSeq) {
        continue;
      }

      if (isSamePageCacheNamespace(k, nsPrefix)) {
        const existing = await cache.get<StoredCachedFetchedDocument>(k);
        if (!existing || (existing.writeSeq ?? 0) >= fetchSeq) {
          continue;
        }
        const existingFinal = normalizeHttpUrl(
          existing.value?.finalUrl ?? existing.value?.url ?? ""
        );
        if (!existingFinal || canonicalizeResourceUrl(existingFinal) !== finalCanon) {
          continue;
        }

        const existingDigest = existing.value?._cacheOrigin?.rawDigest;
        const contentChanged =
          existingDigest !== undefined && incomingRawDigest !== undefined
            ? existingDigest !== incomingRawDigest
            : existing.value?.markdown !== incomingMarkdown;

        // Evict older redirect aliases or older extraction-setting copies when refreshed or when destination content changed,
        // while preserving distinct extraction-option entries (e.g. includeLinks true vs false) of unchanged content (F02, Finding #4 & Ponytail #5).
        if (forceFresh || contentChanged) {
          await deleteCacheEntryIfAtMostSeq(cache, k, fetchSeq);
        }
        continue;
      }

      if (isSameSearchCacheNamespace(k, rawNs)) {
        const sEntry = await cache.get<unknown>(k);
        if (!sEntry || (sEntry.writeSeq ?? 0) >= fetchSeq) {
          continue;
        }
        if (
          doesCachedSearchHaveStaleReplacedPage(
            sEntry.value,
            targetCanons,
            incomingRawDigest,
            incomingMarkdown,
            forceFresh
          )
        ) {
          await deleteCacheEntryIfAtMostSeq(cache, k, fetchSeq);
        }
      }
    }
  } catch {
    // Optional alias/search cleanup failure must never fail page publication
  }
}

/**
 * Revalidates a cached page hit's currency and updates `LocalDocumentIndex` ONLY if the
 * cached entry has not been evicted, replaced, cancelled, timed out, or superseded in the index (F01, F02, F10 & Ponytail Track 2).
 */
export async function maybeAutoIndexValidatedCachedPage(params: {
  cachedDoc: FetchedDocument;
  cachedOrigin?: CachedPageOriginMeta;
  cachedWriteSeq: number;
  cachedCreatedAt: number;
  cacheKey: string;
  nsPrefix: string;
  normalizedUrl: string;
  cache?: CacheStore;
  cacheEnabled: boolean;
  localIndex?: LocalDocumentIndex;
  indexReadPin?: LocalIndexCausalTicket;
  shouldAutoIndex: boolean;
  allowPartialIndex?: boolean;
  deadlineAt?: number;
  signal?: AbortSignal;
}): Promise<{ indexAccepted: boolean; stillCurrent: boolean }> {
  const {
    cachedDoc,
    cachedOrigin,
    cachedWriteSeq,
    cachedCreatedAt,
    cacheKey,
    cache,
    cacheEnabled,
    localIndex,
    indexReadPin,
    shouldAutoIndex,
    allowPartialIndex,
    deadlineAt,
    signal,
  } = params;

  assertReaderNotAborted(signal);
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    return { indexAccepted: false, stillCurrent: false };
  }

  // Re-verify physical cache entry immediately before indexing so an intervening live replacement
  // or 410/alias eviction during async DNS/robots checks prevents stale index resurrection (F01 & F02).
  if (cache && cacheEnabled) {
    try {
      const current = await cache.get<StoredCachedFetchedDocument>(cacheKey);
      assertReaderNotAborted(signal);
      if (
        !current ||
        (current.writeSeq ?? 0) !== cachedWriteSeq ||
        current.createdAt !== cachedCreatedAt
      ) {
        return { indexAccepted: false, stillCurrent: false };
      }
    } catch (err) {
      assertReaderNotAborted(signal);
      return { indexAccepted: false, stillCurrent: false };
    }
  }

  assertReaderNotAborted(signal);
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    return { indexAccepted: false, stillCurrent: false };
  }
  if (!shouldAutoIndex || !localIndex) {
    return { indexAccepted: false, stillCurrent: true };
  }
  if (indexReadPin?.isExpired()) {
    return { indexAccepted: false, stillCurrent: true };
  }

  const res = localIndex.tryPublishFetchedDocument(cachedDoc, {
    fromCache: true,
    allowPartialIndex: Boolean(allowPartialIndex),
    originIndexId: cachedOrigin?.indexId,
    originIndexSeq: cachedOrigin?.indexSeq,
    originIndexEpoch: cachedOrigin?.indexEpoch,
    admissionFloorSeq: indexReadPin?.floorSeq,
    admissionEpoch: indexReadPin?.epoch,
  });
  return { indexAccepted: res.accepted, stillCurrent: true };
}

export async function publishOrderedPageAndIndex(params: {
  orderTicket: RequestOrderTicket | undefined;
  indexTicket?: LocalIndexCausalTicket;
  doc: FetchedDocument;
  cache: CacheStore | undefined;
  cacheEnabled: boolean;
  readerMaxAgeMs: number;
  nsPrefix: string;
  normalizedUrl: string;
  cacheKey: string;
  forceFresh?: boolean;
  explicitMaxBytes?: number;
  localIndex?: LocalDocumentIndex;
  shouldAutoIndex?: boolean;
  allowPartialIndex?: boolean;
  deadlineAt?: number;
  signal?: AbortSignal;
}): Promise<{
  cachePublished: boolean;
  cacheWriteSeq: number;
  cacheCreatedAt?: number;
  rawDigest?: string;
  indexAccepted: boolean;
  superseded: boolean;
}> {
  const {
    orderTicket,
    indexTicket,
    doc,
    cache,
    cacheEnabled,
    readerMaxAgeMs,
    nsPrefix,
    normalizedUrl,
    cacheKey,
    forceFresh,
    explicitMaxBytes,
    localIndex,
    shouldAutoIndex,
    allowPartialIndex,
    deadlineAt,
    signal,
  } = params;

  const isPastDeadline = (): boolean =>
    Boolean(signal?.aborted) ||
    (deadlineAt !== undefined && Date.now() >= deadlineAt);

  const incomingRawDigest = (doc as InternalExtractedDocument)[RAW_RESPONSE_DIGEST_SYMBOL];

  if (isPastDeadline()) {
    return {
      cachePublished: false,
      cacheWriteSeq: 0,
      rawDigest: incomingRawDigest,
      indexAccepted: false,
      superseded: true,
    };
  }

  const cleanDoc = stripInternalFetchedDocMeta(doc);

  if (!orderTicket) {
    let indexAccepted = false;
    if (
      !isPastDeadline() &&
      shouldAutoIndex &&
      localIndex &&
      (!indexTicket || !indexTicket.isExpired()) &&
      (!cleanDoc.truncated || allowPartialIndex)
    ) {
      indexAccepted = localIndex.tryPublishFetchedDocument(cleanDoc, {
        allowPartialIndex: Boolean(allowPartialIndex),
        writeSeq: indexTicket?.seq,
        writeEpoch: indexTicket?.epoch,
      }).accepted;
    }
    return {
      cachePublished: false,
      cacheWriteSeq: 0,
      rawDigest: incomingRawDigest,
      indexAccepted,
      superseded: false,
    };
  }

  const fetchSeq = orderTicket.seq;
  const finalCanon = canonicalizeResourceUrl(cleanDoc.finalUrl || normalizedUrl);
  const urlScopeKey = `${nsPrefix}${normalizedUrl}`;
  const canonScopeKey = `${nsPrefix}${finalCanon}`;
  const supersedeQuery = {
    kind: "page" as const,
    seq: fetchSeq,
    urlScopeKey,
    canonUrlScopeKey: canonScopeKey,
    cacheKey,
  };

  const preCheckSuperseded = await orderTicket.domain.runExclusive(async () => {
    if (
      isPastDeadline() ||
      orderTicket.isExpired() ||
      isPageCacheWriteSuperseded(
        orderTicket.domain,
        nsPrefix,
        normalizedUrl,
        cleanDoc.finalUrl,
        cacheKey,
        fetchSeq
      )
    ) {
      return true;
    }
    if (!cleanDoc.truncated || (forceFresh && explicitMaxBytes === undefined)) {
      orderTicket.domain.recordKeySeq(cacheKey, fetchSeq);
      orderTicket.domain.recordKeySeq(`canon:${canonScopeKey}`, fetchSeq);
    }
    return false;
  });

  if (
    preCheckSuperseded ||
    isPastDeadline() ||
    (cache && cacheEnabled && (await orderTicket.isPersistentlySuperseded(supersedeQuery)))
  ) {
    return {
      cachePublished: false,
      cacheWriteSeq: fetchSeq,
      rawDigest: incomingRawDigest,
      indexAccepted: false,
      superseded: true,
    };
  }

  let cachePublished = false;
  let cacheCreatedAt: number | undefined;
  let supersededByOtherWorker = false;

  // Execute external storage I/O outside `orderTicket.domain.runExclusive` so a slow/timed-out
  // store write never blocks concurrent newer readers/writers from publishing (F09).
  if (cache && cacheEnabled && readerMaxAgeMs > 0) {
    if (!cleanDoc.truncated) {
      try {
        const now = Date.now();
        const storedPayload: StoredCachedFetchedDocument = {
          ...cloneCachePayload(cleanDoc),
          _cacheOrigin: {
            ...(localIndex && indexTicket && indexTicket.seq > 0
              ? {
                  indexId: localIndex.indexInstanceId,
                  indexSeq: indexTicket.seq,
                  indexEpoch: indexTicket.epoch,
                }
              : {}),
            ...(incomingRawDigest ? { rawDigest: incomingRawDigest } : {}),
          },
        };

        const rawSetPromise = cache.set<FetchedDocument>({
          key: cacheKey,
          normalizedQuery: normalizedUrl,
          tokens: [],
          value: storedPayload,
          createdAt: now,
          expiresAt: now + readerMaxAgeMs,
          hits: 0,
          writeSeq: fetchSeq,
        });
        // Conditionally undo only this writer's own `fetchSeq` if an unabortable store settles after deadline/abort (F09)
        const guardedSetPromise = rawSetPromise.then(async () => {
          if (isPastDeadline()) {
            await deleteCacheEntryIfAtMostSeq(cache, cacheKey, fetchSeq).catch(
              () => undefined
            );
          }
        });
        await guardedSetPromise;

        if (isPastDeadline()) {
          await deleteCacheEntryIfAtMostSeq(cache, cacheKey, fetchSeq).catch(
            () => undefined
          );
          return {
            cachePublished: false,
            cacheWriteSeq: fetchSeq,
            rawDigest: incomingRawDigest,
            indexAccepted: false,
            superseded: true,
          };
        }

        if (
          isPageCacheWriteSuperseded(
            orderTicket.domain,
            nsPrefix,
            normalizedUrl,
            cleanDoc.finalUrl,
            cacheKey,
            fetchSeq
          ) ||
          (await orderTicket.isPersistentlySuperseded(supersedeQuery))
        ) {
          await deleteCacheEntryIfAtMostSeq(cache, cacheKey, fetchSeq);
          supersededByOtherWorker = true;
        } else {
          const peekMeta = (cache as OrderAwareCacheStore)[CACHE_PEEK_ENTRY_META_SYMBOL];
          const verifyMeta =
            typeof peekMeta === "function"
              ? await peekMeta.call(cache, cacheKey)
              : await cache.get<FetchedDocument>(cacheKey);
          if (verifyMeta && (verifyMeta.writeSeq ?? 0) > fetchSeq) {
            supersededByOtherWorker = true;
          } else {
            cachePublished = verifyMeta !== null;
            cacheCreatedAt = verifyMeta?.createdAt ?? now;
            await orderTicket.recordPersistentInvalidation({
              kind: "page_url",
              seq: fetchSeq,
              urlScopeKey: canonScopeKey,
            });
            await invalidateStaleDestinationAliasesOnReplace({
              cache,
              orderDomain: orderTicket.domain,
              nsPrefix,
              normalizedUrl,
              finalCanon,
              activeCacheKey: cacheKey,
              fetchSeq,
              forceFresh,
              incomingRawDigest,
              incomingMarkdown: cleanDoc.markdown,
            });
          }
        }
      } catch {
        // Optional cache persistence failure must never discard a successful fetch
      }
    } else if (forceFresh && explicitMaxBytes === undefined) {
      await orderTicket.recordPersistentInvalidation({
        kind: "key",
        seq: fetchSeq,
        key: cacheKey,
      });
      try {
        await deleteCacheEntryIfAtMostSeq(cache, cacheKey, fetchSeq);
      } catch {
        // ignore cleanup failure
      }
    }
  } else if (cache && cacheEnabled && !cleanDoc.truncated) {
    // Page TTL is 0 (`readerMaxAgeMs <= 0`), while search caching may still be active:
    // evict any older cached search entries in this namespace that embedded stale page content.
    await invalidateStaleDestinationAliasesOnReplace({
      cache,
      orderDomain: orderTicket.domain,
      nsPrefix,
      normalizedUrl,
      finalCanon,
      activeCacheKey: cacheKey,
      fetchSeq,
      forceFresh,
      incomingRawDigest,
      incomingMarkdown: cleanDoc.markdown,
    });
  }

  return orderTicket.domain.runExclusive(async () => {
    if (
      supersededByOtherWorker ||
      isPastDeadline() ||
      orderTicket.isExpired() ||
      isPageCacheWriteSuperseded(
        orderTicket.domain,
        nsPrefix,
        normalizedUrl,
        cleanDoc.finalUrl,
        cacheKey,
        fetchSeq
      )
    ) {
      return {
        cachePublished: false,
        cacheWriteSeq: fetchSeq,
        rawDigest: incomingRawDigest,
        indexAccepted: false,
        superseded: true,
      };
    }

    let indexAccepted = false;
    if (
      shouldAutoIndex &&
      localIndex &&
      (!indexTicket || !indexTicket.isExpired()) &&
      (!cleanDoc.truncated || allowPartialIndex)
    ) {
      indexAccepted = localIndex.tryPublishFetchedDocument(cleanDoc, {
        allowPartialIndex: Boolean(allowPartialIndex),
        writeSeq: indexTicket?.seq ?? fetchSeq,
        writeEpoch: indexTicket?.epoch,
      }).accepted;
    }

    return {
      cachePublished,
      cacheWriteSeq: fetchSeq,
      cacheCreatedAt,
      rawDigest: incomingRawDigest,
      indexAccepted,
      superseded: false,
    };
  });
}

/**
 * Full-Page Reader (`web_fetch`):
 * Validates HTTP(S) target and final URLs, routes by parsed MIME essence,
 * distinguishes RSS/Atom/RSS-1.0 feeds from generic RDF/XML documents,
 * extracts readable HTML via `DOMParser` + `@mozilla/readability` + `turndown` (GFM),
 * keys page cache by extraction settings while honoring `maxBytes` caps,
 * and formats output in `markdown`, `json`, `html`, `csv`, or `rss`.
 */
const DEFAULT_ROBOTS_POLICY = new RobotsTxtPolicy();

const FALLBACK_PAGE_ORDER_ANCHOR = {};

export async function executeWebFetch(
  url: string,
  deps: {
    transport: FetchTransport;
    dom: DomParserProvider;
    readerWorkerUrl?: URL;
    settings: FanoutSettings;
    cache?: CacheStore;
    cacheNamespace?: string;
    robotsPolicy?: RobotsTxtPolicy;
    localIndex?: LocalDocumentIndex;
    autoIndex?: boolean;
    orderAnchor?: object;
    /** Optional override for ordering ticket lease duration in ms (for deterministic expiry testing) */
    orderLeaseMs?: number;
    ssrfOptions?: SsrfValidationOptions;
  },
  options?: WebFetchOptions
): Promise<FetchedDocument> {
  if (options?.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error("Request aborted");
  }
  const normalizedUrl = normalizeHttpUrl(url);
  if (!normalizedUrl) {
    throw new Error(`Unsupported or invalid HTTP/HTTPS URL: "${url}"`);
  }

  const effectiveBlockPrivate =
    options?.allowPrivateNetworks === true
      ? false
      : deps.ssrfOptions?.blockPrivateNetworks ??
        (deps.settings.reader.blockPrivateNetworks !== false);
  const ssrfOpts: SsrfValidationOptions = {
    ...deps.ssrfOptions,
    blockPrivateNetworks: effectiveBlockPrivate,
  };

  // Synchronous hostname/literal-IP guard before touching cache or allocating tickets
  assertSafePublicHttpUrl(normalizedUrl, ssrfOpts);

  const effectiveTimeoutMs = Math.max(
    1,
    options?.timeoutMs ?? deps.settings.reader.timeoutMs
  );
  const deadlineAt = Date.now() + effectiveTimeoutMs;
  const remainingTimeoutMs = (): number => Math.max(1, deadlineAt - Date.now());
  const effectiveRespectRobots =
    options?.respectRobotsTxt ?? Boolean(deps.settings.reader.respectRobotsTxt);
  const effectiveRobotsAgent =
    options?.robotsUserAgent ?? deps.settings.reader.robotsUserAgent ?? "fanoutjs";
  const robotsPolicy = deps.robotsPolicy ?? DEFAULT_ROBOTS_POLICY;

  const effectiveMaxBytes = options?.maxBytes ?? deps.settings.reader.maxBytes;
  const effectiveCharThreshold =
    options?.charThreshold ?? deps.settings.reader.charThreshold;
  const effectiveIncludeLinks =
    options?.includeLinks ?? deps.settings.reader.includeLinks;
  const effectiveIncludeImages =
    options?.includeImages ?? deps.settings.reader.includeImages;

  const nsPrefix = encodePageNamespacePrefix(deps.cacheNamespace);
  const extractSettingsKey = `${nsPrefix}ct=${effectiveCharThreshold}:links=${
    effectiveIncludeLinks ? 1 : 0
  }:imgs=${effectiveIncludeImages ? 2 : 0}`;
  const cacheKey = `page:${extractSettingsKey}:${normalizedUrl}`;
  const readerMaxAgeMs = deps.settings.cache.ttlCurrentSeconds * 1000;
  const cacheRefForPrep = deps.cache;
  const orderAnchor =
    cacheRefForPrep ?? deps.orderAnchor ?? deps.localIndex ?? FALLBACK_PAGE_ORDER_ANCHOR;
  const leaseMs = deps.orderLeaseMs ?? Math.max(60_000, effectiveTimeoutMs * 4);
  const shouldAutoIndex = Boolean(deps.autoIndex && deps.localIndex);

  let allocatedOrderTicket: RequestOrderTicket | undefined;
  let allocatedIndexTicket: LocalIndexCausalTicket | undefined;
  let allocatedIndexReadPin: LocalIndexCausalTicket | undefined;
  let fetchSettled = false;

  try {
    const prep = await raceReaderDeadline(
      () =>
        runInStoreArrivalOrder(orderAnchor, async () => {
          assertReaderNotAborted(options?.signal);
          let cachedHit: {
            doc: FetchedDocument;
            origin?: CachedPageOriginMeta;
            writeSeq: number;
            createdAt: number;
          } | null = null;

          if (
            cacheRefForPrep &&
            deps.settings.cache.enabled &&
            readerMaxAgeMs > 0 &&
            !options?.forceFresh
          ) {
            try {
              const now = Date.now();
              const hit = await cacheRefForPrep.get<StoredCachedFetchedDocument>(cacheKey);
              // Keep caller cancellation strictly outside optional-storage error swallow (F10)
              assertReaderNotAborted(options?.signal);
              if (
                hit &&
                hit.expiresAt > now &&
                now - hit.createdAt <= readerMaxAgeMs
              ) {
                const canReuse =
                  !hit.value.truncated && hit.value.byteLength <= effectiveMaxBytes;
                if (canReuse) {
                  const origin = hit.value._cacheOrigin
                    ? cloneCachePayload(hit.value._cacheOrigin)
                    : undefined;
                  cachedHit = {
                    doc: {
                      ...stripInternalFetchedDocMeta(cloneCachePayload(hit.value)),
                      fromCache: true,
                    },
                    origin,
                    writeSeq: hit.writeSeq ?? 0,
                    createdAt: hit.createdAt,
                  };
                }
              }
            } catch (cacheErr) {
              assertReaderNotAborted(options?.signal);
              // Optional cache read failure must never fail webFetch
            }
          }

          assertReaderNotAborted(options?.signal);

          if (cachedHit) {
            if (shouldAutoIndex && deps.localIndex) {
              const pin = deps.localIndex.beginReadPin(leaseMs);
              if (fetchSettled) {
                pin.finish();
              } else {
                allocatedIndexReadPin = pin;
              }
            }
            return { cachedHit, orderTicket: undefined as RequestOrderTicket | undefined };
          }

          if (shouldAutoIndex && deps.localIndex) {
            const idxTicket = deps.localIndex.beginWriteTicket(leaseMs);
            if (fetchSettled) {
              idxTicket.finish();
            } else {
              allocatedIndexTicket = idxTicket;
            }
          }
          const ticketPromise = beginCacheWriteOrderTicket(orderAnchor, leaseMs);
          void ticketPromise.then(
            (lateTicket) => {
              if (fetchSettled) {
                void lateTicket.finish();
              }
            },
            () => undefined
          );
          const ticket = await ticketPromise;
          if (fetchSettled) {
            await ticket.finish();
          } else {
            allocatedOrderTicket = ticket;
          }
          return { cachedHit: null, orderTicket: ticket };
        }),
      deadlineAt,
      effectiveTimeoutMs,
      normalizedUrl,
      options?.signal
    );

    assertReaderNotAborted(options?.signal);

    if (prep.cachedHit) {
      const { doc: cachedDoc, origin, writeSeq, createdAt } = prep.cachedHit;
      // Revalidate BOTH initial URL (including async DNS hook) and cached finalUrl against current SSRF & robots.txt policy
      // WITHIN the public operation deadline and cancellation scope (Finding 3, F08 & F10).
      let cachedStillCurrent = true;
      await raceReaderDeadline(
        async () => {
          await verifySafePublicHttpUrl(normalizedUrl, ssrfOpts);
          await verifySafePublicHttpUrl(cachedDoc.finalUrl, ssrfOpts);
          if (effectiveRespectRobots) {
            await robotsPolicy.assertAllowed(normalizedUrl, {
              transport: deps.transport,
              cache: deps.cache,
              cacheNamespace: deps.cacheNamespace,
              timeoutMs: remainingTimeoutMs(),
              userAgent: effectiveRobotsAgent,
              ssrfOptions: ssrfOpts,
              signal: options?.signal,
            });
            if (cachedDoc.finalUrl !== normalizedUrl) {
              await robotsPolicy.assertAllowed(cachedDoc.finalUrl, {
                transport: deps.transport,
                cache: deps.cache,
                cacheNamespace: deps.cacheNamespace,
                timeoutMs: remainingTimeoutMs(),
                userAgent: effectiveRobotsAgent,
                ssrfOptions: ssrfOpts,
                signal: options?.signal,
              });
            }
          }
          const idxOutcome = await maybeAutoIndexValidatedCachedPage({
            cachedDoc,
            cachedOrigin: origin,
            cachedWriteSeq: writeSeq,
            cachedCreatedAt: createdAt,
            cacheKey,
            nsPrefix,
            normalizedUrl,
            cache: deps.cache,
            cacheEnabled: deps.settings.cache.enabled,
            localIndex: deps.localIndex,
            indexReadPin: allocatedIndexReadPin,
            shouldAutoIndex,
            allowPartialIndex: false,
            deadlineAt,
            signal: options?.signal,
          });
          cachedStillCurrent = idxOutcome.stillCurrent;
        },
        deadlineAt,
        effectiveTimeoutMs,
        normalizedUrl,
        options?.signal
      );
      assertReaderNotAborted(options?.signal);
      return attachFetchedPageDependencyMeta(
        applyPostFetchTransform(cachedDoc, deps.settings, options),
        {
          pageCacheKey: cacheKey,
          writeSeq,
          createdAt,
          fetchedAt: cachedDoc.fetchedAt,
          rawDigest: origin?.rawDigest,
          wasPageCached: cachedStillCurrent,
          superseded: !cachedStillCurrent,
        }
      );
    }

    const orderTicket = prep.orderTicket;
    let candidateFinalUrl: string | undefined;
    let doc: FetchedDocument;

    try {
      await raceReaderDeadline(
        async () => {
          await verifySafePublicHttpUrl(normalizedUrl, ssrfOpts);
          if (effectiveRespectRobots) {
            await robotsPolicy.assertAllowed(normalizedUrl, {
              transport: deps.transport,
              cache: options?.forceFresh ? undefined : deps.cache,
              cacheNamespace: deps.cacheNamespace,
              timeoutMs: remainingTimeoutMs(),
              userAgent: effectiveRobotsAgent,
              ssrfOptions: ssrfOpts,
              signal: options?.signal,
            });
          }
        },
        deadlineAt,
        effectiveTimeoutMs,
        normalizedUrl,
        options?.signal
      );

      assertReaderNotAborted(options?.signal);

      const res = await raceReaderDeadline(
        () =>
          deps.transport.request({
            url: normalizedUrl,
            timeoutMs: remainingTimeoutMs(),
            maxBytes: effectiveMaxBytes,
            allowPrivateNetworks: !effectiveBlockPrivate,
            signal: options?.signal,
            onRedirectHop: effectiveRespectRobots
              ? async (nextUrl) => {
                  await raceReaderDeadline(
                    () =>
                      robotsPolicy.assertAllowed(nextUrl, {
                        transport: deps.transport,
                        cache: options?.forceFresh ? undefined : deps.cache,
                        cacheNamespace: deps.cacheNamespace,
                        timeoutMs: remainingTimeoutMs(),
                        userAgent: effectiveRobotsAgent,
                        ssrfOptions: ssrfOpts,
                        signal: options?.signal,
                      }),
                    deadlineAt,
                    effectiveTimeoutMs,
                    nextUrl,
                    options?.signal
                  );
                }
              : undefined,
          }),
        deadlineAt,
        effectiveTimeoutMs,
        normalizedUrl,
        options?.signal
      );

      assertReaderNotAborted(options?.signal);

      candidateFinalUrl = normalizeHttpUrl(res.finalUrl) ?? normalizedUrl;
      await raceReaderDeadline(
        async () => {
          await verifySafePublicHttpUrl(candidateFinalUrl!, ssrfOpts);
          if (effectiveRespectRobots && candidateFinalUrl !== normalizedUrl) {
            await robotsPolicy.assertAllowed(candidateFinalUrl!, {
              transport: deps.transport,
              cache: options?.forceFresh ? undefined : deps.cache,
              cacheNamespace: deps.cacheNamespace,
              timeoutMs: remainingTimeoutMs(),
              userAgent: effectiveRobotsAgent,
              ssrfOptions: ssrfOpts,
              signal: options?.signal,
            });
          }
        },
        deadlineAt,
        effectiveTimeoutMs,
        candidateFinalUrl,
        options?.signal
      );

      if (!res.ok) {
        if (isAuthoritativePageRemovalStatus(res.status)) {
          await applyOrderedPageInvalidation({
            orderTicket,
            cache: deps.cache,
            cacheEnabled: deps.settings.cache.enabled,
            localIndex: deps.localIndex,
            indexTicket: allocatedIndexTicket,
            indexWriteSeq: allocatedIndexTicket?.seq,
            nsPrefix,
            normalizedUrl,
            finalUrl: candidateFinalUrl,
            primaryCacheKey: cacheKey,
          });
        }
        throw new HttpError(res.status, normalizedUrl, res.statusText);
      }

      doc = await extractWithinBudget(deadlineAt, options?.signal,
        res,
        normalizedUrl,
        candidateFinalUrl,
        { dom: deps.dom, readerWorkerUrl: deps.readerWorkerUrl },
        {
          charThreshold: effectiveCharThreshold,
          includeLinks: effectiveIncludeLinks,
          includeImages: effectiveIncludeImages,
        }
      );
    } catch (err) {
      if (shouldInvalidateCachedPageOnError(err, options?.signal)) {
        await applyOrderedPageInvalidation({
          orderTicket,
          cache: deps.cache,
          cacheEnabled: deps.settings.cache.enabled,
          localIndex: deps.localIndex,
          indexWriteSeq: allocatedIndexTicket?.seq,
          nsPrefix,
          normalizedUrl,
          finalUrl: candidateFinalUrl,
          primaryCacheKey: cacheKey,
        });
      }
      throw err;
    }

    const pub = await raceReaderDeadline(
      () =>
        publishOrderedPageAndIndex({
          orderTicket,
          indexTicket: allocatedIndexTicket,
          doc,
          cache: deps.cache,
          cacheEnabled: deps.settings.cache.enabled,
          readerMaxAgeMs,
          nsPrefix,
          normalizedUrl,
          cacheKey,
          forceFresh: options?.forceFresh,
          explicitMaxBytes: options?.maxBytes,
          localIndex: deps.localIndex,
          shouldAutoIndex,
          allowPartialIndex: false,
          deadlineAt,
          signal: options?.signal,
        }),
      deadlineAt,
      effectiveTimeoutMs,
      normalizedUrl,
      options?.signal
    );

    assertReaderNotAborted(options?.signal);
    return attachFetchedPageDependencyMeta(
      applyPostFetchTransform(
        stripInternalFetchedDocMeta(cloneCachePayload(doc)),
        deps.settings,
        options
      ),
      {
        pageCacheKey: cacheKey,
        writeSeq: pub.cacheWriteSeq,
        createdAt: pub.cacheCreatedAt,
        fetchedAt: doc.fetchedAt,
        rawDigest: pub.rawDigest,
        wasPageCached: pub.cachePublished,
        superseded: pub.superseded,
      }
    );
  } finally {
    fetchSettled = true;
    allocatedIndexReadPin?.finish();
    allocatedIndexTicket?.finish();
    await allocatedOrderTicket?.finish();
  }
}

/** A standalone Node build can locate its worker. Bundled hosts can supply a file URL. */
export function resolveReaderWorker(dom: DomParserProvider, configured?: URL): URL | undefined {
  if (typeof process === "undefined" || !process.versions?.node) return;
  if (configured) return configured;
  if (dom instanceof IsomorphicDomParser && dom.workerCompatible &&
      import.meta.url?.endsWith("/reader/web-fetch.js")) return new URL("./extract-worker.js", import.meta.url);
  return;
}

export async function extractWithinBudget(
  deadline: number, signal: AbortSignal | undefined,
  ...args: Parameters<typeof extractDocumentFromTransportResponse>
): Promise<FetchedDocument> {
  const [res, url, finalUrl, deps, opts] = args;
  const workerUrl = resolveReaderWorker(deps.dom, deps.readerWorkerUrl);
  if (!workerUrl || res.text.length < 96000 || !/html|^\s*$/i.test(res.contentType || "")) {
    return extractDocumentFromTransportResponse(...args);
  }
  const spec = "node:worker_threads";
  const { Worker } = await import(/* @vite-ignore */ spec) as typeof import("node:worker_threads");
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("Reader timeout");
  let worker: import("node:worker_threads").Worker | undefined;
  try {
    // Start only after the deadline guard has admitted the work. Promise.race observes late exits.
    const doc = await raceReaderDeadline(() => new Promise<FetchedDocument>((resolve, reject) => {
      worker = new Worker(workerUrl, {
        workerData: [{ ...res, headers: {} }, url, finalUrl, opts], execArgv: []
      });
      worker.once("message", ({doc, error}) => {
        if (!error) return resolve(doc);
        if (error.name === "UnsupportedMediaTypeError") {
          reject(new UnsupportedMediaTypeError(error.contentType, error.url, error.message));
        } else {
          reject(Object.assign(new FanoutError(error.message), {name: error.name}));
        }
      });
      worker.once("error", reject);
      worker.once("exit", () => reject(new Error("Reader worker stopped")));
    }), deadline, remaining, url, signal);
    Object.defineProperty(doc, RAW_RESPONSE_DIGEST_SYMBOL, { value: computeRawBodyDigest(res.contentType, res.text) });
    return doc;
  } finally {
    await worker?.terminate();
  }
}

export function extractDocumentFromTransportResponse(
  res: TransportResponse,
  normalizedUrl: string,
  safeFinalUrl: string,
  deps: { dom: DomParserProvider; readerWorkerUrl?: URL },
  opts: {
    charThreshold: number;
    includeLinks: boolean;
    includeImages: boolean;
  }
): FetchedDocument {
  const rawDigest = computeRawBodyDigest(res.contentType, res.text);
  const attachDigest = (doc: FetchedDocument): FetchedDocument => {
    Object.defineProperty(doc, RAW_RESPONSE_DIGEST_SYMBOL, {
      value: rawDigest,
      enumerable: false,
      configurable: true,
    });
    return doc;
  };
  const declaredMediaType = extractMediaEssence(res.contentType);
  const mediaType =
    declaredMediaType === "" ? sniffMissingMediaEssence(res.text) : declaredMediaType;

  if (isExplicitBinaryMediaType(mediaType)) {
    throw new UnsupportedMediaTypeError(res.contentType, safeFinalUrl);
  }
  assertNotBinaryBodyPayload(res.contentType, res.text, safeFinalUrl);

  if (
    mediaType === "application/json" ||
    mediaType === "text/json" ||
    mediaType.endsWith("+json")
  ) {
    let prettyJson = res.text;
    try {
      prettyJson = JSON.stringify(JSON.parse(res.text), null, 2);
    } catch {
      // keep raw text (e.g. if truncated)
    }
    const md = `\`\`\`json\n${prettyJson}\n\`\`\``;
    return attachDigest({
      url: normalizedUrl,
      finalUrl: safeFinalUrl,
      title: safeFinalUrl,
      byline: null,
      siteName: new URL(safeFinalUrl).hostname,
      publishedTime: null,
      lang: null,
      excerpt: sliceToCodePointBoundary(prettyJson, 240),
      markdown: md,
      textContent: prettyJson,
      contentType: res.contentType,
      extractionMethod: "json",
      truncated: res.truncated,
      byteLength: res.byteLength,
      estimatedTokens: estimateTokens(md),
      fromCache: false,
      fetchedAt: Date.now(),
    });
  }

  if (
    mediaType === "application/rss+xml" ||
    mediaType === "application/atom+xml" ||
    mediaType === "application/rdf+xml" ||
    mediaType === "application/xml" ||
    mediaType === "text/xml" ||
    (mediaType.endsWith("+xml") && mediaType !== "application/xhtml+xml")
  ) {
    const xmlDoc = deps.dom.parseXml(res.text);
    if (isSyndicationFeedDocument(xmlDoc)) {
      const parsedFeed = parseFeedDocumentToMarkdown(
        xmlDoc,
        safeFinalUrl,
        opts.includeLinks
      );
      return attachDigest({
        url: normalizedUrl,
        finalUrl: safeFinalUrl,
        title: parsedFeed.title,
        byline: null,
        siteName: new URL(safeFinalUrl).hostname,
        publishedTime: null,
        lang: null,
        excerpt: sliceToCodePointBoundary(parsedFeed.textContent, 240),
        markdown: parsedFeed.markdown,
        textContent: parsedFeed.textContent,
        contentType: res.contentType,
        extractionMethod: "rss-xml",
        truncated: res.truncated,
        byteLength: res.byteLength,
        estimatedTokens: estimateTokens(parsedFeed.markdown),
        fromCache: false,
        fetchedAt: Date.now(),
      });
    }
    const trimmedXml = res.text.trim();
    const rootTag = xmlDoc.documentElement?.nodeName ?? "xml";
    const md = `\`\`\`xml\n${trimmedXml}\n\`\`\``;
    return attachDigest({
      url: normalizedUrl,
      finalUrl: safeFinalUrl,
      title: `${safeFinalUrl} (${rootTag})`,
      byline: null,
      siteName: new URL(safeFinalUrl).hostname,
      publishedTime: null,
      lang: null,
      excerpt: sliceToCodePointBoundary(trimmedXml.replace(/\s+/g, " "), 240),
      markdown: md,
      textContent: trimmedXml,
      contentType: res.contentType,
      extractionMethod: "xml",
      truncated: res.truncated,
      byteLength: res.byteLength,
      estimatedTokens: estimateTokens(md),
      fromCache: false,
      fetchedAt: Date.now(),
    });
  }

  if (
    (mediaType.startsWith("text/") && mediaType !== "text/html") ||
    PLAIN_TEXT_APPLICATION_MEDIA_TYPES.has(mediaType)
  ) {
    const trimmed = res.text.trim();
    const firstHeading = trimmed.match(/^#\s+(.+)$/m)?.[1]?.trim();
    return attachDigest({
      url: normalizedUrl,
      finalUrl: safeFinalUrl,
      title: firstHeading || safeFinalUrl,
      byline: null,
      siteName: new URL(safeFinalUrl).hostname,
      publishedTime: null,
      lang: null,
      excerpt: sliceToCodePointBoundary(trimmed, 240),
      markdown: trimmed,
      textContent: trimmed,
      contentType: res.contentType,
      extractionMethod: "plain-text",
      truncated: res.truncated,
      byteLength: res.byteLength,
      estimatedTokens: estimateTokens(trimmed),
      fromCache: false,
      fetchedAt: Date.now(),
    });
  }

  if (
    mediaType === "" ||
    mediaType === "text/html" ||
    mediaType === "application/xhtml+xml"
  ) {
    const extracted = extractReadableHtml(
      res.text,
      safeFinalUrl,
      deps.dom,
      opts.charThreshold,
      opts.includeImages
    );
    // Some services send HTTP 200 for a cookie interstitial. Never cache it as article evidence.
    if (extracted.textContent.length < 650 && /cookies must be enabled/i.test(extracted.textContent) &&
        /reload this page to continue/i.test(extracted.textContent)) {
      throw new FanoutError("Reader received a cookie challenge instead of page content");
    }
    const bodyMd = extracted.limited ? extracted.textContent : htmlToCleanMarkdown(extracted.cleanHtml, {
      includeLinks: opts.includeLinks,
      includeImages: opts.includeImages,
      separateImages: true,
    }, deps.dom);

    const headerLines: string[] = [`# ${extracted.title}`];
    const metaBits = [
      extracted.siteName ? `Source: ${extracted.siteName}` : null,
      extracted.byline ? `By: ${extracted.byline}` : null,
      extracted.publishedTime ? `Published: ${extracted.publishedTime}` : null,
    ].filter(Boolean);
    if (metaBits.length > 0) {
      headerLines.push(`*${metaBits.join(" · ")}*`);
    }
    let fullMd = bodyMd.startsWith(`# ${extracted.title}`)
      ? bodyMd
      : `${headerLines.join("\n")}\n\n${bodyMd}`.trim();

    const docImages = opts.includeImages && extracted.images.length > 0 ? extracted.images : undefined;
    if (docImages) {
      const pageImagesBlock = formatPageImagesSection(docImages);
      if (pageImagesBlock) {
        fullMd = `${fullMd}\n\n${pageImagesBlock}`.trim();
      }
    }

    return attachDigest({
      url: normalizedUrl,
      finalUrl: safeFinalUrl,
      title: extracted.title,
      byline: extracted.byline,
      siteName: extracted.siteName || new URL(safeFinalUrl).hostname,
      publishedTime: extracted.publishedTime,
      lang: extracted.lang,
      excerpt: extracted.excerpt,
      markdown: fullMd,
      textContent: extracted.textContent,
      ...(docImages ? { images: docImages } : {}),
      contentType: res.contentType,
      extractionMethod: extracted.method,
      truncated: res.truncated || !!extracted.limited,
      byteLength: res.byteLength,
      estimatedTokens: estimateTokens(fullMd),
      fromCache: false,
      fetchedAt: Date.now(),
    });
  }

  throw new UnsupportedMediaTypeError(res.contentType, safeFinalUrl);
}

const PAGE_IMAGES_HEADING = "## Page Images";

function sanitizeImageAltForMarkdown(alt: string): string {
  return alt.replace(/[\r\n\\\[\]<>]+/g, " ").replace(/\s+/g, " ").trim();
}

function formatImageLine(img: FetchedImage): string {
  const safeUrl = img.url.replace(/\(/g, "%28").replace(/\)/g, "%29");
  const dims = img.width && img.height ? ` (${img.width}x${img.height})` : "";
  const cleanAlt = img.alt ? sanitizeImageAltForMarkdown(img.alt) : "";
  return cleanAlt ? `- ![${cleanAlt}](${safeUrl})${dims}` : `- Image: ${safeUrl}${dims}`;
}

export function formatPageImagesSection(
  images: readonly FetchedImage[] | undefined,
  maxTokens?: number,
  maxItems = 12
): string {
  if (!images || images.length === 0) return "";
  const lines: string[] = [PAGE_IMAGES_HEADING];
  for (const img of images) {
    if (lines.length > maxItems) break;
    const line = formatImageLine(img);
    if (maxTokens !== undefined && estimateTokens([...lines, line].join("\n")) > maxTokens) continue;
    lines.push(line);
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

function applyPostFetchTransform(
  doc: FetchedDocument,
  settings: FanoutSettings,
  options?: WebFetchOptions
): FetchedDocument {
  const out: FetchedDocument = { ...doc };
  const effectiveIncludeImages = options?.includeImages ?? settings.reader.includeImages;
  if (options?.focusQuery || options?.maxOutputTokens !== undefined) {
    const budget = options?.maxOutputTokens ?? settings.ranker.maxOutputTokens;
    out.maxOutputTokens = budget;
    // Remove only our own exact suffix. An article can have a real Page Images heading.
    const images = effectiveIncludeImages ? doc.images : undefined;
    const suffix = images?.length ? "\n\n" + formatPageImagesSection(images) : "";
    const prose = suffix && doc.markdown.endsWith(suffix) ? doc.markdown.slice(0, -suffix.length) : doc.markdown;
    const block = budget >= 180 ? formatPageImagesSection(images, Math.min(320, Math.floor(budget * 0.3))) : "";
    const appendix = block ? "\n\n" + block : "";
    const compressed = compressDocumentForQuery(prose, options?.focusQuery ?? doc.title,
      budget - estimateTokens(appendix), {
        k1: settings.ranker.bm25K1,
        b: settings.ranker.bm25B,
        contextWindowSentences: settings.ranker.contextWindowSentences,
      });
    out.compressedMarkdown = (compressed + appendix).trim();
    out.compressedTokens = estimateTokens(out.compressedMarkdown);
  }
  if (options?.format) {
    out.formattedOutput = exportFetchedDocument(out, options.format);
  }
  return out;
}
