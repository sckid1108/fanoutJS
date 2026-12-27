import { parseBoundedHtml } from "../reader/readability-extract.js";
import {
  beginCacheWriteOrderTicket,
  encodePageNamespacePrefix,
  type RequestOrderTicket,
  runInStoreArrivalOrder,
} from "../cache/order-tracker.js";
import { cloneCachePayload } from "../cache/stores.js";
import {
  clipStr,
  escapeCsvCell,
  escapeHtml,
  escapeXml,
  fitItemsWithinTokenBudget,
  fitJsonCollectionWithinTokenBudget,
} from "../export/formatters.js";
import { canonicalizeResourceUrl, normalizeHttpUrl } from "../fusion/canonical-url.js";
import type {
  LocalDocumentIndex,
  LocalIndexCausalTicket,
} from "../index/local-index.js";
import { scoreTextsWithBm25 } from "../ranker/bm25.js";
import {
  compressDocumentForQuery,
  estimateTokens,
  truncateTextToTokenBudget,
} from "../ranker/compressor.js";
import {
  applyOrderedPageInvalidation,
  type CachedPageOriginMeta,
  extractWithinBudget,
  extractMediaEssence,
  isAuthoritativePageRemovalStatus,
  maybeAutoIndexValidatedCachedPage,
  publishOrderedPageAndIndex,
  shouldInvalidateCachedPageOnError,
  type StoredCachedFetchedDocument,
  stripInternalFetchedDocMeta,
} from "../reader/web-fetch.js";
import { RobotsBlockedError, RobotsTxtPolicy } from "../security/robots-txt.js";
import {
  assertSafePublicHttpUrl,
  normalizePublicHttpUrl,
  SsrfBlockedError,
  verifySafePublicHttpUrl,
  type SsrfValidationOptions,
} from "../security/ssrf-guard.js";
import type {
  CacheStore,
  CrawledPageSummary,
  CrawledSiteSkip,
  CrawlStopReason,
  DomParserProvider,
  ExportFormat,
  FanoutSettings,
  FetchedDocument,
  FetchTransport,
  MappedSiteLink,
  WebCrawlOptions,
  WebCrawlResponse,
  WebMapOptions,
  WebMapResponse,
} from "../types.js";

export const DEFAULT_CRAWL_MAX_PAGES = 5;
export const MAX_CRAWL_MAX_PAGES = 50;
export const DEFAULT_CRAWL_MAX_DEPTH = 1;
export const MAX_CRAWL_MAX_DEPTH = 5;

