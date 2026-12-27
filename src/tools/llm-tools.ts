import { ENGINE_PRESETS } from "../config/settings.js";
import {
  DEFAULT_CRAWL_MAX_DEPTH,
  DEFAULT_CRAWL_MAX_PAGES,
  MAX_CRAWL_MAX_DEPTH,
  MAX_CRAWL_MAX_PAGES,
} from "../crawler/site-crawler.js";
import type { FanoutClient } from "../index.js";
import type { EngineId, EnginePreset, ExportFormat, FreshnessHint } from "../types.js";

const VALID_EXPORT_FORMATS = new Set<string>(["markdown", "json", "html", "csv", "rss"]);
const VALID_FRESHNESS_HINTS = new Set<string>(["auto", "live", "current", "evergreen"]);

function parseEnginesToolArg(raw: unknown): EngineId[] | string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw) && raw.every((item): item is string => typeof item === "string")) {
    return raw as EngineId[];
  }
  throw new TypeError(
    'Invalid "engines" tool argument: expected a comma-separated string or array of engine ID strings.'
  );
}

function parseOptionalPositiveIntArg(raw: unknown, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1 || !Number.isInteger(raw)) {
    throw new TypeError(`Invalid "${name}" tool argument: expected a positive integer.`);
  }
  return raw;
}

function parseOptionalNonNegativeIntArg(raw: unknown, name: string): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || !Number.isInteger(raw)) {
    throw new TypeError(`Invalid "${name}" tool argument: expected a non-negative integer.`);
  }
  return raw;
}

function parseOptionalBooleanArg(raw: unknown, name: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "boolean") {
    throw new TypeError(`Invalid "${name}" tool argument: expected a boolean.`);
  }
  return raw;
}

function parseOptionalStringArg(raw: unknown, name: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new TypeError(`Invalid "${name}" tool argument: expected a string.`);
  }
  return raw;
}

function parseOptionalStringArrayArg(raw: unknown, name: string): string[] | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw) && raw.every((item): item is string => typeof item === "string")) {
    return raw;
  }
  throw new TypeError(`Invalid "${name}" tool argument: expected an array of strings.`);
}

function parseFormatToolArg(raw: unknown): ExportFormat {
  if (raw === undefined) return "markdown";
  if (typeof raw === "string" && VALID_EXPORT_FORMATS.has(raw)) {
    return raw as ExportFormat;
  }
  throw new TypeError(
    `Invalid "format" tool argument: expected one of ${Array.from(VALID_EXPORT_FORMATS).join(", ")}.`
  );
}

function parseFreshnessToolArg(raw: unknown): FreshnessHint {
  if (raw === undefined) return "auto";
  if (typeof raw === "string" && VALID_FRESHNESS_HINTS.has(raw)) {
    return raw as FreshnessHint;
  }
  throw new TypeError(
    `Invalid "freshness" tool argument: expected one of ${Array.from(VALID_FRESHNESS_HINTS).join(", ")}.`
  );
}

function parsePresetToolArg(raw: unknown): EnginePreset | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "string" && raw in ENGINE_PRESETS) {
    return raw as EnginePreset;
  }
  throw new TypeError(
    `Invalid "preset" tool argument: expected one of ${Object.keys(ENGINE_PRESETS).join(", ")}.`
  );
}

/**
 * OpenAI / WebLLM / MCP-compatible tool schemas covering metasearch, full-page reading,
 * site mapping, bounded crawling, offline local BM25 indexing/search, and engine readiness checks.
 */
