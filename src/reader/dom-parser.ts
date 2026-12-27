import type { DomParserProvider } from "../types.js";

type DomParserCtor = new () => {
  parseFromString(str: string, type: string): Document;
};

let cachedFallbackCtor: DomParserCtor | null = null;

function escapeTextForHtmlPre(raw: string): string {
  return raw.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * Isomorphic DOMParser provider:
 * - Uses native `globalThis.DOMParser` directly in browsers and Manifest V3 extension pages.
 * - Accepts an explicit `DOMParser` constructor (e.g. `linkedom`'s `DOMParser`) or lazily loads `linkedom` in Node/CLI.
 */
export class IsomorphicDomParser implements DomParserProvider {
  private customCtor?: DomParserCtor;

  constructor(customDomParser?: DomParserCtor) {
    this.customCtor = customDomParser;
  }

  static async create(customDomParser?: DomParserCtor): Promise<IsomorphicDomParser> {
    if (!customDomParser && typeof globalThis.DOMParser === "undefined" && !cachedFallbackCtor) {
      // Source tests run before packaging. Compiled Node consumers load the versioned bundle.
      const modName = /\.ts(?:\?|$)/.test(import.meta.url) ? "linkedom" : "./dom-runtime.js";
      const mod = (await import(/* @vite-ignore */ modName)) as { DOMParser: DomParserCtor };
      cachedFallbackCtor = mod.DOMParser;
    }
    return new IsomorphicDomParser(customDomParser ?? cachedFallbackCtor ?? undefined);
  }

  get workerCompatible(): boolean { return this.customCtor === cachedFallbackCtor; }

  private resolveCtor(): DomParserCtor {
    if (this.customCtor) return this.customCtor;
    if (typeof globalThis.DOMParser !== "undefined") {
      return globalThis.DOMParser as unknown as DomParserCtor;
    }
    if (cachedFallbackCtor) return cachedFallbackCtor;
    throw new Error(
      "DOMParser is not available in this scope. In MV3 background service workers, run inside an extension page; in Node.js, use await IsomorphicDomParser.create()."
    );
  }

  parseHtml(html: string): Document {
    const Ctor = this.resolveCtor();
    const parser = new Ctor();
    const doc = parser.parseFromString(
      html || "<!doctype html><html><body></body></html>",
      "text/html"
    );
    // In headless `linkedom`, tagless strings have `documentElement === null`; wrap safely so Readability never crashes
    if (!doc.documentElement) {
      return parser.parseFromString(
        `<!doctype html><html><body><pre>${escapeTextForHtmlPre(html)}</pre></body></html>`,
        "text/html"
      );
    }
    // Headless parsers can use the first fragment element as the root.
    // Reading .body on that element would hide its text and its siblings.
    if (doc.documentElement.localName.toLowerCase() !== "html") {
      const hasShell = doc.querySelector("head, body");
      return parser.parseFromString(
        hasShell ? `<html>${html}</html>` : `<html><body>${html}</body></html>`,
        "text/html"
      );
    }
    return doc;
  }

  parseXml(xml: string): Document {
    const Ctor = this.resolveCtor();
    const parser = new Ctor();
    const doc = parser.parseFromString(xml || "<root></root>", "text/xml");
    if (doc.querySelector?.("parsererror")) {
      return parser.parseFromString(xml, "text/html");
    }
    return doc;
  }
}
