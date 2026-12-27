const TRACKING_PARAMS = new Set([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_term",
  "utm_content",
  "utm_id",
  "fbclid",
  "gclid",
  "dclid",
  "msclkid",
  "twclid",
  "mc_cid",
  "mc_eid",
  "igshid",
  "ref_src",
  "ref_url",
  "spm",
  "_hsenc",
  "_hsmi",
]);

function decodeBase64UrlSafe(b64Url: string): string | null {
  try {
    const normalized = b64Url.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    let bytes: Uint8Array | null = null;
    if (typeof atob === "function") {
      const binary = atob(padded);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i) & 0xff;
      }
    } else if (typeof Buffer !== "undefined") {
      bytes = Uint8Array.from(Buffer.from(padded, "base64"));
    }
    if (!bytes) return null;
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function isDomainOrSubdomain(host: string, rootDomain: string): boolean {
  return host === rootDomain || host.endsWith(`.${rootDomain}`);
}

/**
 * Unwraps redirector URLs returned by DuckDuckGo (`uddg=`), Google (`/url?q=`),
 * Yahoo (`/RU=.../RK=`), and Bing (`/ck/a?...&u=a1...`).
 * Matches strictly the provider's exact domain or a dot-delimited subdomain so unrelated
 * domains such as `notduckduckgo.com`, `notyahoo.com`, or `notbing.com` are never rewritten.
 */
export function unwrapSearchRedirectUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();

    if (isDomainOrSubdomain(host, "duckduckgo.com") && parsed.searchParams.has("uddg")) {
      const target = parsed.searchParams.get("uddg");
      if (target && /^https?:\/\//i.test(target)) return target;
    }

    if (
      (host === "www.google.com" || host === "google.com") &&
      (parsed.pathname === "/url" || parsed.pathname === "/imgres")
    ) {
      const target =
        parsed.searchParams.get("q") ||
        parsed.searchParams.get("url") ||
        parsed.searchParams.get("imgrefurl");
      if (target && /^https?:\/\//i.test(target)) return target;
    }

    if (isDomainOrSubdomain(host, "yahoo.com")) {
      const ruMatch = parsed.pathname.match(/\/RU=([^/]+)\/RK=/i);
      if (ruMatch?.[1]) {
        const decoded = decodeURIComponent(ruMatch[1]);
        if (/^https?:\/\//i.test(decoded)) return decoded;
      }
    }

    if (isDomainOrSubdomain(host, "bing.com") && parsed.pathname.startsWith("/ck/a")) {
      const uParam = parsed.searchParams.get("u");
      if (uParam && uParam.startsWith("a1")) {
        const decoded = decodeBase64UrlSafe(uParam.slice(2));
        if (decoded && /^https?:\/\//i.test(decoded)) return decoded;
      }
    }

    return parsed.href;
  } catch {
    return rawUrl;
  }
}

/**
 * Central HTTP/HTTPS URL validator:
 * Unwraps search engine redirects and accepts ONLY valid `http:` and `https:` URLs
 * with a non-empty hostname, rejecting `javascript:`, `data:`, `file:`, `vbscript:`, `blob:`, etc.
 */
export function normalizeHttpUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const unwrapped = unwrapSearchRedirectUrl(trimmed);
  try {
    const parsed = new URL(unwrapped);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!parsed.hostname) {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function normalizeSpaRouteHash(hash: string): string {
  // Preserve client-side SPA / docs route fragments (`#/install`, `#!/guides/billing`),
  // while stripping ordinary in-page section anchors (`#overview`, `#L10`).
  if (!hash.startsWith("#/") && !hash.startsWith("#!/")) {
    return "";
  }
  const prefix = hash.startsWith("#!/") ? "#!/" : "#/";
  let rest = hash.slice(prefix.length);

  const qIdx = rest.indexOf("?");
  let routePath = qIdx === -1 ? rest : rest.slice(0, qIdx);
  const routeQuery = qIdx === -1 ? "" : rest.slice(qIdx + 1);

  if (routePath.length > 0 && routePath.endsWith("/")) {
    routePath = routePath.replace(/\/+$/, "");
  }

  if (!routeQuery) {
    return `${prefix}${routePath}`;
  }

  const sp = new URLSearchParams(routeQuery);
  const kept: Array<[string, string, number]> = [];
  let idx = 0;
  sp.forEach((v, k) => {
    const lk = k.toLowerCase();
    if (!TRACKING_PARAMS.has(lk) && !lk.startsWith("utm_")) {
      kept.push([k, v, idx]);
    }
    idx += 1;
  });
  // Sort distinct parameter names alphabetically while preserving value order for repeated parameter names
  kept.sort((a, b) => (a[0] === b[0] ? a[2] - b[2] : a[0].localeCompare(b[0])));
  if (kept.length === 0) {
    return `${prefix}${routePath}`;
  }
  const cleanSp = new URLSearchParams();
  for (const [k, v] of kept) cleanSp.append(k, v);
  return `${prefix}${routePath}?${cleanSp.toString()}`;
}

/**
 * Produces a deterministic canonical URL for cross-engine RRF deduplication.
 * Preserves SPA route fragments (`#/...`, `#!/...`) and repeated query parameter value ordering
 * while stripping ordinary section anchors and tracking parameters.
 */
export function canonicalizeUrl(rawUrl: string): string {
  const canonical = canonicalizeResourceUrl(rawUrl);
  if (!canonical.startsWith("http://")) return canonical;
  try {
    // Only collapse default ports for search grouping, never upgrade a network request.
    const url = new URL(canonical);
    if (!url.port) url.protocol = "https:";
    return url.href;
  } catch { return canonical; }
}

/** Page identity for traversal, local documents and cache invalidation retains the scheme. */
export function canonicalizeResourceUrl(rawUrl: string): string {
  const unwrapped = unwrapSearchRedirectUrl(rawUrl.trim());
  try {
    const u = new URL(unwrapped);
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
    if (
      (u.protocol === "http:" && u.port === "80") ||
      (u.protocol === "https:" && u.port === "443")
    ) {
      u.port = "";
    }

    const preservedRouteHash = normalizeSpaRouteHash(u.hash);
    u.hash = "";

    const keptParams: Array<[string, string, number]> = [];
    let paramIdx = 0;
    u.searchParams.forEach((value, key) => {
      const lowerKey = key.toLowerCase();
      if (!TRACKING_PARAMS.has(lowerKey) && !lowerKey.startsWith("utm_")) {
        keptParams.push([key, value, paramIdx]);
      }
      paramIdx += 1;
    });
    keptParams.sort((a, b) =>
      a[0] === b[0] ? a[2] - b[2] : a[0].localeCompare(b[0])
    );

    u.search = "";
    for (const [k, v] of keptParams) {
      u.searchParams.append(k, v);
    }

    if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
      u.pathname = u.pathname.replace(/\/+$/, "");
    }

    if (preservedRouteHash) {
      return `${u.href}${preservedRouteHash}`;
    }
    return u.href;
  } catch {
    return unwrapped;
  }
}