export const FANOUT_LLM_TOOLS = [
  {
    type: "function" as const,
    function: {
      name: "web_search",
      description:
        "Zero-key multi-engine metasearch with Reciprocal Rank Fusion (RRF), Readability + Turndown extraction, and BM25 sentence-level token compression.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search query or factual question.",
          },
          max_results: { type: "integer", minimum: 0, maximum: 500 },
          language: { type: "string", description: "Language tag, for example en-US or ja-JP." },
          safe_search: { type: "boolean", description: "False requests unfiltered results, true requires strict-capable providers. Omit for provider defaults." },
          deep_read: { type: "integer", minimum: 0, maximum: 50, description: "Number of pages to read." },
          preset: { type:"string", enum:Object.keys(ENGINE_PRESETS), description:"Use images to look up pictures. Default agent selects sources by query." },
          engines: {
            type: "string",
            description:
              "Optional comma-separated zero-key engines override (e.g. 'wikipedia,marginalia,brave,github,arxiv'). Omit to use the recommended agent preset.",
          },
          max_output_tokens: {
            type: "integer",
            description:
              "Optional positive integer output token ceiling applied structurally before serialization.",
          },
          freshness: {
            type: "string",
            enum: ["auto", "live", "current", "evergreen"],
            description: "Volatility / cache TTL hint.",
          },
          force_fresh: {
            type: "boolean",
            description: "Bypass local cache and fetch live search results.",
          },
          full_results: {
            type: "boolean",
            description: "Return uncompressed excerpts rather than sentence-compressed context.",
          },
          include_local_index: {
            type: "boolean",
            description:
              "Merge matching documents from the local full-text BM25 index into fused search results.",
          },
          format: {
            type: "string",
            enum: ["markdown", "json", "html", "csv", "rss"],
            description: "Output export format (defaults to markdown).",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "web_fetch",
      description:
        "Reads up to 8,000 tokens by default from a specific URL and converts main content into clean GitHub-Flavored Markdown via DOMParser, @mozilla/readability, and turndown.",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "Target public HTTP/HTTPS URL to extract.",
          },
          focus_query: {
            type: "string",
            description:
              "Optional focus question to compress the page to the highest-scoring BM25 passages.",
          },
          max_output_tokens: {
            type: "integer",
            description:
              "Optional positive integer token ceiling applied structurally before serialization.",
          },
          include_images: {
            type: "boolean",
            description:
              "Include extracted page image URLs (og:image, <img>, lazy-loaded srcset/picture) in output.",
          },
          respect_robots_txt: {
            type: "boolean",
            description:
              "Enforce origin /robots.txt RFC 9309 directives before fetching.",
          },
          format: {
            type: "string",
            enum: ["markdown", "json", "html", "csv", "rss"],
            description: "Export format (defaults to markdown).",
          },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "web_map",
      description:
        "Site Mapper: discovers, canonicalizes, and deduplicates links (with section/nav context) from a seed URL plus /robots.txt Sitemap directives and /sitemap.xml.",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "Seed public HTTP/HTTPS URL to map.",
          },
          path_prefix: {
            type: "string",
            description: "Optional URL path prefix filter (e.g. '/docs').",
          },
          include_external: {
            type: "boolean",
            description: "Include links pointing to external domains (default: false).",
          },
          include_subdomains: {
            type: "boolean",
            description: "Include links across subdomains of the seed host (default: false).",
          },
          include_sitemap: {
            type: "boolean",
            description: "Discover and merge URLs from robots.txt Sitemap directives and /sitemap.xml (default: true).",
          },
          max_links: {
            type: "integer",
            description: "Maximum deduplicated links to return (default: 100, max: 500).",
          },
          max_output_tokens: {
            type: "integer",
            description: "Optional positive integer token ceiling applied structurally before serialization.",
          },
          respect_robots_txt: {
            type: "boolean",
            description: "Enforce origin /robots.txt RFC 9309 directives on the seed URL.",
          },
          format: {
            type: "string",
            enum: ["markdown", "json", "html", "csv", "rss"],
            description: "Export format (defaults to markdown).",
          },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "web_crawl",
      description:
        "Bounded Documentation Crawler: performs a depth- and page-bounded BFS crawl, enforces SSRF & robots.txt rules, indexes pages into the local BM25 index, and returns globally ranked compressed Markdown.",
      parameters: {
        type: "object",
        properties: {
          url: {
            type: "string",
            description: "Seed public HTTP/HTTPS URL to crawl.",
          },
          focus_query: {
            type: "string",
            description: "Optional query used to rank crawled pages and extract the most relevant passages via Okapi BM25.",
          },
          max_pages: {
            type: "integer",
            description: `Maximum pages to crawl (default: ${DEFAULT_CRAWL_MAX_PAGES}, clamped to [1, ${MAX_CRAWL_MAX_PAGES}]).`,
          },
          max_depth: {
            type: "integer",
            description: `Maximum BFS link depth from the seed page (default: ${DEFAULT_CRAWL_MAX_DEPTH}, clamped to [0, ${MAX_CRAWL_MAX_DEPTH}]).`,
          },
          path_prefix: {
            type: "string",
            description: "Optional URL path prefix filter (e.g. '/guide').",
          },
          include_subdomains: {
            type: "boolean",
            description: "Follow links across subdomains of the seed host (default: false).",
          },
          max_output_tokens: {
            type: "integer",
            description: "Shared positive integer output token budget across all crawled pages.",
          },
          respect_robots_txt: {
            type: "boolean",
            description: "Enforce origin /robots.txt RFC 9309 rules during crawling (default: true).",
          },
          auto_index: {
            type: "boolean",
            description: "Automatically index crawled pages into the local full-text BM25 index (default: true).",
          },
          force_fresh: {
            type: "boolean",
            description: "Bypass cached leaf pages and fetch live responses from upstream (default: false).",
          },
          format: {
            type: "string",
            enum: ["markdown", "json", "html", "csv", "rss"],
            description: "Export format (defaults to markdown).",
          },
        },
        required: ["url"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "local_index",
      description:
        "Indexes a Markdown document or note into fanoutJS's zero-dependency local full-text Okapi BM25 index for instant offline retrieval.",
      parameters: {
        type: "object",
        properties: {
          title: {
            type: "string",
            description: "Document title.",
          },
          markdown: {
            type: "string",
            description: "Markdown or plain-text content to index.",
          },
          url: {
            type: "string",
            description: "Optional canonical HTTP/HTTPS source URL.",
          },
          id: {
            type: "string",
            description: "Optional stable document ID (defaults to canonical URL or title slug).",
          },
          site_name: {
            type: "string",
            description: "Optional site or collection name.",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Optional category tags.",
          },
        },
        required: ["title", "markdown"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "local_search",
      description:
        "Searches previously crawled, fetched, or indexed documents in the local full-text Okapi BM25 index offline with zero network calls.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Search query or technical phrase.",
          },
          max_results: {
            type: "integer",
            description: "Maximum matching documents to return (default: 8).",
          },
          max_output_tokens: {
            type: "integer",
            description: "Optional positive integer output token ceiling applied structurally before serialization.",
          },
          url_prefix: {
            type: "string",
            description: "Optional URL prefix filter.",
          },
          site_name: {
            type: "string",
            description: "Optional exact site/collection name filter.",
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Optional required tags filter.",
          },
          full_results: {
            type: "boolean",
            description: "Return full indexed Markdown instead of query-compressed excerpts.",
          },
          format: {
            type: "string",
            enum: ["markdown", "json", "html", "csv", "rss"],
            description: "Export format (defaults to markdown).",
          },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "check_engines",
      description:
        "Runs a bounded-concurrency pre-flight readiness probe across configured zero-key search providers and reports healthy, empty, blocked, or error status.",
      parameters: {
        type: "object",
        properties: {
          engines: {
            type: "string",
            description: "Optional comma-separated engine IDs to check.",
          },
          preset: {
            type: "string",
            enum: ["agent", "general", "science", "dev", "news", "media", "images", "packages", "open_apis", "all"],
            description: "Optional engine preset to check.",
          },
          canary_query: {
            type: "string",
            description: "Canary query string (default: 'typescript').",
          },
          timeout_ms: {
            type: "integer",
            description: "Per-engine timeout in milliseconds (default: 6000).",
          },
          format: {
            type: "string",
            enum: ["markdown", "json"],
            description: "Output format: aligned readiness table ('markdown') or structured 'json'.",
          },
        },
      },
    },
  },
  {
    type: "function" as const,
    function: {
      name: "fanout_status",
      description:
        "Inspects active zero-key search engines, circuit-breaker health, local index document count, and lifetime token savings.",
      parameters: {
        type: "object",
        properties: {},
      },
    },
  },
];

/**
 * Dispatches LLM / MCP tool calls (`web_search`, `web_fetch`, `web_map`, `web_crawl`,
 * `local_index`, `local_search`, `check_engines`, `fanout_status`).
 * Budgets are enforced structurally before serialization so JSON, RSS/XML, HTML, CSV,
 * and Markdown responses are never cut mid-document.
 */
export interface DispatchToolCallOptions {
  signal?: AbortSignal;
}

export async function dispatchFanoutToolCall(
  client: FanoutClient,
  toolName: string,
  args: Record<string, unknown>,
  options?: DispatchToolCallOptions
): Promise<string> {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    throw new TypeError("Tool call arguments must be a non-null object.");
  }
  const signal = options?.signal;
  if (signal?.aborted) {
    throw signal.reason instanceof Error
      ? signal.reason
      : new Error("Tool call aborted");
  }

  if (toolName === "web_search") {
    if (typeof args.query !== "string") {
      throw new TypeError('Invalid "query" tool argument: expected a string.');
    }
    const engines = parseEnginesToolArg(args.engines);
    const explicitBudget = parseOptionalPositiveIntArg(
      args.max_output_tokens,
      "max_output_tokens"
    );
    const fullResults = parseOptionalBooleanArg(args.full_results, "full_results") ?? false;
    const forceFresh = parseOptionalBooleanArg(args.force_fresh, "force_fresh") ?? false;
    const includeLocalIndex = parseOptionalBooleanArg(
      args.include_local_index,
      "include_local_index"
    );
    const freshness = parseFreshnessToolArg(args.freshness);
    const format = parseFormatToolArg(args.format);

    const res = await client.webSearch(args.query, {
      engines,
      preset: parsePresetToolArg(args.preset),
      maxResults: parseOptionalNonNegativeIntArg(args.max_results, "max_results"),
      language: parseOptionalStringArg(args.language, "language"),
      safeSearch: parseOptionalBooleanArg(args.safe_search, "safe_search"),
      deepReadTopN: parseOptionalNonNegativeIntArg(args.deep_read, "deep_read"),
      maxOutputTokens:
        explicitBudget ?? (!fullResults ? client.settings.ranker.maxOutputTokens : undefined),
      freshness,
      forceFresh,
      fullResults,
      includeLocalIndex,
      format,
      signal,
    });
    return res.formattedOutput;
  }

  if (toolName === "web_fetch" || toolName === "fetch_url") {
    if (typeof args.url !== "string") {
      throw new TypeError('Invalid "url" tool argument: expected a string.');
    }
    const focusQuery = parseOptionalStringArg(args.focus_query, "focus_query");
    const explicitBudget = parseOptionalPositiveIntArg(
      args.max_output_tokens,
      "max_output_tokens"
    );
    const includeImages = parseOptionalBooleanArg(args.include_images, "include_images");
    const respectRobotsTxt = parseOptionalBooleanArg(
      args.respect_robots_txt,
      "respect_robots_txt"
    );
    const format = parseFormatToolArg(args.format);
    const doc = await client.webFetch(args.url, {
      focusQuery,
      maxOutputTokens: explicitBudget ?? (focusQuery ? Math.min(8000,client.settings.ranker.maxOutputTokens) : 8000),
      includeImages,
      respectRobotsTxt,
      format,
      signal,
    });
    return doc.formattedOutput ?? doc.compressedMarkdown ?? doc.markdown;
  }

  if (toolName === "web_map") {
    if (typeof args.url !== "string") {
      throw new TypeError('Invalid "url" tool argument: expected a string.');
    }
    const pathPrefix = parseOptionalStringArg(args.path_prefix, "path_prefix");
    const includeExternal = parseOptionalBooleanArg(args.include_external, "include_external");
    const includeSubdomains = parseOptionalBooleanArg(
      args.include_subdomains,
      "include_subdomains"
    );
    const includeSitemap = parseOptionalBooleanArg(args.include_sitemap, "include_sitemap");
    const maxLinks = parseOptionalPositiveIntArg(args.max_links, "max_links");
    const maxOutputTokens = parseOptionalPositiveIntArg(
      args.max_output_tokens,
      "max_output_tokens"
    );
    const respectRobotsTxt = parseOptionalBooleanArg(
      args.respect_robots_txt,
      "respect_robots_txt"
    );
    const format = parseFormatToolArg(args.format);

    const res = await client.webMap(args.url, {
      pathPrefix,
      includeExternal,
      includeSubdomains,
      includeSitemap,
      maxLinks,
      maxOutputTokens,
      respectRobotsTxt,
      format,
      signal,
    });
    return res.formattedOutput;
  }

  if (toolName === "web_crawl") {
    if (typeof args.url !== "string") {
      throw new TypeError('Invalid "url" tool argument: expected a string.');
    }
    const focusQuery = parseOptionalStringArg(args.focus_query, "focus_query");
    const maxPages = parseOptionalPositiveIntArg(args.max_pages, "max_pages");
    const maxDepth = parseOptionalNonNegativeIntArg(args.max_depth, "max_depth");
    const pathPrefix = parseOptionalStringArg(args.path_prefix, "path_prefix");
    const includeSubdomains = parseOptionalBooleanArg(
      args.include_subdomains,
      "include_subdomains"
    );
    const maxOutputTokens = parseOptionalPositiveIntArg(
      args.max_output_tokens,
      "max_output_tokens"
    );
    const respectRobotsTxt = parseOptionalBooleanArg(
      args.respect_robots_txt,
      "respect_robots_txt"
    );
    const autoIndex = parseOptionalBooleanArg(args.auto_index, "auto_index");
    const forceFresh = parseOptionalBooleanArg(args.force_fresh, "force_fresh");
    const format = parseFormatToolArg(args.format);

    const res = await client.webCrawl(args.url, {
      focusQuery,
      maxPages,
      maxDepth,
      pathPrefix,
      includeSubdomains,
      maxOutputTokens: maxOutputTokens ?? client.settings.ranker.maxOutputTokens,
      respectRobotsTxt,
      autoIndex,
      forceFresh,
      format,
      signal,
    });
    return res.formattedOutput;
  }

  if (toolName === "local_index") {
    if (typeof args.title !== "string") {
      throw new TypeError('Invalid "title" tool argument: expected a string.');
    }
    if (typeof args.markdown !== "string") {
      throw new TypeError('Invalid "markdown" tool argument: expected a string.');
    }
    const url = parseOptionalStringArg(args.url, "url");
    const id = parseOptionalStringArg(args.id, "id");
    const siteName = parseOptionalStringArg(args.site_name, "site_name");
    const tags = parseOptionalStringArrayArg(args.tags, "tags");

    const indexed = client.indexDocument({
      id,
      url,
      title: args.title,
      markdown: args.markdown,
      siteName,
      tags,
    });
    return JSON.stringify(
      {
        ok: true,
        id: indexed.id,
        url: indexed.url,
        canonicalUrl: indexed.canonicalUrl,
        title: indexed.title,
        tokenCount: indexed.tokenCount,
        totalIndexedDocuments: client.localIndex.size,
      },
      null,
      2
    );
  }

  if (toolName === "local_search") {
    if (typeof args.query !== "string") {
      throw new TypeError('Invalid "query" tool argument: expected a string.');
    }
    const maxResults = parseOptionalNonNegativeIntArg(args.max_results, "max_results");
    const explicitBudget = parseOptionalPositiveIntArg(
      args.max_output_tokens,
      "max_output_tokens"
    );
    const urlPrefix = parseOptionalStringArg(args.url_prefix, "url_prefix");
    const siteName = parseOptionalStringArg(args.site_name, "site_name");
    const tags = parseOptionalStringArrayArg(args.tags, "tags");
    const fullResults = parseOptionalBooleanArg(args.full_results, "full_results") ?? false;
    const format = parseFormatToolArg(args.format);

    const res = client.localSearch(args.query, {
      maxResults,
      maxOutputTokens:
        explicitBudget ?? (!fullResults ? client.settings.ranker.maxOutputTokens : undefined),
      urlPrefix,
      siteName,
      tags,
      fullResults,
      format,
    });
    return res.formattedOutput;
  }

  if (toolName === "check_engines") {
    const engines = parseEnginesToolArg(args.engines);
    const preset = parsePresetToolArg(args.preset);
    const canaryQuery = parseOptionalStringArg(args.canary_query, "canary_query");
    const timeoutMs = parseOptionalPositiveIntArg(args.timeout_ms, "timeout_ms");
    const rawFormat = args.format;
    if (rawFormat !== undefined && rawFormat !== "markdown" && rawFormat !== "json") {
      throw new TypeError('Invalid "format" tool argument for check_engines: expected "markdown" or "json".');
    }

    const report = await client.checkEngines({
      engines,
      preset,
      canaryQuery,
      timeoutMs,
      signal,
    });
    return rawFormat === "json" ? JSON.stringify(report, null, 2) : report.formattedTable;
  }

  if (toolName === "fanout_status") {
    return JSON.stringify(client.getStatus(), null, 2);
  }

  throw new Error(`Unknown fanoutJS tool: ${toolName}`);
}
