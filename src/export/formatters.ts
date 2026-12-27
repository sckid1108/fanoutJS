import { normalizeHttpUrl } from "../fusion/canonical-url.js";
import {
  CHARS_PER_TOKEN,
  estimateTokens,
  sliceToCodePointBoundary,
  truncateTextToTokenBudget,
} from "../ranker/compressor.js";
import type {
  ExportFormat,
  FetchedDocument,
  FusedSearchHit,
  WebSearchResponse,
} from "../types.js";

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function sanitizeWellFormedUnicode(str: string): string {
  return str
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, "\uFFFD")
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "\uFFFD");
}

export function escapeXml(str: string): string {
  return escapeHtml(sanitizeWellFormedUnicode(str)).replace(
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g,
    ""
  );
}

function safeHtmlHref(rawUrl: string): string {
  return normalizeHttpUrl(rawUrl) ?? "#";
}

function safeFeedLink(rawUrl: string, fallback = "https://localhost/fanout"): string {
  return normalizeHttpUrl(rawUrl) ?? fallback;
}

export function escapeCsvCell(
  val: string | number | boolean | null | undefined
): string {
  const s = val === null || val === undefined ? "" : String(val);
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function clipStr(s: string, maxLen: number): string {
  if (maxLen <= 0 || !s) return "";
  if (s.length <= maxLen) return s;
  if (maxLen <= 1) return sliceToCodePointBoundary(s, maxLen);
  const body = sliceToCodePointBoundary(s, maxLen - 1);
  return body ? `${body}…` : sliceToCodePointBoundary(s, maxLen);
}

/**
 * Shared binary-search budget fitter (Ponytail Track A):
 * Selects the largest prefix of `items` whose serialized representation fits `maxOutputTokens`.
 */
export function fitItemsWithinTokenBudget<T>(
  items: T[],
  formatLabel: string,
  maxOutputTokens: number | undefined,
  render: (subset: T[]) => string,
  emptyFallback: () => string
): string {
  if (maxOutputTokens === undefined) {
    return render(items);
  }
  const full = render(items);
  if (estimateTokens(full) <= maxOutputTokens) {
    return full;
  }

  let lo = 0;
  let hi = items.length;
  let best = "";
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = render(items.slice(0, mid));
    if (estimateTokens(candidate) <= maxOutputTokens) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best) return best;
  const fb = emptyFallback();
  if (estimateTokens(fb) <= maxOutputTokens) return fb;
  return throwInsufficientBudget(formatLabel, maxOutputTokens);
}

/**
 * Shared JSON collection budget fitter with progressive code-point-safe excerpt shortening (Ponytail #4 & G10):
 * 1. Tries full unclipped items first (`budgetTruncated: false`).
 * 2. Accounts for JSON wrapper overhead first, progressively shortening item excerpts before dropping top-ranked items.
 * 3. Binary-searches the excerpt allowance upward for the chosen item subset so the top hit uses available budget cleanly.
 * 4. Preserves pre-clipping match counts and emits `budgetTruncated: true` whenever excerpts or items are reduced.
 */
export function fitJsonCollectionWithinTokenBudget<T>(params: {
  items: T[];
  maxOutputTokens: number | undefined;
  renderFull: (items: T[]) => string;
  renderClipped: (subset: T[], excerptCap: number) => string;
  minimalFallbacks: string[];
}): string {
  const { items, maxOutputTokens, renderFull, renderClipped, minimalFallbacks } = params;
  if (maxOutputTokens === undefined) {
    return renderFull(items);
  }
  const full = renderFull(items);
  if (estimateTokens(full) <= maxOutputTokens) {
    return full;
  }

  const maxChars = Math.floor(maxOutputTokens * CHARS_PER_TOKEN);
  const fits = (s: string): boolean => s.length <= maxChars && estimateTokens(s) <= maxOutputTokens;

  if (items.length > 0) {
    // Stage 1: Try keeping all items with progressively shorter excerpts down to 96 chars
    for (const cap of [2400, 1400, 800, 480, 280, 160, 96]) {
      const candidate = renderClipped(items, cap);
      if (fits(candidate)) {
        // Maximize excerptCap via binary search while keeping all items
        let lo = cap;
        let hi = Math.max(cap, maxChars);
        let best = candidate;
        while (lo <= hi) {
          const mid = Math.floor((lo + hi) / 2);
          const c = renderClipped(items, mid);
          if (fits(c)) {
            best = c;
            lo = mid + 1;
          } else {
            hi = mid - 1;
          }
        }
        return best;
      }
    }

    // Stage 2: Find largest non-empty prefix `count >= 1` that fits at readable caps, then maximize its excerptCap
    for (const baseCap of [200, 100, 48, 20, 8]) {
      let loCount = 1;
      let hiCount = items.length;
      let bestCount = 0;
      let bestAtBase = "";
      while (loCount <= hiCount) {
        const midCount = Math.floor((loCount + hiCount) / 2);
        const c = renderClipped(items.slice(0, midCount), baseCap);
        if (fits(c)) {
          bestCount = midCount;
          bestAtBase = c;
          loCount = midCount + 1;
        } else {
          hiCount = midCount - 1;
        }
      }
      if (bestCount >= 1) {
        const chosenSubset = items.slice(0, bestCount);
        let loCap = baseCap;
        let hiCap = Math.max(baseCap, maxChars);
        let best = bestAtBase;
        while (loCap <= hiCap) {
          const midCap = Math.floor((loCap + hiCap) / 2);
          const c = renderClipped(chosenSubset, midCap);
          if (fits(c)) {
            best = c;
            loCap = midCap + 1;
          } else {
            hiCap = midCap - 1;
          }
        }
        return best;
      }
    }
  }

  for (const fb of minimalFallbacks) {
    if (fits(fb)) {
      return fb;
    }
  }
  return throwInsufficientBudget("JSON", maxOutputTokens);
}

