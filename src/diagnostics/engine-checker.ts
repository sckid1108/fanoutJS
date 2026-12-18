import { EngineRegistry, isCallerCancellation } from "../engines/engine-registry.js";
import { EngineBlockedError } from "../engines/open-api-engines.js";
import { sliceToCodePointBoundary } from "../ranker/compressor.js";
import { normalizePublicHttpUrl, type SsrfValidationOptions } from "../security/ssrf-guard.js";
import type {
  CheckEnginesOptions,
  DomParserProvider,
  EngineCheckEntry,
  EngineCheckReport,
  EngineCheckStatus,
  FanoutSettings,
  FetchTransport,
} from "../types.js";

function padCell(text: string, width: number): string {
  if (text.length >= width) return text;
  return text + " ".repeat(width - text.length);
}

function formatReadinessTable(
  canaryQuery: string,
  entries: EngineCheckEntry[],
  summary: {
    healthyCount: number;
    degradedCount: number;
    emptyCount: number;
    blockedCount: number;
    errorCount: number;
    elapsedMs: number;
  }
): string {
  const headers = ["Engine", "Kind", "Status", "Hits", "Latency", "Detail"];
  const rows = entries.map((e) => {
    let detail: string;
    if (e.status === "healthy") {
      detail = e.sampleUrl ?? e.sampleTitle ?? "OK";
    } else if (e.status === "degraded") {
      const sample = e.sampleUrl ?? e.sampleTitle;
      detail = sample
        ? `${e.error ?? "Partial failure"} (sample: ${sample})`
        : e.error ?? "Partial failure";
    } else {
      detail = e.error ?? (e.status === "empty" ? "0 hits returned" : "");
    }
    const clippedDetail =
      detail.length > 72 ? `${sliceToCodePointBoundary(detail, 71)}…` : detail;
    return [
      e.engine,
      e.kind,
      e.status.toUpperCase(),
      String(e.hitCount),
      `${e.elapsedMs}ms`,
      clippedDetail,
    ];
  });

  const widths = headers.map((h, colIdx) =>
    Math.max(h.length, ...rows.map((r) => r[colIdx].length))
  );

  const sep = widths.map((w) => "-".repeat(w)).join("  ");
  const headerLine = headers.map((h, i) => padCell(h, widths[i])).join("  ");
  const bodyLines = rows.map((r) => r.map((cell, i) => padCell(cell, widths[i])).join("  "));

  return [
    `fanoutJS Pre-Flight Engine Readiness (query: "${canaryQuery}")`,
    `Summary: ${summary.healthyCount} healthy · ${summary.degradedCount} degraded · ${summary.emptyCount} empty · ${summary.blockedCount} blocked · ${summary.errorCount} error (${entries.length} checked in ${summary.elapsedMs}ms)`,
    "",
    headerLine,
    sep,
    ...bodyLines,
  ].join("\n");
}

/**
 * RustXNG-inspired `--check-engines` pre-flight readiness validator.
 * Fires bounded-concurrency canary queries across selected zero-key providers and classifies
 * each engine into `"healthy"`, `"degraded"` (partial results alongside an upstream sub-request failure),
 * `"empty"`, `"blocked"`, or `"error"` without mutating search caches (Finding 16).
 */
