import type {
  EngineCategory,
  EngineId,
  FusedSearchHit,
  RawEngineHit,
} from "../types.js";
import { canonicalizeUrl, normalizeHttpUrl } from "./canonical-url.js";

export interface RrfFusionOptions {
  k?: number;
  consensusBonus?: number;
  engineWeights?: Partial<Record<EngineId, number>>;
  maxResults?: number;
}

/**
 * Weighted Reciprocal Rank Fusion (RRF) with multi-engine consensus boost.
 * Merges duplicate URLs discovered across independent zero-key engines into a single high-signal hit.
 */
export function fuseResultsWithRrf(
  rawHits: RawEngineHit[],
  options?: RrfFusionOptions
): FusedSearchHit[] {
  const k = options?.k ?? 60;
  const consensusBonus = options?.consensusBonus ?? 0.012;
  if (!Number.isFinite(k) || k < 1 || k > 10_000) {
    throw new RangeError(`Invalid rrfK (${String(k)}): expected a finite number in [1, 10000].`);
  }
  if (!Number.isFinite(consensusBonus) || consensusBonus < 0 || consensusBonus > 10) {
    throw new RangeError(
      `Invalid consensusBonus (${String(consensusBonus)}): expected a finite number in [0, 10].`
    );
  }
  const weights = options?.engineWeights ?? {};

  const grouped = new Map<
    string,
    {
      displayUrl: string;
      canonicalUrl: string;
      title: string;
      snippet: string;
      rrfScore: number;
      engines: EngineId[];
      engineRanks: Partial<Record<EngineId, number>>;
      categories: Set<EngineCategory>;
      publishedAt?: string;
      author?: string;
      thumbnailUrl?: string;
      mediaUrl?: string;
      metadata?: Record<string, string | number | boolean>;
    }
  >();

  for (const hit of rawHits) {
    const cleanDisplayUrl = normalizeHttpUrl(hit.url);
    if (!cleanDisplayUrl) continue;
    const canonical = canonicalizeUrl(cleanDisplayUrl);
    const safeThumb = normalizeHttpUrl(hit.thumbnailUrl) ?? undefined;
    const safeMedia = normalizeHttpUrl(hit.mediaUrl) ?? undefined;
    const w = weights[hit.engine] ?? 1.0;
    const rank = Math.max(1, hit.rank);
    const contribution = w / (k + rank);

    // A single referring page can host many unrelated images.
    const image = hit.category === "images";
    // A Commons File page identifies one asset across upload and Special:FilePath URLs.
    const filePage = image && canonical.startsWith("https://commons.wikimedia.org/wiki/File:");
    const asset = safeMedia || safeThumb || canonical;
    const upload = image && asset.match(/^https:\/\/(?:upload|thumb)\.wikimedia\.org\/wikipedia\/commons\/(?:thumb\/)?\w\/\w\w\/([^/?#]+)/i);
    const assetKey = upload ? canonicalizeUrl("https://commons.wikimedia.org/wiki/File:" + upload[1]) : asset;
    const key = image ? "image:" + (filePage ? canonical : assetKey) : canonical;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, {
        displayUrl: cleanDisplayUrl,
        canonicalUrl: canonical,
        title: hit.title?.trim() || cleanDisplayUrl,
        snippet: hit.snippet?.trim() || "",
        rrfScore: contribution,
        engines: [hit.engine],
        engineRanks: { [hit.engine]: rank },
        categories: new Set([hit.category]),
        publishedAt: hit.publishedAt,
        author: hit.author,
        thumbnailUrl: safeThumb,
        mediaUrl: safeMedia,
        metadata: hit.metadata ? { ...hit.metadata } : undefined,
      });
    } else {
      // Only add RRF contribution once per distinct engine for a given URL
      if (!existing.engines.includes(hit.engine)) {
        existing.engines.push(hit.engine);
        existing.engineRanks[hit.engine] = rank;
        existing.rrfScore += contribution;
      } else {
        const prevRank = existing.engineRanks[hit.engine] ?? rank;
        if (rank < prevRank) {
          existing.rrfScore += w / (k + rank) - w / (k + prevRank);
          existing.engineRanks[hit.engine] = rank;
        }
      }

      existing.categories.add(hit.category);
      // Keep attribution, caption and both asset URLs from the same observation.
      if (image) continue;
      if (existing.displayUrl.startsWith("http:") && cleanDisplayUrl.startsWith("https:")) {
        existing.displayUrl = cleanDisplayUrl;
      }
      if (
        hit.title &&
        (existing.title === existing.displayUrl || hit.title.length > existing.title.length) &&
        hit.title.length <= 180
      ) {
        existing.title = hit.title.trim();
      }
      if (hit.snippet && hit.snippet.length > existing.snippet.length) {
        existing.snippet = hit.snippet.trim();
      }
      if (!existing.publishedAt && hit.publishedAt) existing.publishedAt = hit.publishedAt;
      if (!existing.author && hit.author) existing.author = hit.author;
      if (!existing.thumbnailUrl && safeThumb) existing.thumbnailUrl = safeThumb;
      if (!existing.mediaUrl && safeMedia) existing.mediaUrl = safeMedia;
    }
  }

  const fused: FusedSearchHit[] = [];
  for (const item of grouped.values()) {
    const multiEngineBoost = Math.max(0, item.engines.length - 1) * consensusBonus;
    const totalRrf = Number((item.rrfScore + multiEngineBoost).toFixed(6));
    fused.push({
      url: item.displayUrl,
      canonicalUrl: item.canonicalUrl,
      title: item.title,
      snippet: item.snippet,
      rrfScore: totalRrf,
      combinedScore: totalRrf,
      engines: item.engines,
      engineRanks: item.engineRanks,
      categories: Array.from(item.categories),
      publishedAt: item.publishedAt,
      author: item.author,
      thumbnailUrl: item.thumbnailUrl,
      mediaUrl: item.mediaUrl,
      metadata: item.metadata,
    });
  }

  fused.sort((a, b) => b.combinedScore - a.combinedScore);
  if (options?.maxResults !== undefined) {
    return options.maxResults <= 0 ? [] : fused.slice(0, options.maxResults);
  }
  return fused;
}