function throwInsufficientBudget(format: string, budgetTokens: number): never {
  throw new RangeError(
    `Output token budget (${budgetTokens}) is insufficient to serialize a valid ${format} document.`
  );
}

function formatUnbudgetedSearchMarkdown(
  res: Omit<WebSearchResponse, "format" | "formattedOutput">
): string {
  const lines: string[] = [
    `# Search Results: ${res.query}`,
    `*${res.results.length} fused results across [${res.enginesUsed.join(", ")}] in ${
      res.elapsedMs
    }ms${res.fromCache ? ` (cache: ${res.cacheMatchType})` : ""} · Token reduction: ${
      res.tokenSavingsPct
    }%*`,
    "",
  ];
  if (res.warnings && res.warnings.length > 0) {
    for (const w of res.warnings) {
      lines.push(`> **Warning:** ${w}`);
    }
    lines.push("");
  }
  for (let i = 0; i < res.results.length; i++) {
    const r = res.results[i];
    const safeUrl = safeHtmlHref(r.url);
    const provenanceSuffix =
      r.liveFetchStatus === "removed"
        ? " · Live page: removed (web snippet only)"
        : r.excerptSource === "local_index_fallback"
        ? " · Source: offline saved copy (live fetch unavailable)"
        : r.excerptSource === "local_index"
        ? " · Source: local_index"
        : "";
    lines.push(
      `### [${i + 1}] [${r.title}](${safeUrl})`,
      `*Engines: ${r.engines.join(", ")} · Score: ${r.combinedScore.toFixed(4)}${
        r.publishedAt ? ` · Published: ${r.publishedAt}` : ""
      }${provenanceSuffix}*`,
      "",
      ...(r.categories.includes("images") && (r.mediaUrl || r.thumbnailUrl)
        ? ["Image: " + safeHtmlHref(r.mediaUrl || r.thumbnailUrl || ""), [r.author, r.metadata?.license].filter(Boolean).join(" · ")] : []),
      r.compressedExcerpt || r.snippet || "*(No snippet)*",
      ""
    );
  }
  return lines.join("\n").trim();
}

function formatBudgetedSearchMarkdown(
  res: Omit<WebSearchResponse, "format" | "formattedOutput">,
  maxOutputTokens: number
): string {
  if (maxOutputTokens <= 0) return "";
  const full = formatUnbudgetedSearchMarkdown(res);
  if (estimateTokens(full) <= maxOutputTokens) {
    return full;
  }

  const maxChars = Math.floor(maxOutputTokens * CHARS_PER_TOKEN);
  if (maxChars <= 0) return "";

  const blocks: string[] = [];
  let usedChars = 0;

  const titleHeader = `# Search Results: ${res.query}`;
  if (maxOutputTokens >= 90 && titleHeader.length + 2 <= maxChars * 0.3) {
    blocks.push(titleHeader);
    usedChars += titleHeader.length;
  }

  for (let i = 0; i < res.results.length; i++) {
    const r = res.results[i];
    const safeUrl = safeHtmlHref(r.url);
    const sepChars = blocks.length > 0 ? 2 : 0;
    const remainingChars = maxChars - usedChars - sepChars;
    if (remainingChars <= 0) break;

    const itemHeader =
      maxOutputTokens >= 90
        ? `### [${i + 1}] [${r.title}](${safeUrl})\n`
        : `[${i + 1}] ${r.title} (${safeUrl})\n`;
    const body = (r.compressedExcerpt || r.snippet || "").trim();
    const candidate = `${itemHeader}${body}`.trimEnd();

    if (candidate.length <= remainingChars) {
      blocks.push(candidate);
      usedChars += sepChars + candidate.length;
      continue;
    }

    if (
      blocks.length === 0 ||
      (blocks.length === 1 && blocks[0] === titleHeader) ||
      remainingChars >= 32
    ) {
      const clipped = truncateTextToTokenBudget(candidate, remainingChars / CHARS_PER_TOKEN);
      if (clipped) {
        blocks.push(clipped);
        usedChars += sepChars + clipped.length;
      }
    }
    break;
  }

  return truncateTextToTokenBudget(blocks.join("\n\n"), maxOutputTokens);
}