const STATIC_ASSET_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|ico|bmp|tiff?|mp4|webm|mov|avi|mp3|wav|ogg|flac|zip|tar|gz|tgz|bz2|7z|rar|exe|dll|dmg|iso|woff2?|ttf|otf|eot|css|mjs|cjs|js|map|pdf)(?:$|[?#])/i;

class OutOfScopeRedirectError extends Error {
  constructor(targetUrl: string, reason: string) {
    super(`Redirect escaped crawl scope (${reason}): ${targetUrl}`);
    this.name = "OutOfScopeRedirectError";
  }
}

class CrawlDeadlineExceededError extends Error {
  constructor(maxDurationMs: number) {
    super(`Crawl exceeded overall deadline (${maxDurationMs}ms)`);
    this.name = "CrawlDeadlineExceededError";
  }
}

function matchesPathPrefix(pathname: string, pathPrefix?: string): boolean {
  if (!pathPrefix) return true;
  const prefix = pathPrefix.startsWith("/") ? pathPrefix : `/${pathPrefix}`;
  if (prefix === "/") return true;
  if (prefix.endsWith("/")) {
    return pathname.startsWith(prefix) || `${pathname}/` === prefix;
  }
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * Unified site, subdomain, and path-prefix scope check (Finding 6):
 * - Same host (`www.` normalized) or an eligible subdomain (`includeSubdomains === true`) is treated as in-site,
 *   and MUST satisfy `pathPrefix` when configured.
 * - True external hosts are permitted ONLY when `includeExternal === true`.
 */
export function evaluateSiteScope(
  candidateUrl: string,
  seedHostname: string,
  opts: {
    includeExternal: boolean;
    includeSubdomains: boolean;
    pathPrefix?: string;
  }
): { allowed: boolean; external: boolean; reason?: string } {
  let parsed: URL;
  try {
    parsed = new URL(candidateUrl);
  } catch {
    return { allowed: false, external: true, reason: "invalid URL" };
  }

  const candHost = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const rootHost = seedHostname.toLowerCase().replace(/^www\./, "");
  const isSameHost = candHost === rootHost;
  const isSubdomain = !isSameHost && candHost.endsWith(`.${rootHost}`);
  const inSiteFamily = isSameHost || (opts.includeSubdomains && isSubdomain);

  if (inSiteFamily) {
    if (!matchesPathPrefix(parsed.pathname, opts.pathPrefix)) {
      return {
        allowed: false,
        external: false,
        reason: `path "${parsed.pathname}" outside prefix "${opts.pathPrefix}"`,
      };
    }
    return { allowed: true, external: false };
  }

  if (opts.includeExternal) {
    return { allowed: true, external: true };
  }

  return {
    allowed: false,
    external: true,
    reason: isSubdomain
      ? `subdomain "${parsed.hostname}" excluded (includeSubdomains is false)`
      : `external host "${parsed.hostname}" outside "${seedHostname}"`,
  };
}

function findAnchorSectionContext(anchor: Element): string | undefined {
  let cursor: Element | null = anchor.parentElement;
  while (cursor) {
    const tag = cursor.nodeName.toUpperCase();
    if (tag === "NAV") {
      const label =
        cursor.getAttribute("aria-label")?.trim() ||
        cursor.querySelector("h1,h2,h3,h4,h5,h6")?.textContent?.replace(/\s+/g, " ").trim();
      return label ? `Nav: ${label}` : "Navigation";
    }
    if (tag === "SECTION" || tag === "ARTICLE" || tag === "ASIDE" || tag === "MAIN") {
      const heading = cursor
        .querySelector("h1,h2,h3,h4,h5,h6")
        ?.textContent?.replace(/\s+/g, " ")
        .trim();
      if (heading) return clipStr(heading, 100);
    }
    let prev: Element | null = cursor.previousElementSibling;
    while (prev) {
      if (/^H[1-6]$/i.test(prev.nodeName)) {
        const text = prev.textContent?.replace(/\s+/g, " ").trim();
        if (text) return clipStr(text, 100);
      }
      prev = prev.previousElementSibling;
    }
    cursor = cursor.parentElement;
  }
  return undefined;
}

function extractDocumentLinks(
  doc: Document,
  pageUrl: string,
  seedHostname: string,
  opts: {
    includeExternal: boolean;
    includeSubdomains: boolean;
    pathPrefix?: string;
    ssrfOpts: SsrfValidationOptions;
  }
): Array<{
  url: string;
  canonicalUrl: string;
  anchorText: string;
  section?: string;
  external: boolean;
}> {
  const baseHref = doc.querySelector("base[href]")?.getAttribute("href")?.trim();
  let effectiveBase = pageUrl;
  if (baseHref) {
    try {
      effectiveBase = new URL(baseHref, pageUrl).href;
    } catch {
      // keep pageUrl
    }
  }

  const out: Array<{
    url: string;
    canonicalUrl: string;
    anchorText: string;
    section?: string;
    external: boolean;
  }> = [];

  for (const a of Array.from(doc.querySelectorAll("a[href]"))) {
    const rawHref = a.getAttribute("href")?.trim();
    if (
      !rawHref ||
      rawHref.startsWith("#") ||
      rawHref.startsWith("javascript:") ||
      rawHref.startsWith("mailto:") ||
      rawHref.startsWith("tel:") ||
      rawHref.startsWith("data:")
    ) {
      continue;
    }

    let resolved: string;
    try {
      resolved = new URL(rawHref, effectiveBase).href;
    } catch {
      continue;
    }

    const safeUrl = normalizePublicHttpUrl(resolved, opts.ssrfOpts);
    if (!safeUrl || STATIC_ASSET_EXT_RE.test(safeUrl)) continue;

    const scopeCheck = evaluateSiteScope(safeUrl, seedHostname, opts);
    if (!scopeCheck.allowed) continue;

    const parsed = new URL(safeUrl);
    const canonical = canonicalizeResourceUrl(safeUrl);
    const textRaw =
      a.textContent?.replace(/\s+/g, " ").trim() ||
      a.getAttribute("aria-label")?.trim() ||
      a.getAttribute("title")?.trim() ||
      parsed.pathname;

    out.push({
      url: safeUrl,
      canonicalUrl: canonical,
      anchorText: clipStr(textRaw, 160),
      section: findAnchorSectionContext(a),
      external: scopeCheck.external,
    });
  }

  return out;
}

function formatWebMapResponse(
  base: Omit<WebMapResponse, "format" | "formattedOutput">,
  format: ExportFormat,
  maxOutputTokens?: number
): string {
  if (format === "json") {
    return fitItemsWithinTokenBudget(
      base.links,
      "JSON",
      maxOutputTokens,
      (subset) =>
        JSON.stringify({
          seedUrl: base.seedUrl,
          finalUrl: base.finalUrl,
          title: base.title,
          totalDiscovered: base.totalDiscovered,
          warnings: base.warnings,
          returnedLinks: subset.length,
          sitemapsChecked: base.sitemapsChecked,
          links: subset,
        }),
      () => JSON.stringify({ error: "max_output_tokens_too_small" })
    );
  }

  if (format === "csv") {
    const header = "url,anchor_text,section,source,external";
    return fitItemsWithinTokenBudget(
      base.links,
      "CSV",
      maxOutputTokens,
      (subset) =>
        [
          header,
          ...subset.map((l) =>
            [
              escapeCsvCell(l.url),
              escapeCsvCell(l.anchorText),
              escapeCsvCell(l.section ?? ""),
              escapeCsvCell(l.source),
              escapeCsvCell(l.external),
            ].join(",")
          ),
        ].join("\n"),
      () => header
    );
  }

  if (format === "rss") {
    return fitItemsWithinTokenBudget(
      base.links,
      "RSS 2.0",
      maxOutputTokens,
      (subset) => {
        const itemsXml = subset
          .map(
            (l) =>
              `<item><title>${escapeXml(l.anchorText)}</title><link>${escapeXml(
                l.url
              )}</link><description>${escapeXml(
                `${l.section ? `[${l.section}] ` : ""}Source: ${l.source}`
              )}</description></item>`
          )
          .join("");
        return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${escapeXml(
          base.title
        )}</title><link>${escapeXml(
          base.finalUrl
        )}</link><description>Site map for ${escapeXml(
          base.seedUrl
        )}</description>${itemsXml}</channel></rss>`;
      },
      () => {
        throw new RangeError(
          `maxOutputTokens (${maxOutputTokens}) is too small for a valid RSS 2.0 channel.`
        );
      }
    );
  }

  if (format === "html") {
    return fitItemsWithinTokenBudget(
      base.links,
      "HTML",
      maxOutputTokens,
      (subset) => {
        const rows = subset
          .map(
            (l) =>
              `<li><a href="${escapeHtml(l.url)}">${escapeHtml(
                l.anchorText
              )}</a> <small>(${escapeHtml(l.source)}${
                l.section ? ` · ${escapeHtml(l.section)}` : ""
              })</small></li>`
          )
          .join("");
        return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(
          base.title
        )}</title></head><body><h1>${escapeHtml(base.title)}</h1><p>Discovered ${
          base.totalDiscovered
        } links</p><ul>${rows}</ul></body></html>`;
      },
      () => `<!DOCTYPE html><html><head><title>Map</title></head><body></body></html>`
    );
  }

  const lines: string[] = [
    `# Site Map: ${base.title}`,
    `*Seed: ${base.finalUrl} · Discovered: ${base.totalDiscovered} links*`,
    "",
  ];
  if (base.warnings) lines.push(...base.warnings);
  for (const l of base.links) {
    const sec = l.section ? ` *(${l.section})*` : "";
    const srcTag = l.source === "sitemap" ? " `[sitemap]`" : "";
    lines.push(`- [${l.anchorText}](${l.url})${sec}${srcTag}`);
  }
  const md = lines.join("\n").trim();
  return maxOutputTokens !== undefined ? truncateTextToTokenBudget(md, maxOutputTokens) : md;
}

/**
 * RustXNG-inspired `/map` primitive (`webMap`):
 * Discovers, canonicalizes, and deduplicates links from a seed page plus optional `robots.txt` / `sitemap.xml`.
 */
export async function executeWebMap(
  url: string,
  deps: {
    transport: FetchTransport;
    dom: DomParserProvider;
    readerWorkerUrl?: URL;
    settings: FanoutSettings;
    cache?: CacheStore;
    cacheNamespace?: string;
    robotsPolicy: RobotsTxtPolicy;
    ssrfOptions?: SsrfValidationOptions;
  },
  options?: WebMapOptions
): Promise<WebMapResponse> {
  const t0 = Date.now();
  if (options?.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error("Request aborted");
  }
  const normalizedSeed = normalizeHttpUrl(url);
  if (!normalizedSeed) {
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

  await verifySafePublicHttpUrl(normalizedSeed, ssrfOpts);

  const seedParsed = new URL(normalizedSeed);
  const timeoutMs = options?.timeoutMs ?? deps.settings.reader.timeoutMs;
  const maxLinks = Math.max(1, Math.min(500, options?.maxLinks ?? 100));
  const includeExternal = Boolean(options?.includeExternal);
  const includeSubdomains = Boolean(options?.includeSubdomains);
  const includeSitemap = options?.includeSitemap !== false;
  const format: ExportFormat = options?.format ?? "markdown";
  const respectRobots =
    options?.respectRobotsTxt ?? Boolean(deps.settings.reader.respectRobotsTxt);
  const robotsAgent =
    options?.robotsUserAgent ?? deps.settings.reader.robotsUserAgent ?? "fanoutjs";

  if (respectRobots) {
    await deps.robotsPolicy.assertAllowed(normalizedSeed, {
      transport: deps.transport,
      cache: deps.cache,
      cacheNamespace: deps.cacheNamespace,
      timeoutMs,
      userAgent: robotsAgent,
      ssrfOptions: ssrfOpts,
      signal: options?.signal,
    });
  }

  if (options?.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error("Request aborted");
  }

  const res = await deps.transport.request({
    url: normalizedSeed,
    timeoutMs,
    maxBytes: deps.settings.reader.maxBytes,
    allowPrivateNetworks: !effectiveBlockPrivate,
    signal: options?.signal,
    onRedirectHop: async (nextUrl) => {
      const hopScope = evaluateSiteScope(nextUrl, seedParsed.hostname, {
        includeExternal,
        includeSubdomains,
        pathPrefix: options?.pathPrefix,
      });
      if (!hopScope.allowed) {
        throw new OutOfScopeRedirectError(nextUrl, hopScope.reason ?? "out of scope");
      }
      if (respectRobots) {
        await deps.robotsPolicy.assertAllowed(nextUrl, {
          transport: deps.transport,
          cache: deps.cache,
          cacheNamespace: deps.cacheNamespace,
          timeoutMs,
          userAgent: robotsAgent,
          ssrfOptions: ssrfOpts,
          signal: options?.signal,
        });
      }
    },
  });
  if (options?.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error("Request aborted");
  }
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} ${res.statusText} mapping ${normalizedSeed}`);
  }

  const finalUrl = normalizeHttpUrl(res.finalUrl) ?? normalizedSeed;
  await verifySafePublicHttpUrl(finalUrl, ssrfOpts);
  if (finalUrl !== normalizedSeed) {
    const finalScope = evaluateSiteScope(finalUrl, seedParsed.hostname, {
      includeExternal,
      includeSubdomains,
      pathPrefix: options?.pathPrefix,
    });
    if (!finalScope.allowed) {
      throw new OutOfScopeRedirectError(finalUrl, finalScope.reason ?? "out of scope");
    }
    if (respectRobots) {
      await deps.robotsPolicy.assertAllowed(finalUrl, {
        transport: deps.transport,
        cache: deps.cache,
        cacheNamespace: deps.cacheNamespace,
        timeoutMs,
        userAgent: robotsAgent,
        ssrfOptions: ssrfOpts,
        signal: options?.signal,
      });
    }
  }

  const doc = parseBoundedHtml(res.text, deps.dom);
  const pageTitle =
    doc?.querySelector("title")?.textContent?.replace(/\s+/g, " ").trim() ||
    doc?.querySelector("h1")?.textContent?.replace(/\s+/g, " ").trim() ||
    finalUrl;

  const byCanonical = new Map<string, MappedSiteLink>();
  const pageLinks = doc ? extractDocumentLinks(doc, finalUrl, seedParsed.hostname, {
    includeExternal,
    includeSubdomains,
    pathPrefix: options?.pathPrefix,
    ssrfOpts,
  }) : [];

  for (const pl of pageLinks) {
    if (!byCanonical.has(pl.canonicalUrl)) {
      byCanonical.set(pl.canonicalUrl, {
        url: pl.url,
        canonicalUrl: pl.canonicalUrl,
        anchorText: pl.anchorText,
        section: pl.section,
        source: "page",
        external: pl.external,
      });
    }
  }

  const sitemapsChecked: string[] = [];
  let sitemapAttempts = 0;
  const MAX_SITEMAP_ATTEMPTS = 4;

  if (doc && includeSitemap) {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Request aborted");
    }
    const parsedFinal = new URL(finalUrl);
    const origin = `${parsedFinal.protocol}//${parsedFinal.host}`;
    const sitemapQueue: string[] = [];
    const queuedOrVisitedSitemaps = new Set<string>();

    const enqueueCandidateSitemap = (candidate?: string): void => {
      if (!candidate) return;
      if (queuedOrVisitedSitemaps.size >= MAX_SITEMAP_ATTEMPTS) return;
      const safeSm = normalizePublicHttpUrl(candidate, ssrfOpts);
      if (!safeSm || queuedOrVisitedSitemaps.has(safeSm)) return;
      queuedOrVisitedSitemaps.add(safeSm);
      sitemapQueue.push(safeSm);
    };

    try {
      const robots = await deps.robotsPolicy.getOriginRobots(finalUrl, {
        transport: deps.transport,
        cache: deps.cache,
        cacheNamespace: deps.cacheNamespace,
        timeoutMs: Math.min(timeoutMs, 5000),
        ssrfOptions: ssrfOpts,
        bestEffortDiscoveryOnly: !respectRobots,
        signal: options?.signal,
      });
      for (const sm of robots?.sitemaps ?? []) {
        enqueueCandidateSitemap(sm);
      }
    } catch (err) {
      if (options?.signal?.aborted || (err as { name?: string })?.name === "AbortError") {
        throw err;
      }
      // ignore non-abort sitemap discovery errors from robots.txt
    }

    if (queuedOrVisitedSitemaps.size === 0) {
      enqueueCandidateSitemap(`${origin}/sitemap.xml`);
    }

    while (sitemapQueue.length > 0 && sitemapAttempts < MAX_SITEMAP_ATTEMPTS) {
      if (options?.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error("Request aborted");
      }
      const smUrl = sitemapQueue.shift()!;
      // Reserve one of the 4 unique sitemap attempt slots BEFORE validation or dispatch (R06)
      sitemapAttempts += 1;

      try {
        await verifySafePublicHttpUrl(smUrl, ssrfOpts);
        if (options?.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error("Request aborted");
        }
        const smRes = await deps.transport.request({
          url: smUrl,
          timeoutMs: Math.min(timeoutMs, 5000),
          maxBytes: 1024 * 1024,
          allowPrivateNetworks: !effectiveBlockPrivate,
          signal: options?.signal,
        });
        if (options?.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error("Request aborted");
        }
        if (!smRes.ok) continue;
        await verifySafePublicHttpUrl(smRes.finalUrl || smUrl, ssrfOpts);
        sitemapsChecked.push(smUrl);

        const xmlDoc = deps.dom.parseXml(smRes.text);
        const rootName = (xmlDoc.documentElement?.nodeName ?? "")
          .toLowerCase()
          .replace(/^.*:/, "");
        if (rootName === "sitemapindex") {
          for (const sub of Array.from(xmlDoc.querySelectorAll("sitemap > loc, loc"))) {
            if (queuedOrVisitedSitemaps.size >= MAX_SITEMAP_ATTEMPTS) break;
            enqueueCandidateSitemap(sub.textContent?.trim());
          }
          continue;
        }
        if (rootName === "urlset") {
          for (const locEl of Array.from(xmlDoc.querySelectorAll("url > loc, loc"))) {
            const rawLoc = locEl.textContent?.trim();
            const safeLoc = normalizePublicHttpUrl(rawLoc, ssrfOpts);
            if (!safeLoc || STATIC_ASSET_EXT_RE.test(safeLoc)) continue;

            const scopeCheck = evaluateSiteScope(safeLoc, seedParsed.hostname, {
              includeExternal,
              includeSubdomains,
              pathPrefix: options?.pathPrefix,
            });
            if (!scopeCheck.allowed) continue;

            const locParsed = new URL(safeLoc);
            const canon = canonicalizeResourceUrl(safeLoc);
            const existing = byCanonical.get(canon);
            if (existing) {
              if (existing.source === "page") existing.source = "both";
            } else {
              const slugLabel =
                locParsed.pathname
                  .split("/")
                  .filter(Boolean)
                  .pop()
                  ?.replace(/[-_]+/g, " ") || locParsed.pathname;
              byCanonical.set(canon, {
                url: safeLoc,
                canonicalUrl: canon,
                anchorText: slugLabel,
                source: "sitemap",
                external: scopeCheck.external,
              });
            }
          }
        }
      } catch (err) {
        if (options?.signal?.aborted || (err as { name?: string })?.name === "AbortError") {
          throw err;
        }
        // ignore missing or non-XML sitemap.xml
      }
    }
  }

  const allLinks = Array.from(byCanonical.values());
  const limitedLinks = allLinks.slice(0, maxLinks);

  const base: Omit<WebMapResponse, "format" | "formattedOutput"> = {
    seedUrl: normalizedSeed,
    finalUrl,
    title: pageTitle,
    ...(!doc && { warnings: ["Page exceeded HTML complexity limits. Link discovery skipped."] }),
    totalDiscovered: allLinks.length,
    links: limitedLinks,
    sitemapsChecked,
    sitemapAttempts,
    elapsedMs: Date.now() - t0,
  };

  const formattedOutput = formatWebMapResponse(base, format, options?.maxOutputTokens);
  return {
    ...base,
    format,
    formattedOutput,
  };
}

function formatWebCrawlResponse(
  base: Omit<WebCrawlResponse, "format" | "formattedOutput">,
  format: ExportFormat,
  maxOutputTokens?: number
): string {
  if (format === "json") {
    const totalRankedPages = base.pages.length;
    return fitJsonCollectionWithinTokenBudget({
      items: base.pages,
      maxOutputTokens,
      renderFull: (all) =>
        JSON.stringify({
          seedUrl: base.seedUrl,
          focusQuery: base.focusQuery,
          stopReason: base.stopReason,
          pagesCrawled: base.pagesCrawled,
          pagesIndexed: base.pagesIndexed,
          truncatedPages: base.truncatedPages,
          pageAttempts: base.pageAttempts,
          redirectHops: base.redirectHops,
          robotsRequests: base.robotsRequests,
          totalRankedPages,
          returnedPages: all.length,
          budgetTruncated: false,
          skipped: base.skipped,
          pages: all.map((p) => ({
            url: p.url,
            depth: p.depth,
            title: p.title,
            bm25Score: p.bm25Score,
            truncated: p.truncated ?? false,
            excerpt: p.compressedExcerpt,
          })),
        }),
      renderClipped: (subset, excerptCap) => {
        const skippedCap = excerptCap >= 280 ? 10 : excerptCap >= 100 ? 4 : 1;
        return JSON.stringify({
          seedUrl: base.seedUrl,
          ...(base.focusQuery
            ? { focusQuery: clipStr(base.focusQuery, Math.max(24, Math.min(96, excerptCap))) }
            : {}),
          stopReason: base.stopReason,
          pagesCrawled: base.pagesCrawled,
          pagesIndexed: base.pagesIndexed,
          truncatedPages: base.truncatedPages,
          pageAttempts: base.pageAttempts,
          redirectHops: base.redirectHops,
          robotsRequests: base.robotsRequests,
          totalRankedPages,
          returnedPages: subset.length,
          budgetTruncated: true,
          skippedCount: base.skipped.length,
          skipped: base.skipped.slice(0, skippedCap).map((s) => ({
            url: s.url,
            depth: s.depth,
            reason: clipStr(s.reason, Math.max(32, Math.min(120, excerptCap))),
          })),
          pages: subset.map((p) => ({
            url: p.url,
            depth: p.depth,
            title: clipStr(p.title, Math.max(24, Math.min(120, excerptCap))),
            bm25Score: p.bm25Score,
            truncated: p.truncated ?? false,
            excerpt: clipStr(p.compressedExcerpt, excerptCap),
          })),
        });
      },
      minimalFallbacks: [
        JSON.stringify({
          seedUrl: clipStr(base.seedUrl, 48),
          pagesCrawled: base.pagesCrawled,
          pagesIndexed: base.pagesIndexed,
          totalRankedPages,
          returnedPages: 0,
          pages: [],
          budgetTruncated: totalRankedPages > 0,
          budgetExceeded: true,
        }),
        JSON.stringify({
          pagesCrawled: base.pagesCrawled,
          totalRankedPages,
          returnedPages: 0,
          pages: [],
          budgetTruncated: totalRankedPages > 0,
          budgetExceeded: true,
        }),
        JSON.stringify({
          totalRankedPages,
          pages: [],
          budgetTruncated: totalRankedPages > 0,
          budgetExceeded: true,
        }),
        JSON.stringify({ error: "max_output_tokens_too_small", budgetExceeded: true }),
      ],
    });
  }

  if (format === "csv") {
    const header = "depth,title,url,bm25_score,truncated,excerpt";
    return fitItemsWithinTokenBudget(
      base.pages,
      "CSV",
      maxOutputTokens,
      (subset) =>
        [
          header,
          ...subset.map((p) =>
            [
              escapeCsvCell(p.depth),
              escapeCsvCell(p.title),
              escapeCsvCell(p.url),
              escapeCsvCell(p.bm25Score),
              escapeCsvCell(Boolean(p.truncated)),
              escapeCsvCell(clipStr(p.compressedExcerpt.replace(/\s+/g, " "), 320)),
            ].join(",")
          ),
        ].join("\n"),
      () => header
    );
  }

  if (format === "rss") {
    return fitItemsWithinTokenBudget(
      base.pages,
      "RSS 2.0",
      maxOutputTokens,
      (subset) => {
        const items = subset
          .map(
            (p) =>
              `<item><title>${escapeXml(p.title)}</title><link>${escapeXml(
                p.url
              )}</link><description>${escapeXml(
                clipStr(p.compressedExcerpt, 500)
              )}</description></item>`
          )
          .join("");
        return `<?xml version="1.0" encoding="UTF-8"?><rss version="2.0"><channel><title>${escapeXml(
          `Crawl: ${base.seedUrl}`
        )}</title><link>${escapeXml(
          base.seedUrl
        )}</link><description>${escapeXml(
          `Crawled ${base.pagesCrawled} page(s)`
        )}</description>${items}</channel></rss>`;
      },
      () => {
        throw new RangeError(
          `maxOutputTokens (${maxOutputTokens}) is too small for a valid RSS 2.0 crawl feed.`
        );
      }
    );
  }

  if (format === "html") {
    return fitItemsWithinTokenBudget(
      base.pages,
      "HTML",
      maxOutputTokens,
      (subset) => {
        const articles = subset
          .map(
            (p) =>
              `<article><h2><a href="${escapeHtml(p.url)}">${escapeHtml(
                p.title
              )}</a> <small>(depth ${p.depth})</small></h2><pre>${escapeHtml(
                p.compressedExcerpt
              )}</pre></article>`
          )
          .join("");
        return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Crawl: ${escapeHtml(
          base.seedUrl
        )}</title></head><body><h1>Crawl: ${escapeHtml(
          base.seedUrl
        )}</h1>${articles}</body></html>`;
      },
      () => `<!DOCTYPE html><html><head><title>Crawl</title></head><body></body></html>`
    );
  }

  return base.synthesizedContextMarkdown;
}

/**
 * RustXNG-inspired bounded `/crawl` primitive (`webCrawl`):
 * Breadth-First Search (BFS) multi-page documentation crawler with hard attempt/queue/deadline bounds,
 * per-hop SSRF + site/path scope + RFC 9309 `robots.txt` enforcement, shared media/binary validation,
 * final-URL canonical deduplication, non-destructive `LocalDocumentIndex` ingestion, and global BM25 compression.
 */
const FALLBACK_CRAWL_ORDER_ANCHOR = {};

function raceCrawlDeadline<T>(
  workFactory: () => Promise<T>,
  deadlineAt: number,
  maxDurationMs: number,
  signal?: AbortSignal
): Promise<T> {
  if (signal?.aborted) {
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error("Crawl cancelled")
    );
  }
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) {
    return Promise.reject(new CrawlDeadlineExceededError(maxDurationMs));
  }

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(
        signal?.reason instanceof Error ? signal.reason : new Error("Crawl cancelled")
      );
    };

    signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new CrawlDeadlineExceededError(maxDurationMs));
    }, Math.max(1, remaining));

    workFactory().then(
      (val) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      }
    );
  });
}

export async function executeWebCrawl(
  url: string,
  deps: {
    transport: FetchTransport;
    dom: DomParserProvider;
    readerWorkerUrl?: URL;
    settings: FanoutSettings;
    cache?: CacheStore;
    cacheNamespace?: string;
    robotsPolicy: RobotsTxtPolicy;
    localIndex?: LocalDocumentIndex;
    orderAnchor?: object;
    orderLeaseMs?: number;
    ssrfOptions?: SsrfValidationOptions;
  },
  options?: WebCrawlOptions
): Promise<WebCrawlResponse> {
  const t0 = Date.now();
  if (options?.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error("Request aborted");
  }
  const normalizedSeed = normalizeHttpUrl(url);
  if (!normalizedSeed) {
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

  // Synchronous literal-IP/hostname SSRF check before deadline setup; async DNS runs under deadline
  assertSafePublicHttpUrl(normalizedSeed, ssrfOpts);
  const seedParsed = new URL(normalizedSeed);

  const maxPages = Math.max(
    1,
    Math.min(MAX_CRAWL_MAX_PAGES, Math.floor(options?.maxPages ?? DEFAULT_CRAWL_MAX_PAGES))
  );
  const maxDepth = Math.max(
    0,
    Math.min(MAX_CRAWL_MAX_DEPTH, Math.floor(options?.maxDepth ?? DEFAULT_CRAWL_MAX_DEPTH))
  );
  const maxAttempts = Math.max(
    1,
    Math.min(200, Math.floor(options?.maxAttempts ?? maxPages * 2))
  );
  const maxQueueSize = Math.max(
    1,
    Math.min(500, Math.floor(options?.maxQueueSize ?? Math.min(250, maxPages * 8)))
  );
  const concurrency = Math.max(1, Math.min(6, Math.floor(options?.concurrency ?? 2)));
  const timeoutMs = options?.timeoutMs ?? deps.settings.reader.timeoutMs;
  const maxDurationMs = Math.max(
    10,
    Math.floor(options?.maxDurationMs ?? Math.max(timeoutMs * 2, 20_000))
  );
  const deadlineAt = t0 + maxDurationMs;

  await raceCrawlDeadline(
    () => verifySafePublicHttpUrl(normalizedSeed, ssrfOpts),
    deadlineAt,
    maxDurationMs,
    options?.signal
  );

  const includeSubdomains = Boolean(options?.includeSubdomains);
  const respectRobots = options?.respectRobotsTxt ?? true;
  const robotsAgent =
    options?.robotsUserAgent ?? deps.settings.reader.robotsUserAgent ?? "fanoutjs";
  const autoIndex = options?.autoIndex !== false;
  const allowPartialIndex = Boolean(options?.allowPartialIndex);
  const forceFresh = Boolean(options?.forceFresh);
  const format: ExportFormat = options?.format ?? "markdown";
  const totalBudget = options?.maxOutputTokens ?? deps.settings.ranker.maxOutputTokens;

  let robotsRequests = 0;
  const robotsTransport: FetchTransport = {
    name: deps.transport.name,
    async request(req) {
      robotsRequests += 1;
      return deps.transport.request(req);
    },
  };

  const seedScope = evaluateSiteScope(normalizedSeed, seedParsed.hostname, {
    includeExternal: false,
    includeSubdomains,
    pathPrefix: options?.pathPrefix,
  });
  if (!seedScope.allowed) {
    throw new Error(
      `Seed URL "${normalizedSeed}" does not match configured pathPrefix "${options?.pathPrefix}".`
    );
  }

  const seedCanonical = canonicalizeResourceUrl(normalizedSeed);
  const seenQueuedCanonical = new Set<string>([seedCanonical]);
  const acceptedFinalCanonical = new Set<string>();
  const frontier: Array<{ url: string; depth: number }> = [
    { url: normalizedSeed, depth: 0 },
  ];

  const crawledPages: Array<{
    url: string;
    canonicalUrl: string;
    depth: number;
    title: string;
    siteName: string;
    markdown: string;
    estimatedTokens: number;
    truncated: boolean;
  }> = [];
  const skipped: CrawledSiteSkip[] = [];
  let pagesIndexed = 0;
  let truncatedPages = 0;
  let pageAttempts = 0;
  let redirectHops = 0;
  let queuedLinksCount = 1;
  let queueCappedDrops = 0;
  let deadlineHit = false;

  const nsPrefix = encodePageNamespacePrefix(deps.cacheNamespace);
  const extractSettingsKey = `${nsPrefix}ct=${deps.settings.reader.charThreshold}:links=${
    deps.settings.reader.includeLinks ? 1 : 0
  }:imgs=${deps.settings.reader.includeImages ? 2 : 0}`;
  const readerMaxAgeMs = deps.settings.cache.ttlCurrentSeconds * 1000;
  const orderAnchor =
    deps.cache ?? deps.orderAnchor ?? deps.localIndex ?? FALLBACK_CRAWL_ORDER_ANCHOR;
  const ticketLeaseMs = deps.orderLeaseMs ?? Math.max(60_000, timeoutMs * 4);
  const originNextAllowedStartAt = new Map<string, number>();

  /**
   * Enforces per-origin `robots.txt` `Crawl-delay` pacing before dispatching live page fetches (G17):
   * First request to an origin proceeds immediately; subsequent requests to that origin wait until
   * `nextAllowedStartAt` while respecting `AbortSignal` cancellation and `deadlineAt`.
   */
  const awaitOriginCrawlDelaySlot = async (
    targetUrl: string,
    crawlDelaySeconds: number | undefined
  ): Promise<{ ok: true } | { ok: false; exceededDeadline: true }> => {
    if (
      !respectRobots ||
      crawlDelaySeconds === undefined ||
      !Number.isFinite(crawlDelaySeconds) ||
      crawlDelaySeconds <= 0
    ) {
      return { ok: true };
    }
    const delayMs = Math.round(crawlDelaySeconds * 1000);
    if (delayMs <= 0) {
      return { ok: true };
    }
    const origin = new URL(targetUrl).origin;
    const now = Date.now();
    const prevAllowed = originNextAllowedStartAt.get(origin);
    if (prevAllowed === undefined || prevAllowed <= now) {
      originNextAllowedStartAt.set(origin, now + delayMs);
      return { ok: true };
    }
    const scheduledAt = prevAllowed;
    if (scheduledAt >= deadlineAt) {
      return { ok: false, exceededDeadline: true };
    }
    originNextAllowedStartAt.set(origin, scheduledAt + delayMs);
    const waitMs = scheduledAt - now;
    await raceCrawlDeadline(
      () =>
        new Promise<void>((resolve, reject) => {
          let onAbort: (() => void) | undefined;
          const timer = setTimeout(() => {
            if (options?.signal && onAbort) {
              options.signal.removeEventListener("abort", onAbort);
            }
            resolve();
          }, waitMs);
          if (options?.signal) {
            onAbort = () => {
              clearTimeout(timer);
              reject(
                options.signal!.reason instanceof Error
                  ? options.signal!.reason
                  : new Error("Crawl cancelled")
              );
            };
            if (options.signal.aborted) {
              onAbort();
            } else {
              options.signal.addEventListener("abort", onAbort, { once: true });
            }
          }
        }),
      deadlineAt,
      maxDurationMs,
      options?.signal
    );
    return { ok: true };
  };

  interface CrawlBatchResult {
    requestedUrl: string;
    pageCacheKey: string;
    url: string;
    canonicalUrl: string;
    depth: number;
    title: string;
    siteName: string;
    markdown: string;
    estimatedTokens: number;
    truncated: boolean;
    nextLinks: string[];
    fromLeafCache: boolean;
    extractedDoc?: FetchedDocument;
    orderTicket?: RequestOrderTicket;
    indexTicket?: LocalIndexCausalTicket;
    leafIndexPin?: LocalIndexCausalTicket;
    leafCachedOrigin?: CachedPageOriginMeta;
    leafCachedWriteSeq?: number;
    leafCachedCreatedAt?: number;
  }

  while (frontier.length > 0 && crawledPages.length < maxPages) {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Crawl cancelled");
    }
    if (Date.now() >= deadlineAt) {
      deadlineHit = true;
      break;
    }
    const remainingPageSlots = maxPages - crawledPages.length;
    const remainingAttempts = maxAttempts - pageAttempts;
    if (remainingAttempts <= 0) {
      break;
    }

    // Reserve attempts BEFORE dispatching concurrent workers so workers never overshoot maxPages or maxAttempts
    const batchSize = Math.min(
      concurrency,
      remainingPageSlots,
      remainingAttempts,
      frontier.length
    );
    const batch = frontier.splice(0, batchSize);
    pageAttempts += batch.length;

    const heldBatchTickets: RequestOrderTicket[] = [];
    const heldIndexTickets: LocalIndexCausalTicket[] = [];

    try {
      const batchResults = await Promise.all(
        batch.map(async (item): Promise<CrawlBatchResult | null> => {
          let consumedNetworkAttempt = false;
          const releaseUnusedAttempt = (): void => {
            if (!consumedNetworkAttempt) {
              pageAttempts = Math.max(0, pageAttempts - 1);
            }
          };

          if (options?.signal?.aborted) {
            releaseUnusedAttempt();
            throw options.signal.reason instanceof Error
              ? options.signal.reason
              : new Error("Crawl cancelled");
          }

          if (Date.now() >= deadlineAt) {
            deadlineHit = true;
            releaseUnusedAttempt();
            skipped.push({
              url: item.url,
              depth: item.depth,
              reason: `Crawl deadline (${maxDurationMs}ms) reached before dispatch`,
            });
            return null;
          }

          try {
            assertSafePublicHttpUrl(item.url, ssrfOpts);
          } catch (err) {
            releaseUnusedAttempt();
            if (item.depth === 0 && err instanceof SsrfBlockedError) {
              throw err;
            }
            skipped.push({
              url: item.url,
              depth: item.depth,
              reason: err instanceof Error ? err.message : "Blocked by SSRF policy",
            });
            return null;
          }

          const pageCacheKey = `page:${extractSettingsKey}:${item.url}`;

          // Leaf-depth cache reuse when `forceFresh === false` (Finding 22, F01, F09 & F10): bounds storage read, pins causal floor, and revalidates URLs
          if (
            !forceFresh &&
            item.depth >= maxDepth &&
            deps.cache &&
            deps.settings.cache.enabled &&
            readerMaxAgeMs > 0
          ) {
            try {
              const cachedHit = await raceCrawlDeadline(
                () => deps.cache!.get<StoredCachedFetchedDocument>(pageCacheKey),
                deadlineAt,
                maxDurationMs,
                options?.signal
              );
              if (options?.signal?.aborted) {
                throw options.signal.reason instanceof Error
                  ? options.signal.reason
                  : new Error("Crawl cancelled");
              }
              const now = Date.now();
              if (
                cachedHit &&
                cachedHit.expiresAt > now &&
                now - cachedHit.createdAt <= readerMaxAgeMs &&
                !cachedHit.value.truncated &&
                cachedHit.value.byteLength <= deps.settings.reader.maxBytes
              ) {
                const leafCachedOrigin = cachedHit.value._cacheOrigin
                  ? cloneCachePayload(cachedHit.value._cacheOrigin)
                  : undefined;
                const cachedDoc: FetchedDocument = {
                  ...stripInternalFetchedDocMeta(cloneCachePayload(cachedHit.value)),
                  fromCache: true,
                };
                const leafIndexPin =
                  autoIndex && deps.localIndex
                    ? deps.localIndex.beginReadPin(ticketLeaseMs)
                    : undefined;
                if (leafIndexPin) {
                  heldIndexTickets.push(leafIndexPin);
                }

                await raceCrawlDeadline(
                  async () => {
                    await verifySafePublicHttpUrl(item.url, ssrfOpts);
                    await verifySafePublicHttpUrl(cachedDoc.finalUrl, ssrfOpts);
                  },
                  deadlineAt,
                  maxDurationMs,
                  options?.signal
                );
                const finalScope = evaluateSiteScope(
                  cachedDoc.finalUrl,
                  seedParsed.hostname,
                  {
                    includeExternal: false,
                    includeSubdomains,
                    pathPrefix: options?.pathPrefix,
                  }
                );
                if (!finalScope.allowed) {
                  releaseUnusedAttempt();
                  skipped.push({
                    url: item.url,
                    depth: item.depth,
                    reason: `Redirect escaped crawl scope (${finalScope.reason})`,
                  });
                  return null;
                }
                if (respectRobots) {
                  await raceCrawlDeadline(
                    () =>
                      deps.robotsPolicy.assertAllowed(item.url, {
                        transport: robotsTransport,
                        cache: deps.cache,
                        cacheNamespace: deps.cacheNamespace,
                        timeoutMs: Math.max(10, Math.min(timeoutMs, deadlineAt - Date.now())),
                        userAgent: robotsAgent,
                        ssrfOptions: ssrfOpts,
                        signal: options?.signal,
                      }),
                    deadlineAt,
                    maxDurationMs,
                    options?.signal
                  );
                  if (cachedDoc.finalUrl !== item.url) {
                    await raceCrawlDeadline(
                      () =>
                        deps.robotsPolicy.assertAllowed(cachedDoc.finalUrl, {
                          transport: robotsTransport,
                          cache: deps.cache,
                          cacheNamespace: deps.cacheNamespace,
                          timeoutMs: Math.max(10, Math.min(timeoutMs, deadlineAt - Date.now())),
                          userAgent: robotsAgent,
                          ssrfOptions: ssrfOpts,
                          signal: options?.signal,
                        }),
                      deadlineAt,
                      maxDurationMs,
                      options?.signal
                    );
                  }
                }
                if (options?.signal?.aborted) {
                  throw options.signal.reason instanceof Error
                    ? options.signal.reason
                    : new Error("Crawl cancelled");
                }
                releaseUnusedAttempt();
                return {
                  requestedUrl: item.url,
                  pageCacheKey,
                  url: cachedDoc.finalUrl,
                  canonicalUrl: canonicalizeResourceUrl(cachedDoc.finalUrl),
                  depth: item.depth,
                  title: cachedDoc.title,
                  siteName: cachedDoc.siteName || new URL(cachedDoc.finalUrl).hostname,
                  markdown: cachedDoc.markdown,
                  estimatedTokens: cachedDoc.estimatedTokens,
                  truncated: Boolean(cachedDoc.truncated),
                  nextLinks: [] as string[],
                  fromLeafCache: true,
                  extractedDoc: cachedDoc,
                  leafIndexPin,
                  leafCachedOrigin,
                  leafCachedWriteSeq: cachedHit.writeSeq ?? 0,
                  leafCachedCreatedAt: cachedHit.createdAt,
                };
              }
            } catch (err) {
              if (options?.signal?.aborted) {
                releaseUnusedAttempt();
                throw options.signal.reason instanceof Error
                  ? options.signal.reason
                  : err instanceof Error
                  ? err
                  : new Error("Crawl cancelled");
              }
              if (err instanceof CrawlDeadlineExceededError) {
                deadlineHit = true;
                releaseUnusedAttempt();
                skipped.push({
                  url: item.url,
                  depth: item.depth,
                  reason: err.message,
                });
                return null;
              }
              if (err instanceof SsrfBlockedError || err instanceof RobotsBlockedError) {
                releaseUnusedAttempt();
                skipped.push({
                  url: item.url,
                  depth: item.depth,
                  reason: err.message,
                });
                return null;
              }
              // Fall through to live fetch on optional cache storage error
            }
          }

          if (Date.now() >= deadlineAt) {
            deadlineHit = true;
            releaseUnusedAttempt();
            skipped.push({
              url: item.url,
              depth: item.depth,
              reason: `Crawl deadline (${maxDurationMs}ms) exceeded`,
            });
            return null;
          }

          // Reserve causal write sequence WITHIN crawl deadline BEFORE the first network/DNS/robots await (R01, R03, F03 & F09)
          const rawOrderTicketPromise = runInStoreArrivalOrder(orderAnchor, () =>
            beginCacheWriteOrderTicket(orderAnchor, ticketLeaseMs)
          );
          let workerTicket: RequestOrderTicket;
          try {
            workerTicket = await raceCrawlDeadline(
              () => rawOrderTicketPromise,
              deadlineAt,
              maxDurationMs,
              options?.signal
            );
          } catch (err) {
            void rawOrderTicketPromise.then(
              (lateTicket) => lateTicket.finish(),
              () => undefined
            );
            if (options?.signal?.aborted) {
              releaseUnusedAttempt();
              throw options.signal.reason instanceof Error
                ? options.signal.reason
                : err instanceof Error
                ? err
                : new Error("Crawl cancelled");
            }
            if (err instanceof CrawlDeadlineExceededError) {
              deadlineHit = true;
              releaseUnusedAttempt();
              skipped.push({
                url: item.url,
                depth: item.depth,
                reason: err.message,
              });
              return null;
            }
            releaseUnusedAttempt();
            throw err;
          }
          heldBatchTickets.push(workerTicket);

          const workerIndexTicket =
            autoIndex && deps.localIndex
              ? deps.localIndex.beginWriteTicket(ticketLeaseMs)
              : undefined;
          if (workerIndexTicket) {
            heldIndexTickets.push(workerIndexTicket);
          }

          let candidateFinalUrl: string | undefined;

          try {
            await raceCrawlDeadline(
              () => verifySafePublicHttpUrl(item.url, ssrfOpts),
              deadlineAt,
              maxDurationMs,
              options?.signal
            );

            let evaluatedCrawlDelaySeconds: number | undefined;
            if (respectRobots) {
              const ev = await raceCrawlDeadline(
                () =>
                  deps.robotsPolicy.checkUrl(item.url, {
                    transport: robotsTransport,
                    cache: forceFresh ? undefined : deps.cache,
                    cacheNamespace: deps.cacheNamespace,
                    timeoutMs: Math.max(10, Math.min(timeoutMs, deadlineAt - Date.now())),
                    userAgent: robotsAgent,
                    ssrfOptions: ssrfOpts,
                    signal: options?.signal,
                  }),
                deadlineAt,
                maxDurationMs,
                options?.signal
              );
              evaluatedCrawlDelaySeconds = ev.crawlDelaySeconds;
              if (!ev.allowed) {
                releaseUnusedAttempt();
                if (!ev.temporaryOutage) {
                  await raceCrawlDeadline(
                    () =>
                      applyOrderedPageInvalidation({
                        orderTicket: workerTicket,
                        cache: deps.cache,
                        cacheEnabled: deps.settings.cache.enabled,
                        localIndex: deps.localIndex,
                        indexTicket: workerIndexTicket,
                        indexWriteSeq: workerIndexTicket?.seq,
                        nsPrefix,
                        normalizedUrl: item.url,
                        primaryCacheKey: pageCacheKey,
                      }),
                    deadlineAt,
                    maxDurationMs,
                    options?.signal
                  );
                }
                skipped.push({
                  url: item.url,
                  depth: item.depth,
                  reason: `Blocked by robots.txt (${ev.matchedRule ?? "Disallow"})`,
                });
                return null;
              }
            }

            if (evaluatedCrawlDelaySeconds !== undefined && evaluatedCrawlDelaySeconds > 0) {
              const paced = await awaitOriginCrawlDelaySlot(
                item.url,
                evaluatedCrawlDelaySeconds
              );
              if (!paced.ok) {
                deadlineHit = true;
                releaseUnusedAttempt();
                skipped.push({
                  url: item.url,
                  depth: item.depth,
                  reason: `Crawl-delay (${evaluatedCrawlDelaySeconds}s) exceeds remaining crawl deadline (${maxDurationMs}ms)`,
                });
                return null;
              }
            }

            const remainingTimeMs = deadlineAt - Date.now();
            if (remainingTimeMs <= 0) {
              deadlineHit = true;
              releaseUnusedAttempt();
              skipped.push({
                url: item.url,
                depth: item.depth,
                reason: `Crawl deadline (${maxDurationMs}ms) exceeded`,
              });
              return null;
            }

            consumedNetworkAttempt = true;

            const res = await raceCrawlDeadline(
              () =>
                deps.transport.request({
                  url: item.url,
                  timeoutMs: Math.min(timeoutMs, remainingTimeMs),
                  maxBytes: deps.settings.reader.maxBytes,
                  allowPrivateNetworks: !effectiveBlockPrivate,
                  signal: options?.signal,
                  onRedirectHop: async (nextUrl) => {
                    redirectHops += 1;
                    if (Date.now() >= deadlineAt) {
                      deadlineHit = true;
                      throw new CrawlDeadlineExceededError(maxDurationMs);
                    }
                    const hopScope = evaluateSiteScope(nextUrl, seedParsed.hostname, {
                      includeExternal: false,
                      includeSubdomains,
                      pathPrefix: options?.pathPrefix,
                    });
                    if (!hopScope.allowed) {
                      throw new OutOfScopeRedirectError(
                        nextUrl,
                        hopScope.reason ?? "out of scope"
                      );
                    }
                    if (respectRobots) {
                      await deps.robotsPolicy.assertAllowed(nextUrl, {
                        transport: robotsTransport,
                        cache: forceFresh ? undefined : deps.cache,
                        cacheNamespace: deps.cacheNamespace,
                        timeoutMs: Math.max(10, Math.min(timeoutMs, deadlineAt - Date.now())),
                        userAgent: robotsAgent,
                        ssrfOptions: ssrfOpts,
                        signal: options?.signal,
                      });
                    }
                  },
                }),
              deadlineAt,
              maxDurationMs,
              options?.signal
            );

            if (options?.signal?.aborted) {
              throw options.signal.reason instanceof Error
                ? options.signal.reason
                : new Error("Crawl cancelled");
            }
            if (Date.now() >= deadlineAt) {
              deadlineHit = true;
              throw new CrawlDeadlineExceededError(maxDurationMs);
            }

            const finalUrl = normalizeHttpUrl(res.finalUrl) ?? item.url;
            candidateFinalUrl = finalUrl;
            await raceCrawlDeadline(
              () => verifySafePublicHttpUrl(finalUrl, ssrfOpts),
              deadlineAt,
              maxDurationMs,
              options?.signal
            );

            if (finalUrl !== item.url) {
              const finalScope = evaluateSiteScope(finalUrl, seedParsed.hostname, {
                includeExternal: false,
                includeSubdomains,
                pathPrefix: options?.pathPrefix,
              });
              if (!finalScope.allowed) {
                throw new OutOfScopeRedirectError(
                  finalUrl,
                  finalScope.reason ?? "out of scope"
                );
              }
              if (respectRobots) {
                await raceCrawlDeadline(
                  () =>
                    deps.robotsPolicy.assertAllowed(finalUrl, {
                      transport: robotsTransport,
                      cache: forceFresh ? undefined : deps.cache,
                      cacheNamespace: deps.cacheNamespace,
                      timeoutMs: Math.max(10, Math.min(timeoutMs, deadlineAt - Date.now())),
                      userAgent: robotsAgent,
                      ssrfOptions: ssrfOpts,
                      signal: options?.signal,
                    }),
                  deadlineAt,
                  maxDurationMs,
                  options?.signal
                );
              }
            }

            if (!res.ok) {
              if (isAuthoritativePageRemovalStatus(res.status)) {
                await raceCrawlDeadline(
                  () =>
                    applyOrderedPageInvalidation({
                      orderTicket: workerTicket,
                      cache: deps.cache,
                      cacheEnabled: deps.settings.cache.enabled,
                      localIndex: deps.localIndex,
                      indexTicket: workerIndexTicket,
                      indexWriteSeq: workerIndexTicket?.seq,
                      nsPrefix,
                      normalizedUrl: item.url,
                      finalUrl,
                      primaryCacheKey: pageCacheKey,
                    }),
                  deadlineAt,
                  maxDurationMs,
                  options?.signal
                );
              }
              skipped.push({
                url: item.url,
                depth: item.depth,
                reason: `HTTP ${res.status} ${res.statusText}`,
              });
              return null;
            }

            // Shared extraction & binary/archive/PDF validation (Ponytail Track B + Finding 14)
            const extractedDoc = await extractWithinBudget(deadlineAt, options?.signal,
              res,
              item.url,
              finalUrl,
              { dom: deps.dom, readerWorkerUrl: deps.readerWorkerUrl },
              {
                charThreshold: deps.settings.reader.charThreshold,
                includeLinks: deps.settings.reader.includeLinks,
                includeImages: deps.settings.reader.includeImages,
              }
            );

            // Discover outgoing links from full raw HTML DOM BEFORE Readability strips <nav>/<aside> sidebars
            let nextLinks: string[] = [];
            const essence = extractMediaEssence(res.contentType);
            if (
              !extractedDoc.truncated && item.depth < maxDepth &&
              (essence === "" ||
                essence === "text/html" ||
                essence === "application/xhtml+xml") &&
              extractedDoc.extractionMethod !== "plain-text"
            ) {
              const rawDoc = parseBoundedHtml(res.text, deps.dom);
              const discovered = rawDoc ? extractDocumentLinks(
                rawDoc,
                finalUrl,
                seedParsed.hostname,
                {
                  includeExternal: false,
                  includeSubdomains,
                  pathPrefix: options?.pathPrefix,
                  ssrfOpts,
                }
              ) : [];
              nextLinks = discovered.map((d) => d.url);
            }

            if (Date.now() >= deadlineAt) {
              deadlineHit = true;
              throw new CrawlDeadlineExceededError(maxDurationMs);
            }

            return {
              requestedUrl: item.url,
              pageCacheKey,
              url: finalUrl,
              canonicalUrl: canonicalizeResourceUrl(finalUrl),
              depth: item.depth,
              title: extractedDoc.title,
              siteName: extractedDoc.siteName || new URL(finalUrl).hostname,
              markdown: extractedDoc.markdown,
              estimatedTokens: extractedDoc.estimatedTokens,
              truncated: extractedDoc.truncated,
              nextLinks,
              fromLeafCache: false,
              extractedDoc,
              orderTicket: workerTicket,
              indexTicket: workerIndexTicket,
            };
          } catch (err) {
            if (options?.signal?.aborted) {
              throw options.signal.reason instanceof Error
                ? options.signal.reason
                : err instanceof Error
                ? err
                : new Error("Crawl cancelled");
            }
            if (err instanceof CrawlDeadlineExceededError) {
              deadlineHit = true;
            } else if (shouldInvalidateCachedPageOnError(err, options?.signal)) {
              await raceCrawlDeadline(
                () =>
                  applyOrderedPageInvalidation({
                    orderTicket: workerTicket,
                    cache: deps.cache,
                    cacheEnabled: deps.settings.cache.enabled,
                    localIndex: deps.localIndex,
                    indexTicket: workerIndexTicket,
                    indexWriteSeq: workerIndexTicket?.seq,
                    nsPrefix,
                    normalizedUrl: item.url,
                    finalUrl: candidateFinalUrl,
                    primaryCacheKey: pageCacheKey,
                  }),
                deadlineAt,
                maxDurationMs,
                options?.signal
              ).catch((invErr) => {
                if (invErr instanceof CrawlDeadlineExceededError) {
                  deadlineHit = true;
                }
              });
            }
            if (
              err instanceof Error &&
              /Timeout|aborted/i.test(err.message) &&
              Date.now() >= deadlineAt - 25
            ) {
              deadlineHit = true;
            }
            if (item.depth === 0 && err instanceof SsrfBlockedError) {
              throw err;
            }
            skipped.push({
              url: item.url,
              depth: item.depth,
              reason: err instanceof Error ? err.message : String(err),
            });
            return null;
          }
        })
      );

      for (let i = 0; i < batchResults.length; i++) {
        if (options?.signal?.aborted) {
          throw options.signal.reason instanceof Error
            ? options.signal.reason
            : new Error("Crawl cancelled");
        }
        const r = batchResults[i];
        if (!r || crawledPages.length >= maxPages) continue;

        // Discard late results if overall crawl deadline expired before publication (R07)
        if (deadlineHit || Date.now() >= deadlineAt) {
          deadlineHit = true;
          skipped.push({
            url: batch[i].url,
            depth: r.depth,
            reason: `Crawl deadline (${maxDurationMs}ms) expired before publication`,
          });
          continue;
        }

        // Deduplicate canonical final destinations so multiple aliases redirecting to the same page count once (Finding 6)
        if (acceptedFinalCanonical.has(r.canonicalUrl)) {
          skipped.push({
            url: batch[i].url,
            depth: r.depth,
            reason: `Duplicate final destination (${r.canonicalUrl})`,
          });
          continue;
        }

        // Budget storage & index publication BEFORE committing the page to crawl output (F01, F03, F09 & Ponytail Track 2)
        let acceptedIntoIndex = false;
        try {
          if (r.fromLeafCache && r.extractedDoc) {
            const leafPub = await raceCrawlDeadline(
              () =>
                maybeAutoIndexValidatedCachedPage({
                  cachedDoc: r.extractedDoc!,
                  cachedOrigin: r.leafCachedOrigin,
                  cachedWriteSeq: r.leafCachedWriteSeq ?? 0,
                  cachedCreatedAt: r.leafCachedCreatedAt ?? 0,
                  cacheKey: r.pageCacheKey,
                  nsPrefix,
                  normalizedUrl: r.requestedUrl,
                  cache: deps.cache,
                  cacheEnabled: deps.settings.cache.enabled,
                  localIndex: deps.localIndex,
                  indexReadPin: r.leafIndexPin,
                  shouldAutoIndex: autoIndex,
                  allowPartialIndex,
                  deadlineAt,
                  signal: options?.signal,
                }),
              deadlineAt,
              maxDurationMs,
              options?.signal
            );
            acceptedIntoIndex = leafPub.indexAccepted;
          } else if (r.extractedDoc) {
            const pub = await raceCrawlDeadline(
              () =>
                publishOrderedPageAndIndex({
                  orderTicket: r.orderTicket,
                  indexTicket: r.indexTicket,
                  doc: r.extractedDoc!,
                  cache: deps.cache,
                  cacheEnabled: deps.settings.cache.enabled,
                  readerMaxAgeMs,
                  nsPrefix,
                  normalizedUrl: r.requestedUrl,
                  cacheKey: r.pageCacheKey,
                  forceFresh,
                  localIndex: deps.localIndex,
                  shouldAutoIndex: autoIndex,
                  allowPartialIndex,
                  deadlineAt,
                  signal: options?.signal,
                }),
              deadlineAt,
              maxDurationMs,
              options?.signal
            );
            acceptedIntoIndex = pub.indexAccepted;
          }
        } catch (pubErr) {
          if (options?.signal?.aborted) {
            throw options.signal.reason instanceof Error
              ? options.signal.reason
              : pubErr instanceof Error
              ? pubErr
              : new Error("Crawl cancelled");
          }
          if (pubErr instanceof CrawlDeadlineExceededError || Date.now() >= deadlineAt) {
            deadlineHit = true;
            skipped.push({
              url: batch[i].url,
              depth: r.depth,
              reason: `Crawl deadline (${maxDurationMs}ms) expired during storage publication`,
            });
            continue;
          }
          throw pubErr;
        }

        if (Date.now() >= deadlineAt) {
          deadlineHit = true;
          skipped.push({
            url: batch[i].url,
            depth: r.depth,
            reason: `Crawl deadline (${maxDurationMs}ms) expired before publication`,
          });
          continue;
        }

        acceptedFinalCanonical.add(r.canonicalUrl);
        seenQueuedCanonical.add(r.canonicalUrl);

        crawledPages.push({
          url: r.url,
          canonicalUrl: r.canonicalUrl,
          depth: r.depth,
          title: r.title,
          siteName: r.siteName,
          markdown: r.markdown,
          estimatedTokens: r.estimatedTokens,
          truncated: r.truncated,
        });

        if (r.truncated) {
          truncatedPages += 1;
        }
        if (acceptedIntoIndex) {
          pagesIndexed += 1;
        }

        if (r.depth < maxDepth) {
          for (const candidateUrl of r.nextLinks) {
            const canon = canonicalizeResourceUrl(candidateUrl);
            if (seenQueuedCanonical.has(canon) || acceptedFinalCanonical.has(canon)) {
              continue;
            }
            // Enforce maxQueueSize against pending frontier length (R16), tracking peak pending frontier size
            if (frontier.length >= maxQueueSize) {
              queueCappedDrops += 1;
              continue;
            }
            seenQueuedCanonical.add(canon);
            frontier.push({ url: candidateUrl, depth: r.depth + 1 });
            if (frontier.length > queuedLinksCount) {
              queuedLinksCount = frontier.length;
            }
          }
        }
      }
    } finally {
      for (const it of heldIndexTickets) {
        it.finish();
      }
      await Promise.all(heldBatchTickets.map((t) => t.finish()));
    }
  }

  let stopReason: CrawlStopReason;
  if (deadlineHit || (crawledPages.length < maxPages && Date.now() >= deadlineAt)) {
    stopReason = "timeout";
  } else if (crawledPages.length >= maxPages) {
    stopReason = "max_pages";
  } else if (pageAttempts >= maxAttempts && frontier.length > 0) {
    stopReason = "max_attempts";
  } else if (queueCappedDrops > 0) {
    stopReason = "queue_limit";
  } else {
    stopReason = "completed";
  }

  const rawTokensTotal = crawledPages.reduce((sum, p) => sum + p.estimatedTokens, 0);
  const scores = options?.focusQuery
    ? scoreTextsWithBm25(
        crawledPages.map((p) => `${p.title}\n${p.markdown}`),
        options.focusQuery,
        {
          k1: deps.settings.ranker.bm25K1,
          b: deps.settings.ranker.bm25B,
        }
      )
    : crawledPages.map(() => 0);

  const rankedPages: CrawledPageSummary[] = crawledPages.map((p, idx) => ({
    url: p.url,
    canonicalUrl: p.canonicalUrl,
    depth: p.depth,
    title: p.title,
    markdown: p.markdown,
    compressedExcerpt: "",
    estimatedTokens: p.estimatedTokens,
    bm25Score: scores[idx] ?? 0,
    ...(p.truncated ? { truncated: true } : {}),
  }));

  if (options?.focusQuery) {
    rankedPages.sort((a, b) =>
      b.bm25Score !== a.bm25Score ? b.bm25Score - a.bm25Score : a.depth - b.depth
    );
  }

  const perPageBudget = Math.max(
    40,
    Math.floor(totalBudget / Math.max(1, rankedPages.length))
  );

  for (const page of rankedPages) {
    page.compressedExcerpt = compressDocumentForQuery(
      page.markdown,
      options?.focusQuery ?? page.title,
      perPageBudget,
      {
        k1: deps.settings.ranker.bm25K1,
        b: deps.settings.ranker.bm25B,
        contextWindowSentences: deps.settings.ranker.contextWindowSentences,
      }
    );
  }

  const sectionBlocks: string[] = [];
  for (let i = 0; i < rankedPages.length; i++) {
    const p = rankedPages[i];
    const truncNote = p.truncated ? " [truncated]" : "";
    sectionBlocks.push(
      `### [${i + 1}] ${p.title} (depth ${p.depth}${truncNote})\nSource: ${p.url}\n\n${p.compressedExcerpt}`
    );
  }
  const joinedMd =
    sectionBlocks.length > 0
      ? sectionBlocks.join("\n\n---\n\n")
      : `*No crawlable pages extracted from ${normalizedSeed}.*`;
  const synthesizedContextMarkdown = truncateTextToTokenBudget(joinedMd, totalBudget);
  const compressedTokens = estimateTokens(synthesizedContextMarkdown);
  const effectiveRaw = Math.max(rawTokensTotal, compressedTokens);
  const savingsPct =
    effectiveRaw > 0
      ? Math.max(0, Math.round(((effectiveRaw - compressedTokens) / effectiveRaw) * 100))
      : 0;

  const base: Omit<WebCrawlResponse, "format" | "formattedOutput"> = {
    seedUrl: normalizedSeed,
    focusQuery: options?.focusQuery,
    maxDepth,
    maxPages,
    maxAttempts,
    pageAttempts,
    redirectHops,
    robotsRequests,
    queuedLinksCount,
    pagesCrawled: rankedPages.length,
    pagesIndexed,
    truncatedPages,
    stopReason,
    pages: rankedPages,
    skipped,
    synthesizedContextMarkdown,
    estimatedRawTokens: effectiveRaw,
    estimatedCompressedTokens: compressedTokens,
    tokenSavingsPct: savingsPct,
    elapsedMs: Date.now() - t0,
  };

  const formattedOutput = formatWebCrawlResponse(base, format, options?.maxOutputTokens);
  const finalCompressed = estimateTokens(formattedOutput);
  const finalRaw = Math.max(effectiveRaw, finalCompressed);

  return {
    ...base,
    estimatedRawTokens: finalRaw,
    estimatedCompressedTokens: finalCompressed,
    tokenSavingsPct:
      finalRaw > 0
        ? Math.max(0, Math.round(((finalRaw - finalCompressed) / finalRaw) * 100))
        : 0,
    format,
    formattedOutput,
  };
}
