export interface MarkdownUnit {
  index: number;
  headingPath: string;
  kind: "sentence" | "code" | "table" | "heading";
  text: string;
}

/**
 * Matches a CommonMark §4.5 opening code fence:
 * - Up to 3 leading spaces, followed by 3+ backticks or 3+ tildes.
 * - For backtick fences, the info string cannot contain any backtick characters.
 */
export function matchOpeningCodeFence(
  line: string
): { fenceChar: "`" | "~"; fenceLength: number } | null {
  const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
  if (!m) return null;
  const run = m[1];
  const info = m[2];
  const fenceChar = run[0] as "`" | "~";
  if (fenceChar === "`" && info.includes("`")) {
    return null;
  }
  return { fenceChar, fenceLength: run.length };
}

/**
 * Matches a CommonMark §4.5 closing code fence:
 * - Up to 3 leading spaces, followed by at least `minFenceLength` of `fenceChar`,
 *   followed ONLY by optional spaces or tabs (never an info string such as `~~~js`).
 */
export function isClosingCodeFence(
  line: string,
  fenceChar: "`" | "~",
  minFenceLength: number
): boolean {
  const m = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
  if (!m) return false;
  const run = m[1];
  return run[0] === fenceChar && run.length >= minFenceLength;
}

/**
 * Matches a CommonMark §4.2 ATX heading (including empty headings such as `# ` or `##`).
 */
export function matchAtxHeading(
  line: string
): { level: number; text: string } | null {
  const m = line.match(/^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/);
  if (!m) return null;
  const level = m[1].length;
  const rawText = (m[2] ?? "").replace(/(?:^|[ \t]+)#+[ \t]*$/, "").trim();
  return { level, text: rawText };
}

/**
 * Returns the unclosed fence closing string (e.g. "```" or "~~~~") if `markdown` ends inside
 * an open CommonMark fenced code block, or `null` when all code fences are balanced.
 */
export function findUnclosedCodeFence(markdown: string): string | null {
  const lines = markdown.split(/\r?\n/);
  let active: { fenceChar: "`" | "~"; fenceLength: number } | null = null;
  for (const line of lines) {
    if (!active) {
      active = matchOpeningCodeFence(line);
    } else if (isClosingCodeFence(line, active.fenceChar, active.fenceLength)) {
      active = null;
    }
  }
  return active ? active.fenceChar.repeat(active.fenceLength) : null;
}

/**
 * Splits clean Markdown into atomic units for BM25 ranking and sentence-level compression,
 * keeping fenced code blocks and GFM pipe tables intact so structured content is never torn mid-block.
 */
export function splitMarkdownIntoUnits(markdown: string): MarkdownUnit[] {
  const lines = markdown.split(/\r?\n/);
  const units: MarkdownUnit[] = [];
  const headingStack: Array<{ level: number; text: string }> = [];

  let i = 0;
  const currentHeadingPath = (): string =>
    headingStack.map((h) => h.text).join(" > ");

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block: ``` or ~~~ (CommonMark §4.5)
    const openFence = matchOpeningCodeFence(line);
    if (openFence) {
      const blockLines = [line];
      i += 1;
      while (i < lines.length) {
        blockLines.push(lines[i]);
        if (isClosingCodeFence(lines[i], openFence.fenceChar, openFence.fenceLength)) {
          i += 1;
          break;
        }
        i += 1;
      }
      units.push({
        index: units.length,
        headingPath: currentHeadingPath(),
        kind: "code",
        text: blockLines.join("\n"),
      });
      continue;
    }

    // ATX Heading: # ... (including empty headings like `# ` or `##`)
    const hMatch = matchAtxHeading(line);
    if (hMatch) {
      const { level, text: hText } = hMatch;
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      if (hText) {
        headingStack.push({ level, text: hText });
        units.push({
          index: units.length,
          headingPath: currentHeadingPath(),
          kind: "heading",
          text: `${"#".repeat(level)} ${hText}`,
        });
      }
      i += 1;
      continue;
    }

    // GFM Pipe Table: consecutive lines starting with |
    if (trimmed.startsWith("|") && trimmed.endsWith("|")) {
      const tableLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        tableLines.push(lines[i].trim());
        i += 1;
      }
      units.push({
        index: units.length,
        headingPath: currentHeadingPath(),
        kind: "table",
        text: tableLines.join("\n"),
      });
      continue;
    }

    // Paragraph or bullet list item -> split prose into sentences
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !matchOpeningCodeFence(lines[i]) &&
      !matchAtxHeading(lines[i]) &&
      !(lines[i].trim().startsWith("|") && lines[i].trim().endsWith("|"))
    ) {
      paraLines.push(lines[i].trim());
      i += 1;
    }

    // Defensive forward-progress guard: guarantee at least one line is consumed every iteration
    if (paraLines.length === 0) {
      paraLines.push(trimmed);
      i += 1;
    }

    const paragraph = paraLines.join(" ");
    // Bullet lists stay per-bullet; prose splits on sentence boundaries
    if (paraLines.length > 1 && paraLines.every((l) => /^[-*+]\s|^\d+\.\s/.test(l))) {
      for (const bullet of paraLines) {
        units.push({
          index: units.length,
          headingPath: currentHeadingPath(),
          kind: "sentence",
          text: bullet,
        });
      }
    } else {
      const sentences = splitIntoSentences(paragraph);
      for (const s of sentences) {
        if (s.trim()) {
          units.push({
            index: units.length,
            headingPath: currentHeadingPath(),
            kind: "sentence",
            text: s.trim(),
          });
        }
      }
    }
  }

  return units;
}

export function splitIntoSentences(text: string): string[] {
  if (!text.trim()) return [];
  // Split after `.`, `!`, `?` followed by whitespace + uppercase/quote/bracket, avoiding common abbreviations
  const parts = text
    .replace(/\s+/g, " ")
    .trim()
    .split(/(?<=[。！？])\s*|(?<=[.!?])\s+(?=[\p{Lu}\p{N}\p{Lo}"'`[(])/gu);
  return parts.map((p) => p.trim()).filter(Boolean);
}
