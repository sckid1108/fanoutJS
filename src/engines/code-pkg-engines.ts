import type { EngineContext, EngineDefinition, RawEngineHit } from "../types.js";
import {
  assertNoMediaWikiApiError,
  EngineBlockedError,
  fetchProviderJson,
} from "./open-api-engines.js";
import {
  assertAuthoritativeHtmlEmptySerp,
  assertHttpStatusNotBlocked,
  assertNotHtmlChallengeDocument,
} from "./scraper-engines.js";

function stripHtml(s: string): string {
  return s.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

function fetchJsonSafe<T>(url: string, ctx: EngineContext, engineName: string): Promise<T> {
  return fetchProviderJson<T>(url, ctx, undefined, engineName);
}

function assertPkgCollection<T>(
  collection: unknown,
  engineName: string,
  fieldLabel: string
): T[] {
  if (!Array.isArray(collection)) {
    throw new Error(
      `Invalid ${engineName} API response envelope: expected array at ${fieldLabel}.`
    );
  }
  return collection as T[];
}

export const CODE_PKG_ENGINES: EngineDefinition[] = [
  {
    id: "npm",
    label: "npm Registry Search API",
    kind: "open_api",
    categories: ["packages", "it"],
    weight: 1.05,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(
        query
      )}&size=${Math.min(ctx.maxPerEngine, 10)}`;
      const data = await fetchJsonSafe<{
        objects?: Array<{
          package: {
            name: string;
            version: string;
            description?: string;
            date?: string;
            links?: { npm?: string; repository?: string; homepage?: string };
          };
        }>;
      }>(url, ctx, "npm");
      const npmObjects = assertPkgCollection<{
        package: {
          name: string;
          version: string;
          description?: string;
          date?: string;
          links?: { npm?: string; repository?: string; homepage?: string };
        };
      }>(data?.objects, "npm", "objects");
      return npmObjects.map((obj, idx): RawEngineHit => {
        const p = obj.package;
        return {
          engine: "npm",
          rank: idx + 1,
          url: p.links?.npm || `https://www.npmjs.com/package/${p.name}`,
          title: `${p.name}@${p.version} — npm`,
          snippet: p.description || `npm package ${p.name}`,
          publishedAt: p.date,
          category: "packages",
        };
      });
    },
  },
  {
    id: "pypi",
    label: "PyPI Python Package Index",
    kind: "scraper",
    categories: ["packages", "it"],
    weight: 1.0,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const hits: RawEngineHit[] = [];
      const singlePkg = query.trim();
      let exactFailureErr: unknown = null;
      if (/^[a-zA-Z0-9._-]+$/.test(singlePkg)) {
        try {
          const exact = await fetchJsonSafe<{
            info?: { name: string; version: string; summary?: string; package_url?: string };
          }>(`https://pypi.org/pypi/${encodeURIComponent(singlePkg)}/json`, ctx, "pypi");
          if (exact.info?.name) {
            hits.push({
              engine: "pypi",
              rank: 1,
              url: exact.info.package_url || `https://pypi.org/project/${exact.info.name}/`,
              title: `${exact.info.name} ${exact.info.version} — PyPI`,
              snippet: exact.info.summary || `Python package ${exact.info.name}`,
              category: "packages",
            });
          }
        } catch (err) {
          // HTTP 404 simply means `singlePkg` is not an exact package name; track any transport/rate-limit failure
          const isNotFound = err instanceof Error && /\bHTTP 404\b/.test(err.message);
          if (!isNotFound) {
            exactFailureErr = err;
          }
        }
      }

      try {
        const searchUrl = `https://pypi.org/search/?q=${encodeURIComponent(query)}`;
        const res = await ctx.transport.request({
          url: searchUrl,
          timeoutMs: ctx.timeoutMs,
        });
        assertHttpStatusNotBlocked("pypi", res.status, res.statusText, res.headers);

        if (!res.ok) {
          throw new Error(`pypi HTTP ${res.status}`);
        }
        if (res.truncated) {
          ctx.reportPartialFailure?.(
            `pypi search HTML was truncated at ${res.byteLength} bytes.`
          );
        }

        const doc = ctx.dom.parseHtml(res.text);
        const cards = Array.from(doc.querySelectorAll("a.package-snippet"));
        assertNotHtmlChallengeDocument("pypi", doc, {
          finalUrl: res.finalUrl || searchUrl,
          hasResults: cards.length > 0,
          serpShellSelectors: ["form.search-form", ".left-layout"],
        });
        if (cards.length === 0) {
          assertAuthoritativeHtmlEmptySerp("pypi", doc, {
            serpContainerSelectors: ["form.search-form", ".left-layout", "input[name='q']"],
            emptyStateSelectors: [".callout-block", "p[role='status']"],
            emptyStatePatterns: [
              /\bthere\s+were\s+no\s+results\s+for\b/i,
              /\bno\s+results\s+found\b/i,
              /\b0\s+projects\s+for\b/i,
            ],
          });
        }

        if (exactFailureErr) {
          const msg =
            exactFailureErr instanceof Error ? exactFailureErr.message : String(exactFailureErr);
          ctx.reportPartialFailure?.(msg);
        }

        for (const card of cards) {
          if (hits.length >= ctx.maxPerEngine) break;
          const href = card.getAttribute("href");
          if (!href) continue;
          const fullUrl = new URL(href, "https://pypi.org").href;
          if (hits.some((h) => h.url === fullUrl)) continue;
          const name = card.querySelector(".package-snippet__name")?.textContent?.trim() ?? "";
          const ver = card.querySelector(".package-snippet__version")?.textContent?.trim() ?? "";
          const desc =
            card.querySelector(".package-snippet__description")?.textContent?.trim() ?? "";
          hits.push({
            engine: "pypi",
            rank: hits.length + 1,
            url: fullUrl,
            title: `${name} ${ver}`.trim() + " — PyPI",
            snippet: desc || `PyPI package ${name}`,
            category: "packages",
          });
        }
        return hits;
      } catch (searchErr) {
        // Preserve already-retrieved exact package hit on secondary search timeout/error and report partial failure
        if (hits.length > 0) {
          const msg = searchErr instanceof Error ? searchErr.message : String(searchErr);
          ctx.reportPartialFailure?.(msg);
          return hits;
        }
        throw searchErr;
      }
    },
  },
  {
    id: "crates",
    label: "crates.io Rust Registry API",
    kind: "open_api",
    categories: ["packages", "it"],
    weight: 1.0,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://crates.io/api/v1/crates?q=${encodeURIComponent(
        query
      )}&per_page=${Math.min(ctx.maxPerEngine, 10)}`;
      const data = await fetchJsonSafe<{
        crates?: Array<{
          id: string;
          name: string;
          max_version?: string;
          description?: string | null;
          downloads?: number;
          updated_at?: string;
        }>;
      }>(url, ctx, "crates");
      const crateItems = assertPkgCollection<{
        id: string;
        name: string;
        max_version?: string;
        description?: string | null;
        downloads?: number;
        updated_at?: string;
      }>(data?.crates, "crates", "crates");
      return crateItems.map((c, idx): RawEngineHit => ({
        engine: "crates",
        rank: idx + 1,
        url: `https://crates.io/crates/${encodeURIComponent(c.name)}`,
        title: `${c.name}${c.max_version ? ` v${c.max_version}` : ""} — crates.io`,
        snippet: [
          c.description?.replace(/\s+/g, " ").trim(),
          c.downloads !== undefined ? `${c.downloads} downloads` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        publishedAt: c.updated_at,
        category: "packages",
      }));
    },
  },
  {
    id: "docker_hub",
    label: "Docker Hub Repositories API",
    kind: "open_api",
    categories: ["packages", "it"],
    weight: 0.95,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://hub.docker.com/v2/search/repositories/?query=${encodeURIComponent(
        query
      )}&page_size=${Math.min(ctx.maxPerEngine, 10)}`;
      const data = await fetchJsonSafe<{
        results?: Array<{
          repo_name: string;
          short_description?: string;
          star_count?: number;
          pull_count?: number;
          is_official?: boolean;
        }>;
      }>(url, ctx, "docker_hub");
      const dockerResults = assertPkgCollection<{
        repo_name: string;
        short_description?: string;
        star_count?: number;
        pull_count?: number;
        is_official?: boolean;
      }>(data?.results, "docker_hub", "results");
      return dockerResults.map((r, idx): RawEngineHit => {
        const path = r.is_official ? `_/${r.repo_name}` : `r/${r.repo_name}`;
        return {
          engine: "docker_hub",
          rank: idx + 1,
          url: `https://hub.docker.com/${path}`,
          title: `${r.repo_name} — Docker Hub`,
          snippet: [
            r.short_description,
            r.star_count !== undefined ? `★ ${r.star_count}` : null,
            r.pull_count !== undefined ? `Pulls: ${r.pull_count}` : null,
          ]
            .filter(Boolean)
            .join(" · "),
          category: "packages",
        };
      });
    },
  },
  {
    id: "mdn",
    label: "MDN Web Docs Search API",
    kind: "open_api",
    categories: ["it"],
    weight: 1.15,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const locale = ctx.language || "en-US";
      // Broad site and language terms drown out the requested API in MDN's ranking.
      const topic = query.replace(/\bMDN\b/gi, " ").trim() || query;
      const api = topic.replace(/^(?:javascript|js)\s+/i, "").trim();
      const url = `https://developer.mozilla.org/api/v1/search?q=${encodeURIComponent(
        /[.\s]/.test(api) ? api : topic
      )}&locale=${encodeURIComponent(locale)}`;
      const data = await fetchJsonSafe<{
        documents?: Array<{
          mdn_url: string;
          title: string;
          summary?: string;
        }>;
      }>(url, ctx, "mdn");
      const mdnDocs = assertPkgCollection<{
        mdn_url: string;
        title: string;
        summary?: string;
      }>(data?.documents, "mdn", "documents");
      return mdnDocs.slice(0, ctx.maxPerEngine).map((d, idx): RawEngineHit => ({
        engine: "mdn",
        rank: idx + 1,
        url: new URL(d.mdn_url, "https://developer.mozilla.org").href,
        title: `${d.title} — MDN`,
        snippet: (d.summary ?? "").replace(/\s+/g, " ").trim(),
        category: "it",
      }));
    },
  },
  {
    id: "archlinux",
    label: "Arch Linux Wiki API",
    kind: "open_api",
    categories: ["it"],
    weight: 1.0,
    agentSafe: true,
    requiresKey: false,
    supportsSafeSearch: false,
    async search(query, ctx) {
      const url = `https://wiki.archlinux.org/api.php?action=query&list=search&srsearch=${encodeURIComponent(
        query
      )}&srlimit=${Math.min(ctx.maxPerEngine, 10)}&format=json&origin=*`;
      const data = await fetchJsonSafe<{
        query?: { search?: Array<{ title: string; snippet: string; timestamp?: string }> };
      }>(url, ctx, "archlinux");
      assertNoMediaWikiApiError(data, "archlinux");
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        throw new Error("Invalid archlinux API response envelope: expected JSON object.");
      }
      const archItems = assertPkgCollection<{
        title: string;
        snippet: string;
        timestamp?: string;
      }>(data.query?.search, "archlinux", "query.search");
      return archItems.map((it, idx): RawEngineHit => ({
        engine: "archlinux",
        rank: idx + 1,
        url: `https://wiki.archlinux.org/title/${encodeURIComponent(it.title.replace(/ /g, "_"))}`,
        title: `${it.title} — ArchWiki`,
        snippet: stripHtml(it.snippet),
        publishedAt: it.timestamp,
        category: "it",
      }));
    },
  },
];
