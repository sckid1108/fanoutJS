import { Readability } from "@mozilla/readability";
import { normalizePublicHttpUrl } from "../security/ssrf-guard.js";
import { sliceToCodePointBoundary } from "../ranker/compressor.js";
import type { DomParserProvider, FetchedImage } from "../types.js";

export interface ReadabilityExtraction {
  title: string;
  byline: string | null;
  siteName: string | null;
  publishedTime: string | null;
  lang: string | null;
  excerpt: string;
  cleanHtml: string;
  textContent: string;
  images: FetchedImage[];
  limited?: boolean;
  method: "readability" | "semantic-fallback";
}

const NOISE_SELECTORS = [
  "script",
  "style",
  "noscript",
  "template",
  "svg",
  "canvas",
  "iframe",
  "form[role='search']",
  "nav",
  "footer",
  "[aria-hidden='true']",
  ".cookie-banner",
  "#cookie-banner",
  "[id*='cookie-consent']",
  "[class*='cookie-consent']",
  ".ad",
  ".ads",
  ".advertisement",
  "[data-nosnippet]",
].join(",");

const SEMANTIC_MAIN_SELECTORS = [
  "article",
  "main",
  "[role='main']",
  ".markdown-body",
  "#mw-content-text",
  ".doc-content",
  ".prose",
  "#content",
];

function resolveUrlSafe(raw: string | null, baseUrl: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (
    !trimmed ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("javascript:") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("tel:") ||
    trimmed.startsWith("data:")
  ) {
    return trimmed;
  }
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return trimmed;
  }
}

const LAZY_IMAGE_ATTRS = [
  "data-hi-res-src",
  "data-zoom-image",
  "data-full-src",
  "data-original",
  "data-lazy-src",
  "data-src",
  "data-actualsrc",
  "data-url",
];

const IMAGE_SKIP_ANCESTOR_SELECTOR = NOISE_SELECTORS + ", aside, [hidden]";

const TRACKER_IMAGE_HOSTS = [
  "doubleclick.net",
  "google-analytics.com",
  "googletagmanager.com",
  "googleadservices.com",
  "sb.scorecardresearch.com",
  "bat.bing.com",
  "pixel.quantserve.com",
  "mc.yandex.ru",
  "px.ads.linkedin.com",
  "analytics.twitter.com",
];

function isPlaceholderImageUrl(raw: string | null | undefined): boolean {
  if (!raw) return true;
  const trimmed = raw.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith("data:") ||
    lower.startsWith("blob:") ||
    lower.startsWith("javascript:") ||
    lower.startsWith("about:") ||
    lower.startsWith("#")
  ) {
    return true;
  }
  return /(?:^|\/)(?:1x1|pixel|spacer|blank|transparent|clear|placeholder|loading|spinner)\.(?:gif|png|jpg|jpeg|webp|svg)(?:[?#]|$)/i.test(
    lower
  );
}

function resolveHttpImageUrl(raw: string | null | undefined, baseUrl: string): string | null {
  if (!raw || isPlaceholderImageUrl(raw)) return null;
  const trimmed = raw.trim();
  if (trimmed.length > 8192) return null;
  try {
    const url = normalizePublicHttpUrl(new URL(trimmed, baseUrl).href);
    if (!url || url.length > 8192 || isJunkOrTrackerImage(url)) return null;
    return url;
  } catch {
    return null;
  }
}

/**
 * Parses an HTML `srcset` attribute (handling commas inside URLs such as Cloudinary transforms)
 * and selects the best valid HTTP(S) candidate, preferring a high-resolution width up to 2400w.
 */
