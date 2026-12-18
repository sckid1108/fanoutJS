import type { FusedSearchHit } from "../types.js";
import { scoreTextsWithBm25 } from "./bm25.js";
import { findUnclosedCodeFence, matchOpeningCodeFence, splitMarkdownIntoUnits } from "./chunker.js";

/**
 * Conservative heuristic of 3.8 UTF-16 code units per estimated token.
 * Note: This is a deterministic character-budget estimate rather than a model-specific BPE tokenizer.
 */
export const CHARS_PER_TOKEN = 3.8;

/**
 * Slices `text` to at most `maxCodeUnits` UTF-16 code units without ever splitting a UTF-16
 * surrogate pair (preventing lone high/low surrogates on emoji and non-BMP characters).
 */
export function sliceToCodePointBoundary(text: string, maxCodeUnits: number): string {
  if (maxCodeUnits <= 0 || !text) return "";
  if (text.length <= maxCodeUnits) return text;
  let end = Math.floor(maxCodeUnits);
  if (end <= 0) return "";
  const lastUnit = text.charCodeAt(end - 1);
  if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) {
    end -= 1;
  }
  return end > 0 ? text.slice(0, end) : "";
}

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/**
 * Truncates `text` cleanly on complete Unicode code-point boundaries so `estimateTokens(result) <= maxTokens`
 * strictly holds. Preserves word boundaries where practical and closes open fenced code blocks if budget permits.
 */
export function truncateTextToTokenBudget(text: string, maxTokens: number): string {
  if (maxTokens <= 0 || !text) return "";
  const maxChars = Math.floor(maxTokens * CHARS_PER_TOKEN);
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  if (maxChars <= 2) return sliceToCodePointBoundary(text, maxChars);

  const sliceLimit = maxChars - 1; // reserve 1 UTF-16 unit for "…"
  let cut = sliceToCodePointBoundary(text, sliceLimit);

  const minBreak = Math.floor(sliceLimit * 0.65);
  let lastSpace = -1;
  for (let i = cut.length - 1; i >= minBreak; i--) {
    if (/\s/.test(cut[i])) {
      lastSpace = i;
      break;
    }
  }
  if (lastSpace >= minBreak) {
    cut = sliceToCodePointBoundary(cut, lastSpace);
  }
  cut = cut.replace(/\s+$/, "");

  // Close an unclosed CommonMark fenced code block if space allows; otherwise drop the dangling opening fence
  const unclosedFence = findUnclosedCodeFence(cut);
  if (unclosedFence) {
    const formatClosed = (body: string, closerFence: string): string => {
      const lastNewlineIdx = body.lastIndexOf("\n");
      const lastLine = lastNewlineIdx === -1 ? body : body.slice(lastNewlineIdx + 1);
      // Never append "…" directly onto the opening fence line (e.g. "```js") where it would alter the info string
      if (matchOpeningCodeFence(lastLine)) {
        return `${body}\n…\n${closerFence}`;
      }
      return `${body}…\n${closerFence}`;
    };

    const candidate = formatClosed(cut, unclosedFence);
    if (candidate.length <= maxChars) {
      return candidate;
    }

    const reserve = unclosedFence.length + 3; // "\n…\n" or "…\n" + closing fence
    const trimmedBody = sliceToCodePointBoundary(cut, Math.max(0, maxChars - reserve)).replace(
      /\s+$/,
      ""
    );
    const stillUnclosed = findUnclosedCodeFence(trimmedBody);
    if (!stillUnclosed) {
      return trimmedBody
        ? sliceToCodePointBoundary(`${trimmedBody}…`, maxChars)
        : sliceToCodePointBoundary(text, maxChars);
    }

    const shrunkCandidate = formatClosed(trimmedBody, stillUnclosed);
    if (shrunkCandidate.length <= maxChars) {
      return shrunkCandidate;
    }

    // Budget is too small to hold even an empty fenced block: strip back before the dangling opening fence
    const lines = trimmedBody.split(/\r?\n/);
    while (lines.length > 0 && findUnclosedCodeFence(lines.join("\n"))) {
      lines.pop();
    }
    const withoutFence = lines.join("\n").replace(/\s+$/, "");
    return withoutFence
      ? sliceToCodePointBoundary(`${withoutFence}…`, maxChars)
      : sliceToCodePointBoundary("…", maxChars);
  }

  const withEllipsis = `${cut}…`;
  return withEllipsis.length <= maxChars
    ? withEllipsis
    : sliceToCodePointBoundary(cut, maxChars);
}

