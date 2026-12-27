import type {
  EngineCategory,
  EngineContext,
  EngineDefinition,
  EngineId,
  RawEngineHit,
} from "../types.js";
import { unwrapSearchRedirectUrl } from "../fusion/canonical-url.js";
import { pickSyndicationItemLink } from "../reader/web-fetch.js";
import { EngineBlockedError, retryAfterMs } from "./open-api-engines.js";

const CHALLENGE_WIDGET_SELECTOR = [
  ".g-recaptcha",
  "#g-recaptcha",
  ".h-captcha",
  "#h-captcha",
  ".cf-turnstile",
  "#cf-turnstile",
  "[data-sitekey]",
  "#challenge-form",
  "#challenge-running",
  "#challenge-stage",
  "#cf-wrapper",
  "#cf-please-wait",
  "form[action*='__cf_chl']",
  "form[action*='/sorry/']",
  "form#captcha-form",
  "#captcha-form",
  ".anomaly-modal",
  "#anomaly-modal",
  "form[action*='anomaly.js']",
  "script[src*='recaptcha/api']",
  "script[src*='hcaptcha.com/1/api']",
  "script[src*='challenges.cloudflare.com/turnstile']",
].join(",");

const COMMON_SERP_SHELL_SELECTOR = [
  "#links",
  ".results",
  "#b_results",
  "#search",
  "#rso",
  "#results",
  "ul.results-standard",
  ".w-gl",
  "form[role='search']",
  "input[name='q']",
  "input[name='query']",
  "input[name='p']",
  "input[name='text']",
].join(",");

const INTERSTITIAL_TITLE_RE =
  /^(?:just a moment\.{0,3}|attention required!?\s*\|\s*cloudflare|client challenge|security check|bot verification|human verification|verify you are human|are you a robot\??|ddg-captcha|unusual traffic)$/i;

const INTERSTITIAL_BODY_RE =
  /\b(?:unusual traffic from your computer network|our systems have detected unusual traffic|please verify you are human|verify you are human to continue)\b/i;

