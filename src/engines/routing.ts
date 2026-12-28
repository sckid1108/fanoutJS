import type { EngineContext, EngineId, EngineRunOutcome, RawEngineHit, WebSearchOptions, FanoutSettings } from "../types.js";
import type { EngineRegistry } from "./engine-registry.js";
import { canonicalizeUrl } from "../fusion/canonical-url.js";

import { stemToken as stem } from "../ranker/bm25.js";

const filler = new Set("my much best too after any it should would could help need guide a an the of to and in on for from with what which is are can i me please how when where why who do does did tell about show find search get latest current today news official website open opening hours time times near prices price photos photo picture pictures images image".split(" "));
const tokens = (s: string): string[] => s.normalize("NFKC").toLowerCase()
  .replace(/夕陽|夕焼け|日没|落日/g, "夕日")
  .replace(/([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)|([^\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+)/gu, " $& ")
  .match(/[\p{L}\p{M}\p{N}]+(?:[+#]+)?/gu) ?? [];

// Still below 1: focused fallbacks must never stop the backup engines early.
const focusedPartial = 0.95;

export interface SearchPlan {
  primary: EngineId[];
  backup: EngineId[];
  query: string;
  image: boolean;
  score: (hit: RawEngineHit) => number;
}

// Only disqualify a redirect when it loses the article path and the landing page
// has no substantive overlap with the original result. URL changes alone are normal.
export function stalePageReason(requested: string, title: string, query: string,
  page: { finalUrl: string; title: string; markdown: string }): string | undefined {
  if (/^(?:404(?:\s*[:–—|-]\s*|\s+))?(?:page not found|page no longer available|article not found|content not found)(?:$|\s*[|–—:-])/i.test(page.title.trim())) {
    return "Page reports missing content";
  }
  if (page.finalUrl === requested) return;
  const before = new URL(requested);
  const after = new URL(page.finalUrl);
  const path = after.pathname.replace(/\/+$/, "");
  if (path === before.pathname.replace(/\/+$/, "") ||
      (path && !/\/(?:index(?:\.\w+)?|home|news|blog|articles|archive|press|search|updates)$/i.test(path))) return;

  const terms = (s: string) => tokens(s).filter(w => !filler.has(w) && w.length >= 2).map(stem);
  const evidence = new Set(terms(page.title + " " + page.markdown.slice(0, 6000)));
  const subject = terms(query);
  const heading = terms(title.split(/\s+[|–—]\s+/u, 1)[0]);
  if (subject.length && heading.length && ![...subject, ...heading].some(w => evidence.has(w))) {
    return "Redirect to an unrelated landing page";
  }
}

export function outdatedOffer(query: string, published?: string | null): boolean {
  if (!published || /\b(?:19|20)\d\d\b/.test(query)) return false;
  if (!/\b(?:buy|shop|pricing|prices?|deals?)\b|купить|покупка|购买|購入/i.test(query)) return false;
  const year = new Date(published).getUTCFullYear();
  return year < new Date().getUTCFullYear() - 2;
}

export function planSearch(query: string, settings: FanoutSettings, options: WebSearchOptions | undefined, registry: EngineRegistry): SearchPlan | undefined {
  if (options?.engines !== undefined || options?.categories !== undefined || settings.allowedEngines || (options?.adaptive ?? settings.adaptive) === false) return;
  const preset = options?.preset ?? settings.defaultPreset;
  if (!["agent", "general", "images"].includes(preset)) return;
  const image = preset === "images" || (preset === "agent" &&
    /^(?:(?:please |can you |could you )?(?:show|find|get|display)(?: me)? )?(?:some |a |an )?(?:pictures?|photos?|images?) (?:of|for) /i.test(query));
  const subject = image ? query.replace(/^.*?\b(?:pictures?|photos?|images?)\s+(?:of|for)\s+/i, "").trim() || query : query;
  // Numeric signs and compiler switches are subjects. Only standalone words are exclusions.
  const exclude = /(?:^|\s)-(\p{L}{3,})(?=\s|$)/gu;
  const negatives = Array.from(subject.matchAll(exclude), x => stem(x[1]));
  const termsSubject = image ? subject : subject.replace(/^(?:如何|怎么|怎樣|怎样)(?=\p{Script=Han})/u, "");
  const all = tokens(termsSubject.replace(exclude, " "));
  let listSize: string | undefined;
  if (!image && /^(?:top\s+)?\d+\s+(?:best|top)\b|^top\s+\d+\s/i.test(termsSubject)) {
    const at = all.findIndex(w => /^\d+$/.test(w));
    if (at >= 0) [listSize] = all.splice(at, 1);
  }
  const terms = all.filter(w => image ? !["a","an","the","of","for","on","in","at","and","with","photos","images","pictures"].includes(w) : !filler.has(w));
  const vs = terms.indexOf("vs");
  if (!image && vs > 0 && vs < terms.length - 1) terms.splice(vs, 1);
  const words = [...new Set((terms.length ? terms : all).map(stem))];
  const connectors = !image && /\b(?:usb|hdmi|ethernet|thunderbolt|displayport)\b/i.test(subject) &&
    /\bconnections?\b/i.test(subject);
  const gerunds = new Set(image ? [] : terms.filter(w => /^[a-z]{3,}ing$/.test(w)).map(stem));
  // In dated queries, provider snippets commonly shorten the month to "Aug." etc.
  const months = new Map<string, string>();
  if (!image && all.some(w => /^(19|20)\d\d$/.test(w))) {
    for (const month of all) {
      if (/^(january|february|march|april|june|july|august|september|october|november|december)$/.test(month)) {
        months.set(stem(month), month.slice(0, 3));
      }
    }
  }
  const contains = (s: string, w: string) => s.includes(" " + w + " ") ||
    (months.has(w) && s.includes(" " + months.get(w) + " ")) ||
    (connectors && w === "connect" && /\b(?:connector|port|cable)\b/.test(s)) ||
    (gerunds.has(w) && s.includes(" " + w + "e ")) ||
    (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(w) && s.includes(w));
  // A single adjacent swap in a documentation query can make a typo page look
  // better than the actual manual. Require the correction in both host and title.
  const docsQuery = !image && /\b(?:tutorial|documentation|docs|manual)\b/i.test(subject);
  const phrase = " " + words.join(" ") + " ";
  // A compound identifier is stronger evidence than unrelated matches on its halves.
  const compounds = image ? [] : Array.from(termsSubject.replace(exclude, " ").matchAll(/\b[a-z]{2,}(?:-[a-z]{2,})+\b/gi),
    m => " " + tokens(m[0]).map(stem).join(" ") + " ");
  const topicWords = words.filter(w => /\p{L}/u.test(w));
  function score(hit: RawEngineHit): number {
    const title = " " + tokens(hit.title).map(stem).join(" ") + " ";
    const target = new URL(hit.url);
    const host = target.hostname;
    if (!image && /^\/(?:blog\/)?(?:19|20)\d\d\/(?:0?[1-9]|1[0-2])\/?$/.test(target.pathname)
        && !/\b(?:archive|posts)\b/i.test(subject)) return 0;
    if (!image && (/^(?:you searched for|search results (?:for|matching))\b/i.test(hit.title.trim()) ||
        (/^\/(?:search\/?)?$/i.test(target.pathname) && target.searchParams.has("s") &&
         /\bsearch\b/i.test(hit.title)))) return 0;
    const mdn = host === "developer.mozilla.org";
    const text = image ? title : title + tokens(hit.snippet).map(stem).join(" ") + " " + (mdn ? "javascript " : "");
    if (negatives.some(w => contains(text, w))) return 0;
    if (!image && negatives.includes("car") && /\b(?:suv|automobile|automotive|sedan|dealership|automaker|vehicle)\b/.test(text)) return 0;
    // An expired closure announcement should not outrank current route information.
    if (!image && !/\b(?:\d{4}|closed|closure|history)\b/i.test(subject) &&
        /\b(?:closed|closure|cancelled|canceled|postponed)\b/i.test(hit.title)) {
      const year = hit.title.match(/\b(?:19|20)\d\d\b/)?.[0];
      if (year && Number(year) < new Date().getUTCFullYear()) return 0;
    }
    const family = (word: string) => !image && /^[a-z]+\d{3,}$/.test(word) &&
      title.split(" ").some(t => t.startsWith(word) && /^[a-z]{1,3}$/.test(t.slice(word.length)));
    const titleMatch = (w: string) => contains(title, w) || family(w) ||
      (connectors && w === "connect" && /\btype\b/.test(title));
    const missing = words.filter(w => !contains(text, w) && !titleMatch(w));
    if (!words.length || missing.some(w => w.length === 1 || (/\p{N}/u.test(w) && (image || !/^(19|20)\d\d$/.test(w))))) return 0;
    if (image && missing.length > Math.floor(words.length / 5)) return 0;
    if (!image && missing.length) {
      if (docsQuery && missing.length === 1 && /^[a-z]{5,24}$/.test(missing[0]) &&
          words.every(w => w === missing[0] || contains(title, w))) {
        const word = missing[0];
        for (let i = 1; i < word.length; i++) {
          const fixed = word.slice(0, i - 1) + word[i] + word[i - 1] + word.slice(i + 1);
          if (host.split(".").includes(fixed) && contains(title, fixed)) return 2 + 1.8 + 1.5;
        }
      }
      // Keep a meaningful partial match only as a backup. A date alone is never a subject.
      const matched = words.filter(w => !missing.includes(w) && !/^(19|20)\d\d$/.test(w));
      const identifier = matched.some(w => /\d/.test(w) && /\p{L}/u.test(w));
      const compound = missing.some(w => {
        if (!/\p{Script=Han}/u.test(w) || w.length < 3) return false;
        let pairs = 0;
        for (let n = 1; n < w.length; n++) if (text.includes(w.slice(n-1,n+1))) pairs++;
        return pairs >= Math.floor(w.length / 2);
      });
      if (compound && (matched.length || words.length === 1)) return 0.85;
      if (!matched.some(w => contains(title,w) || family(w))) return 0;
      // Retain one-term corrections as low-confidence web results only when no strong hit survives.
      if (!identifier && matched.length < 2) return words.length === 2 ? 0.4 : 0;
      if (compounds.length && compounds.every(part => title.includes(part))) return focusedPartial;
      if (matched.length < words.length * 0.4 && !identifier) return 0;
      if (!compounds.length && words.length >= 4 &&
          topicWords.filter(titleMatch).length >= Math.max(2, Math.ceil(topicWords.length * 0.4))) return focusedPartial;
      return 0.8;
    }
    // Bare one-word searches also match surnames, municipalities and brands.
    // For file names require the subject at the front. For other sources prefer it there.
    const leadingSubject = title.startsWith(" " + words[0]);
    if (image && hit.engine === "wikicommons_images" && words.length === 1 && !leadingSubject) return 0;
    // A taxon like "blue whale catfish" is a different animal from a blue whale.
    if (image && hit.engine === "inaturalist" && title !== phrase) return 0;
    const titleHits = words.filter(titleMatch).length;
    if (!titleHits && (image || !text.includes(phrase))) return 0;
    const transactional = /\b(price|pricing|cost|tickets?|hours|opening|address|schedule)\b/i.test(query);
    const intentHit = /\b(price|pricing|cost|tickets?|hours|opening|address|schedule)\b/.test(title);
    if (!image && transactional && titleHits < words.length && !intentHit) return 0;
    const primaryDocs = !image && (host.startsWith("docs.") || host.startsWith("developer.") ||
      words.some(w => w.length > 2 && host.split(".").includes(w)));
    const merchandise = !image && /\b(poster|merchandise|wallpaper|coupon|collectible|shirt|gift)\b/.test(title)
      && !/\b(poster|merchandise|wallpaper|coupon|collectible|shirt|gift)\b/.test(subject);
    // A domain boost must not promote an off-site copy above a primary title match.
    const copy = !image && /\bwikipedia\b/i.test(hit.title) && !/(^|\.)wikipedia\.org$/.test(host);
    const exactHeading = !image && title.startsWith(phrase) &&
      tokens(hit.title.split(/\s+[|–—-]\s+/u, 1)[0]).map(stem).join(" ") === words.join(" ");
    const authority = !copy && /(?:^|\.)(?:gov|edu|gov\.uk|developer\.mozilla\.org|docs\.python\.org)$/.test(host);
    const aggregator = !image && (hit.engine === "wikidata" || host === "news.google.com");
    const focus = image ? 0 : all.filter(w => filler.has(w) && w.length > 3 && contains(text, stem(w))).length;
    if (image && /\b(?:anniversary|celebration|commemoration|reunion|logo|merchandise)\b/i.test(hit.title)
      && !/\b(?:anniversary|celebration|commemoration|reunion|logo|merchandise)\b/i.test(subject)) return 0;
    const entity = image && title === phrase && (hit.engine === "wikidata_images" || hit.engine === "inaturalist");
    if (image && hit.engine === "wikicommons_images" && /\d/.test(subject) &&
      /^\s*(?:19|20)\d\d\b/.test(hit.title) && !/\b(?:19|20)\d\d\b/.test(subject) &&
      !leadingSubject && /\s-\d+\s*$/.test(hit.title)) return 0;
    const path = target.pathname.toLowerCase().split("/").filter(Boolean);
    const reference = mdn && words.some(w => path.at(-1) === w && path.at(-2) !== w && w !== "javascript");
    const official = title.includes(" official ") && titleHits === words.length;
    const listMatch = listSize &&
      /\b(?:best|top)\b/i.test(hit.title) && tokens(hit.title).includes(listSize);
    const overview = !image && words.length <= 3 && titleHits === words.length &&
      (/\b(?:overview|explained|introduction|basics|troubleshooting)\b/i.test(hit.title) ||
       (connectors && /\bguide\b/i.test(hit.title)));
    const guide = !image && /\b(guide|documentation|docs)\b/i.test(query);
    const installTarget = !image && /安装|\binstall\b/i.test(subject) && !/模块|依赖|\b(?:modules?|dependencies|packages?)\b/i.test(subject);
    const addOn = installTarget && /模块|依赖|\b(?:module|dependency|package)\b/i.test(title);
    if (addOn) return 0.8;
    const tutorial = guide && /\b(install|guide|tutorial|documentation|docs|manual)\b/.test(title);
    const supportThread = guide && /\b(issue|error|bug|failure|problem|forum)\b/.test(title);
    const detail = image && /\b(gear|cockpit|engine|window|patch|part|replica|model|display|booster|produc(?:t|tion)|wheel|interior|manual|diagram)\b/.test(title)
      && !/\b(gear|cockpit|engines?|windows?|patch|parts?|replica|model|display|boosters?|production|wheels?|interior|manual|diagram)\b/i.test(subject);
    return 1 + titleHits / words.length + (primaryDocs ? 1.8 : 0) - (merchandise ? 2 : 0) + (title === phrase ? 1.5 : title.includes(phrase) ? 0.6 : 0)
      + (listMatch ? 1.8 : 0) + (tutorial ? 1.5 : overview ? 1.8 : 0) - (supportThread ? 3 : 0) + (guide && primaryDocs ? 2 : 0)
      + (authority ? 1.5 : 0) + (exactHeading ? 1.8 : 0) - (aggregator || copy ? 1.2 : 0) + Math.min(2, focus) * 0.45 + (official ? 2.5 : 0)
      + (entity || reference ? 2 : 0) + (image && leadingSubject ? 0.8 : 0) - (detail ? 2.4 : 0) - (missing.length ? 1.5 : 0)
      + (!image && transactional && intentHit ? 3 : 0)
      + (!image && /\bclinical trial\b/i.test(query) && title.includes(" clinical trial ") ? 1.6 : 0)
      + (!image && text.includes(phrase) && titleHits === words.length ? 0.3 : 0);
  }
  let primary: EngineId[] = ["wikipedia", "wikidata", "duckduckgo", "duckduckgo_extra", "brave", "mwmbl"];
  let backup: EngineId[] = ["bing", "qwant", "mojeek", "searxng", "brave_api", "exa", registry.getDefinition("tavily") ? "tavily" : "tavily_keyless"];
  if (image) {
    primary = ["wikidata_images", "bing_images", "wikicommons_images", "openverse"];
    if (/\b(nasa|space|apollo|saturn|moon|rocket|planet|shuttle|mars|astronaut|galaxy|telescope|boeing)\b/i.test(subject)) primary.unshift("nasa_images");
    if (!/\d|\b(?:moon|nasa|rocket|saturn|shuttle|galaxy|boeing|canon|eiffel)\b/i.test(subject)) primary.push("inaturalist");
    if (/\b(art|painting|sculpture|portrait|monet|gogh|picasso|museum)\b/i.test(subject)) primary.unshift("artic");
    backup = ["qwant_images", "google_images", "unsplash", "searxng_images", "brave_api_images", "pexels"];
  } else if (preset === "agent" && /\b(news|latest|headlines|yesterday|breaking)\b/i.test(query)) {
    primary = ["google_news", "bing_news", "wikinews", "brave", "duckduckgo_extra"];
  } else if (preset === "agent" && /\b(javascript|typescript|python|programming|node\.?js|api|css|html|rust|compiler|github|npm|linux|sql|csharp|java|docker|godot|code|function|react|vue)\b|c\+\+|c#/i.test(query)) {
    primary = ["mdn", "stackoverflow", "github", "stackexchange", "duckduckgo_extra", "brave"];
  } else if (preset === "agent" && /\b(research|papers?|studies|study|doi|clinical|trial|pubmed|arxiv|scientific|meta-analysis|journal)\b/i.test(query)) {
    primary = ["pubmed", "arxiv", "europe_pmc", "crossref", "openalex", "wikipedia"];
  } else if (/\b(hours|opening|address|directions|restaurants?|hotels?|nearby|near me|travel|tourism|tickets)\b/i.test(query)) {
    primary = ["bing", "wikivoyage", "brave", "duckduckgo_extra", "openstreetmap", "qwant"];
  } else if (/\b(price|pricing|buy|specs|review|product|services?)\b/i.test(query)) {
    primary = ["bing", "brave", "duckduckgo_extra", "mwmbl", "qwant"];
  } else if (/\b(history|historical|archive|biography|books?|isbn)\b/i.test(query)) {
    primary.push("internet_archive", "openlibrary");
  }
  return { query: subject, image, score, primary, backup: backup.filter(id => !primary.includes(id) && registry.getDefinition(id)) };
}

// Run a second wave only when the first wave has too few relevant, distinct candidates.
// Detach uncooperative adapters after the common deadline, preserving completed results.
export async function runPlan(registry: EngineRegistry, plan: SearchPlan, ctx: EngineContext, limit: number) {
  const hits: RawEngineHit[] = [], outcomes: EngineRunOutcome[] = [], warnings: string[] = [];
  const partial: RawEngineHit[] = [], focused: RawEngineHit[] = [];
  const controller = new AbortController();
  let deadlineReached = false;
  const signal = controller.signal;
  const goal = Math.min(5, Math.max(1, limit));
  const distinct = new Set<string>();
  const sources = new Set<string>();
  const hosts = new Map<string, number>();
  const launched = new Set<EngineId>();
  const started = Date.now();
  let pending = 0, backup = false;
  const cancel = () => controller.abort(deadlineReached ? "deadline" : undefined);
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  signal.addEventListener("abort", finish, { once: true });
  ctx.signal?.addEventListener("abort", cancel, { once: true });
  const deadline = setTimeout(() => { deadlineReached = true; cancel(); }, ctx.timeoutMs);
  // Web results from one provider can fill every slot with the same stale index.
  const enough = () => distinct.size >= goal && (plan.image || sources.size >= 2);
  const hedge = setTimeout(() => enough() ? finish() : startBackup(), Math.min(900, ctx.timeoutMs / 2));
  let grace: ReturnType<typeof setTimeout> | undefined;

  function startBackup() {
    if (backup || signal.aborted) return;
    backup = true;
    launch(plan.backup);
    allowSecondSource();
  }
  function allowSecondSource() {
    // A full set from one web provider can wait briefly for an independent result.
    if (!plan.image && backup && distinct.size >= goal && !grace) grace = setTimeout(finish, 750);
  }
  function launch(ids: EngineId[]) {
    for (const id of ids) {
      if (signal.aborted) break;
      const def = registry.getDefinition(id);
      if (!def || launched.has(id)) continue;
      launched.add(id);
      pending++;
      registry.fanOut(plan.query, [id], { ...ctx, signal }).then(batch => {
        if (signal.aborted) return;
        outcomes.push(...batch.outcomes);
        warnings.push(...batch.warnings);
        for (const hit of batch.hits) {
          const quality = plan.score(hit);
          if (quality <= 0 || (plan.image && !hit.mediaUrl && !hit.thumbnailUrl)) continue;
          if (!plan.image && quality < 1) {
            (quality === focusedPartial ? focused : partial).push(hit);
            continue;
          }
          hits.push(hit);
          if (quality >= 2 && id !== "artic") {
            // Several pages from one encyclopedia do not replace a general web search.
            const host = new URL(hit.url).hostname;
            const key = plan.image ? hit.mediaUrl || hit.thumbnailUrl! : canonicalizeUrl(hit.url);
            if (!plan.image && distinct.has(key)) sources.add(id);
            const count = hosts.get(host) ?? 0;
            if (!distinct.has(key) && (plan.image || count < 2)) {
              distinct.add(key);
              sources.add(id);
              hosts.set(host, count + 1);
            }
          }
        }
      }).catch(() => {
        if (!signal.aborted) outcomes.push({ engine: id, ok: false, hitCount: 0, elapsedMs: Date.now() - started, error: "Provider failed" });
      }).finally(() => {
        pending--;
        if (signal.aborted) return;
        if (enough() && (!plan.image || ((sources.size >= 2 || backup) &&
          outcomes.some(o => o.engine === "wikidata_images")))) return finish();
        if (!pending && !backup && !enough()) startBackup();
        allowSecondSource();
        if (!pending) finish();
      });
    }
    if (!pending) finish();
  }
  try {
    if (ctx.signal?.aborted) cancel();
    launch(plan.primary);
    await done;
  } finally {
    clearTimeout(hedge);
    clearTimeout(grace);
    clearTimeout(deadline);
    ctx.signal?.removeEventListener("abort", cancel);
    controller.abort();
  }
  const taxon = plan.image && hits.some(h => h.engine === "inaturalist");
  if (taxon) {
    for (let j = hits.length - 1; j >= 0; j--) {
      const h = hits[j];
      const place = h.engine === "wikidata_images" && /\b(parish|village|municipality|commune|district|town|settlement|album|video game)\b/i.test(h.snippet);
      const product = !/\d/.test(plan.query) && /\b[a-z]+[- ]?\d+[a-z]*\b/i.test(h.title);
      if (place || product) hits.splice(j, 1);
    }
  }
  if (!hits.length && (focused.length || partial.length)) {
    hits.push(...(focused.length ? focused : partial));
    warnings.push("Only partial subject matches were found. Verify details against the source.");
  } else if (!hits.length && outcomes.some(o => o.hitCount)) {
    warnings.push("Providers returned candidates but none matched the requested subject.");
  }
  for (const id of launched) if (!outcomes.some(o => o.engine === id)) {
    const stopReason = deadlineReached ? "deadline" : ctx.signal?.aborted ? "cancelled" : "satisfied";
    if (deadlineReached) registry.recordDeadline(id, Date.now() - started);
    outcomes.push({
      engine: id, ok: false, hitCount: 0, elapsedMs: Date.now() - started,
      skippedReason: "stopped", stopReason, error: deadlineReached ? "Search deadline" : "Enough matches"
    });
  }
  return { hits, outcomes, warnings };
}