export async function executeCheckEngines(
  deps: {
    registry: EngineRegistry;
    settings: FanoutSettings;
    transport: FetchTransport;
    dom: DomParserProvider;
    ssrfOptions?: SsrfValidationOptions;
  },
  options?: CheckEnginesOptions
): Promise<EngineCheckReport> {
  if (options?.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error("Engine check aborted");
  }
  const startedAt = Date.now();
  const canaryQuery = (options?.canaryQuery ?? "typescript").trim() || "typescript";
  const timeoutMs = Math.max(250, options?.timeoutMs ?? 6000);
  const concurrency = Math.max(1, Math.min(10, Math.floor(options?.concurrency ?? 4)));

  if (options?.resetCircuitBreakersFirst) {
    deps.registry.resetCircuitBreakers();
  }

  const engineIds = deps.registry.resolveEngines(deps.settings, {
    engines: options?.engines,
    preset: options?.preset,
    categories: options?.categories,
  });

  const ssrfOpts: SsrfValidationOptions = {
    blockPrivateNetworks:
      deps.ssrfOptions?.blockPrivateNetworks ??
      (deps.settings.reader.blockPrivateNetworks !== false),
    allowedHosts: deps.ssrfOptions?.allowedHosts,
  };

  const results = new Array<EngineCheckEntry>(engineIds.length);
  let nextIdx = 0;

  const probeOne = async (idx: number): Promise<void> => {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error("Engine check aborted");
    }
    const id = engineIds[idx];
    const def = deps.registry.getDefinition(id);
    if (!def) {
      results[idx] = {
        engine: id,
        label: id,
        kind: "open_api",
        agentSafe: false,
        status: "error",
        hitCount: 0,
        elapsedMs: 0,
        error: `Engine "${id}" is not registered.`,
      };
      return;
    }

    const t0 = Date.now();
    try {
      let partialError: string | undefined;
      const reportPartialFailure = (detail: string): void => {
        if (!partialError) partialError = detail;
      };
      // Reuse registry's tracked transport wrapper so probes share underlying transport identity
      // for Stack Exchange method backoffs (R11) and honor AbortSignal cancellation (R08).
      const trackedTransport = deps.registry.createTrackedEngineTransport(
        deps.transport,
        id,
        {
          signal: options?.signal,
          onPartialFailure: reportPartialFailure,
        }
      );

      const rawHits = await def.search(canaryQuery, {
        transport: trackedTransport,
        dom: deps.dom,
        maxPerEngine: 5,
        timeoutMs,
        allowPrivateNetworks: !ssrfOpts.blockPrivateNetworks,
        allowedHosts: ssrfOpts.allowedHosts,
        signal: options?.signal,
        reportPartialFailure,
      });
      if (options?.signal?.aborted) {
        throw options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error("Engine check aborted");
      }
      const elapsedMs = Date.now() - t0;

      const safeHits = rawHits.filter((h) => Boolean(normalizePublicHttpUrl(h.url, ssrfOpts)));
      const first = safeHits[0];

      let status: EngineCheckStatus;
      if (partialError) {
        if (safeHits.length > 0) {
          status = "degraded";
        } else if (
          /\b(?:403|429|503|rate[- ]?limit|throttl|captcha|challenge|blocked)\b/i.test(
            partialError
          )
        ) {
          status = "blocked";
        } else {
          status = "error";
        }
      } else {
        status = safeHits.length > 0 ? "healthy" : "empty";
      }

      results[idx] = {
        engine: id,
        label: def.label,
        kind: def.kind,
        agentSafe: def.agentSafe,
        status,
        hitCount: safeHits.length,
        elapsedMs,
        sampleUrl: first ? normalizePublicHttpUrl(first.url, ssrfOpts) ?? undefined : undefined,
        sampleTitle: first?.title,
        ...(partialError ? { partialFailure: true, error: partialError } : {}),
      };
    } catch (err) {
      if (isCallerCancellation(options?.signal)) {
        throw options?.signal?.reason instanceof Error
          ? options.signal.reason
          : err instanceof Error
          ? err
          : new Error("Engine check aborted");
      }
      const elapsedMs = Date.now() - t0;
      const msg = err instanceof Error ? err.message : String(err);
      const isBlocked =
        err instanceof EngineBlockedError ||
        /\b(?:403|429|503|rate[- ]?limit|throttl|captcha|challenge|blocked)\b/i.test(msg);

      results[idx] = {
        engine: id,
        label: def.label,
        kind: def.kind,
        agentSafe: def.agentSafe,
        status: isBlocked ? "blocked" : "error",
        hitCount: 0,
        elapsedMs,
        error: msg,
      };
    }
  };

  const workers = Array.from(
    { length: Math.min(concurrency, Math.max(1, engineIds.length)) },
    async () => {
      while (nextIdx < engineIds.length && !options?.signal?.aborted) {
        const current = nextIdx++;
        await probeOne(current);
      }
    }
  );

  if (engineIds.length > 0) {
    await Promise.all(workers);
  }
  if (options?.signal?.aborted) {
    throw options.signal.reason instanceof Error
      ? options.signal.reason
      : new Error("Engine check aborted");
  }

  let healthyCount = 0;
  let degradedCount = 0;
  let emptyCount = 0;
  let blockedCount = 0;
  let errorCount = 0;
  for (const entry of results) {
    if (entry.status === "healthy") healthyCount += 1;
    else if (entry.status === "degraded") degradedCount += 1;
    else if (entry.status === "empty") emptyCount += 1;
    else if (entry.status === "blocked") blockedCount += 1;
    else errorCount += 1;
  }

  const totalElapsedMs = Date.now() - startedAt;
  const formattedTable = formatReadinessTable(canaryQuery, results, {
    healthyCount,
    degradedCount,
    emptyCount,
    blockedCount,
    errorCount,
    elapsedMs: totalElapsedMs,
  });

  return {
    checkedAt: startedAt,
    canaryQuery,
    totalChecked: results.length,
    healthyCount,
    degradedCount,
    emptyCount,
    blockedCount,
    errorCount,
    elapsedMs: totalElapsedMs,
    entries: results,
    formattedTable,
  };
}