function stripRawSearchHitPages(hits: FusedSearchHit[], excerptCap?: number) {
  return hits.map((h) => {
    const { fetchedMarkdown: _raw, ...rest } = h;
    if (excerptCap !== undefined) {
      const text = rest.compressedExcerpt || rest.snippet || "";
      return {
        url: safeFeedLink(rest.url),
        title: clipStr(rest.title, Math.max(24, Math.min(120, excerptCap))),
        engines: rest.engines,
        combinedScore: rest.combinedScore,
        truncated: rest.truncated,
        ...(rest.excerptSource ? { excerptSource: rest.excerptSource } : {}),
        ...(rest.liveFetchStatus ? { liveFetchStatus: rest.liveFetchStatus } : {}),
        ...(rest.liveFetchError
          ? { liveFetchError: clipStr(rest.liveFetchError, 120) }
          : {}),
        snippet: clipStr(text, excerptCap),
      };
    }
    return rest;
  });
}

function computeSearchJsonWithStableMetrics(
  cleanData: Omit<WebSearchResponse, "format" | "formattedOutput">
): {
  formattedOutput: string;
  estimatedRawTokens: number;
  estimatedCompressedTokens: number;
  tokenSavingsPct: number;
} {
  const budgetTokens = cleanData.maxOutputTokens;
  const baseRaw = cleanData.estimatedRawTokens;

  const renderTier = (
    tier: 0 | 1 | 2,
    data: Omit<WebSearchResponse, "format" | "formattedOutput">
  ): string => {
    if (tier === 0) {
      return JSON.stringify(data, null, 2);
    }
    const withoutRaw = {
      ...data,
      results: stripRawSearchHitPages(data.results),
    };
    return tier === 1 ? JSON.stringify(withoutRaw, null, 2) : JSON.stringify(withoutRaw);
  };

  // Evaluate each full-envelope tier (`fullPretty`, `prettyWithoutRaw`, `compactWithoutRaw`)
  // keeping the tier locked while converging `(estimatedCompressedTokens, tokenSavingsPct)` to a fixed point (F17).
  const candidateTiers: Array<0 | 1 | 2> =
    budgetTokens === undefined ? [0] : [0, 1, 2];

  for (const tier of candidateTiers) {
    let curr: Omit<WebSearchResponse, "format" | "formattedOutput"> = {
      ...cleanData,
    };
    let rendered = "";
    let tok = 0;
    let raw = baseRaw;
    let pct = 0;

    for (let iter = 0; iter < 5; iter++) {
      rendered = renderTier(tier, curr);
      tok = estimateTokens(rendered);
      raw = Math.max(baseRaw, tok);
      pct = raw > 0 ? Math.max(0, Math.round(((raw - tok) / raw) * 100)) : 0;
      if (
        curr.estimatedCompressedTokens === tok &&
        curr.estimatedRawTokens === raw &&
        curr.tokenSavingsPct === pct
      ) {
        break;
      }
      curr = {
        ...curr,
        estimatedRawTokens: raw,
        estimatedCompressedTokens: tok,
        tokenSavingsPct: pct,
      };
    }

    // One final render if iteration cap exited right after updating `curr`
    rendered = renderTier(tier, curr);
    tok = estimateTokens(rendered);
    raw = Math.max(baseRaw, tok);
    pct = raw > 0 ? Math.max(0, Math.round(((raw - tok) / raw) * 100)) : 0;

    if (
      curr.estimatedCompressedTokens === tok &&
      curr.estimatedRawTokens === raw &&
      curr.tokenSavingsPct === pct &&
      (budgetTokens === undefined || tok <= budgetTokens)
    ) {
      return {
        formattedOutput: rendered,
        estimatedRawTokens: raw,
        estimatedCompressedTokens: tok,
        tokenSavingsPct: pct,
      };
    }
  }

  // Compact truncated/fallback tiers (budgetTokens is defined here; payload omits self-referential token count fields)
  const maxTokens = budgetTokens!;
  const maxChars = Math.floor(maxTokens * CHARS_PER_TOKEN);

  for (const excerptCap of [360, 200, 100, 48, 20]) {
    for (let count = cleanData.results.length; count >= 1; count--) {
      const candidate = JSON.stringify({
        query: clipStr(cleanData.query, 80),
        fromCache: cleanData.fromCache,
        enginesUsed: cleanData.enginesUsed,
        ...(cleanData.warnings && cleanData.warnings.length > 0
          ? { warnings: cleanData.warnings.slice(0, 3).map((w) => clipStr(w, 140)) }
          : {}),
        totalMatches: cleanData.results.length,
        budgetTruncated: true,
        results: stripRawSearchHitPages(cleanData.results.slice(0, count), excerptCap),
      });
      if (candidate.length <= maxChars && estimateTokens(candidate) <= maxTokens) {
        const tok = estimateTokens(candidate);
        const raw = Math.max(baseRaw, tok);
        const pct = raw > 0 ? Math.max(0, Math.round(((raw - tok) / raw) * 100)) : 0;
        return {
          formattedOutput: candidate,
          estimatedRawTokens: raw,
          estimatedCompressedTokens: tok,
          tokenSavingsPct: pct,
        };
      }
    }
  }

  const fallbacks = [
    JSON.stringify({
      query: clipStr(cleanData.query, 32),
      results: [],
      budgetExceeded: true,
      message: "Output token budget insufficient for JSON search results.",
    }),
    JSON.stringify({
      results: [],
      budgetExceeded: true,
      message: "Budget insufficient.",
    }),
    JSON.stringify({ results: [], budgetExceeded: true }),
    '{"budgetExceeded":true}',
  ];
  for (const fb of fallbacks) {
    if (fb.length <= maxChars && estimateTokens(fb) <= maxTokens) {
      const tok = estimateTokens(fb);
      const raw = Math.max(baseRaw, tok);
      const pct = raw > 0 ? Math.max(0, Math.round(((raw - tok) / raw) * 100)) : 0;
      return {
        formattedOutput: fb,
        estimatedRawTokens: raw,
        estimatedCompressedTokens: tok,
        tokenSavingsPct: pct,
      };
    }
  }
  return throwInsufficientBudget("JSON", maxTokens);
}

