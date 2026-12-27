import type {
  EngineCategory,
  EngineId,
  EnginePreset,
  ExportFormat,
  FanoutSettings,
} from "../types.js";

export const ALL_ENGINE_IDS: readonly EngineId[] = [
  // Zero-Key Open APIs & Feeds
  "wikipedia",
  "wikidata",
  "duckduckgo",
  "duckduckgo_extra",
  "marginalia",
  "mojeek",
  "arxiv",
  "pubmed",
  "crossref",
  "openalex",
  "stackoverflow",
  "stackexchange",
  "reddit",
  "hackernews",
  "github",
  "gitlab",
  "openstreetmap",
  // Zero-Key Code & Packages
  "pypi",
  "npm",
  "crates",
  "docker_hub",
  "mdn",
  "archlinux",
  // Zero-Key General Web Scrapers
  "google",
  "bing",
  "brave",
  "startpage",
  "qwant",
  "yahoo",
  "yandex",
  // Zero-Key News
  "google_news",
  "bing_news",
  "yahoo_news",
  "wikinews",
  // Zero-Key Images & Video
  "google_images",
  "bing_images",
  "qwant_images",
  "unsplash",
  "youtube_noapi",
  "vimeo",
  "peertube",
  "mwmbl",
  "wiby",
  "openlibrary",
  "wikivoyage",
  "wikibooks",
  "wikiquote",
  "wikisource",
  "wikispecies",
  "wikiversity",
  "wiktionary",
  "internet_archive",
  "europe_pmc",
  "tavily_keyless",
  "wikidata_images",
  "wikicommons_images",
  "nasa_images",
  "inaturalist",
  "artic",
  "openverse",
] as const;

export const ALL_CATEGORIES: readonly EngineCategory[] = [
  "general",
  "news",
  "science",
  "it",
  "packages",
  "images",
  "videos",
  "maps",
  "encyclopedia",
] as const;

const VALID_ENGINE_SET = new Set<string>(ALL_ENGINE_IDS);
const VALID_CATEGORY_SET = new Set<string>(ALL_CATEGORIES);
const VALID_FORMAT_SET = new Set<string>(["html", "json", "csv", "rss", "markdown"]);

/**
 * Recommended Zero-Key Presets.
 * Static engine lists. The adaptive planner applies to the default agent, general and images presets.
 */
export const ENGINE_PRESETS: Record<EnginePreset, EngineId[]> = {
  agent: [
    "wikipedia",
    "wikidata",
    "duckduckgo",
    "duckduckgo_extra",
    "marginalia",
    "mojeek",
    "brave",
    "hackernews",
    "stackoverflow",
    "reddit",
    "github",
    "mdn",
    "arxiv",
    "openalex",
  ],
  open_apis: [
    "mwmbl", "wiby", "openlibrary", "wikivoyage", "wikibooks", "wikiquote", "wikisource", "wikispecies", "wikiversity", "wiktionary", "internet_archive", "europe_pmc",
    "wikipedia",
    "wikidata",
    "duckduckgo",
    "marginalia",
    "arxiv",
    "pubmed",
    "crossref",
    "openalex",
    "stackoverflow",
    "stackexchange",
    "reddit",
    "hackernews",
    "github",
    "gitlab",
    "openstreetmap",
    "npm",
    "crates",
    "docker_hub",
    "mdn",
    "archlinux",
    "wikinews",
    "peertube",
  ],
  general: [
    "bing", "mwmbl",
    "duckduckgo",
    "duckduckgo_extra",
    "brave",
    "mojeek",
    "marginalia",
    "startpage",
    "qwant",
    "yahoo",
    "wikipedia",
    "reddit",
  ],
  science: ["europe_pmc", "arxiv", "pubmed", "crossref", "openalex", "wikipedia", "wikidata"],
  dev: [
    "stackoverflow",
    "stackexchange",
    "github",
    "gitlab",
    "hackernews",
    "mdn",
    "archlinux",
    "npm",
    "pypi",
    "crates",
    "docker_hub",
  ],
  packages: ["npm", "pypi", "crates", "docker_hub", "github", "gitlab"],
  news: ["google_news", "bing_news", "yahoo_news", "wikinews", "reddit", "hackernews"],
  images: ["bing_images", "qwant_images", "google_images", "unsplash", "wikidata_images", "wikicommons_images", "nasa_images", "inaturalist", "artic", "openverse"],
  media: [
    "wikidata_images", "wikicommons_images", "nasa_images", "inaturalist", "artic", "openverse",
    "unsplash",
    "qwant_images",
    "bing_images",
    "google_images",
    "peertube",
    "youtube_noapi",
    "vimeo",
  ],
  all: [...ALL_ENGINE_IDS],
};

