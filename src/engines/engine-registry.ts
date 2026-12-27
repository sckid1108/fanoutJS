import {
  ENGINE_PRESETS,
  parseCategoriesParam,
  parseEnginesParam,
} from "../config/settings.js";
import { normalizePublicHttpUrl } from "../security/ssrf-guard.js";
import type {
  EngineContext,
  EngineDefinition,
  EngineHealthSnapshot,
  EngineId,
  EngineRunOutcome,
  FanoutSettings,
  FetchTransport,
  RawEngineHit,
  WebSearchOptions,
} from "../types.js";
import { CODE_PKG_ENGINES } from "./code-pkg-engines.js";
import {
  assertValidLanguageOption,
  clearStackExchangeMethodCooldowns,
  EngineBlockedError,
  OPEN_API_ENGINES,
  RAW_TRANSPORT_SYMBOL,
} from "./open-api-engines.js";
import { DISCOVERY_ENGINES } from "./discovery.js";
import { configureProviders, type ProviderOptions } from "./providers.js";
import { SCRAPER_ENGINES } from "./scraper-engines.js";

function fnv1aHex(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

function generateRuntimeNonce(): string {
  const gCrypto = (
    globalThis as unknown as {
      crypto?: {
        randomUUID?: () => string;
        getRandomValues?: (buf: Uint8Array) => Uint8Array;
      };
    }
  ).crypto;
  if (typeof gCrypto?.randomUUID === "function") {
    return gCrypto.randomUUID().replace(/-/g, "");
  }
  if (typeof gCrypto?.getRandomValues === "function") {
    const bytes = gCrypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
}

const RUNTIME_ADAPTER_NONCE = generateRuntimeNonce();
const CUSTOM_ADAPTER_OBJECT_IDS = new WeakMap<object, number>();
let nextCustomAdapterObjectId = 1;

function getObjectInstanceId(obj: object): number {
  let id = CUSTOM_ADAPTER_OBJECT_IDS.get(obj);
  if (id === undefined) {
    id = nextCustomAdapterObjectId++;
    CUSTOM_ADAPTER_OBJECT_IDS.set(obj, id);
  }
  return id;
}

interface RuntimeHealthState {
  cooldownUntil: number;
  consecutiveFailures: number;
  totalCalls: number;
  totalErrors: number;
  lastError?: string;
  totalLatencyMs: number;
}

const BLOCKED_COOLDOWN_MS = 5 * 60 * 1000;
const FAILURE_COOLDOWN_MS = 90 * 1000;

/**
 * Distinguishes caller-initiated cancellation (`signal?.aborted === true`) from provider-side
 * internal `AbortError`s or timeouts across search fan-out and readiness checks (Ponytail Track 3 & F06).
 */
export function isCallerCancellation(signal?: AbortSignal): boolean {
  return Boolean(signal?.aborted);
}

export class EngineRegistry {
  private readonly definitions = new Map<EngineId, EngineDefinition>();
  private readonly customEngineIds = new Set<EngineId>();
  private readonly health = new Map<EngineId, RuntimeHealthState>();
  private seenTransports = new WeakSet<FetchTransport>();
  private observedTransports: Array<WeakRef<FetchTransport>> = [];

  readonly getUsage: ReturnType<typeof configureProviders>["snapshots"];

  constructor(extraEngines?: EngineDefinition[], providers?: ProviderOptions) {
    const configured = configureProviders(providers);
    this.getUsage = configured.snapshots;
    for (const def of [...OPEN_API_ENGINES, ...CODE_PKG_ENGINES, ...SCRAPER_ENGINES, ...DISCOVERY_ENGINES]) {
      this.definitions.set(def.id, def);
      this.health.set(def.id, {
        cooldownUntil: 0,
        consecutiveFailures: 0,
        totalCalls: 0,
        totalErrors: 0,
        totalLatencyMs: 0,
      });
    }
    for (const def of [...configured.definitions, ...(extraEngines ?? [])]) {
      if (!/^[a-z][a-z0-9_-]{0,79}$/i.test(def.id) || def.id in Object.prototype || def.id === "local_index") {
        throw new Error("Invalid custom engine ID");
      }
      this.definitions.set(def.id, def);
      this.customEngineIds.add(def.id);
      this.health.set(def.id, {
        cooldownUntil: 0,
        consecutiveFailures: 0,
        totalCalls: 0,
        totalErrors: 0,
        totalLatencyMs: 0,
      });
    }
  }

  private registerObservedTransport(transport: FetchTransport): void {
    if (this.seenTransports.has(transport)) return;
    this.seenTransports.add(transport);
    this.observedTransports = this.observedTransports.filter(
      (ref) => ref.deref() !== undefined
    );
    this.observedTransports.push(new WeakRef(transport));
  }

  /**
   * Produces a deterministic cache-scope signature for an engine definition:
   * - Encodes weight, safeSearch capability, kind, agentSafe, and categories for all engines.
   * - Isolates custom adapter instances by default using unique object/closure instance IDs so
   *   two closures created from the same factory (e.g. bound to catalog A vs catalog B) never
   *   share cached results unless the caller supplies an explicit `cacheKey` or `version` discriminator.
   */
  getEngineCacheSignature(id: EngineId): string {
    const def = this.definitions.get(id);
    if (!def) return `${id}:missing`;
    const cats = [...def.categories].sort().join("+");
    const base = `${id}:w=${def.weight}:ss=${def.supportsSafeSearch ? 1 : 0}:k=${def.kind}:as=${
      def.agentSafe ? 1 : 0
    }:c=${cats}`;
    const explicitDiscriminator = def.cacheKey ?? def.version;
    if (!this.customEngineIds.has(id) && explicitDiscriminator === undefined) {
      return base;
    }
    if (explicitDiscriminator !== undefined) {
      const discHash = fnv1aHex(`${def.label}|${explicitDiscriminator}`);
      return `${base}:v=${explicitDiscriminator}#${discHash}`;
    }
    const defInstId = getObjectInstanceId(def);
    const fnInstId = getObjectInstanceId(def.search);
    return `${base}:inst=${RUNTIME_ADAPTER_NONCE}.${defInstId}.${fnInstId}`;
  }

  listDefinitions(): EngineDefinition[] {
    return Array.from(this.definitions.values());
  }

  getDefinition(id: EngineId): EngineDefinition | undefined {
    return this.definitions.get(id);
  }

  resetCircuitBreakers(): void {
    for (const state of this.health.values()) {
      state.cooldownUntil = 0;
      state.consecutiveFailures = 0;
      state.lastError = undefined;
    }
    for (const ref of this.observedTransports) {
      const tr = ref.deref();
      if (tr) clearStackExchangeMethodCooldowns(tr);
    }
    this.observedTransports = [];
    this.seenTransports = new WeakSet<FetchTransport>();
  }

  getHealthSnapshots(now = Date.now()): EngineHealthSnapshot[] {
    const out: EngineHealthSnapshot[] = [];
    for (const [id, def] of this.definitions.entries()) {
      const st = this.health.get(id)!;
      out.push({
        id,
        label: def.label,
        kind: def.kind,
        agentSafe: def.agentSafe,
        supportsSafeSearch: def.supportsSafeSearch,
        healthy: st.cooldownUntil <= now,
        cooldownUntil: st.cooldownUntil,
        consecutiveFailures: st.consecutiveFailures,
        totalCalls: st.totalCalls,
        totalErrors: st.totalErrors,
        lastError: st.lastError,
        avgLatencyMs: st.totalCalls > 0 ? Math.round(st.totalLatencyMs / st.totalCalls) : 0,
      });
    }
    return out;
  }

  /**
   * Resolves requested zero-key engines with strict validation:
   * - Throws immediately on unknown or empty explicit `options.engines` or `options.categories`
   *   so a typo never silently broadens a query across all default providers.
   * - Preserves empty intersections when `categories` does not overlap `preset` or `engines`.
   */
  resolveEngines(settings: FanoutSettings, options?: WebSearchOptions): EngineId[] {
    const allowedIds = new Set<string>(this.definitions.keys());
    const hasExplicitEngines = options?.engines !== undefined;
    const hasExplicitCategories = options?.categories !== undefined;

    if (options?.preset !== undefined && !(options.preset in ENGINE_PRESETS)) {
      throw new Error(`Unknown engine preset: "${String(options.preset)}"`);
    }

    const explicit = hasExplicitEngines
      ? parseEnginesParam(options!.engines, { strict: true, allowedIds })
      : [];
    const categories = hasExplicitCategories
      ? parseCategoriesParam(options!.categories, { strict: true })
      : [];

    let candidates: EngineId[];
    if (hasExplicitEngines) {
      candidates = explicit;
    } else if (options?.preset) {
      candidates = [...ENGINE_PRESETS[options.preset]];
    } else if (hasExplicitCategories) {
      candidates = Array.from(this.definitions.values())
        .filter((d) => d.categories.some((c) => categories.includes(c)))
        .filter(
          (d) =>
            d.agentSafe ||
            categories.includes("news") ||
            categories.includes("images") ||
            categories.includes("videos")
        )
        .map((d) => d.id);
    } else {
      candidates = [...settings.engines];
    }

    // Always honor category intersections strictly (never fall back when intersection is empty)
    if (hasExplicitCategories) {
      candidates = candidates.filter((id) => {
        const def = this.definitions.get(id);
        return def ? def.categories.some((c) => categories.includes(c)) : false;
      });
    }

    if (settings.allowedEngines) {
      if (hasExplicitEngines && candidates.some(id => !settings.allowedEngines!.includes(id))) {
        throw new Error("Search requested a provider outside the configured engine list");
      }
      candidates = candidates.filter(id => settings.allowedEngines!.includes(id));
      if (!candidates.length && (options?.preset || hasExplicitCategories)) {
        throw new Error("No configured engines match the requested preset or categories");
      }
    }
    return candidates.filter((id) => this.definitions.has(id));
  }

  /**
   * Decorates `baseTransport` with stable `[RAW_TRANSPORT_SYMBOL]` identity (for shared provider
   * method backoff across both `webSearch` and `checkEngines` — R11), external `AbortSignal`
   * enforcement (R08), and truncated-response partial-failure reporting (Ponytail Track F).
   */
  createTrackedEngineTransport(
    baseTransport: FetchTransport,
    engineId: EngineId,
    opts?: {
      signal?: AbortSignal;
      onPartialFailure?: (detail: string) => void;
    }
  ): FetchTransport {
    this.registerObservedTransport(baseTransport);
    const wrapped: FetchTransport & { [RAW_TRANSPORT_SYMBOL]?: FetchTransport } = {
      name: baseTransport.name,
      supportsRedirectHooks: baseTransport.supportsRedirectHooks,
      [RAW_TRANSPORT_SYMBOL]: baseTransport,
      async request(req) {
        if (opts?.signal?.aborted) {
          throw opts.signal.reason instanceof Error
            ? opts.signal.reason
            : new Error("Request aborted");
        }
        const effectiveReq =
          opts?.signal && !req.signal ? { ...req, signal: opts.signal } : req;
        const res = await baseTransport.request(effectiveReq);
        if (opts?.signal?.aborted) {
          throw opts.signal.reason instanceof Error
            ? opts.signal.reason
            : new Error("Request aborted");
        }
        if (res.truncated) {
          opts?.onPartialFailure?.(
            `Provider "${engineId}" response was truncated at ${res.byteLength} bytes.`
          );
        }
        return res;
      },
    };
    return wrapped;
  }

  recordDeadline(id: EngineId, elapsed: number): void {
    const st = this.health.get(id);
    if (!st) return;
    st.totalLatencyMs += elapsed;
    st.totalErrors++;
    st.lastError = "Search deadline";
    if (++st.consecutiveFailures >= 3) st.cooldownUntil = Math.max(st.cooldownUntil, Date.now() + FAILURE_COOLDOWN_MS);
  }

  async fanOut(
    query: string,
    engineIds: EngineId[],
    ctx: EngineContext,
    now = Date.now()
  ): Promise<{ hits: RawEngineHit[]; outcomes: EngineRunOutcome[]; warnings: string[] }> {
    if (ctx.signal?.aborted) {
      throw ctx.signal.reason instanceof Error
        ? ctx.signal.reason
        : new Error("Search aborted");
    }
    assertValidLanguageOption(ctx.language);
    this.registerObservedTransport(ctx.transport);
    const hits: RawEngineHit[] = [];
    const outcomes: EngineRunOutcome[] = [];
    const skippedUnsafeEngines: EngineId[] = [];

    const tasks = engineIds.map(async (id): Promise<void> => {
      if (ctx.signal?.aborted) return;
      const def = this.definitions.get(id);
      const st = this.health.get(id);
      if (!def || !st) return;

      if (ctx.safeSearch === true && !def.supportsSafeSearch) {
        skippedUnsafeEngines.push(id);
        outcomes.push({
          engine: id,
          ok: false,
          hitCount: 0,
          elapsedMs: 0,
          skippedReason: "safe_search_unsupported",
          error: `Engine "${id}" does not support safeSearch filtering.`,
        });
        return;
      }

      if (st.cooldownUntil > now) {
        outcomes.push({
          engine: id,
          ok: false,
          hitCount: 0,
          elapsedMs: 0,
          skippedReason: "circuit_open",
          error: st.lastError || "Circuit breaker open",
        });
        return;
      }

      // A single registry is shared by related sessions. Reserve before yielding so
      // overlapping searches cannot exceed the anonymous Mwmbl one-per-second rate.
      if (id === "mwmbl" && !this.customEngineIds.has(id)) st.cooldownUntil = now + 1000;
      const t0 = Date.now();
      st.totalCalls += 1;

      try {
        let partialFailureDetail: string | undefined;
        const reportPartialFailure = (detail: string): void => {
          if (!partialFailureDetail) {
            partialFailureDetail = detail;
          }
        };
        const trackedTransport = this.createTrackedEngineTransport(ctx.transport, id, {
          signal: ctx.signal,
          onPartialFailure: reportPartialFailure,
        });
        const engineCtx: EngineContext = {
          ...ctx,
          transport: trackedTransport,
          reportPartialFailure,
        };

        const engineHits = await def.search(query, engineCtx);
        if (ctx.signal?.aborted) {
          if (ctx.signal?.reason !== "deadline") st.totalCalls = Math.max(0, st.totalCalls - 1);
          return;
        }
        const elapsed = Date.now() - t0;
        st.totalLatencyMs += elapsed;
        if (!partialFailureDetail) {
          st.lastError = undefined;
          st.consecutiveFailures = 0;
        }

        const hitSsrfOpts = {
          blockPrivateNetworks: ctx.allowPrivateNetworks !== true,
          allowedHosts: ctx.allowedHosts,
        };
        const validHits: RawEngineHit[] = [];
        for (const h of engineHits) {
          if (validHits.length >= ctx.maxPerEngine) break;
          const safeUrl = normalizePublicHttpUrl(h.url, hitSsrfOpts);
          if (!safeUrl) continue;
          validHits.push({
            ...h,
            url: safeUrl,
            thumbnailUrl: normalizePublicHttpUrl(h.thumbnailUrl, hitSsrfOpts) ?? undefined,
            mediaUrl: normalizePublicHttpUrl(h.mediaUrl, hitSsrfOpts) ?? undefined,
          });
        }
        for (const vh of validHits) {
          hits.push(vh);
        }
        outcomes.push({
          engine: id,
          ok: true,
          hitCount: validHits.length,
          elapsedMs: elapsed,
          partialFailure: partialFailureDetail ? true : undefined,
          error: partialFailureDetail,
        });
      } catch (err) {
        // Distinguish caller cancellation (`signal.aborted`) from internal provider `AbortError`s (R08 & F06)
        if (isCallerCancellation(ctx.signal)) {
          if (ctx.signal?.reason !== "deadline") st.totalCalls = Math.max(0, st.totalCalls - 1);
          return;
        }

        const elapsed = Date.now() - t0;
        st.totalLatencyMs += elapsed;
        st.totalErrors += 1;
        st.consecutiveFailures += 1;
        const msg = err instanceof Error ? err.message : String(err);
        st.lastError = msg;

        if (err instanceof EngineBlockedError) {
          const retryMs =
            err.retryAfterMs !== undefined ? Math.max(0, err.retryAfterMs) : BLOCKED_COOLDOWN_MS;
          st.cooldownUntil = Math.max(st.cooldownUntil, Date.now() + retryMs);
        } else if (st.consecutiveFailures >= 3) {
          st.cooldownUntil = Math.max(st.cooldownUntil, Date.now() + FAILURE_COOLDOWN_MS);
        }

        outcomes.push({
          engine: id,
          ok: false,
          hitCount: 0,
          elapsedMs: elapsed,
          error: msg,
        });
      }
    });

    await Promise.allSettled(tasks);

    if (ctx.signal?.aborted) {
      throw ctx.signal.reason instanceof Error
        ? ctx.signal.reason
        : new Error("Search aborted");
    }

    const warnings: string[] = [];
    if (skippedUnsafeEngines.length > 0) {
      warnings.push(
        `Skipped ${skippedUnsafeEngines.length} engine(s) without upstream safeSearch filtering: ${skippedUnsafeEngines.join(
          ", "
        )}`
      );
    }
    for (const o of outcomes) {
      if (o.partialFailure && o.error && !warnings.includes(o.error)) {
        warnings.push(o.error);
      }
    }

    return { hits, outcomes, warnings };
  }
}
