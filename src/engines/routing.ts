import type { EngineContext, EngineId, EngineRunOutcome, RawEngineHit, WebSearchOptions, FanoutSettings } from "../types.js";
import { ENGINE_PRESETS } from "../config/settings.js";
import type { EngineRegistry } from "./engine-registry.js";
import { canonicalizeUrl } from "../fusion/canonical-url.js";

const filler = new Set("a an the of to and in on for from with what which is are can i me please how when where why who do does did tell about show find search get latest current today news official website open opening hours time times near prices price photos photo picture pictures images image".split(" "));
const tokens = (s: string) => s.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+(?:[+#]+)?/gu) ?? [];
const stem = (w: string) => /^[a-z]{4,}s$/.test(w) && !w.endsWith("ss") ? w.slice(0, -1) : w;

export interface SearchPlan {
  primary: EngineId[];
  backup: EngineId[];
  query: string;
  image: boolean;
  score: (hit: RawEngineHit) => number;
}

export function planSearch(query: string, settings: FanoutSettings, options: WebSearchOptions | undefined, registry: EngineRegistry): SearchPlan | undefined {
  if (options?.engines !== undefined || options?.categories !== undefined || options?.adaptive === false) return;
  const preset = options?.preset ?? settings.defaultPreset;
  if (!["agent", "general", "images"].includes(preset)) return;
  if (!options?.preset && settings.engines.join() !== ENGINE_PRESETS[preset].join()) return;
  const image = preset === "images" || (preset === "agent" &&
    /^(?:(?:please |can you |could you )?(?:show|find|get|display)(?: me)? )?(?:some |a |an )?(?:pictures?|photos?|images?) (?:of|for) /i.test(query));
  const subject = image ? query.replace(/^.*?\b(?:pictures?|photos?|images?)\s+(?:of|for)\s+/i, "").trim() || query : query;
  const all = tokens(subject);
  const terms = all.filter(w => !filler.has(w) || (image && ["news", "current", "open", "time", "price"].includes(w)));
  const words = [...new Set((terms.length ? terms : all).map(stem))];
  const contains = (s: string, w: string) => s.includes(" " + w + " ") ||
    (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(w) && s.includes(w));
  const phrase = " " + words.join(" ") + " ";
  function score(hit: RawEngineHit): number {
    const title = " " + tokens(hit.title).map(stem).join(" ") + " ";
    const target = new URL(hit.url);
    const host = target.hostname;
    const mdn = host === "developer.mozilla.org";
    const text = image ? title : title + tokens(hit.snippet).map(stem).join(" ") + " " + (mdn ? "javascript " : "");
    const missing = words.filter(w => !contains(text, w));
    if (!words.length || missing.some(w => /\p{N}/u.test(w) || w.length === 1)) return 0;
    if (missing.length > Math.floor(words.length / (image ? 5 : 3))) return 0;
    // Bare one-word searches also match surnames, municipalities and brands.
    // For file names require the subject at the front. For other sources prefer it there.
    const leadingSubject = title.startsWith(" " + words[0]);
    if (image && hit.engine === "wikicommons_images" && words.length === 1 && !leadingSubject) return 0;
    const titleHits = words.filter(w => contains(title, w)).length;
    if (!titleHits && (image || !text.includes(phrase))) return 0;
    const transactional = /\b(price|pricing|cost|tickets?|hours|opening|address|schedule)\b/i.test(query);
    const intentHit = /\b(price|pricing|cost|tickets?|hours|opening|address|schedule)\b/.test(title);
    if (!image && transactional && titleHits < words.length && !intentHit) return 0;
    const authority = /(?:^|\.)(?:gov|edu|gov\.uk|developer\.mozilla\.org|docs\.python\.org)$/.test(host);
    const aggregator = !image && (hit.engine === "wikidata" || host === "news.google.com");
    const focus = image ? 0 : all.filter(w => filler.has(w) && w.length > 3 && contains(text, stem(w))).length;
    if (image && /\b(?:anniversary|celebration|commemoration|reunion|logo|merchandise)\b/i.test(hit.title)
      && !/\b(?:anniversary|celebration|commemoration|reunion|logo|merchandise)\b/i.test(subject)) return 0;
    const entity = image && title === phrase && (hit.engine === "wikidata_images" || hit.engine === "inaturalist");
    const path = target.pathname.toLowerCase().split("/").filter(Boolean);
    const reference = mdn && words.some(w => path.at(-1) === w && path.at(-2) !== w && w !== "javascript");
    const official = title.includes(" official ") && titleHits === words.length;
    const detail = image && /\b(gear|cockpit|window|patch|part|replica|model|display|booster|production)\b/.test(title)
      && !/\b(gear|cockpit|windows?|patch|part|replica|model|display|boosters?|production)\b/i.test(subject);
    return 1 + titleHits / words.length + (title === phrase ? 1.5 : title.includes(phrase) ? 0.6 : 0)
      + (authority ? 1.5 : 0) - (aggregator ? 1.2 : 0) + Math.min(2, focus) * 0.45 + (official ? 2.5 : 0)
      + (entity || reference ? 2 : 0) + (image && leadingSubject ? 0.8 : 0) - (detail ? 1 : 0) - (missing.length ? 1.5 : 0)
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
  const controller = new AbortController();
  const signal = controller.signal;
  const goal = Math.min(5, Math.max(1, limit));
  const distinct = new Set<string>();
  const sources = new Set<string>();
  const hosts = new Map<string, number>();
  const launched = new Set<EngineId>();
  const started = Date.now();
  let pending = 0, backup = false;
  const cancel = () => controller.abort();
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  signal.addEventListener("abort", finish, { once: true });
  ctx.signal?.addEventListener("abort", cancel, { once: true });
  const deadline = setTimeout(cancel, ctx.timeoutMs);
  const hedge = setTimeout(() => distinct.size >= goal ? finish() : startBackup(), Math.min(900, ctx.timeoutMs / 2));

  function startBackup() {
    if (backup || signal.aborted) return;
    backup = true;
    launch(plan.backup);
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
          if (!quality || (plan.image && !hit.mediaUrl && !hit.thumbnailUrl)) continue;
          hits.push(hit);
          if (quality >= 2) {
            // Several pages from one encyclopedia do not replace a general web search.
            const host = new URL(hit.url).hostname;
            const key = plan.image ? hit.mediaUrl || hit.thumbnailUrl! : canonicalizeUrl(hit.url);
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
        if (distinct.size >= goal && (sources.size >= 2 || backup)
          && (!plan.image || outcomes.some(o => o.engine === "wikidata_images"))) return finish();
        if (!pending && !backup && distinct.size < goal) startBackup();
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
    clearTimeout(deadline);
    ctx.signal?.removeEventListener("abort", cancel);
    controller.abort();
  }
  for (const id of launched) if (!outcomes.some(o => o.engine === id)) {
    outcomes.push({
      engine: id, ok: false, hitCount: 0, elapsedMs: Date.now() - started,
      skippedReason: "stopped", error: distinct.size >= goal ? "Enough matches" : "Search deadline"
    });
  }
  return { hits, outcomes, warnings };
}