export interface CompressionOptions {
  k1?: number;
  b?: number;
  contextWindowSentences?: number;
}

/**
 * Sentence-level query-focused Markdown compressor with a strict output-token ceiling.
 * Budgets headings, ellipsis markers, separators, and single oversized passages so
 * `estimateTokens(output) <= maxOutputTokens` always holds.
 */
export function compressDocumentForQuery(
  markdown: string,
  query: string,
  maxOutputTokens = 600,
  options?: CompressionOptions
): string {
  if (maxOutputTokens <= 0 || !markdown.trim()) return "";
  const trimmedMd = markdown.trim();
  if (estimateTokens(trimmedMd) <= maxOutputTokens) {
    return trimmedMd;
  }

  const units = splitMarkdownIntoUnits(trimmedMd);
  if (units.length === 0) return "";

  const searchableTexts = units.map((u) =>
    u.headingPath ? `${u.headingPath}: ${u.text}` : u.text
  );
  const scores = scoreTextsWithBm25(searchableTexts, query, {
    k1: options?.k1,
    b: options?.b,
  });

  const hasAnyLexicalMatch = scores.some((s, idx) => units[idx]?.kind !== "heading" && s > 0);

  const rankedIndices = units
    .filter((u) => u.kind !== "heading")
    .filter((u) => (hasAnyLexicalMatch ? scores[u.index] > 0 : true))
    .map((u) => ({
      index: u.index,
      rawScore: scores[u.index],
      score: scores[u.index] + Math.max(0, 0.08 - u.index * 0.002),
    }))
    .sort((a, b) => b.score - a.score);

  if (rankedIndices.length === 0) {
    return truncateTextToTokenBudget(trimmedMd, maxOutputTokens);
  }

  const maxChars = Math.floor(maxOutputTokens * CHARS_PER_TOKEN);
  const selected = new Set<number>();
  const includedHeadings = new Set<string>();
  let usedChars = 0;
  let contentUnitsSelected = 0;
  const windowRadius = options?.contextWindowSentences ?? 1;

  // Include top title heading only when it consumes < 15% of character budget
  if (units[0]?.kind === "heading") {
    const titleChars = units[0].text.length + 2;
    if (titleChars < maxChars * 0.15) {
      selected.add(0);
      includedHeadings.add(units[0].headingPath);
      usedChars += titleChars;
    }
  }

  for (const cand of rankedIndices) {
    if (usedChars >= maxChars) break;
    const unit = units[cand.index];
    const headingOverheadChars =
      unit.headingPath && !includedHeadings.has(unit.headingPath)
        ? `### ${unit.headingPath}\n\n`.length
        : 0;
    const gapEllipsisReserve = 5; // reserve for possible "\n\n…\n\n"
    const unitTotalChars = unit.text.length + headingOverheadChars + gapEllipsisReserve;

    if (usedChars + unitTotalChars > maxChars) {
      if (contentUnitsSelected === 0) {
        // Single oversized top passage: extract centered around the query match or prefix and fit budget
        const prefixParts: string[] = [];
        if (selected.has(0)) {
          prefixParts.push(units[0].text);
        }
        if (
          unit.headingPath &&
          !includedHeadings.has(unit.headingPath) &&
          prefixParts.join("\n\n").length + `### ${unit.headingPath}\n\n`.length < maxChars * 0.35
        ) {
          prefixParts.push(`### ${unit.headingPath}`);
        }
        const prefix = prefixParts.length > 0 ? `${prefixParts.join("\n\n")}\n\n` : "";
        const remainingForBody = Math.max(0, maxChars - prefix.length);
        const bodyBudgetTokens = remainingForBody / CHARS_PER_TOKEN;
        const focusedBody = slicePassageAroundQuery(unit.text, query, remainingForBody);
        const combined = `${prefix}${truncateTextToTokenBudget(focusedBody, bodyBudgetTokens)}`.trim();
        return truncateTextToTokenBudget(combined, maxOutputTokens);
      }
      continue;
    }

    if (!selected.has(cand.index)) {
      selected.add(cand.index);
      if (unit.headingPath) includedHeadings.add(unit.headingPath);
      usedChars += unitTotalChars;
      contentUnitsSelected += 1;
    }

    for (let delta = 1; delta <= windowRadius; delta++) {
      for (const neighborIdx of [cand.index - delta, cand.index + delta]) {
        if (
          neighborIdx >= 0 &&
          neighborIdx < units.length &&
          !selected.has(neighborIdx) &&
          units[neighborIdx].kind === "sentence"
        ) {
          const nu = units[neighborIdx];
          const nHeadingChars =
            nu.headingPath && !includedHeadings.has(nu.headingPath)
              ? `### ${nu.headingPath}\n\n`.length
              : 0;
          const nChars = nu.text.length + nHeadingChars + 4;
          if (usedChars + nChars <= maxChars) {
            selected.add(neighborIdx);
            if (nu.headingPath) includedHeadings.add(nu.headingPath);
            usedChars += nChars;
          }
        }
      }
    }
  }

  const ordered = Array.from(selected).sort((a, b) => a - b);
  const outLines: string[] = [];
  let lastHeading = "";
  let prevIdx = -1;

  for (const idx of ordered) {
    const u = units[idx];
    if (u.kind === "heading") {
      outLines.push(u.text);
      lastHeading = u.headingPath;
      prevIdx = idx;
      continue;
    }

    if (u.headingPath && u.headingPath !== lastHeading) {
      outLines.push(`### ${u.headingPath}`);
      lastHeading = u.headingPath;
    } else if (prevIdx !== -1 && idx - prevIdx > 2) {
      outLines.push("…");
    }

    outLines.push(u.text);
    prevIdx = idx;
  }

  const assembled = outLines.join("\n\n").trim();
  return truncateTextToTokenBudget(assembled, maxOutputTokens);
}

