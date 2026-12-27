import {
  ChromeStorageCacheStore,
  exportFetchedDocument,
  exportSearchResponse,
  FanoutClient,
  IsomorphicDomParser,
  MemoryCacheStore,
  NativeFetchTransport,
  normalizeHttpUrl,
} from "../src/index.js";
import type {
  EnginePreset,
  ExportFormat,
  FetchedDocument,
  WebSearchResponse,
} from "../src/types.js";

function createExtensionCache() {
  try {
    return new ChromeStorageCacheStore();
  } catch {
    return new MemoryCacheStore();
  }
}

export interface ExtensionAppController {
  getActiveMode(): "search" | "reader";
  getCurrentFormattedText(): { text: string; ext: string; mime: string };
}

/**
 * Initializes the MV3 extension Search & Reader UI with strict per-tab state isolation:
 * - Each tab (`search` vs `reader`) owns its own request sequence ID, result, loading status, and error.
 * - Late completions from an inactive tab update only that tab's stored state and never overwrite the visible active tab.
 * - Visible output and Copy/Download always format from the active tab's state using the currently selected export format.
 */
export function initExtensionApp(
  rootDoc: Document,
  client: FanoutClient
): ExtensionAppController {
  const tabSearch = rootDoc.getElementById("tab-search") as HTMLButtonElement;
  const tabReader = rootDoc.getElementById("tab-reader") as HTMLButtonElement;
  const searchForm = rootDoc.getElementById("search-form") as HTMLFormElement;
  const readerForm = rootDoc.getElementById("reader-form") as HTMLFormElement;
  const searchQuery = rootDoc.getElementById("search-query") as HTMLInputElement;
  const searchPreset = rootDoc.getElementById("search-preset") as HTMLSelectElement;
  const searchEngines = rootDoc.getElementById("search-engines") as HTMLInputElement;
  const searchDeep = rootDoc.getElementById("search-deep") as HTMLInputElement;
  const searchFresh = rootDoc.getElementById("search-fresh") as HTMLInputElement;
  const exportFormatSelect = rootDoc.getElementById("export-format") as HTMLSelectElement;
  const searchSubmit = rootDoc.getElementById("search-submit") as HTMLButtonElement;

  const readerUrl = rootDoc.getElementById("reader-url") as HTMLInputElement;
  const readerFocus = rootDoc.getElementById("reader-focus") as HTMLInputElement;
  const readerSubmit = rootDoc.getElementById("reader-submit") as HTMLButtonElement;

  const statusLine = rootDoc.getElementById("status-line") as HTMLDivElement;
  const hitsContainer = rootDoc.getElementById("hits-container") as HTMLDivElement;
  const rawOutput = rootDoc.getElementById("raw-output") as HTMLPreElement;
  const statsSummary = rootDoc.getElementById("stats-summary") as HTMLSpanElement;
  const copyExportBtn = rootDoc.getElementById("copy-export-btn") as HTMLButtonElement;
  const downloadExportBtn = rootDoc.getElementById("download-export-btn") as HTMLButtonElement;

  const READY_MESSAGE = "Ready. Running natively inside MV3 extension with zero CORS restrictions.";

  let activeMode: "search" | "reader" = "search";

  const searchTabState: {
    seq: number;
    status: string;
    result: WebSearchResponse | null;
  } = {
    seq: 0,
    status: READY_MESSAGE,
    result: null,
  };

  const readerTabState: {
    seq: number;
    status: string;
    result: FetchedDocument | null;
  } = {
    seq: 0,
    status: READY_MESSAGE,
    result: null,
  };

  function getSelectedFormat(): ExportFormat {
    return ((exportFormatSelect?.value as ExportFormat) || "markdown");
  }

  function setSelectedFormat(nextFmt: ExportFormat): void {
    if (!exportFormatSelect) return;
    const targetOption = exportFormatSelect.querySelector(
      `option[value="${nextFmt}"]`
    ) as HTMLOptionElement | null;
    if (targetOption) {
      targetOption.selected = true;
    }
    try {
      exportFormatSelect.value = nextFmt;
    } catch {
      // linkedom HTMLSelectElement exposes a getter-only `value` backed by `option[selected]`
    }
  }

  function renderHealth(res: WebSearchResponse): void {
    const body = rootDoc.getElementById("health-rows");
    const summary = rootDoc.getElementById("health-summary");
    if (!body || !summary || !client.registry) return;
    body.replaceChildren();
    const rows = client.registry.getHealthSnapshots();
    const outcomes = new Map(res.engineOutcomes.map(o => [o.engine,o]));
    const active = rows.filter(r => r.totalCalls || outcomes.has(r.id));
    summary.textContent = active.length + " providers seen · " + active.filter(r => !r.healthy).length +
      " cooling down" + (res.fromCache ? " · cached results" : "");
    for (const r of active) {
      const o = outcomes.get(r.id);
      const tr = rootDoc.createElement("tr");
      const status = o?.skippedReason || (o?.partialFailure ? "partial" : o?.ok ? o.hitCount+" hits" : o ? "failed" : "idle");
      for (const value of [r.id,status,r.totalCalls,r.totalErrors,r.avgLatencyMs+" ms",
          r.healthy ? "—" : new Date(r.cooldownUntil).toLocaleTimeString()]) {
        const cell = rootDoc.createElement("td");
        cell.textContent = String(value);
        tr.appendChild(cell);
      }
      tr.title = o?.error || r.lastError || "";
      body.appendChild(tr);
    }
  }

  function updateStatsPill(): void {
    const s = client.getSavingsReport();
    statsSummary.textContent = `${s.totalSearches} searches · ${s.totalFetches} pages read · ${s.savingsPct}% tokens saved`;
  }

  function getCurrentFormattedText(): { text: string; ext: string; mime: string } {
    const fmt = getSelectedFormat();
    const metaMap: Record<ExportFormat, { ext: string; mime: string }> = {
      markdown: { ext: "md", mime: "text/markdown" },
      json: { ext: "json", mime: "application/json" },
      html: { ext: "html", mime: "text/html" },
      csv: { ext: "csv", mime: "text/csv" },
      rss: { ext: "rss.xml", mime: "application/rss+xml" },
    };
    const meta = metaMap[fmt];
    if (activeMode === "reader") {
      return {
        text: readerTabState.result ? exportFetchedDocument(readerTabState.result, fmt) : "",
        ...meta,
      };
    }
    return {
      text: searchTabState.result ? exportSearchResponse(searchTabState.result, fmt) : "",
      ...meta,
    };
  }

  function renderActiveTab(): void {
    hitsContainer.innerHTML = "";
    const fmt = getSelectedFormat();

    if (activeMode === "search") {
      statusLine.textContent = searchTabState.status;
      const res = searchTabState.result;
      if (!res) {
        rawOutput.textContent = "";
        rawOutput.classList.add("hidden");
        return;
      }

      for (let i = 0; i < res.results.length; i++) {
        const r = res.results[i];
        const safeUrl = normalizeHttpUrl(r.url) ?? "#";
        const card = rootDoc.createElement("article");
        card.className = "hit-item";

        const h3 = rootDoc.createElement("h3");
        const link = rootDoc.createElement("a");
        link.href = safeUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.textContent = `[${i + 1}] ${r.title}`;
        h3.appendChild(link);

        const meta = rootDoc.createElement("div");
        meta.className = "hit-meta";
        const hostSpan = rootDoc.createElement("span");
        hostSpan.textContent = `${safeUrl} · Score ${r.combinedScore.toFixed(4)}`;
        meta.appendChild(hostSpan);

        for (const eng of r.engines) {
          const tag = rootDoc.createElement("span");
          tag.className = "engine-tag";
          tag.textContent = `${eng} #${r.engineRanks[eng] ?? "?"}`;
          meta.appendChild(tag);
        }

        const readBtn = rootDoc.createElement("button");
        readBtn.type = "button";
        readBtn.className = "ghost-btn";
        readBtn.textContent = "📄 Read Full Markdown";
        readBtn.addEventListener("click", () => {
          if (safeUrl === "#") return;
          readerUrl.value = safeUrl;
          readerFocus.value = "";
          setSelectedFormat("markdown");
          switchToMode("reader");
          void runReaderSubmission();
        });
        meta.appendChild(readBtn);

        const p = rootDoc.createElement("div");
        p.setAttribute("style", "font-size: 0.88rem; white-space: pre-wrap;");
        p.textContent = r.compressedExcerpt || r.snippet || "(No snippet)";

        const preview = normalizeHttpUrl(r.thumbnailUrl || r.mediaUrl || "");
        if (r.categories?.includes("images") && preview) {
          const img = rootDoc.createElement("img");
          img.alt = r.title;
          img.loading = "lazy";
          img.referrerPolicy = "no-referrer";
          img.style.cssText = "max-width:100%;max-height:220px;object-fit:contain";
          img.addEventListener("error", () => {
            const fallback = normalizeHttpUrl(r.mediaUrl || "");
            if (fallback && fallback !== preview) {
              img.addEventListener("error", () => { img.hidden = true; }, {once:true});
              img.src = fallback;
            } else img.hidden = true;
          }, {once:true});
          img.src = preview;
          card.appendChild(img);
          p.textContent = [r.author, r.metadata?.license, p.textContent].filter(Boolean).join(" · ");
        }
        card.append(h3, meta, p);
        hitsContainer.appendChild(card);
      }

      rawOutput.textContent = exportSearchResponse(res, fmt);
      rawOutput.classList.remove("hidden");
      return;
    }

    // Reader mode
    statusLine.textContent = readerTabState.status;
    const doc = readerTabState.result;
    if (!doc) {
      rawOutput.textContent = "";
      rawOutput.classList.add("hidden");
      return;
    }

    rawOutput.textContent = exportFetchedDocument(doc, fmt);
    rawOutput.classList.remove("hidden");
  }

  function switchToMode(nextMode: "search" | "reader"): void {
    activeMode = nextMode;
    if (nextMode === "search") {
      tabSearch.classList.add("active");
      tabReader.classList.remove("active");
      searchForm.classList.remove("hidden");
      readerForm.classList.add("hidden");
    } else {
      tabReader.classList.add("active");
      tabSearch.classList.remove("active");
      readerForm.classList.remove("hidden");
      searchForm.classList.add("hidden");
    }
    renderActiveTab();
  }

  tabSearch.addEventListener("click", () => switchToMode("search"));
  tabReader.addEventListener("click", () => switchToMode("reader"));
  exportFormatSelect.addEventListener("change", () => renderActiveTab());

  async function runSearchSubmission(): Promise<void> {
    const q = searchQuery.value.trim();
    if (!q) return;

    const reqId = ++searchTabState.seq;
    searchSubmit.disabled = true;
    searchTabState.result = null;
    searchTabState.status = `Fanning out "${q}" across zero-key engines...`;
    if (activeMode === "search") {
      renderActiveTab();
    }

    try {
      const fmt = getSelectedFormat();
      const enginesOverride = searchEngines.value.trim();
      const safe = (rootDoc.getElementById("search-safe") as HTMLSelectElement | null)?.value;
      const res = await client.webSearch(q, {
        safeSearch: safe === "off" ? false : safe === "strict" ? true : undefined,
        preset: (searchPreset.value as EnginePreset) || "agent",
        engines: enginesOverride || undefined,
        deepReadTopN: searchDeep.checked ? 3 : 0,
        forceFresh: searchFresh.checked,
        format: fmt,
      });
      if (reqId !== searchTabState.seq) return;

      const okEngines = res.engineOutcomes.filter((o) => o.ok).length;
      searchTabState.result = res;
      renderHealth(res);
      searchTabState.status = `${res.results.length} RRF-fused results from ${okEngines}/${res.enginesUsed.length} engines in ${res.elapsedMs}ms (${
        res.fromCache ? `cache: ${res.cacheMatchType}` : "live"
      }) · Raw ~${res.estimatedRawTokens} tok → Compressed ~${res.estimatedCompressedTokens} tok (${res.tokenSavingsPct}% saved)`;
      updateStatsPill();
      if (activeMode === "search") {
        renderActiveTab();
      }
    } catch (err) {
      if (reqId !== searchTabState.seq) return;
      searchTabState.result = null;
      searchTabState.status = `Search error: ${err instanceof Error ? err.message : String(err)}`;
      if (activeMode === "search") {
        renderActiveTab();
      }
    } finally {
      if (reqId === searchTabState.seq) {
        searchSubmit.disabled = false;
      }
    }
  }

  async function runReaderSubmission(): Promise<void> {
    const url = readerUrl.value.trim();
    if (!url) return;

    const reqId = ++readerTabState.seq;
    readerSubmit.disabled = true;
    readerTabState.result = null;
    readerTabState.status = `Fetching and running DOMParser + Readability + Turndown on ${url}...`;
    if (activeMode === "reader") {
      renderActiveTab();
    }

    try {
      const fmt = getSelectedFormat();
      const focus = readerFocus.value.trim();
      const doc = await client.webFetch(url, {
        includeImages: (rootDoc.getElementById("reader-images") as HTMLInputElement | null)?.checked,
        focusQuery: focus || undefined,
        maxOutputTokens: focus ? 900 : undefined,
        forceFresh: searchFresh.checked,
        format: fmt,
      });
      if (reqId !== readerTabState.seq) return;

      const shownTokens = doc.compressedTokens ?? doc.estimatedTokens;
      readerTabState.result = doc;
      readerTabState.status = `Extracted "${doc.title}" (${doc.extractionMethod}) · Full ~${doc.estimatedTokens} tok${
        doc.compressedTokens ? ` → Focused ~${shownTokens} tok` : ""
      }${doc.fromCache ? " (cached)" : ""}`;
      updateStatsPill();
      if (activeMode === "reader") {
        renderActiveTab();
      }
    } catch (err) {
      if (reqId !== readerTabState.seq) return;
      readerTabState.result = null;
      readerTabState.status = `Reader error: ${err instanceof Error ? err.message : String(err)}`;
      if (activeMode === "reader") {
        renderActiveTab();
      }
    } finally {
      if (reqId === readerTabState.seq) {
        readerSubmit.disabled = false;
      }
    }
  }

  searchForm.addEventListener("submit", (e) => {
    e.preventDefault();
    void runSearchSubmission();
  });

  readerForm.addEventListener("submit", (e) => {
    e.preventDefault();
    void runReaderSubmission();
  });

  copyExportBtn.addEventListener("click", async () => {
    const { text } = getCurrentFormattedText();
    if (!text || typeof navigator === "undefined" || !navigator.clipboard) return;
    await navigator.clipboard.writeText(text);
    const orig = copyExportBtn.textContent;
    copyExportBtn.textContent = "✓ Copied";
    setTimeout(() => {
      copyExportBtn.textContent = orig;
    }, 1400);
  });

  downloadExportBtn.addEventListener("click", () => {
    const { text, ext, mime } = getCurrentFormattedText();
    if (!text) return;
    const blob = new Blob([text], { type: `${mime};charset=utf-8` });
    const blobUrl = URL.createObjectURL(blob);
    const a = rootDoc.createElement("a");
    a.href = blobUrl;
    a.download = `fanout-export-${Date.now()}.${ext}`;
    a.click();
    URL.revokeObjectURL(blobUrl);
  });

  return {
    getActiveMode: () => activeMode,
    getCurrentFormattedText,
  };
}

if (typeof document !== "undefined" && document.getElementById("tab-search")) {
  initExtensionApp(
    document,
    new FanoutClient({
      transport: new NativeFetchTransport(),
      dom: new IsomorphicDomParser(),
      cache: createExtensionCache(),
    })
  );
}