const MAINTENANCE_OR_ERROR_PAGE_RE =
  /\b(?:service\s+maintenance|under\s+maintenance|scheduled\s+maintenance|down\s+for\s+maintenance|our\s+service\s+will\s+return\s+soon|we['’]ll\s+be\s+back\s+soon|temporarily\s+unavailable|service\s+unavailable|bad\s+gateway|gateway\s+timeout|internal\s+server\s+error|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout)\b/i;

export interface AuthoritativeHtmlEmptySerpSpec {
  serpContainerSelectors: string[];
  emptyStateSelectors?: string[];
  emptyStatePatterns: RegExp[];
}

/**
 * Provider-specific empty-SERP validator (`G11`):
 * When an HTML search scraper extracts zero cards (`hits.length === 0`) after passing challenge
 * checks, rejects maintenance/outage responses and changed/unrecognized DOM layouts unless the page
 * exhibits that provider's explicit empty-results selector or its SERP shell + known no-results phrase.
 */
export function assertAuthoritativeHtmlEmptySerp(
  engineId: string,
  doc: Document,
  spec: AuthoritativeHtmlEmptySerpSpec
): void {
  // A client-rendered shell may contain translated "no results" strings in its script bundle.
  doc.querySelectorAll("script, style, template").forEach(node => node.remove());
  const emptySelectors = spec.emptyStateSelectors ?? [];
  const hasExplicitEmptySelector = emptySelectors.some((sel) => {
    try {
      return Boolean(doc.querySelector(sel));
    } catch {
      return false;
    }
  });

  const pageTitle = (doc.querySelector("title")?.textContent ?? "").replace(/\s+/g, " ").trim();
  const headingText = Array.from(doc.querySelectorAll("h1, h2"))
    .map((el) => el.textContent ?? "")
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  const bodyText = (doc.body?.textContent ?? "").replace(/\s+/g, " ").trim();

  if (
    !hasExplicitEmptySelector &&
    (MAINTENANCE_OR_ERROR_PAGE_RE.test(pageTitle) ||
      MAINTENANCE_OR_ERROR_PAGE_RE.test(headingText) ||
      (bodyText.length < 1200 && MAINTENANCE_OR_ERROR_PAGE_RE.test(bodyText)))
  ) {
    throw new EngineBlockedError(
      engineId,
      503,
      `${engineId} maintenance or temporary error page detected (${pageTitle || headingText || "service unavailable"})`
    );
  }

  if (hasExplicitEmptySelector) {
    return;
  }

  const hasProviderSerpContainer = spec.serpContainerSelectors.some((sel) => {
    try {
      return Boolean(doc.querySelector(sel));
    } catch {
      return false;
    }
  });

  if (
    hasProviderSerpContainer &&
    spec.emptyStatePatterns.some((re) => re.test(bodyText))
  ) {
    return;
  }

  throw new Error(
    `${engineId} inconclusive HTML response: zero results extracted without an authoritative empty-results marker.`
  );
}

export function assertHttpStatusNotBlocked(
  engineId: string,
  status: number,
  statusText?: string,
  headers?: Record<string, string>
): void {
  if (status === 429 || status === 403 || status === 503) {
    throw new EngineBlockedError(engineId, status, statusText || `HTTP ${status}`, headers && retryAfterMs(headers));
  }
}

/**
 * Structural anti-bot challenge detector:
 * Never inspects prose inside extracted search result cards or echoed search inputs.
 * Flags HTTP-200 interstitial blocks only when no organic result cards were extracted AND
 * the DOM exhibits actual CAPTCHA widgets/forms/redirects or a SERP-less challenge interstitial.
 */
export function detectHtmlChallengeMarker(
  doc: Document,
  options?: {
    finalUrl?: string;
    hasResults?: boolean;
    serpShellSelectors?: string[];
  }
): string | null {
  if (options?.hasResults) {
    return null;
  }

  if (options?.finalUrl) {
    try {
      const pathname = new URL(options.finalUrl).pathname;
      if (
        /^\/sorry(?:\/|$)/i.test(pathname) ||
        /\/cdn-cgi\/challenge-platform\//i.test(pathname)
      ) {
        return "challenge-redirect";
      }
    } catch {
      // ignore non-URL finalUrl
    }
  }

  const widgetEl = doc.querySelector(CHALLENGE_WIDGET_SELECTOR);
  if (widgetEl) {
    const id = widgetEl.getAttribute("id");
    const cls = widgetEl.getAttribute("class");
    return id ? `#${id}` : cls ? `.${cls.trim().split(/\s+/)[0]}` : widgetEl.nodeName.toLowerCase();
  }

  // Some interstitials retain the provider's search form.
  if (/^captcha$/i.test(doc.title?.trim()) &&
      /javascript is required to complete this challenge/i.test(doc.body?.textContent ?? "")) {
    return "captcha challenge";
  }
  const extraSelectors = options?.serpShellSelectors ?? [];
  const hasSerpShell =
    Boolean(doc.querySelector(COMMON_SERP_SHELL_SELECTOR)) ||
    extraSelectors.some((sel) => {
      try {
        return Boolean(doc.querySelector(sel));
      } catch {
        return false;
      }
    });

  if (!hasSerpShell) {
    const pageTitle = (doc.querySelector("title")?.textContent ?? "").replace(/\s+/g, " ").trim();
    if (pageTitle && INTERSTITIAL_TITLE_RE.test(pageTitle)) {
      return `title:${pageTitle}`;
    }
    const bodyText = (doc.body?.textContent ?? "").replace(/\s+/g, " ").trim();
    const m = bodyText.match(INTERSTITIAL_BODY_RE);
    if (m) {
      return m[0].toLowerCase();
    }
  }

  return null;
}

export function assertNotHtmlChallengeDocument(
  engineId: string,
  doc: Document,
  options?: {
    finalUrl?: string;
    hasResults?: boolean;
    serpShellSelectors?: string[];
  }
): void {
  const marker = detectHtmlChallengeMarker(doc, options);
  if (marker) {
    throw new EngineBlockedError(engineId, 429, `Anti-bot challenge detected (${marker})`);
  }
}

interface HtmlSelectorSpec extends AuthoritativeHtmlEmptySerpSpec {
  id: EngineId;
  label: string;
  categories: EngineCategory[];
  primaryCategory: EngineCategory;
  weight: number;
  agentSafe: boolean;
  supportsSafeSearch: boolean;
  buildUrl(query: string, ctx: EngineContext): string;
  baseOrigin: string;
  itemSelectors: string[];
  linkSelectors: string[];
  titleSelectors: string[];
  snippetSelectors: string[];
}

function makeHtmlScraperEngine(spec: HtmlSelectorSpec): EngineDefinition {
  return {
    id: spec.id,
    label: spec.label,
    kind: "scraper",
    categories: spec.categories,
    weight: spec.weight,
    agentSafe: spec.agentSafe,
    requiresKey: false,
    supportsSafeSearch: spec.supportsSafeSearch,
    async search(query, ctx) {
      const url = spec.buildUrl(query, ctx);
      const res = await ctx.transport.request({ url, timeoutMs: ctx.timeoutMs });
      assertHttpStatusNotBlocked(spec.id, res.status, res.statusText, res.headers);
      if (!res.ok) throw new Error(`${spec.id} HTTP ${res.status}`);
      if (res.truncated) {
        ctx.reportPartialFailure?.(
          `${spec.id} search results page was truncated at ${res.byteLength} bytes.`
        );
      }

      const doc = ctx.dom.parseHtml(res.text);
      let cards: Element[] = [];
      for (const sel of spec.itemSelectors) {
        const found = Array.from(doc.querySelectorAll(sel));
        if (found.length > 0) {
          cards = found;
          break;
        }
      }

      const hits: RawEngineHit[] = [];
      const seenUrls = new Set<string>();

      for (const card of cards) {
        if (hits.length >= ctx.maxPerEngine) break;

        let linkEl: Element | null = null;
        for (const lSel of spec.linkSelectors) {
          linkEl = card.matches?.(lSel) ? card : card.querySelector(lSel);
          if (linkEl && linkEl.getAttribute("href")) break;
        }
        if (!linkEl) continue;

        const rawHref = linkEl.getAttribute("href")?.trim();
        if (!rawHref || rawHref.startsWith("javascript:") || rawHref.startsWith("#")) continue;

        let resolvedUrl: string;
        try {
          resolvedUrl = unwrapSearchRedirectUrl(new URL(rawHref, spec.baseOrigin).href);
        } catch {
          continue;
        }
        if (!resolvedUrl.startsWith("http")) continue;
        const image = spec.primaryCategory === "images" ? card.querySelector("img") : null;
        let mediaUrl: string | undefined;
        let thumbnailUrl: string | undefined;
        if (spec.primaryCategory === "images") {
          const target = new URL(rawHref, spec.baseOrigin);
          const asset = target.searchParams.get("imgurl") || image?.getAttribute("data-original");
          const thumb = image?.getAttribute("data-src") || image?.getAttribute("src");
          const http = (s?: string | null) => {
            if (!s?.trim()) return;
            try {
              const u = new URL(s, spec.baseOrigin);
              if (/^https?:$/.test(u.protocol)) return u.href;
            } catch { /* Ignore a broken asset while retaining other valid metadata. */ }
          };
          mediaUrl = http(asset) || (/\.(?:png|jpe?g|webp|gif|avif)(?:[?#]|$)/i.test(resolvedUrl) ? resolvedUrl : undefined);
          thumbnailUrl = http(thumb);
          if (!mediaUrl && !thumbnailUrl) continue;
        }
        const identity = mediaUrl || thumbnailUrl || resolvedUrl;
        if (seenUrls.has(identity)) continue;

        let title = "";
        for (const tSel of spec.titleSelectors) {
          const tEl = card.querySelector(tSel);
          if (tEl?.textContent?.trim()) {
            title = tEl.textContent.replace(/\s+/g, " ").trim();
            break;
          }
        }
        if (!title) title = image?.getAttribute("alt")?.trim() || "";
        if (!title) {
          title = (linkEl.textContent ?? "").replace(/\s+/g, " ").trim() || resolvedUrl;
        }

        let snippet = "";
        for (const sSel of spec.snippetSelectors) {
          const sEl = card.querySelector(sSel);
          if (sEl?.textContent?.trim()) {
            snippet = sEl.textContent.replace(/\s+/g, " ").trim();
            break;
          }
        }

        seenUrls.add(identity);
        hits.push({
          ...(mediaUrl || thumbnailUrl ? { mediaUrl, thumbnailUrl } : {}),
          engine: spec.id,
          rank: hits.length + 1,
          url: resolvedUrl,
          title,
          snippet,
          category: spec.primaryCategory,
        });
      }

      assertNotHtmlChallengeDocument(spec.id, doc, {
        finalUrl: res.finalUrl || url,
        hasResults: hits.length > 0,
        serpShellSelectors: spec.serpContainerSelectors,
      });

      if (hits.length === 0) {
        assertAuthoritativeHtmlEmptySerp(spec.id, doc, spec);
      }

      return hits;
    },
  };
}

function parseRssSearchResults(
  xmlText: string,
  engineId: EngineId,
  category: EngineCategory,
  ctx: EngineContext,
  baseUrl?: string
): RawEngineHit[] {
  const doc = ctx.dom.parseXml(xmlText);
  const rootTag = (doc.documentElement?.nodeName ?? "").toLowerCase().replace(/^.*:/, "");
  if (rootTag !== "rss" && rootTag !== "feed" && rootTag !== "rdf") {
    assertNotHtmlChallengeDocument(engineId, ctx.dom.parseHtml(xmlText), {
      finalUrl: baseUrl,
      hasResults: false,
    });
  }
  const items = Array.from(doc.querySelectorAll("item, entry")).slice(0, ctx.maxPerEngine);
  const hits: RawEngineHit[] = [];

  for (const item of items) {
    const title = (item.querySelector("title")?.textContent ?? "").replace(/\s+/g, " ").trim();
    let link = pickSyndicationItemLink(item, baseUrl);
    if (!link) continue;
    if (engineId === "bing_news") {
      const target = new URL(link);
      if (target.hostname === "www.bing.com" && target.pathname === "/news/apiclick.aspx") {
        // The registry validates the decoded publisher URL before fusion or reading.
        link = target.searchParams.get("url") || link;
      }
    }
    const descRaw = item.querySelector("description, summary")?.textContent ?? "";
    const snippet = descRaw.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    const pubDate = item.querySelector("pubDate, published, updated")?.textContent?.trim();
    const source = item.querySelector("source")?.textContent?.trim();

    hits.push({
      engine: engineId,
      rank: hits.length + 1,
      url: link,
      title: title || link,
      snippet: source && !snippet.includes(source) ? `${source} — ${snippet}` : snippet,
      publishedAt: pubDate,
      category,
    });
  }
  return hits;
}

export const SCRAPER_ENGINES: EngineDefinition[] = [
  makeHtmlScraperEngine({
    id: "duckduckgo_extra",
    label: "DuckDuckGo HTML/Lite Web",
    categories: ["general"],
    primaryCategory: "general",
    weight: 1.15,
    agentSafe: true,
    supportsSafeSearch: true,
    baseOrigin: "https://html.duckduckgo.com",
    buildUrl: (q, ctx) => {
      const kp = ctx.safeSearch === true ? "&kp=1" : ctx.safeSearch === false ? "&kp=-2" : "";
      return `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}${kp}`;
    },
    itemSelectors: [".result", ".web-result", "div.links_main"],
    linkSelectors: ["a.result__a", "a.result-link", "h2 a"],
    titleSelectors: ["a.result__a", "h2"],
    snippetSelectors: [".result__snippet", ".result-snippet"],
    serpContainerSelectors: ["#links", ".results", "form#search_form_homepage", "input[name='q']"],
    emptyStateSelectors: [".no-results", ".result--no-result"],
    emptyStatePatterns: [/\bno\s+(?:more\s+)?results(?:\s+found)?\b/i],
  }),
  makeHtmlScraperEngine({
    id: "mojeek",
    label: "Mojeek UK Independent Crawler",
    categories: ["general"],
    primaryCategory: "general",
    weight: 1.05,
    agentSafe: true,
    supportsSafeSearch: true,
    baseOrigin: "https://www.mojeek.com",
    buildUrl: (q, ctx) => {
      const safe = ctx.safeSearch === true ? "&safe=1" : ctx.safeSearch === false ? "&safe=0" : "";
      return `https://www.mojeek.com/search?q=${encodeURIComponent(q)}${safe}`;
    },
    itemSelectors: ["ul.results-standard > li", ".results-standard li"],
    linkSelectors: ["a.title", "h2 a", "a[href^='http']"],
    titleSelectors: ["a.title", "h2"],
    snippetSelectors: ["p.s", ".s"],
    serpContainerSelectors: ["ul.results-standard", ".results-standard", ".results", "form[action*='/search']"],
    emptyStateSelectors: [".results-none", ".no-results", "p.none"],
    emptyStatePatterns: [/\bno\s+results\b/i, /\bdid\s+not\s+match\s+any\s+documents\b/i],
  }),
  makeHtmlScraperEngine({
    id: "brave",
    label: "Brave Web Search (HTML)",
    categories: ["general"],
    primaryCategory: "general",
    weight: 1.15,
    agentSafe: true,
    supportsSafeSearch: true,
    baseOrigin: "https://search.brave.com",
    buildUrl: (q, ctx) => {
      const safe =
        ctx.safeSearch === true
          ? "&safesearch=strict"
          : ctx.safeSearch === false
          ? "&safesearch=off"
          : "";
      return `https://search.brave.com/search?q=${encodeURIComponent(q)}&source=web${safe}`;
    },
    itemSelectors: ["#results .snippet", "div.snippet[data-type='web']", "div.snippet"],
    linkSelectors: ["a.l1", "a[href^='http']"],
    titleSelectors: [".title", ".snippet-title"],
    snippetSelectors: [".snippet-description", ".snippet-content"],
    serpContainerSelectors: ["#results", "main.search-results", "form[action*='/search']"],
    emptyStateSelectors: ["#no-results", ".no-results", "[data-type='no-results']"],
    emptyStatePatterns: [/\bno\s+results\s+found\b/i, /\bnot\s+many\s+results\s+contain\b/i],
  }),
  makeHtmlScraperEngine({
    id: "google",
    label: "Google Web Search (HTML)",
    categories: ["general"],
    primaryCategory: "general",
    weight: 1.2,
    agentSafe: false,
    supportsSafeSearch: true,
    baseOrigin: "https://www.google.com",
    buildUrl: (q, ctx) => {
      const hl = (ctx.language ?? "en").split("-")[0] || "en";
      const safe =
        ctx.safeSearch === true ? "&safe=active" : ctx.safeSearch === false ? "&safe=off" : "";
      return `https://www.google.com/search?q=${encodeURIComponent(q)}&hl=${encodeURIComponent(
        hl
      )}${safe}`;
    },
    itemSelectors: ["#search div.g", "#rso > div", "div.MjjYud"],
    linkSelectors: ["a[href^='http']", "a[href^='/url?']"],
    titleSelectors: ["h3"],
    snippetSelectors: ["div.VwiC3b", "div[data-sncf]", "span.aCOpRe"],
    serpContainerSelectors: ["#search", "#rso", "#topstuff", "#botstuff"],
    emptyStateSelectors: ["#topstuff .card-section", ".mnr-c"],
    emptyStatePatterns: [/\bdid\s+not\s+match\s+any\s+documents\b/i, /\bno\s+results\s+found\s+for\b/i],
  }),
  makeHtmlScraperEngine({
    id: "bing",
    label: "Bing Web Search (HTML)",
    categories: ["general"],
    primaryCategory: "general",
    weight: 1.1,
    agentSafe: false,
    supportsSafeSearch: true,
    baseOrigin: "https://www.bing.com",
    buildUrl: (q, ctx) => {
      const safe =
        ctx.safeSearch === true ? "&adlt=strict" : ctx.safeSearch === false ? "&adlt=off" : "";
      // Bing treats leading '-' as an exclusion, even on compiler optimization flags.
      const term = /\b(?:gcc|clang|g\+\+)(?=\s|$)/i.test(q) && /(?:^|\s)-O[0-3sgz]\b/.test(q)
        ? q.replace(/\b(gcc|clang|g\+\+)(?=\s|$)/i, "$1 optimization").replace(/(^|\s)-(O[0-3sgz])\b/g, "$1$2") : q;
      return `https://www.bing.com/search?q=${encodeURIComponent(term)}${safe}`;
    },
    itemSelectors: ["li.b_algo", "#b_results > li.b_algo"],
    linkSelectors: ["h2 a[href]", "a[href^='http']"],
    titleSelectors: ["h2"],
    snippetSelectors: [".b_caption p", "p.b_lineclamp2", "p"],
    serpContainerSelectors: ["#b_results", "form#sb_form"],
    emptyStateSelectors: ["#b_results > li.b_no", "li.b_no"],
    emptyStatePatterns: [/\bthere\s+are\s+no\s+results\s+for\b/i, /\bno\s+results\s+found\s+for\b/i],
  }),
  makeHtmlScraperEngine({
    id: "startpage",
    label: "Startpage Web Search",
    categories: ["general"],
    primaryCategory: "general",
    weight: 1.05,
    agentSafe: false,
    supportsSafeSearch: false,
    baseOrigin: "https://www.startpage.com",
    buildUrl: (q) => `https://www.startpage.com/sp/search?query=${encodeURIComponent(q)}`,
    itemSelectors: [".w-gl__result", ".result"],
    linkSelectors: ["a.w-gl__result-title", "a.result-link", "h3 a"],
    titleSelectors: ["h3", "a.w-gl__result-title"],
    snippetSelectors: ["p.w-gl__description", ".result-description"],
    serpContainerSelectors: [".w-gl", ".layout-web", "input[name='query']"],
    emptyStateSelectors: [".w-gl__no-results", ".no-results"],
    emptyStatePatterns: [/\buh-oh,\s+there\s+are\s+no\s+results\b/i, /\bno\s+results\s+for\b/i],
  }),
  makeHtmlScraperEngine({
    id: "qwant",
    label: "Qwant Web Search",
    categories: ["general"],
    primaryCategory: "general",
    weight: 1.0,
    agentSafe: false,
    supportsSafeSearch: true,
    baseOrigin: "https://lite.qwant.com",
    buildUrl: (q, ctx) => {
      const safe = ctx.safeSearch === true ? "&s=2" : ctx.safeSearch === false ? "&s=0" : "";
      return `https://lite.qwant.com/?q=${encodeURIComponent(q)}${safe}`;
    },
    itemSelectors: ["article.result", ".results .result", "section .result"],
    linkSelectors: ["h2 a", "a[href^='http']"],
    titleSelectors: ["h2"],
    snippetSelectors: ["p.desc", "p"],
    serpContainerSelectors: [".results", "section.results", "form[action*='/'] input[name='q']"],
    emptyStateSelectors: [".no-result", ".no-results", ".empty"],
    emptyStatePatterns: [/\bno\s+result(?:s)?\s+found\b/i, /\bnothing\s+found\b/i],
  }),
  makeHtmlScraperEngine({
    id: "yahoo",
    label: "Yahoo Web Search",
    categories: ["general"],
    primaryCategory: "general",
    weight: 1.0,
    agentSafe: false,
    supportsSafeSearch: true,
    baseOrigin: "https://search.yahoo.com",
    buildUrl: (q, ctx) => {
      const safe = ctx.safeSearch === true ? "&vm=r" : ctx.safeSearch === false ? "&vm=p" : "";
      return `https://search.yahoo.com/search?p=${encodeURIComponent(q)}${safe}`;
    },
    itemSelectors: ["div.algo", "div.dd.algo", "#web ol li"],
    linkSelectors: ["h3.title a", "h3 a", "a[href^='http']"],
    titleSelectors: ["h3.title", "h3"],
    snippetSelectors: [".compText p", "p"],
    serpContainerSelectors: ["#web", "#results", "input[name='p']"],
    emptyStateSelectors: [".compNoResults", ".no-results"],
    emptyStatePatterns: [/\bwe\s+did\s+not\s+find\s+results\s+for\b/i, /\bno\s+results\s+found\b/i],
  }),
  makeHtmlScraperEngine({
    id: "yandex",
    label: "Yandex Web Search",
    categories: ["general"],
    primaryCategory: "general",
    weight: 0.95,
    agentSafe: false,
    supportsSafeSearch: true,
    baseOrigin: "https://yandex.com",
    buildUrl: (q, ctx) => {
      const safe = ctx.safeSearch === true ? "&fyandex=1" : ctx.safeSearch === false ? "&fyandex=0" : "";
      return `https://yandex.com/search/?text=${encodeURIComponent(q)}${safe}`;
    },
    itemSelectors: ["li.serp-item", ".Organic"],
    linkSelectors: ["a.OrganicTitle-Link", "h2 a", "a[href^='http']"],
    titleSelectors: [".OrganicTitle-LinkText", "h2"],
    snippetSelectors: [".OrganicTextContentSpan", ".TextContainer"],
    serpContainerSelectors: ["ul.serp-list", ".main__content", "input[name='text']"],
    emptyStateSelectors: [".EmptySearchResults", ".misspell__message"],
    emptyStatePatterns: [/\bnothing\s+found\b/i, /\bno\s+results\s+found\b/i],
  }),

  // Zero-Key News Feeds / Scrapers
  {
    id: "google_news",
    label: "Google News (RSS Feed)",
    kind: "scraper",
    categories: ["news"],
    weight: 1.1,
    agentSafe: false,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const lang = (ctx.language ?? "en-US");
      const url = `https://news.google.com/rss/search?q=${encodeURIComponent(
        query
      )}&hl=${encodeURIComponent(lang)}`;
      const res = await ctx.transport.request({ url, timeoutMs: ctx.timeoutMs });
      assertHttpStatusNotBlocked("google_news", res.status, res.statusText, res.headers);
      if (!res.ok) throw new Error(`google_news HTTP ${res.status}`);
      if (res.truncated) {
        ctx.reportPartialFailure?.(
          `google_news RSS feed was truncated at ${res.byteLength} bytes.`
        );
      }
      return parseRssSearchResults(res.text, "google_news", "news", ctx, res.finalUrl || url);
    },
  },
  {
    id: "bing_news",
    label: "Bing News (RSS / HTML)",
    kind: "scraper",
    categories: ["news"],
    weight: 1.05,
    agentSafe: false,
    requiresKey: false,
    supportsSafeSearch: true,
    async search(query, ctx) {
      const safe =
        ctx.safeSearch === true ? "&adlt=strict" : ctx.safeSearch === false ? "&adlt=off" : "";
      const url = `https://www.bing.com/news/search?q=${encodeURIComponent(
        query
      )}&format=rss${safe}`;
      const res = await ctx.transport.request({ url, timeoutMs: ctx.timeoutMs });
      assertHttpStatusNotBlocked("bing_news", res.status, res.statusText, res.headers);
      if (!res.ok) throw new Error(`bing_news HTTP ${res.status}`);
      if (res.truncated) {
        ctx.reportPartialFailure?.(
          `bing_news RSS feed was truncated at ${res.byteLength} bytes.`
        );
      }
      return parseRssSearchResults(res.text, "bing_news", "news", ctx, res.finalUrl || url);
    },
  },
  makeHtmlScraperEngine({
    id: "yahoo_news",
    label: "Yahoo News Search",
    categories: ["news"],
    primaryCategory: "news",
    weight: 1.0,
    agentSafe: false,
    supportsSafeSearch: true,
    baseOrigin: "https://news.search.yahoo.com",
    buildUrl: (q, ctx) => {
      const safe = ctx.safeSearch === true ? "&vm=r" : ctx.safeSearch === false ? "&vm=p" : "";
      return `https://news.search.yahoo.com/search?p=${encodeURIComponent(q)}${safe}`;
    },
    itemSelectors: ["div.NewsArticle", "li div.dd.NewsArticle", "#web ol li"],
    linkSelectors: ["h4 a", "h3 a", "a[href^='http']"],
    titleSelectors: ["h4", "h3"],
    snippetSelectors: ["p.s-desc", "p"],
    serpContainerSelectors: ["#web", "#results", "input[name='p']"],
    emptyStateSelectors: [".compNoResults", ".no-results"],
    emptyStatePatterns: [/\bwe\s+did\s+not\s+find\s+results\s+for\b/i, /\bno\s+results\s+found\b/i],
  }),

  // Zero-Key Images & Video Scrapers
  makeHtmlScraperEngine({
    id: "google_images",
    label: "Google Images (HTML)",
    categories: ["images"],
    primaryCategory: "images",
    weight: 0.9,
    agentSafe: false,
    supportsSafeSearch: true,
    baseOrigin: "https://www.google.com",
    buildUrl: (q, ctx) => {
      const hl = (ctx.language ?? "en").split("-")[0] || "en";
      const safe =
        ctx.safeSearch === true ? "&safe=active" : ctx.safeSearch === false ? "&safe=off" : "";
      return `https://www.google.com/search?q=${encodeURIComponent(q)}&udm=2&hl=${encodeURIComponent(
        hl
      )}${safe}`;
    },
    itemSelectors: ["div[data-ri]", "div.isv-r", "a[href*='/imgres?']"],
    linkSelectors: ["a[href^='http']", "a[href*='/imgres?']"],
    titleSelectors: ["h3", "div[role='heading']"],
    snippetSelectors: ["span"],
    serpContainerSelectors: ["#search", "#rso", "#topstuff"],
    emptyStateSelectors: ["#topstuff .card-section", ".mnr-c"],
    emptyStatePatterns: [/\bdid\s+not\s+match\s+any\s+(?:image\s+)?results\b/i, /\bno\s+results\s+found\b/i],
  }),
  {
    id: "bing_images",
    label: "Bing Images (HTML Metadata)",
    kind: "scraper",
    categories: ["images"],
    weight: 0.95,
    agentSafe: false,
    requiresKey: false,
    supportsSafeSearch: true,
    async search(query, ctx) {
      const safe =
        ctx.safeSearch === true ? "&adlt=strict" : ctx.safeSearch === false ? "&adlt=off" : "";
      const locale = ctx.language?.trim();
      const market = locale ? "&mkt=" + encodeURIComponent(locale) + "&setlang=" + encodeURIComponent(locale.split("-")[0]) : "";
      const count = Math.min(35, Math.max(12, Number(ctx.maxPerEngine) || 12));
      const url = `https://www.bing.com/images/async?q=${encodeURIComponent(query)}&first=0&count=${count}${safe}${market}`;
      const res = await ctx.transport.request({ url, timeoutMs: ctx.timeoutMs });
      assertHttpStatusNotBlocked("bing_images", res.status, res.statusText, res.headers);
      if (!res.ok) throw new Error(`bing_images HTTP ${res.status}`);
      if (res.truncated) {
        ctx.reportPartialFailure?.(
          `bing_images search page was truncated at ${res.byteLength} bytes.`
        );
      }
      const doc = ctx.dom.parseHtml(res.text);
      const anchors = Array.from(doc.querySelectorAll("a.iusc[m]"));
      const hits: RawEngineHit[] = [];
      const seen = new Set<string>();
      for (const a of anchors) {
        if (hits.length >= ctx.maxPerEngine) break;
        try {
          const meta = JSON.parse(a.getAttribute("m") ?? "{}") as {
            purl?: string;
            murl?: string;
            turl?: string;
            t?: string;
            desc?: string;
          };
          const asset = meta.murl || meta.turl;
          const target = meta.purl || asset;
          if (!asset || !target || seen.has(asset)) continue;
          seen.add(asset);
          hits.push({
            engine: "bing_images",
            rank: hits.length + 1,
            url: target,
            title: meta.t || target,
            snippet: meta.desc || "Bing Image result",
            thumbnailUrl: meta.turl,
            mediaUrl: meta.murl,
            category: "images",
          });
        } catch {
          // skip malformed card
        }
      }
      assertNotHtmlChallengeDocument("bing_images", doc, {
        finalUrl: res.finalUrl || url,
        hasResults: hits.length > 0,
        serpShellSelectors: ["#b_content", "#vm_c", "form#sb_form", ".dg_b", ".dgControl", "#mmComponent_images_1"],
      });
      if (hits.length === 0) {
        assertAuthoritativeHtmlEmptySerp("bing_images", doc, {
          serpContainerSelectors: ["#b_content", "#vm_c", "form#sb_form", ".dg_b", ".dgControl", "#mmComponent_images_1"],
          emptyStateSelectors: [".b_no", "#b_results .b_no"],
          emptyStatePatterns: [/\bthere\s+are\s+no\s+results\s+for\b/i, /\bno\s+results\s+found\b/i],
        });
      }
      return hits;
    },
  },
  makeHtmlScraperEngine({
    id: "qwant_images",
    label: "Qwant Images (Lite HTML)",
    categories: ["images"],
    primaryCategory: "images",
    weight: 0.9,
    agentSafe: false,
    supportsSafeSearch: true,
    baseOrigin: "https://lite.qwant.com",
    buildUrl: (q, ctx) => {
      const safe = ctx.safeSearch === true ? "&s=2" : ctx.safeSearch === false ? "&s=0" : "";
      return `https://lite.qwant.com/?q=${encodeURIComponent(q)}&t=images${safe}`;
    },
    itemSelectors: [".images .result", "figure", "article"],
    linkSelectors: ["a[href^='http']"],
    titleSelectors: ["figcaption", "img[alt]"],
    snippetSelectors: ["figcaption"],
    serpContainerSelectors: [".images", ".results", "input[name='q']"],
    emptyStateSelectors: [".no-result", ".no-results", ".empty"],
    emptyStatePatterns: [/\bno\s+result(?:s)?\s+found\b/i, /\bnothing\s+found\b/i],
  }),
  {
    id: "unsplash",
    label: "Unsplash Public Photo Search",
    kind: "scraper",
    categories: ["images"],
    weight: 0.95,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const napiUrl = `https://unsplash.com/napi/search/photos?query=${encodeURIComponent(
        query
      )}&per_page=${Math.min(ctx.maxPerEngine, 10)}`;
      const res = await ctx.transport.request({
        url: napiUrl,
        timeoutMs: ctx.timeoutMs,
        headers: { Accept: "application/json" },
      });
      assertHttpStatusNotBlocked("unsplash", res.status, res.statusText, res.headers);
      if (!res.ok) throw new Error(`unsplash HTTP ${res.status}`);
      if (res.truncated) {
        ctx.reportPartialFailure?.(
          `unsplash search response was truncated at ${res.byteLength} bytes.`
        );
      }
      let data: {
        results?: Array<{
          links?: { html?: string };
          urls?: { small?: string; regular?: string };
          alt_description?: string | null;
          description?: string | null;
          user?: { name?: string };
        }>;
      };
      try {
        data = JSON.parse(res.text) as typeof data;
      } catch (parseErr) {
        assertNotHtmlChallengeDocument("unsplash", ctx.dom.parseHtml(res.text), {
          finalUrl: res.finalUrl || napiUrl,
          hasResults: false,
        });
        throw parseErr;
      }
      if (!Array.isArray(data?.results) || "errors" in data || "error" in data) {
        throw new Error("Invalid Unsplash search response");
      }
      if (data.results.length && !data.results.some(r => r?.links?.html && (r.urls?.regular || r.urls?.small))) {
        throw new Error("Unsplash returned no usable photo records");
      }
      return data.results
        .filter((r) => Boolean(r?.links?.html && (r.urls?.regular || r.urls?.small)))
        .map((r, idx): RawEngineHit => ({
          engine: "unsplash",
          rank: idx + 1,
          url: r.links!.html!,
          title: r.alt_description || r.description || "Unsplash photo",
          snippet: r.user?.name ? `Photo by ${r.user.name} on Unsplash` : "Unsplash photo",
          author: r.user?.name,
          thumbnailUrl: r.urls?.small,
          mediaUrl: r.urls?.regular,
          category: "images",
        }));
    },
  },
  {
    id: "youtube_noapi",
    label: "YouTube Search (No-API Scraper)",
    kind: "scraper",
    categories: ["videos"],
    weight: 1.0,
    agentSafe: false,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}`;
      const res = await ctx.transport.request({ url, timeoutMs: ctx.timeoutMs });
      assertHttpStatusNotBlocked("youtube_noapi", res.status, res.statusText, res.headers);
      if (!res.ok) throw new Error(`youtube_noapi HTTP ${res.status}`);
      if (res.truncated) {
        ctx.reportPartialFailure?.(
          `youtube_noapi search page was truncated at ${res.byteLength} bytes.`
        );
      }

      const markers = ["var ytInitialData = ", 'window["ytInitialData"] = ', "ytInitialData = "];
      let startIdx = -1;
      let activeMarker = "";
      for (const m of markers) {
        const idx = res.text.indexOf(m);
        if (idx !== -1) {
          startIdx = idx;
          activeMarker = m;
          break;
        }
      }
      if (startIdx === -1) {
        assertNotHtmlChallengeDocument("youtube_noapi", ctx.dom.parseHtml(res.text), {
          finalUrl: res.finalUrl || url,
          hasResults: false,
        });
        throw new Error("youtube_noapi parser failure: missing ytInitialData payload in HTML.");
      }
      const after = res.text.slice(startIdx + activeMarker.length);
      const endIdx = after.indexOf(";</script>");
      if (endIdx === -1) {
        throw new Error(
          "youtube_noapi parser failure: unterminated ytInitialData script payload."
        );
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(after.slice(0, endIdx));
      } catch (err) {
        throw new Error(
          `youtube_noapi parser failure: invalid ytInitialData JSON (${
            err instanceof Error ? err.message : String(err)
          }).`
        );
      }

      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        !(
          "contents" in parsed ||
          "responseContext" in parsed ||
          "estimatedResults" in parsed ||
          "onResponseReceivedCommands" in parsed
        )
      ) {
        throw new Error(
          "youtube_noapi parser failure: unexpected ytInitialData root structure."
        );
      }

      const renderers: Array<{
        videoId?: string;
        title?: { runs?: Array<{ text?: string }> };
        detailedMetadataSnippets?: Array<{ snippetText?: { runs?: Array<{ text?: string }> } }>;
        ownerText?: { runs?: Array<{ text?: string }> };
        lengthText?: { simpleText?: string };
      }> = [];

      const visit = (node: unknown): void => {
        if (!node || typeof node !== "object" || renderers.length >= ctx.maxPerEngine) return;
        if (Array.isArray(node)) {
          for (const item of node) visit(item);
          return;
        }
        const rec = node as Record<string, unknown>;
        if (rec.videoRenderer && typeof rec.videoRenderer === "object") {
          renderers.push(rec.videoRenderer as (typeof renderers)[number]);
          return;
        }
        for (const val of Object.values(rec)) visit(val);
      };
      visit(parsed);

      return renderers
        .filter((v) => Boolean(v.videoId))
        .map((v, idx): RawEngineHit => {
          const title = (v.title?.runs ?? []).map((r) => r.text).join("") || v.videoId!;
          const desc =
            v.detailedMetadataSnippets?.[0]?.snippetText?.runs?.map((r) => r.text).join("") ?? "";
          const channel = v.ownerText?.runs?.[0]?.text;
          const dur = v.lengthText?.simpleText;
          return {
            engine: "youtube_noapi",
            rank: idx + 1,
            url: `https://www.youtube.com/watch?v=${v.videoId}`,
            title,
            snippet: [channel, dur, desc].filter(Boolean).join(" · "),
            author: channel,
            thumbnailUrl: `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`,
            category: "videos",
          };
        });
    },
  },
  makeHtmlScraperEngine({
    id: "vimeo",
    label: "Vimeo Video Search",
    categories: ["videos"],
    primaryCategory: "videos",
    weight: 0.9,
    agentSafe: false,
    supportsSafeSearch: false,
    baseOrigin: "https://vimeo.com",
    buildUrl: (q) => `https://vimeo.com/search?q=${encodeURIComponent(q)}`,
    itemSelectors: [".iris_video-vital", "article", "a[href^='https://vimeo.com/']"],
    linkSelectors: ["a[href*='vimeo.com/']", "a[href^='/']"],
    titleSelectors: ["h5", "h3", "span"],
    snippetSelectors: ["p"],
    serpContainerSelectors: ["#main", "main", "form[action*='/search']"],
    emptyStateSelectors: [".no_results", ".no-results", "[data-testid='empty-state']"],
    emptyStatePatterns: [/\bno\s+results\s+found\b/i, /\bsorry,\s+we\s+couldn['’]t\s+find\s+any\b/i],
  }),
];