export const DEFAULT_SETTINGS: FanoutSettings = {
  adaptive: true,
  defaultPreset: "agent",
  engines: [...ENGINE_PRESETS.agent],
  timeoutMs: 8000,
  maxResults: 15,
  rrfK: 60,
  consensusBonus: 0.012,
  formats: ["markdown", "json", "html", "csv", "rss"],
  reader: {
    timeoutMs: 10000,
    maxBytes: 2 * 1024 * 1024,
    charThreshold: 220,
    includeLinks: true,
    includeImages: false,
    blockPrivateNetworks: true,
    respectRobotsTxt: false,
    robotsUserAgent: "fanoutjs",
  },
  ranker: {
    fetchTopPages: 4,
    maxOutputTokens: 1600,
    bm25K1: 1.5,
    bm25B: 0.75,
    contextWindowSentences: 1,
  },
  cache: {
    enabled: true,
    ttlLiveSeconds: 900,
    ttlCurrentSeconds: 21600,
    ttlEvergreenSeconds: 604800,
  },
};

export function parseEnginesParam(
  input?: EngineId[] | string | null,
  opts?: { strict?: boolean; allowedIds?: ReadonlySet<string> }
): EngineId[] {
  if (input === undefined || input === null) return [];
  const allowed = opts?.allowedIds ?? VALID_ENGINE_SET;
  const rawList = Array.isArray(input)
    ? input.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
    : String(input)
        .split(/[,\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);

  if (opts?.strict) {
    if (rawList.length === 0) {
      throw new Error("Explicit engines override must specify at least one engine ID.");
    }
    const unknown = rawList.filter((item) => !allowed.has(item));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown engine ID(s): ${unknown.join(", ")}. Valid engines: ${Array.from(allowed).join(", ")}`
      );
    }
  }

  const seen = new Set<EngineId>();
  const out: EngineId[] = [];
  for (const item of rawList) {
    if (allowed.has(item) && !seen.has(item as EngineId)) {
      seen.add(item as EngineId);
      out.push(item as EngineId);
    }
  }
  return out;
}

export function parseCategoriesParam(
  input?: EngineCategory[] | string | null,
  opts?: { strict?: boolean }
): EngineCategory[] {
  if (input === undefined || input === null) return [];
  const rawList = Array.isArray(input)
    ? input.map((s) => String(s).trim().toLowerCase()).filter(Boolean)
    : String(input)
        .split(/[,\s]+/)
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);

  if (opts?.strict) {
    if (rawList.length === 0) {
      throw new Error("Explicit categories filter must specify at least one category.");
    }
    const unknown = rawList.filter((c) => !VALID_CATEGORY_SET.has(c));
    if (unknown.length > 0) {
      throw new Error(
        `Unknown category(s): ${unknown.join(", ")}. Valid categories: ${ALL_CATEGORIES.join(", ")}`
      );
    }
  }

  const seen = new Set<EngineCategory>();
  const out: EngineCategory[] = [];
  for (const c of rawList) {
    if (VALID_CATEGORY_SET.has(c) && !seen.has(c as EngineCategory)) {
      seen.add(c as EngineCategory);
      out.push(c as EngineCategory);
    }
  }
  return out;
}

/**
 * Lightweight zero-dependency parser for fanoutJS `settings.yml` files.
 * Enforces strict validation on `engines`, `formats`, and `default_preset` so a typo or empty
 * `engines: []` list throws immediately rather than broadening queries to default engines.
 */
export const MAX_TIMEOUT_MS = 600_000;
export const MAX_READER_BYTES = 100 * 1024 * 1024;
const MAX_CACHE_TTL_SECONDS = 365 * 24 * 3600;

export function assertBoundedInt(
  value: unknown,
  field: string,
  min: number,
  max: number
): number {
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new RangeError(
      `Invalid setting "${field}" (${String(value)}): expected an integer in [${min}, ${max}].`
    );
  }
  return value;
}

function assertBoundedNumber(
  value: unknown,
  field: string,
  min: number,
  max: number
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new RangeError(
      `Invalid setting "${field}" (${String(value)}): expected a finite number in [${min}, ${max}].`
    );
  }
  return value;
}

/**
 * Validates every numeric, integer, and range constraint across `FanoutSettings`
 * identically for both `parseSettingsYaml()` and programmatic `new FanoutClient({ settings })` (Finding 20).
 */
export function validateFanoutSettings(settings: FanoutSettings): FanoutSettings {
  assertBoundedInt(settings.timeoutMs, "search.timeout_ms", 1, MAX_TIMEOUT_MS);
  assertBoundedInt(settings.maxResults, "search.max_results", 0, 500);
  assertBoundedNumber(settings.rrfK, "search.rrf_k", 1, 10_000);
  assertBoundedNumber(settings.consensusBonus, "search.consensus_bonus", 0, 10);

  assertBoundedInt(settings.reader.timeoutMs, "reader.timeout_ms", 1, MAX_TIMEOUT_MS);
  assertBoundedInt(settings.reader.maxBytes, "reader.max_bytes", 1, MAX_READER_BYTES);
  assertBoundedInt(settings.reader.charThreshold, "reader.char_threshold", 0, 1_000_000);

  assertBoundedInt(settings.ranker.fetchTopPages, "ranker.fetch_top_pages", 0, 50);
  assertBoundedInt(settings.ranker.maxOutputTokens, "ranker.max_output_tokens", 1, 2_000_000);
  assertBoundedNumber(settings.ranker.bm25K1, "ranker.bm25_k1", 0, 20);
  assertBoundedNumber(settings.ranker.bm25B, "ranker.bm25_b", 0, 1);
  assertBoundedInt(
    settings.ranker.contextWindowSentences,
    "ranker.context_window_sentences",
    0,
    20
  );

  assertBoundedInt(
    settings.cache.ttlLiveSeconds,
    "cache.ttl_live_seconds",
    0,
    MAX_CACHE_TTL_SECONDS
  );
  assertBoundedInt(
    settings.cache.ttlCurrentSeconds,
    "cache.ttl_current_seconds",
    0,
    MAX_CACHE_TTL_SECONDS
  );
  assertBoundedInt(
    settings.cache.ttlEvergreenSeconds,
    "cache.ttl_evergreen_seconds",
    0,
    MAX_CACHE_TTL_SECONDS
  );

  return settings;
}

export function parseSettingsYaml(
  yamlText: string,
  opts?: { allowedEngineIds?: ReadonlySet<string> }
): FanoutSettings {
  const allowedEngines = opts?.allowedEngineIds ?? VALID_ENGINE_SET;

  const next: FanoutSettings = {
    ...DEFAULT_SETTINGS,
    engines: [...DEFAULT_SETTINGS.engines],
    formats: [...DEFAULT_SETTINGS.formats],
    reader: { ...DEFAULT_SETTINGS.reader },
    ranker: { ...DEFAULT_SETTINGS.ranker },
    cache: { ...DEFAULT_SETTINGS.cache },
  };

  const KNOWN_SECTIONS = new Set(["search", "reader", "ranker", "cache"]);
  let section = "";
  let activeList: "engines" | "formats" | "" = "";
  let activeListOwnerIndent = 0;
  let sawEnginesKey = false;
  let sawFormatsKey = false;
  const rawYamlEngines: string[] = [];
  const rawYamlFormats: string[] = [];

  const parseFiniteNumber = (raw: string, keyName: string, secName: string): number => {
    const num = Number(raw);
    if (!raw || !Number.isFinite(num)) {
      throw new Error(
        `Invalid numeric value "${raw}" for "${keyName}" under "${secName}:" in settings YAML.`
      );
    }
    return num;
  };

  const parseBooleanValue = (raw: string, keyName: string, secName: string): boolean => {
    if (raw === "true") return true;
    if (raw === "false") return false;
    throw new Error(
      `Invalid boolean value "${raw}" for "${keyName}" under "${secName}:" in settings YAML.`
    );
  };

  for (const rawLine of yamlText.split(/\r?\n/)) {
    if (!rawLine.trim() || rawLine.trim().startsWith("#")) continue;
    const strippedComment = rawLine.replace(/\s+#.*$/, "");
    if (!strippedComment.trim() || strippedComment.trim().startsWith("#")) continue;

    const indent = strippedComment.match(/^\s*/)?.[0].length ?? 0;
    const line = strippedComment.trim();

    if (line === "-" || line.startsWith("- ")) {
      if (!activeList || indent < activeListOwnerIndent) {
        throw new Error(
          `Unexpected YAML list item "${line}" outside an engines or formats list.`
        );
      }
      const val = line.slice(1).trim().replace(/^["']|["']$/g, "").toLowerCase();
      if (!val) {
        throw new Error(`Empty list item in "${activeList}" list in settings YAML.`);
      }
      if (activeList === "engines") {
        rawYamlEngines.push(val);
      } else {
        rawYamlFormats.push(val);
      }
      continue;
    }

    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) {
      throw new Error(`Invalid YAML line "${line}" in settings YAML.`);
    }

    // Any top-level mapping key resets the active section so keys after `reader:`/`ranker:`/`cache:` never inherit it
    if (indent === 0) {
      section = "";
    } else if (section === "") {
      throw new Error(`Unexpected indented YAML key "${line}" outside a top-level section.`);
    }

    activeList = "";

    const key = line.slice(0, colonIdx).trim();
    const val = line.slice(colonIdx + 1).trim().replace(/^["']|["']$/g, "");

    if (indent === 0 && val === "") {
      if (key === "engines") {
        sawEnginesKey = true;
        activeList = "engines";
        activeListOwnerIndent = 0;
        continue;
      }
      if (key === "formats") {
        sawFormatsKey = true;
        activeList = "formats";
        activeListOwnerIndent = 0;
        continue;
      }
      if (!KNOWN_SECTIONS.has(key)) {
        throw new Error(
          `Unknown top-level YAML section "${key}". Expected one of: search, reader, ranker, cache, engines, formats.`
        );
      }
      section = key;
      continue;
    }

    if (key === "engines" || key === "formats") {
      if (section !== "search" && section !== "") {
        throw new Error(
          `YAML key "${key}" must be placed under "search:" or top-level, not "${section}:".`
        );
      }
      if (key === "engines") sawEnginesKey = true;
      else sawFormatsKey = true;

      if (val === "") {
        activeList = key;
        activeListOwnerIndent = indent;
        continue;
      }

      if (val.startsWith("[") && val.endsWith("]")) {
        const items = val
          .slice(1, -1)
          .split(",")
          .map((s) => s.trim().replace(/^["']|["']$/g, "").toLowerCase())
          .filter(Boolean);
        if (key === "engines") {
          rawYamlEngines.push(...items);
        } else {
          rawYamlFormats.push(...items);
        }
        continue;
      }

      const scalarItems = val
        .split(/[,\s]+/)
        .map((s) => s.trim().replace(/^["']|["']$/g, "").toLowerCase())
        .filter(Boolean);
      if (key === "engines") {
        rawYamlEngines.push(...scalarItems);
      } else {
        rawYamlFormats.push(...scalarItems);
      }
      continue;
    }

    if (section === "") {
      throw new Error(
        `Unknown top-level YAML key "${key}". Expected one of: search, reader, ranker, cache, engines, formats.`
      );
    }

    if (val === "") {
      throw new Error(
        `Missing value or unknown nested mapping "${key}:" under "${section}:" in settings YAML.`
      );
    }

    if (section === "search") {
      if (key === "adaptive") {
        next.adaptive = parseBooleanValue(val, key, section);
      } else if (key === "default_preset") {
        if (!(val in ENGINE_PRESETS)) {
          throw new Error(`Unknown default_preset in settings YAML: "${val}"`);
        }
        next.defaultPreset = val as EnginePreset;
      } else if (key === "timeout_ms") {
        next.timeoutMs = parseFiniteNumber(val, key, section);
      } else if (key === "max_results") {
        next.maxResults = parseFiniteNumber(val, key, section);
      } else if (key === "rrf_k") {
        next.rrfK = parseFiniteNumber(val, key, section);
      } else if (key === "consensus_bonus") {
        next.consensusBonus = parseFiniteNumber(val, key, section);
      } else {
        throw new Error(`Unknown key "${key}" under "search:" in settings YAML.`);
      }
    } else if (section === "reader") {
      if (key === "timeout_ms") {
        next.reader.timeoutMs = parseFiniteNumber(val, key, section);
      } else if (key === "max_bytes") {
        next.reader.maxBytes = parseFiniteNumber(val, key, section);
      } else if (key === "char_threshold") {
        next.reader.charThreshold = parseFiniteNumber(val, key, section);
      } else if (key === "include_links") {
        next.reader.includeLinks = parseBooleanValue(val, key, section);
      } else if (key === "include_images") {
        next.reader.includeImages = parseBooleanValue(val, key, section);
      } else if (key === "block_private_networks") {
        next.reader.blockPrivateNetworks = parseBooleanValue(val, key, section);
      } else if (key === "respect_robots_txt") {
        next.reader.respectRobotsTxt = parseBooleanValue(val, key, section);
      } else if (key === "robots_user_agent") {
        next.reader.robotsUserAgent = val;
      } else {
        throw new Error(`Unknown key "${key}" under "reader:" in settings YAML.`);
      }
    } else if (section === "ranker") {
      if (key === "fetch_top_pages") {
        next.ranker.fetchTopPages = parseFiniteNumber(val, key, section);
      } else if (key === "max_output_tokens") {
        next.ranker.maxOutputTokens = parseFiniteNumber(val, key, section);
      } else if (key === "bm25_k1") {
        next.ranker.bm25K1 = parseFiniteNumber(val, key, section);
      } else if (key === "bm25_b") {
        next.ranker.bm25B = parseFiniteNumber(val, key, section);
      } else if (key === "context_window_sentences") {
        next.ranker.contextWindowSentences = parseFiniteNumber(val, key, section);
      } else {
        throw new Error(`Unknown key "${key}" under "ranker:" in settings YAML.`);
      }
    } else if (section === "cache") {
      if (key === "enabled") {
        next.cache.enabled = parseBooleanValue(val, key, section);
      } else if (key === "ttl_live_seconds") {
        next.cache.ttlLiveSeconds = parseFiniteNumber(val, key, section);
      } else if (key === "ttl_current_seconds") {
        next.cache.ttlCurrentSeconds = parseFiniteNumber(val, key, section);
      } else if (key === "ttl_evergreen_seconds") {
        next.cache.ttlEvergreenSeconds = parseFiniteNumber(val, key, section);
      } else {
        throw new Error(`Unknown key "${key}" under "cache:" in settings YAML.`);
      }
    }
  }

  if (sawEnginesKey) {
    next.engines = parseEnginesParam(rawYamlEngines as EngineId[], {
      strict: true,
      allowedIds: allowedEngines,
    });
  } else {
    next.engines = [...ENGINE_PRESETS[next.defaultPreset]];
  }

  if (sawEnginesKey) next.allowedEngines = [...next.engines];

  if (sawFormatsKey) {
    if (rawYamlFormats.length === 0) {
      throw new Error("Explicit formats list in settings YAML must specify at least one format.");
    }
    const unknownFormats = rawYamlFormats.filter((f) => !VALID_FORMAT_SET.has(f));
    if (unknownFormats.length > 0) {
      throw new Error(`Unknown export format(s) in settings YAML: ${unknownFormats.join(", ")}`);
    }
    next.formats = Array.from(new Set(rawYamlFormats as ExportFormat[]));
  }

  return validateFanoutSettings(next);
}