/**
 * Serializes `WebSearchResponse` as valid JSON that ALWAYS passes `JSON.parse`,
 * or throws `RangeError` if `maxOutputTokens` cannot hold even a minimal budget-exceeded JSON notice.
 */
function formatSearchJson(
  cleanData: Omit<WebSearchResponse, "format" | "formattedOutput">
): string {
  return computeSearchJsonWithStableMetrics(cleanData).formattedOutput;
}

function formatDocumentJson(cleanDoc: Omit<FetchedDocument, "formattedOutput">): string {
  const budgetTokens = cleanDoc.maxOutputTokens;
  const fullPretty = JSON.stringify(cleanDoc, null, 2);
  if (budgetTokens === undefined || estimateTokens(fullPretty) <= budgetTokens) {
    return fullPretty;
  }

  const maxChars = Math.floor(budgetTokens * CHARS_PER_TOKEN);
  const activeMd = cleanDoc.compressedMarkdown ?? cleanDoc.markdown;

  const baseEnvelope = {
    url: cleanDoc.finalUrl,
    title: clipStr(cleanDoc.title, 90),
    extractionMethod: cleanDoc.extractionMethod,
    truncated: cleanDoc.truncated,
    markdown: "",
  };
  const baseOverhead = JSON.stringify(baseEnvelope).length;
  if (baseOverhead + 16 <= maxChars) {
    let allowance = maxChars - baseOverhead;
    while (allowance >= 0) {
      const candidate = JSON.stringify({
        ...baseEnvelope,
        markdown: clipStr(activeMd, allowance),
      });
      if (candidate.length <= maxChars) return candidate;
      allowance -= Math.max(4, candidate.length - maxChars);
    }
  }

  const fallbacks = [
    JSON.stringify({
      url: clipStr(cleanDoc.finalUrl, 48),
      budgetExceeded: true,
      message: "Output token budget insufficient for JSON document.",
    }),
    JSON.stringify({
      budgetExceeded: true,
      message: "Budget insufficient.",
    }),
    '{"budgetExceeded":true}',
  ];
  for (const fb of fallbacks) {
    if (fb.length <= maxChars) return fb;
  }
  return throwInsufficientBudget("JSON", budgetTokens);
}

function buildSearchCsvRows(results: FusedSearchHit[], snippetCap?: number): string {
  const header = [
    "rank",
    "title",
    "url",
    "engines",
    "categories",
    "rrf_score",
    "combined_score",
    "published_at",
    "snippet",
  ].join(",");
  const rows = results.map((r, idx) => {
    const rawSnip = r.compressedExcerpt || r.snippet;
    const snip = snippetCap !== undefined ? clipStr(rawSnip, snippetCap) : rawSnip;
    const title = snippetCap !== undefined ? clipStr(r.title, Math.max(24, snippetCap)) : r.title;
    return [
      idx + 1,
      escapeCsvCell(title),
      escapeCsvCell(safeFeedLink(r.url, "")),
      escapeCsvCell(r.engines.join(";")),
      escapeCsvCell(r.categories.join(";")),
      r.rrfScore,
      r.combinedScore,
      escapeCsvCell(r.publishedAt ?? ""),
      escapeCsvCell(snip),
    ].join(",");
  });
  return [header, ...rows].join("\n");
}

