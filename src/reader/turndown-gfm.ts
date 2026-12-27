import TurndownService from "turndown";
import { gfm } from "turndown-plugin-gfm";
import { isClosingCodeFence, matchOpeningCodeFence } from "../ranker/chunker.js";
import { isJunkOrTrackerImage } from "./readability-extract.js";

export interface HtmlToMarkdownOptions {
  includeLinks?: boolean;
  includeImages?: boolean;
  /** The reader emits a separate bounded image list after the prose. */
  separateImages?: boolean;
}

function chooseSafeCodeFence(rawCode: string): string {
  let maxBackticks = 0;
  for (const m of rawCode.matchAll(/`+/g)) {
    if (m[0].length > maxBackticks) maxBackticks = m[0].length;
  }
  if (maxBackticks < 3) return "```";

  let maxTildes = 0;
  for (const m of rawCode.matchAll(/~+/g)) {
    if (m[0].length > maxTildes) maxTildes = m[0].length;
  }
  return "~".repeat(Math.max(4, maxTildes + 1));
}

/**
 * Normalizes trailing spaces and collapses 3+ consecutive newlines in prose while
 * preserving every line and newline inside fenced code blocks byte-for-byte.
 */
function normalizeWhitespaceOutsideFencedCode(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let activeFence: { fenceChar: "`" | "~"; fenceLength: number } | null = null;
  let consecutiveProseBlanks = 0;

  for (const line of lines) {
    if (activeFence) {
      if (isClosingCodeFence(line, activeFence.fenceChar, activeFence.fenceLength)) {
        out.push(line.replace(/[ \t]+$/, ""));
        activeFence = null;
        consecutiveProseBlanks = 0;
      } else {
        out.push(line);
      }
      continue;
    }

    const opened = matchOpeningCodeFence(line);
    if (opened) {
      out.push(line.replace(/[ \t]+$/, ""));
      activeFence = opened;
      consecutiveProseBlanks = 0;
      continue;
    }

    const cleanedLine = line.replace(/[ \t]+$/, "");
    if (cleanedLine === "") {
      consecutiveProseBlanks += 1;
      if (consecutiveProseBlanks <= 1) {
        out.push("");
      }
    } else {
      consecutiveProseBlanks = 0;
      out.push(cleanedLine);
    }
  }

  while (out.length > 0 && out[0] === "") {
    out.shift();
  }
  while (out.length > 0 && out[out.length - 1] === "") {
    out.pop();
  }
  return out.join("\n");
}

const BARE_CODE_LANG_RE =
  /^(typescript|ts|javascript|js|python|py|rust|rs|go|bash|sh|shell|json|yaml|yml|html|css|sql|cpp|c|csharp|java|kotlin|swift|ruby|php|toml|xml)$/i;

function detectCodeLanguage(preEl: Element): string {
  const candidates: string[] = [];
  const pushElementHints = (el: Element | null | undefined): void => {
    if (!el) return;
    for (const attr of ["data-lang", "data-language", "class"]) {
      const val = el.getAttribute(attr)?.trim();
      if (val) candidates.push(val);
    }
  };

  pushElementHints(preEl);
  for (const codeEl of Array.from(preEl.querySelectorAll("code"))) {
    pushElementHints(codeEl);
  }
  for (const hintedChild of Array.from(
    preEl.querySelectorAll("[data-lang], [data-language], [class*='lang'], [class*='hljs'], [class*='brush']")
  )) {
    pushElementHints(hintedChild);
  }

  for (const hint of candidates) {
    for (const token of hint.split(/\s+/)) {
      if (!token) continue;
      const prefixed = token.match(
        /^(?:language|lang|highlight-source|brush|hljs)-([a-zA-Z0-9_+#-]+)$/i
      );
      if (prefixed?.[1] && prefixed[1].toLowerCase() !== "plain") {
        return prefixed[1].toLowerCase();
      }
      const bare = token.match(BARE_CODE_LANG_RE);
      if (bare?.[1]) {
        return bare[1].toLowerCase();
      }
    }
  }
  return "";
}

/**
 * Reads the complete code payload of a `<pre>` element across all child nodes,
 * preserving inline text adjacency across sibling `<code>`/`<span>` elements and adding
 * line breaks strictly for source whitespace, `<br>`, or block elements (`<div>`, `<p>`).
 */
function extractFullPreCodeText(preEl: Element): string {
  let out = "";

  const walk = (parent: Node): void => {
    for (const child of Array.from(parent.childNodes ?? [])) {
      if (child.nodeType === 3) {
        out += child.nodeValue ?? "";
      } else if (child.nodeType === 1) {
        const el = child as Element;
        const tag = el.nodeName.toUpperCase();
        if (tag === "BR") {
          out += "\n";
          continue;
        }
        const isBlockLine = tag === "DIV" || tag === "P";
        if (isBlockLine && out.length > 0 && !out.endsWith("\n")) {
          out += "\n";
        }
        walk(el);
        if (isBlockLine && out.length > 0 && !out.endsWith("\n") && child.nextSibling !== null) {
          out += "\n";
        }
      }
    }
  };

  walk(preEl);
  return out.replace(/^\r?\n/, "").replace(/\r?\n$/, "");
}

/**
 * Converts Readability-cleaned HTML into clean, compact GitHub-Flavored Markdown
 * via `turndown` + `turndown-plugin-gfm`.
 */
export function htmlToCleanMarkdown(
  cleanHtml: string,
  options?: HtmlToMarkdownOptions,
  dom?: import("../types.js").DomParserProvider
): string {
  if (!cleanHtml || !cleanHtml.trim()) return "";

  const includeLinks = options?.includeLinks ?? true;
  const includeImages = options?.includeImages ?? false;

  const service = new TurndownService({
    headingStyle: "atx",
    hr: "---",
    bulletListMarker: "-",
    codeBlockStyle: "fenced",
    fence: "```",
    emDelimiter: "*",
    strongDelimiter: "**",
    linkStyle: "inlined",
  });

  service.use(gfm);
  // Inspect the first row directly so native DOM and Linkedom use the same rule.
  service.addRule("portableTable", {
    filter: node => node.nodeName === "TABLE",
    replacement(content, node) {
      const first = (node as Element).querySelector("tr");
      // Pipe tables require a complete header row. Keep row headers as HTML.
      const header = first && first.children.length && Array.from(first.children).every(cell => cell.nodeName === "TH");
      return header && /^[ \t]*\|?[ \t]*:?-{3,}/m.test(content) ? "\n\n" + content.trim() + "\n\n" : (node as Element).outerHTML;
    }
  });

  // Preserve language hints on <pre><code> blocks
  service.addRule("fencedCodeWithLanguage", {
    filter(node) {
      return (
        node.nodeName === "PRE" &&
        Boolean(node.firstChild && (node.firstChild.nodeName === "CODE" || node.textContent))
      );
    },
    replacement(_content, node) {
      const preEl = node as Element;
      const lang = detectCodeLanguage(preEl);
      const rawCode = extractFullPreCodeText(preEl);
      const fence = chooseSafeCodeFence(rawCode);
      return `\n\n${fence}${lang}\n${rawCode}\n${fence}\n\n`;
    },
  });

  // Sanitize multi-line GFM table cells so pipe tables stay valid single-line rows
  service.addRule("cleanTableCells", {
    filter: ["th", "td"],
    replacement(content, node) {
      const singleLine = content
        .replace(/\r?\n+/g, " ")
        .replace(/\|/g, "\\|")
        .replace(/\s+/g, " ")
        .trim();
      const parent = node.parentNode;
      const isLast = parent ? parent.lastChild === node : false;
      const prefix = parent && parent.firstChild === node ? "| " : " ";
      const suffix = isLast ? " |" : " |";
      return `${prefix}${singleLine}${suffix}`;
    },
  });

  if (!includeImages) {
    service.addRule("stripImages", {
      filter: "img",
      replacement(_content, node) {
        const el = node as Element;
        const src = el.getAttribute("src") ?? "";
        const w = el.getAttribute("width");
        const h = el.getAttribute("height");
        if (src.startsWith("data:") || w === "1" || h === "1") return "";
        const alt = el.getAttribute("alt")?.trim();
        return alt && alt.length > 3 && alt.length < 120 ? `[Image: ${alt}]` : "";
      },
    });
  } else {
    service.addRule("filterDataImages", {
      filter(node) {
        if (node.nodeName !== "IMG") return false;
        const el = node as Element;
        const src = (el.getAttribute("src") ?? "").trim();
        const w = el.getAttribute("width");
        const h = el.getAttribute("height");
        if (!src || src.startsWith("data:") || w === "1" || h === "1") return true;
        const parsedW = w && /^\d+$/.test(w.trim()) ? Number.parseInt(w.trim(), 10) : undefined;
        const parsedH = h && /^\d+$/.test(h.trim()) ? Number.parseInt(h.trim(), 10) : undefined;
        return isJunkOrTrackerImage(src, el, { width: parsedW, height: parsedH });
      },
      replacement() {
        return "";
      },
    });
  }

  if (!includeLinks) {
    service.addRule("unwrapLinks", {
      filter: "a",
      replacement(content) {
        return content;
      },
    });
  } else {
    // Drop empty or self-anchor hash links (`#section`)
    service.addRule("cleanAnchorLinks", {
      filter(node) {
        if (node.nodeName !== "A") return false;
        const href = (node as Element).getAttribute("href") ?? "";
        return !href || href.startsWith("#") || href.startsWith("javascript:");
      },
      replacement(content) {
        return content;
      },
    });
  }

  const input = dom ? dom.parseHtml("<!doctype html><html><body>" + cleanHtml + "</body></html>").body : undefined;
  // Raw table fallbacks serialize outerHTML, bypassing per-element Turndown rules.
  if (input && (!includeImages || options?.separateImages)) {
    input.querySelectorAll("picture source, img").forEach(el => {
      const alt = el.getAttribute("alt")?.trim();
      if (!includeImages && alt && alt.length > 3 && alt.length < 120) {
        el.replaceWith(input.ownerDocument.createTextNode("[Image: " + alt + "]"));
      } else el.remove();
    });
  }
  const rawMd = service.turndown(input ?? cleanHtml);

  return normalizeWhitespaceOutsideFencedCode(rawMd);
}