function parseBestSrcsetUrl(srcset: string | null | undefined, baseUrl: string): string | null {
  if (!srcset || srcset.length > 65536 || !srcset.trim()) return null;
  const len = srcset.length;
  let pos = 0;
  const candidates: Array<{ url: string; width?: number; density?: number }> = [];

  const isSpace = (ch: string): boolean => ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";

  while (pos < len && candidates.length < 128) {
    while (pos < len && (isSpace(srcset[pos]) || srcset[pos] === ",")) pos += 1;
    if (pos >= len) break;

    const urlStart = pos;
    while (pos < len && !isSpace(srcset[pos])) pos += 1;
    let rawUrl = srcset.slice(urlStart, pos);

    let descriptor = "";
    if (rawUrl.endsWith(",")) {
      let end = pos;
      while (end > urlStart && srcset[end - 1] === ",") end--;
      rawUrl = srcset.slice(urlStart, end);
    } else {
      while (pos < len && isSpace(srcset[pos])) pos += 1;
      const descStart = pos;
      let inParens = 0;
      while (pos < len) {
        const ch = srcset[pos];
        if (ch === "(") {
          inParens += 1;
        } else if (ch === ")" && inParens > 0) {
          inParens -= 1;
        } else if (ch === "," && inParens === 0) {
          pos += 1;
          break;
        }
        pos += 1;
      }
      descriptor = srcset.slice(descStart, pos).replace(/,$/, "").trim();
    }

    const validUrl = resolveHttpImageUrl(rawUrl, baseUrl);
    if (!validUrl) continue;

    let width: number | undefined;
    let density: number | undefined;
    const wMatch = descriptor.match(/^(\d+)w$/i);
    const xMatch = descriptor.match(/^(\d+(?:\.\d+)?)x$/i);
    if (wMatch) {
      width = Number.parseInt(wMatch[1], 10);
    } else if (xMatch) {
      density = Number.parseFloat(xMatch[1]);
    }
    if (descriptor && !(Number.isFinite(width ?? density) && (width ?? density ?? 0) > 0)) continue;
    candidates.push({ url: validUrl, width, density });
  }

  if (candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0].url;

  const widthCandidates = candidates.filter((c) => typeof c.width === "number" && c.width > 0);
  if (widthCandidates.length > 0) {
    const reasonable = widthCandidates.filter((c) => c.width! <= 2400);
    if (reasonable.length > 0) {
      reasonable.sort((a, b) => b.width! - a.width!);
      return reasonable[0].url;
    }
    widthCandidates.sort((a, b) => a.width! - b.width!);
    return widthCandidates[0].url;
  }

  const densityCandidates = candidates.filter((c) => typeof c.density === "number" && c.density > 0);
  if (densityCandidates.length > 0) {
    const reasonable = densityCandidates.filter((c) => c.density! <= 3);
    if (reasonable.length > 0) {
      reasonable.sort((a, b) => b.density! - a.density!);
      return reasonable[0].url;
    }
    densityCandidates.sort((a, b) => a.density! - b.density!);
    return densityCandidates[0].url;
  }

  return candidates[candidates.length - 1].url;
}

function parsePositiveDimension(el: Element, attr: "width" | "height"): number | undefined {
  const rawAttr = el.getAttribute(attr)?.trim();
  if (rawAttr && /^\d+(?:\.\d+)?(?:px)?$/i.test(rawAttr)) {
    const n = Math.round(Number.parseFloat(rawAttr));
    if (Number.isFinite(n) && n > 0 && n <= 20000) return n;
  }
  const style = el.getAttribute("style");
  if (style) {
    const re = new RegExp(`(?:^|;)\\s*${attr}\\s*:\\s*(\\d+(?:\\.\\d+)?)px`, "i");
    const m = style.match(re);
    if (m) {
      const n = Math.round(Number.parseFloat(m[1]));
      if (Number.isFinite(n) && n > 0 && n <= 20000) return n;
    }
  }
  return undefined;
}