function formatSearchCsv(res: Omit<WebSearchResponse, "format" | "formattedOutput">): string {
  const full = buildSearchCsvRows(res.results);
  if (res.maxOutputTokens === undefined || estimateTokens(full) <= res.maxOutputTokens) {
    return full;
  }
  const maxChars = Math.floor(res.maxOutputTokens * CHARS_PER_TOKEN);
  for (const cap of [240, 100, 36, 12]) {
    for (let n = res.results.length; n >= 1; n--) {
      const candidate = buildSearchCsvRows(res.results.slice(0, n), cap);
      if (candidate.length <= maxChars) return candidate;
    }
  }
  const fallbacks = [
    "status,message\nbudget_exceeded,Output token budget insufficient",
    "status\nbudget_exceeded",
  ];
  for (const fb of fallbacks) {
    if (fb.length <= maxChars) return fb;
  }
  return throwInsufficientBudget("CSV", res.maxOutputTokens);
}

function buildSearchRssXml(
  res: Omit<WebSearchResponse, "format" | "formattedOutput">,
  items: FusedSearchHit[],
  descCap?: number,
  compact = false
): string {
  if (compact) {
    const compactItems = items
      .map((r) => {
        const safeLink = safeFeedLink(r.url);
        const rawDesc = r.compressedExcerpt || r.snippet;
        const desc = descCap !== undefined ? clipStr(rawDesc, descCap) : rawDesc;
        const title = descCap !== undefined ? clipStr(r.title, Math.max(20, descCap)) : r.title;
        return `<item><title>${escapeXml(title)}</title><link>${escapeXml(
          safeLink
        )}</link><description>${escapeXml(desc)}</description></item>`;
      })
      .join("");
    return `<rss version="2.0"><channel><title>fanoutJS: ${escapeXml(
      clipStr(res.query, 40)
    )}</title><link>https://localhost/fanout</link><description>Search results</description>${compactItems}</channel></rss>`;
  }

  const pubDate = new Date(res.generatedAt).toUTCString();
  const itemsXml = items
    .map((r) => {
      const safeLink = safeFeedLink(r.url);
      const itemPub = r.publishedAt ? new Date(r.publishedAt) : null;
      const validPub =
        itemPub && !Number.isNaN(itemPub.getTime())
          ? `<pubDate>${escapeXml(itemPub.toUTCString())}</pubDate>`
          : "";
      const cats = r.categories.map((c) => `<category>${escapeXml(c)}</category>`).join("");
      const rawDesc = r.compressedExcerpt || r.snippet;
      const desc = descCap !== undefined ? clipStr(rawDesc, descCap) : rawDesc;
      const title = descCap !== undefined ? clipStr(r.title, Math.max(24, descCap)) : r.title;
      const provTag =
        r.liveFetchStatus === "removed"
          ? " · live:removed"
          : r.excerptSource === "local_index_fallback"
          ? " · offline-fallback"
          : r.excerptSource === "local_index"
          ? " · local_index"
          : "";
      return [
        "    <item>",
        `      <title>${escapeXml(title)}</title>`,
        `      <link>${escapeXml(safeLink)}</link>`,
        `      <guid isPermaLink="true">${escapeXml(safeFeedLink(r.canonicalUrl, safeLink))}</guid>`,
        `      <description>${escapeXml(`[${r.engines.join(", ")}${provTag}] ${desc}`)}</description>`,
        validPub ? `      ${validPub}` : "",
        cats ? `      ${cats}` : "",
        "    </item>",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<rss version="2.0">',
    "  <channel>",
    `    <title>fanoutJS Search: ${escapeXml(clipStr(res.query, 80))}</title>`,
    `    <link>https://localhost/fanout?q=${encodeURIComponent(clipStr(res.query, 60))}</link>`,
    `    <description>Zero-key RRF fused search results for "${escapeXml(clipStr(res.query, 80))}"</description>`,
    `    <lastBuildDate>${escapeXml(pubDate)}</lastBuildDate>`,
    itemsXml,
    "  </channel>",
    "</rss>",
  ]
    .filter(Boolean)
    .join("\n");
}

function formatSearchRss(res: Omit<WebSearchResponse, "format" | "formattedOutput">): string {
  const full = buildSearchRssXml(res, res.results);
  if (res.maxOutputTokens === undefined || estimateTokens(full) <= res.maxOutputTokens) {
    return full;
  }
  const maxChars = Math.floor(res.maxOutputTokens * CHARS_PER_TOKEN);
  for (const compact of [false, true]) {
    for (const cap of [260, 100, 32, 16]) {
      for (let n = res.results.length; n >= 1; n--) {
        const candidate = buildSearchRssXml(res, res.results.slice(0, n), cap, compact);
        if (candidate.length <= maxChars) return candidate;
      }
    }
  }

  // RSS 2.0 specification requires <title>, <link>, and <description> inside <channel>.
  // Never emit malformed XML or an empty/incomplete <channel>.
  const specValidNoticeFeeds = [
    `<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>fanoutJS: ${escapeXml(
      clipStr(res.query, 32)
    )}</title><link>https://localhost/fanout</link><description>Output token budget insufficient for RSS items.</description></channel></rss>`,
    `<rss version="2.0"><channel><title>fanoutJS</title><link>https://localhost/</link><description>Budget insufficient for RSS items.</description></channel></rss>`,
  ];
  for (const feed of specValidNoticeFeeds) {
    if (feed.length <= maxChars) return feed;
  }
  return throwInsufficientBudget("RSS 2.0", res.maxOutputTokens);
}

function buildSearchHtmlDoc(
  res: Omit<WebSearchResponse, "format" | "formattedOutput">,
  items: FusedSearchHit[],
  descCap?: number
): string {
  const cardsHtml = items
    .map((r, idx) => {
      const safeHref = safeHtmlHref(r.url);
      const badges = r.engines
        .map((e) => `<span class="engine-pill">${escapeHtml(e)}</span>`)
        .join(" ");
      const rawDesc = r.compressedExcerpt || r.snippet;
      const excerpt = escapeHtml(descCap !== undefined ? clipStr(rawDesc, descCap) : rawDesc);
      const title = escapeHtml(
        descCap !== undefined ? clipStr(r.title, Math.max(24, descCap)) : r.title
      );
      const provHtml =
        r.liveFetchStatus === "removed"
          ? ` · <span class="prov-warn">Live page removed (web snippet only)</span>`
          : r.excerptSource === "local_index_fallback"
          ? ` · <span class="prov-warn">Offline saved copy</span>`
          : r.excerptSource === "local_index"
          ? ` · <span class="engine-pill">offline</span>`
          : "";
      return [
        `<article class="hit" data-rank="${idx + 1}">`,
        `  <h3><a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">[${
          idx + 1
        }] ${title}</a></h3>`,
        `  <div class="meta"><code>${escapeHtml(safeHref)}</code> · Score ${r.combinedScore.toFixed(
          4
        )} · ${badges}${provHtml}</div>`,
        `  <p>${excerpt}</p>`,
        `</article>`,
      ].join("\n");
    })
    .join("\n");

  const warningsHtml =
    res.warnings && res.warnings.length > 0 && descCap === undefined
      ? `<div class="warnings">${res.warnings
          .map((w) => `<p><strong>Warning:</strong> ${escapeHtml(w)}</p>`)
          .join("")}</div>`
      : "";

  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>fanoutJS: ${escapeHtml(clipStr(res.query, 80))}</title>`,
    "<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:880px;margin:2rem auto;padding:0 1rem;line-height:1.55;color:#111827} .hit{border-bottom:1px solid #e5e7eb;padding:1rem 0} .hit h3{margin:0 0 .3rem;font-size:1.08rem} .meta{font-size:.82rem;color:#4b5563;margin-bottom:.4rem} .engine-pill{background:#eef2ff;color:#3730a3;border-radius:999px;padding:1px 8px;font-size:.75rem} .prov-warn{color:#9a3412;font-weight:600} .warnings{background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:.5rem .75rem;margin:.75rem 0;font-size:.85rem;color:#9a3412}</style>",
    "</head><body>",
    `<h1>fanoutJS Results: ${escapeHtml(clipStr(res.query, 80))}</h1>`,
    `<p><strong>${res.results.length}</strong> fused results across <strong>${res.enginesUsed.length}</strong> zero-key engines in ${res.elapsedMs}ms · Token savings: ${res.tokenSavingsPct}%</p>`,
    warningsHtml,
    cardsHtml,
    "</body></html>",
  ].join("\n");
}

function formatSearchHtml(res: Omit<WebSearchResponse, "format" | "formattedOutput">): string {
  const full = buildSearchHtmlDoc(res, res.results);
  if (res.maxOutputTokens === undefined || estimateTokens(full) <= res.maxOutputTokens) {
    return full;
  }
  const maxChars = Math.floor(res.maxOutputTokens * CHARS_PER_TOKEN);
  for (const cap of [260, 100, 32]) {
    for (let n = res.results.length; n >= 1; n--) {
      const candidate = buildSearchHtmlDoc(res, res.results.slice(0, n), cap);
      if (candidate.length <= maxChars) return candidate;
    }
  }
  const validHtmlNotice =
    "<!doctype html><html><head><title>fanoutJS</title></head><body><p>Budget insufficient.</p></body></html>";
  if (validHtmlNotice.length <= maxChars) return validHtmlNotice;
  return throwInsufficientBudget("HTML", res.maxOutputTokens);
}

function cleanSearchPayloadForExport(
  res: Omit<WebSearchResponse, "format" | "formattedOutput"> &
    Partial<Pick<WebSearchResponse, "format" | "formattedOutput">>
): Omit<WebSearchResponse, "format" | "formattedOutput"> {
  const {
    formattedOutput: _fo,
    format: _fmt,
    ...rest
  } = res as Omit<WebSearchResponse, "format" | "formattedOutput"> &
    Partial<Pick<WebSearchResponse, "format" | "formattedOutput">> & {
      _deepReadDeps?: unknown;
    };
  delete (rest as { _deepReadDeps?: unknown })._deepReadDeps;
  return rest;
}

export function exportSearchResponseWithMetrics(
  res: Omit<WebSearchResponse, "format" | "formattedOutput"> &
    Partial<Pick<WebSearchResponse, "format" | "formattedOutput">>,
  format: ExportFormat
): {
  formattedOutput: string;
  estimatedRawTokens: number;
  estimatedCompressedTokens: number;
  tokenSavingsPct: number;
} {
  const cleanData = cleanSearchPayloadForExport(res);
  if (format === "json") {
    return computeSearchJsonWithStableMetrics(cleanData);
  }

  let curr = { ...cleanData };
  let formatted = "";
  let tok = 0;
  let raw = cleanData.estimatedRawTokens;
  let pct = 0;

  for (let iter = 0; iter < 4; iter++) {
    formatted = exportSearchResponse(curr, format);
    tok = estimateTokens(formatted);
    raw = Math.max(cleanData.estimatedRawTokens, tok);
    pct = raw > 0 ? Math.max(0, Math.round(((raw - tok) / raw) * 100)) : 0;
    if (
      curr.estimatedCompressedTokens === tok &&
      curr.estimatedRawTokens === raw &&
      curr.tokenSavingsPct === pct
    ) {
      break;
    }
    curr = {
      ...curr,
      estimatedRawTokens: raw,
      estimatedCompressedTokens: tok,
      tokenSavingsPct: pct,
    };
  }

  return {
    formattedOutput: formatted,
    estimatedRawTokens: raw,
    estimatedCompressedTokens: tok,
    tokenSavingsPct: pct,
  };
}

/**
 * Exports a `WebSearchResponse` in `html`, `json`, `csv`, `rss`, or `markdown`.
 */
export function exportSearchResponse(
  res: Omit<WebSearchResponse, "format" | "formattedOutput"> &
    Partial<Pick<WebSearchResponse, "format" | "formattedOutput">>,
  format: ExportFormat
): string {
  const cleanData = cleanSearchPayloadForExport(res);
  switch (format) {
    case "json":
      return formatSearchJson(cleanData);
    case "csv":
      return formatSearchCsv(cleanData);
    case "rss":
      return formatSearchRss(cleanData);
    case "html":
      return formatSearchHtml(cleanData);
    case "markdown":
    default:
      if (cleanData.maxOutputTokens !== undefined) {
        return formatBudgetedSearchMarkdown(cleanData, cleanData.maxOutputTokens);
      }
      return formatUnbudgetedSearchMarkdown(cleanData);
  }
}

/**
 * Exports a `FetchedDocument` (`web_fetch`) in `html`, `json`, `csv`, `rss`, or `markdown`.
 */
export function exportFetchedDocument(doc: FetchedDocument, format: ExportFormat): string {
  const { formattedOutput: _fo, ...cleanDoc } = doc;
  const activeMd = cleanDoc.compressedMarkdown ?? cleanDoc.markdown;
  const budgetTokens = cleanDoc.maxOutputTokens;
  const maxChars =
    budgetTokens !== undefined ? Math.floor(budgetTokens * CHARS_PER_TOKEN) : undefined;
  const safeDocUrl = safeFeedLink(cleanDoc.finalUrl, "https://localhost/");
  const safeDocHref = safeHtmlHref(cleanDoc.finalUrl);

  switch (format) {
    case "json":
      return formatDocumentJson(cleanDoc);

    case "csv": {
      const header =
        "url,final_url,title,site_name,byline,published_time,extraction_method,estimated_tokens,markdown";
      const buildCsv = (mdBody: string) =>
        `${header}\n${[
          escapeCsvCell(safeFeedLink(cleanDoc.url, "")),
          escapeCsvCell(safeDocUrl),
          escapeCsvCell(cleanDoc.title),
          escapeCsvCell(cleanDoc.siteName),
          escapeCsvCell(cleanDoc.byline),
          escapeCsvCell(cleanDoc.publishedTime),
          escapeCsvCell(cleanDoc.extractionMethod),
          cleanDoc.compressedTokens ?? cleanDoc.estimatedTokens,
          escapeCsvCell(mdBody),
        ].join(",")}`;

      const full = buildCsv(activeMd);
      if (maxChars === undefined || full.length <= maxChars) return full;

      const emptyLen = buildCsv("").length;
      if (emptyLen + 8 <= maxChars) {
        let allow = maxChars - emptyLen;
        while (allow >= 0) {
          const cand = buildCsv(clipStr(activeMd, allow));
          if (cand.length <= maxChars) return cand;
          allow -= Math.max(4, cand.length - maxChars);
        }
      }
      const fallbacks = [
        "status,message\nbudget_exceeded,Output token budget insufficient",
        "status\nbudget_exceeded",
      ];
      for (const fb of fallbacks) {
        if (fb.length <= maxChars) return fb;
      }
      return throwInsufficientBudget("CSV", budgetTokens!);
    }

    case "rss": {
      const pubDate = new Date(cleanDoc.fetchedAt).toUTCString();
      const buildRss = (mdBody: string) =>
        [
          '<?xml version="1.0" encoding="UTF-8"?>',
          '<rss version="2.0">',
          "  <channel>",
          `    <title>${escapeXml(clipStr(cleanDoc.title, 80))}</title>`,
          `    <link>${escapeXml(safeDocUrl)}</link>`,
          `    <description>${escapeXml(clipStr(cleanDoc.excerpt || cleanDoc.title, 120))}</description>`,
          `    <lastBuildDate>${escapeXml(pubDate)}</lastBuildDate>`,
          "    <item>",
          `      <title>${escapeXml(clipStr(cleanDoc.title, 80))}</title>`,
          `      <link>${escapeXml(safeDocUrl)}</link>`,
          `      <guid isPermaLink="true">${escapeXml(safeDocUrl)}</guid>`,
          `      <description>${escapeXml(mdBody)}</description>`,
          "    </item>",
          "  </channel>",
          "</rss>",
        ].join("\n");

      const full = buildRss(activeMd);
      if (maxChars === undefined || full.length <= maxChars) return full;

      const emptyLen = buildRss("").length;
      if (emptyLen + 8 <= maxChars) {
        let allow = maxChars - emptyLen;
        while (allow >= 0) {
          const cand = buildRss(clipStr(activeMd, allow));
          if (cand.length <= maxChars) return cand;
          allow -= Math.max(4, cand.length - maxChars);
        }
      }
      const buildCompactDocRss = (mdBody: string) =>
        `<rss version="2.0"><channel><title>${escapeXml(
          clipStr(cleanDoc.title || "fanoutJS", 40)
        )}</title><link>${escapeXml(safeDocUrl)}</link><description>${escapeXml(
          clipStr(cleanDoc.excerpt || cleanDoc.title || "Document", 48)
        )}</description><item><title>${escapeXml(
          clipStr(cleanDoc.title || "Document", 40)
        )}</title><link>${escapeXml(safeDocUrl)}</link><description>${escapeXml(
          mdBody
        )}</description></item></channel></rss>`;
      const compactEmptyLen = buildCompactDocRss("").length;
      if (compactEmptyLen + 8 <= maxChars) {
        let allow = maxChars - compactEmptyLen;
        while (allow >= 0) {
          const cand = buildCompactDocRss(clipStr(activeMd, allow));
          if (cand.length <= maxChars) return cand;
          allow -= Math.max(4, cand.length - maxChars);
        }
      }
      const specValidNoticeFeeds = [
        `<rss version="2.0"><channel><title>${escapeXml(
          clipStr(cleanDoc.title || "fanoutJS", 28)
        )}</title><link>${escapeXml(
          safeDocUrl
        )}</link><description>Budget insufficient for RSS items.</description></channel></rss>`,
        `<rss version="2.0"><channel><title>fanoutJS</title><link>https://localhost/</link><description>Budget insufficient for RSS items.</description></channel></rss>`,
      ];
      for (const fb of specValidNoticeFeeds) {
        if (fb.length <= maxChars) return fb;
      }
      return throwInsufficientBudget("RSS 2.0", budgetTokens!);
    }

    case "html": {
      const buildHtml = (mdBody: string) =>
        [
          "<!doctype html>",
          '<html lang="en"><head><meta charset="utf-8">',
          `<title>${escapeHtml(clipStr(cleanDoc.title, 80))}</title>`,
          "<style>body{font-family:system-ui,-apple-system,sans-serif;max-width:820px;margin:2rem auto;padding:0 1rem;line-height:1.6} pre{white-space:pre-wrap;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;padding:1rem}</style>",
          "</head><body>",
          `<h1>${escapeHtml(clipStr(cleanDoc.title, 80))}</h1>`,
          `<p><a href="${escapeHtml(safeDocHref)}">${escapeHtml(
            safeDocHref
          )}</a> · ${escapeHtml(cleanDoc.extractionMethod)} · ~${
            cleanDoc.compressedTokens ?? cleanDoc.estimatedTokens
          } tokens</p>`,
          `<pre>${escapeHtml(mdBody)}</pre>`,
          "</body></html>",
        ].join("\n");

      const full = buildHtml(activeMd);
      if (maxChars === undefined || full.length <= maxChars) return full;

      const emptyLen = buildHtml("").length;
      if (emptyLen + 8 <= maxChars) {
        let allow = maxChars - emptyLen;
        while (allow >= 0) {
          const cand = buildHtml(clipStr(activeMd, allow));
          if (cand.length <= maxChars) return cand;
          allow -= Math.max(4, cand.length - maxChars);
        }
      }
      const validHtmlNotice =
        "<!doctype html><html><head><title>fanoutJS</title></head><body><p>Budget insufficient.</p></body></html>";
      if (validHtmlNotice.length <= maxChars) return validHtmlNotice;
      return throwInsufficientBudget("HTML", budgetTokens!);
    }

    case "markdown":
    default:
      return budgetTokens !== undefined
        ? truncateTextToTokenBudget(activeMd, budgetTokens)
        : activeMd;
  }
}