function slicePassageAroundQuery(text: string, query: string, maxChars: number): string {
  if (text.length <= maxChars || maxChars <= 0) return text;
  const lowerText = text.normalize("NFKC").toLowerCase();
  const terms = query
    .normalize("NFKC")
    .toLowerCase()
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  let hitPos = -1;
  for (const term of terms) {
    const idx = lowerText.indexOf(term);
    if (idx !== -1) {
      hitPos = idx;
      break;
    }
  }
  if (hitPos === -1 || hitPos < maxChars * 0.6) {
    return text;
  }
  let start = Math.max(0, hitPos - Math.floor(maxChars * 0.35));
  if (start > 0 && start < text.length) {
    const unit = text.charCodeAt(start);
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      start += 1;
    }
  }
  return `…${text.slice(start)}`;
}

/**
 * Assembles the final `[1] Title (url)\nexcerpt` context string across search hits
 * while enforcing `maxOutputTokens` on the complete joined output (citations, URLs, and separators included).
 */
export function buildBudgetedSearchContext(
  results: FusedSearchHit[],
  options: {
    maxOutputTokens?: number;
    fullResults?: boolean;
  }
): string {
  if (results.length === 0) return "";

  if (options.fullResults && options.maxOutputTokens === undefined) {
    return results
      .map((r, idx) => `[${idx + 1}] ${r.title} (${r.url})\n${r.compressedExcerpt || r.snippet}`)
      .join("\n\n");
  }

  const budgetTokens = options.maxOutputTokens ?? 1600;
  if (budgetTokens <= 0) return "";
  const maxChars = Math.floor(budgetTokens * CHARS_PER_TOKEN);
  if (maxChars <= 0) return "";

  const blocks: string[] = [];
  let usedChars = 0;

  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    const sepChars = blocks.length > 0 ? 2 : 0; // "\n\n"
    const remainingChars = maxChars - usedChars - sepChars;
    if (remainingChars <= 0) break;

    const header = `[${i + 1}] ${r.title} (${r.url})\n`;
    const body = (r.compressedExcerpt || r.snippet || "").trim();
    const fullBlock = `${header}${body}`.trimEnd();

    if (fullBlock.length <= remainingChars) {
      blocks.push(fullBlock);
      usedChars += sepChars + fullBlock.length;
      continue;
    }

    // Partial block: always fit at least the first result or if enough room remains for header + snippet slice
    if (blocks.length === 0 || remainingChars >= header.length + 24) {
      const clipped = truncateTextToTokenBudget(fullBlock, remainingChars / CHARS_PER_TOKEN);
      if (clipped) {
        blocks.push(clipped);
        usedChars += sepChars + clipped.length;
      }
    }
    break;
  }

  return truncateTextToTokenBudget(blocks.join("\n\n"), budgetTokens);
}