function resolveImgCandidate(
  imgEl: Element,
  effectiveBase: string
): { url: string; source: "img" | "picture" } | null {
  for (const attr of LAZY_IMAGE_ATTRS) {
    const valid = resolveHttpImageUrl(imgEl.getAttribute(attr), effectiveBase);
    if (valid) return { url: valid, source: "img" };
  }

  const dataSrcsetUrl = parseBestSrcsetUrl(imgEl.getAttribute("data-srcset"), effectiveBase);
  if (dataSrcsetUrl) return { url: dataSrcsetUrl, source: "img" };

  const parent = imgEl.parentElement;
  if (parent && parent.tagName?.toLowerCase() === "picture") {
    const sources = Array.from(parent.querySelectorAll("source"));
    // Prefer widely compatible raster types (jpeg/png/webp/untyped) before exotic ones
    sources.sort((a, b) => {
      const rank = (el: Element): number => {
        const t = (el.getAttribute("type") ?? "").toLowerCase();
        if (!t || t.includes("jpeg") || t.includes("jpg") || t.includes("png") || t.includes("webp")) {
          return 0;
        }
        return 1;
      };
      return rank(a) - rank(b);
    });
    for (const sourceEl of sources) {
      const picUrl =
        parseBestSrcsetUrl(sourceEl.getAttribute("data-srcset"), effectiveBase) ??
        parseBestSrcsetUrl(sourceEl.getAttribute("srcset"), effectiveBase);
      if (picUrl) return { url: picUrl, source: "picture" };
    }
  }

  const srcsetUrl = parseBestSrcsetUrl(imgEl.getAttribute("srcset"), effectiveBase);
  if (srcsetUrl) return { url: srcsetUrl, source: "img" };

  const srcUrl = resolveHttpImageUrl(imgEl.getAttribute("src"), effectiveBase);
  if (srcUrl) return { url: srcUrl, source: "img" };

  return null;
}

export function isJunkOrTrackerImage(
  url: string,
  el?: Element | null,
  dims?: { width?: number; height?: number }
): boolean {
  if (el) {
    const ariaHidden = el.getAttribute("aria-hidden")?.trim().toLowerCase();
    const role = el.getAttribute("role")?.trim().toLowerCase();
    if (ariaHidden === "true" || role === "presentation") return true;
  }

  const w = dims?.width;
  const h = dims?.height;
  if ((w !== undefined && w <= 24) || (h !== undefined && h <= 24)) return true;
  if (w !== undefined && h !== undefined && w < 48 && h < 48) return true;

  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return true;
  }

  if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return true;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.toLowerCase();
  const full = `${path}${parsed.search.toLowerCase()}`;

  for (const tracker of TRACKER_IMAGE_HOSTS) {
    if (host === tracker || host.endsWith(`.${tracker}`)) return true;
  }
  if (host.includes("adservice.google.")) return true;
  if ((host === "facebook.com" || host.endsWith(".facebook.com")) && path === "/tr") return true;
  if (host === "t.co" && path.startsWith("/i/adsct")) return true;

  if (/\.(?:ico|cur)(?:$|\?)/i.test(full) || /(?:^|\/)favicon(?:[.-]|$)/i.test(path)) {
    return true;
  }
  if (
    /(?:^|\/)(?:1x1|pixel|spacer|blank|transparent|clear|beacon|tracking|stat)\.(?:gif|png|jpg|jpeg|webp|svg)$/i.test(
      path
    )
  ) {
    return true;
  }
  if (path.endsWith(".svg")) {
    if (
      /(?:icon|logo|badge|sprite|emoji|arrow|chevron|social|spinner|loader|star|check|close|menu|search|share|avatar)/i.test(
        path
      ) ||
      (w !== undefined && w < 64) ||
      (h !== undefined && h < 64)
    ) {
      return true;
    }
  }

  return false;
}

function getEffectiveBaseUrl(doc: Document, baseUrl: string): string {
  const baseHref = doc.querySelector("base[href]")?.getAttribute("href") ?? null;
  return baseHref ? resolveUrlSafe(baseHref, baseUrl) ?? baseUrl : baseUrl;
}

