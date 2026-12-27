import { Readability } from "@mozilla/readability";
import { sliceToCodePointBoundary } from "../ranker/compressor.js";
import type { DomParserProvider } from "../types.js";

export interface ReadabilityExtraction {
  title: string;
  byline: string | null;
  siteName: string | null;
  publishedTime: string | null;
  lang: string | null;
  excerpt: string;
  cleanHtml: string;
  textContent: string;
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

function absolutizeDocumentUrls(doc: Document, baseUrl: string): void {
  const baseHref = doc.querySelector("base[href]")?.getAttribute("href") ?? null;
  const effectiveBase = baseHref ? resolveUrlSafe(baseHref, baseUrl) ?? baseUrl : baseUrl;

  doc.querySelectorAll("a[href]").forEach((el) => {
    const abs = resolveUrlSafe(el.getAttribute("href"), effectiveBase);
    if (abs) el.setAttribute("href", abs);
  });

  doc.querySelectorAll("img[src]").forEach((el) => {
    const abs = resolveUrlSafe(el.getAttribute("src"), effectiveBase);
    if (abs) el.setAttribute("src", abs);
  });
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

// Bound work before building either DOM and recheck the actual tree before Readability.
export function htmlComplexityExceeded(html: string): boolean {
  if (html.length > 2_000_000) return true;
  let depth = 0, tags = 0;
  for (const m of html.matchAll(/<(\/?)([a-z][\w:-]*)\b[^<>]*>/gi)) {
    if (++tags > 18000) return true;
    if (m[1]) depth = Math.max(0, depth - 1);
    else if (!/^(area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i.test(m[2]) && !m[0].endsWith("/>")) {
      if (++depth > 180) return true;
    }
  }
  return false;
}

function boundedText(html: string, url: string): ReadabilityExtraction {
  const fragment = html.slice(0, 400000);
  const start = fragment.search(/<(?:body|main|article)\b/i);
  const text = fragment.slice(Math.max(0, start)).replace(/<(script|style|noscript|template|svg)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, " ")
    .replace(/<[^<>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 32000);
  return { title: url, byline: null, siteName: null, publishedTime: null, lang: null,
    excerpt: text.slice(0,240), textContent: text, cleanHtml: "", method: "semantic-fallback", limited: true };
}

export function extractReadableHtml(
  rawHtml: string,
  finalUrl: string,
  dom: DomParserProvider,
  charThreshold = 220
): ReadabilityExtraction {
  if (htmlComplexityExceeded(rawHtml)) return boundedText(rawHtml, finalUrl);
  const doc = dom.parseHtml(rawHtml);
  const stack: Array<[Element, number]> = doc.documentElement ? [[doc.documentElement,0]] : [];
  let count = 0;
  while (stack.length) {
    const [node, depth] = stack.pop()!;
    if (depth > 180 || ++count > 12000) return boundedText(rawHtml, finalUrl);
    for (let child = node.firstElementChild; child; child = child.nextElementSibling) stack.push([child,depth+1]);
  }
  absolutizeDocumentUrls(doc, finalUrl);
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
  absolutizeDocumentUrls(fallbackDoc, finalUrl);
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
    method: "semantic-fallback",
  };
}