function absolutizeDocumentUrls(doc: Document, baseUrl: string, includeImages: boolean): void {
  const effectiveBase = getEffectiveBaseUrl(doc, baseUrl);

  doc.querySelectorAll("a[href]").forEach((el) => {
    const abs = resolveUrlSafe(el.getAttribute("href"), effectiveBase);
    if (abs) el.setAttribute("href", abs);
  });

  if (!includeImages) return;
  doc.querySelectorAll("img[src]").forEach(el => {
    const url = resolveHttpImageUrl(el.getAttribute("src"), effectiveBase);
    if (url) el.setAttribute("src", url);
    else el.removeAttribute("src");
  });
}

function extractImageAlt(imgEl: Element): string | undefined {
  const raw =
    imgEl.getAttribute("alt")?.trim() ||
    imgEl.getAttribute("title")?.trim() ||
    imgEl.getAttribute("aria-label")?.trim() ||
    (() => {
      let cur = imgEl.parentElement;
      for (let depth = 0; cur && depth < 3; depth++) {
        if (cur.tagName?.toLowerCase() === "figure") {
          return cur.querySelector("figcaption")?.textContent?.trim() || "";
        }
        cur = cur.parentElement;
      }
      return "";
    })();
  if (!raw) return undefined;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return undefined;
  return sliceToCodePointBoundary(cleaned, 140);
}

function isInsideSkippedImageContainer(el: Element): boolean {
  return Boolean(el.closest(IMAGE_SKIP_ANCESTOR_SELECTOR));
}

function extractPageImages(doc: Document, baseUrl: string, maxImages = 24): FetchedImage[] {
  const effectiveBase = getEffectiveBaseUrl(doc, baseUrl);
  const byKey = new Map<string, FetchedImage>();
  const ordered: FetchedImage[] = [];

  const dedupeKey = (url: string): string => {
    try {
      const u = new URL(url);
      u.hash = "";
      // The same Commons file often appears at different resolutions in metadata and body.
      if (/^(?:thumb|upload)\.wikimedia\.org$/.test(u.hostname) &&
          u.pathname.includes("/thumb/") && /\/\d+px-[^/]+$/.test(u.pathname)) {
        return "wikimedia:" + u.pathname.slice(0, u.pathname.lastIndexOf("/"));
      }
      return u.href;
    } catch {
      return url;
    }
  };

  const upsert = (entry: FetchedImage): void => {
    const key = dedupeKey(entry.url);
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.alt && entry.alt) existing.alt = entry.alt;
      if (existing.url !== entry.url) return;
      if (!existing.width && entry.width) existing.width = entry.width;
      if (!existing.height && entry.height) existing.height = entry.height;
      return;
    }
    if (ordered.length >= maxImages) return;
    byKey.set(key, entry);
    ordered.push(entry);
  };

  // Structured properties describe the preceding image of the same metadata family.
  const current = new Map<string, FetchedImage>();
  for (const meta of doc.querySelectorAll("meta[property], meta[name], link[rel='image_src']")) {
    const key = (meta.getAttribute("property") || meta.getAttribute("name") || "").toLowerCase();
    const family = key.split(":")[0];
    const value = meta.getAttribute("content")?.trim();
    if (key === "og:image:alt" || key === "twitter:image:alt") {
      const entry = current.get(family);
      if (entry && value) entry.alt = sliceToCodePointBoundary(value.replace(/\s+/g, " "), 140);
      continue;
    }
    const link = meta.tagName.toLowerCase() === "link";
    if (!link && !/^(?:og:image(?::url|:secure_url)?|twitter:image(?::src)?|article:image)$/.test(key)) continue;
    current.delete(family);
    const url = resolveHttpImageUrl(link ? meta.getAttribute("href") : value, effectiveBase);
    if (!url) continue;
    upsert({url, source:"meta"});
    const saved = byKey.get(dedupeKey(url));
    if (saved) current.set(family, saved);
  }

  // 2. Content <img> and <picture> elements (semantic main containers prioritized before full body)
  const visitedImgs = new Set<Element>();
  const collectFromRoot = (root: Element | null | undefined): void => {
    if (!root || ordered.length >= maxImages) return;
    const imgs = root.querySelectorAll("img");
    for (let i = 0; i < imgs.length && ordered.length < maxImages; i++) {
      const imgEl = imgs[i];
      if (visitedImgs.has(imgEl)) continue;
      visitedImgs.add(imgEl);
      if (isInsideSkippedImageContainer(imgEl)) continue;
      const candidate = resolveImgCandidate(imgEl, effectiveBase);
      if (!candidate) continue;
      const width = parsePositiveDimension(imgEl, "width");
      const height = parsePositiveDimension(imgEl, "height");
      if (isJunkOrTrackerImage(candidate.url, imgEl, { width, height })) continue;
      const alt = extractImageAlt(imgEl);
      upsert({
        url: candidate.url,
        ...(alt ? { alt } : {}),
        ...(width ? { width } : {}),
        ...(height ? { height } : {}),
        source: candidate.source,
      });
    }
  };

  for (const sel of SEMANTIC_MAIN_SELECTORS) {
    collectFromRoot(doc.querySelector(sel));
  }
  collectFromRoot(doc.body ?? doc.documentElement);

  // Keep supporting graphics available, but prefer article photographs in short previews.
  const secondary = (image: FetchedImage): number =>
    Number(/(?:^https?:\/\/maps\.wikimedia\.org\/|[\/_.-](?:logo|status_iucn|map|distribution)[_.-]|\.svg(?:\.png)?(?:[?#]|$))/i.test(image.url));
  return ordered.sort((a, b) => secondary(a) - secondary(b));
}

function getMetaContent(doc: Document, names: string[]): string | null {
  for (const name of names) {
    const el =
      doc.querySelector(`meta[property="${name}"]`) ??
      doc.querySelector(`meta[name="${name}"]`);
    const val = el?.getAttribute("content")?.trim();
    if (val) return val;
  }
  return null;
}

/**
 * Extracts language hints from `data-lang`, `data-language`, `class`, or parent syntax wrappers
 * (e.g. GitHub `<div class="highlight-source-ts"><pre><code>`) BEFORE `@mozilla/readability` strips
 * attributes/wrappers, stamping a normalized `language-<lang>` class onto `<code>`/`<pre>` and
 * returning the preserved class list for Readability's `classesToPreserve`.
 */
function annotateAndCollectCodeLanguageClasses(doc: Document): string[] {
  const preserved = new Set<string>();

  doc.querySelectorAll("pre").forEach((preEl) => {
    const codeEls = Array.from(preEl.querySelectorAll("code"));
    const parentEl = preEl.parentElement;
    const rawHints: string[] = [];
    const collectHints = (el: Element | null | undefined): void => {
      if (!el) return;
      for (const attr of ["data-lang", "data-language", "class"]) {
        const val = el.getAttribute(attr)?.trim();
        if (val) rawHints.push(val);
      }
    };

    collectHints(preEl);
    for (const codeEl of codeEls) {
      collectHints(codeEl);
    }
    collectHints(parentEl);

    let detected = "";
    for (const hint of rawHints) {
      for (const token of hint.split(/\s+/)) {
        if (!token) continue;
        const prefixed = token.match(
          /^(?:language|lang|highlight-source|brush|hljs)-([a-zA-Z0-9_+#-]+)$/i
        );
        if (prefixed?.[1] && prefixed[1].toLowerCase() !== "plain") {
          detected = prefixed[1].toLowerCase();
          break;
        }
        if (
          /^(typescript|ts|javascript|js|python|py|rust|rs|go|bash|sh|shell|json|yaml|yml|html|css|sql|cpp|c|csharp|java|kotlin|swift|ruby|php|toml|xml)$/i.test(
            token
          )
        ) {
          detected = token.toLowerCase();
          break;
        }
      }
      if (detected) break;
    }

    if (detected) {
      const normalizedClass = `language-${detected}`;
      const targets = codeEls.length === 1 ? [preEl, codeEls[0]] : [preEl];
      for (const target of targets) {
        const existing = target.getAttribute("class") ?? "";
        if (!existing.split(/\s+/).includes(normalizedClass)) {
          target.setAttribute(
            "class",
            existing ? `${existing} ${normalizedClass}` : normalizedClass
          );
        }
      }
      preserved.add(normalizedClass);
    }
  });

  return Array.from(preserved);
}

const OPTIONAL_OR_VOID = new Set(("area base br col embed hr img input link meta param source track wbr " +
  "p li dt dd option optgroup tr td th thead tbody tfoot colgroup rt rp html head body").split(" "));

// Scan each tag once, without backtracking over names or treating raw script text as markup.
export function htmlComplexityExceeded(html: string): boolean {
  if (html.length > 2_000_000) return true;
  let depth = 0, tags = 0;
  const namePattern = /(\/?)([a-z][\w:-]*)/iy;
  for (let pos = 0; pos < html.length;) {
    const start = html.indexOf("<", pos);
    if (start < 0) break;
    pos = start + 1;
    if (html.startsWith("!--", pos)) {
      const end = html.indexOf("-->", pos + 3);
      if (end < 0) break;
      pos = end + 3;
      continue;
    }
    namePattern.lastIndex = pos;
    const match = namePattern.exec(html);
    if (!match) continue;
    const end = html.indexOf(">", namePattern.lastIndex);
    if (end < 0) break;
    pos = end + 1;
    if (++tags > 60_000) return true;
    const name = match[2].toLowerCase();
    if (!match[1] && /^(script|style|textarea|title)$/.test(name)) {
      const close = new RegExp("</" + name + "(?=[\\s/>])", "ig");
      close.lastIndex = pos;
      if (!close.exec(html)) break;
      pos = close.lastIndex;
    } else if (!OPTIONAL_OR_VOID.has(name) && html[end - 1] !== "/") {
      if (match[1]) depth = Math.max(0, depth - 1);
      else if (++depth > 180) return true;
    }
  }
  return false;
}

// Validate actual nesting too. HTML parsers can insert missing end tags and implicit elements.
export function parseBoundedHtml(raw: string, dom: DomParserProvider): Document | undefined {
  if (htmlComplexityExceeded(raw)) return;
  const doc = dom.parseHtml(raw);
  const stack: Array<[Element, number]> = doc.documentElement ? [[doc.documentElement, 0]] : [];
  let count = 0;
  while (stack.length) {
    const [node, depth] = stack.pop()!;
    if (depth > 180 || ++count > 30_000) return;
    for (let child = node.firstElementChild; child; child = child.nextElementSibling) {
      if (stack.length + count >= 30_000) return;
      stack.push([child, depth + 1]);
    }
  }
  return doc;
}

function boundedText(html: string, url: string): ReadabilityExtraction {
  const fragment = html.slice(0, 400000);
  const start = fragment.search(/<(?:body|main|article)\b/i);
  const text = fragment.slice(Math.max(0, start)).replace(/<(script|style|noscript|template|svg)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ")
    .replace(/<[^<>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 32000);
  const title = fragment.match(/<title\b[^<>]{0,200}>([^<]{1,500})</i)?.[1].replace(/\s+/g, " ").trim();
  return { title: title || url, byline: null, siteName: null, publishedTime: null, lang: null,
    excerpt: text.slice(0,240), textContent: text, cleanHtml: "", images: [], method: "semantic-fallback", limited: true };
}

export function extractReadableHtml(
  rawHtml: string,
  finalUrl: string,
  dom: DomParserProvider,
  charThreshold = 220,
  includeImages = true
): ReadabilityExtraction {
  const doc = parseBoundedHtml(rawHtml, dom);
  if (!doc) return boundedText(rawHtml, finalUrl);
  absolutizeDocumentUrls(doc, finalUrl, includeImages);
  const extractedImages = includeImages ? extractPageImages(doc, finalUrl) : [];
  const preservedCodeClasses = annotateAndCollectCodeLanguageClasses(doc);

  const metaTitle =
    getMetaContent(doc, ["og:title", "twitter:title"]) ??
    doc.querySelector("title")?.textContent?.trim() ??
    doc.querySelector("h1")?.textContent?.trim() ??
    finalUrl;

  const metaByline = getMetaContent(doc, ["author", "article:author", "twitter:creator"]);
  const metaSiteName = getMetaContent(doc, ["og:site_name", "application-name"]);
  const metaPublished =
    getMetaContent(doc, [
      "article:published_time",
      "og:published_time",
      "pubdate",
      "publishdate",
      "date",
    ]) ??
    doc.querySelector("time[datetime]")?.getAttribute("datetime")?.trim() ??
    null;
  const metaDescription = getMetaContent(doc, ["description", "og:description"]) ?? "";
  const docLang = doc.documentElement?.getAttribute("lang")?.trim() ?? null;

  // Prepare clean semantic fallback tree with preserved code language classes
  const fallbackDoc = dom.parseHtml(rawHtml);
  absolutizeDocumentUrls(fallbackDoc, finalUrl, includeImages);
  annotateAndCollectCodeLanguageClasses(fallbackDoc);
  fallbackDoc.querySelectorAll(NOISE_SELECTORS).forEach((n) => n.remove());

  let semanticRoot: Element | null = null;
  for (const sel of SEMANTIC_MAIN_SELECTORS) {
    const candidate = fallbackDoc.querySelector(sel);
    if (candidate && (candidate.textContent?.trim().length ?? 0) >= 80) {
      semanticRoot = candidate;
      break;
    }
  }
  if (!semanticRoot) {
    semanticRoot = fallbackDoc.body ?? fallbackDoc.documentElement;
  }

  const semanticTablesCount = semanticRoot?.querySelectorAll("table").length ?? 0;
  const semanticPreCount = semanticRoot?.querySelectorAll("pre").length ?? 0;

  let parsed: ReturnType<Readability["parse"]> = null;
  try {
    doc.querySelectorAll("script, style, noscript, svg, template").forEach((n) => n.remove());
    const reader = new Readability(doc, {
      charThreshold,
      classesToPreserve: preservedCodeClasses,
    });
    parsed = reader.parse();
  } catch {
    parsed = null;
  }

  let useReadability = Boolean(
    parsed && parsed.content && (parsed.textContent ?? "").trim().length >= 80
  );
  if (useReadability && parsed?.content && (semanticTablesCount > 0 || semanticPreCount > 1)) {
    const checkDoc = dom.parseHtml(parsed.content);
    const keptTables = checkDoc.querySelectorAll("table").length;
    const keptPre = checkDoc.querySelectorAll("pre").length;
    if (
      (semanticTablesCount > 0 && keptTables === 0) ||
      (semanticPreCount >= 2 && keptPre === 0)
    ) {
      useReadability = false;
    }
  }

  if (useReadability && parsed && parsed.content) {
    const text = (parsed.textContent ?? "").replace(/\s+/g, " ").trim();
    return {
      title: parsed.title?.trim() || metaTitle,
      byline: parsed.byline?.trim() || metaByline,
      siteName: parsed.siteName?.trim() || metaSiteName,
      publishedTime: parsed.publishedTime?.trim() || metaPublished,
      lang: parsed.lang?.trim() || docLang,
      excerpt:
        parsed.excerpt?.trim() ||
        metaDescription ||
        sliceToCodePointBoundary(text, 240),
      cleanHtml: parsed.content,
      textContent: text,
      images: extractedImages,
      method: "readability",
    };
  }

  const fallbackHtml = semanticRoot?.innerHTML ?? "";
  const fallbackText = (semanticRoot?.textContent ?? "").replace(/\s+/g, " ").trim();

  return {
    title: metaTitle,
    byline: metaByline,
    siteName: metaSiteName,
    publishedTime: metaPublished,
    lang: docLang,
    excerpt: metaDescription || sliceToCodePointBoundary(fallbackText, 240),
    cleanHtml: fallbackHtml,
    textContent: fallbackText,
    images: extractedImages,
    method: "semantic-fallback",
  };
}
