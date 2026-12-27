import { FanoutError } from "../errors.js";
import { unwrapSearchRedirectUrl } from "../fusion/canonical-url.js";

export class SsrfBlockedError extends FanoutError {
  public readonly url: string;
  public readonly hostname: string;
  public readonly reason: string;

  constructor(url: string, hostname: string, reason: string) {
    super(
      `Blocked outbound request to private or reserved address "${hostname}" (${reason}): ${url}`
    );
    this.name = "SsrfBlockedError";
    this.url = url;
    this.hostname = hostname;
    this.reason = reason;
  }
}

export interface SsrfValidationOptions {
  /** Block loopback, RFC 1918 LAN, link-local/IMDS, CGNAT, and internal hostnames (default: true) */
  blockPrivateNetworks?: boolean;
  /** Optional explicit hostname allowlist (exact host like "127.0.0.1" or domain suffix like ".corp.example.com") */
  allowedHosts?: ReadonlySet<string> | readonly string[];
  /** Optional async DNS resolver hook (e.g., `dns.promises.resolve`) to guard against DNS-rebinding domains */
  dnsLookup?: (hostname: string) => Promise<string[]>;
}

const RESERVED_EXACT_HOSTS = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

const RESERVED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
  ".lan",
  ".intranet",
  ".corp",
  ".localdomain",
];

function classifyIpv4Uint32(u32: number): string | null {
  const v = u32 >>> 0;
  if (((v & 0xff000000) >>> 0) === 0x00000000) return "this-network-0.0.0.0/8";
  if (((v & 0xff000000) >>> 0) === 0x0a000000) return "private-rfc1918-10.0.0.0/8";
  if (((v & 0xffc00000) >>> 0) === 0x64400000) return "cgnat-rfc6598-100.64.0.0/10";
  if (((v & 0xff000000) >>> 0) === 0x7f000000) return "loopback-127.0.0.0/8";
  if (((v & 0xffff0000) >>> 0) === 0xa9fe0000) return "link-local-metadata-169.254.0.0/16";
  if (((v & 0xfff00000) >>> 0) === 0xac100000) return "private-rfc1918-172.16.0.0/12";
  if (((v & 0xffffff00) >>> 0) === 0xc0000000) return "ietf-protocol-192.0.0.0/24";
  if (((v & 0xffffff00) >>> 0) === 0xc0000200) return "test-net-1-192.0.2.0/24";
  if (((v & 0xffff0000) >>> 0) === 0xc0a80000) return "private-rfc1918-192.168.0.0/16";
  if (((v & 0xfffe0000) >>> 0) === 0xc6120000) return "benchmark-198.18.0.0/15";
  if (((v & 0xffffff00) >>> 0) === 0xc6336400) return "test-net-2-198.51.100.0/24";
  if (((v & 0xffffff00) >>> 0) === 0xcb007100) return "test-net-3-203.0.113.0/24";
  if (((v & 0xf0000000) >>> 0) === 0xe0000000) return "multicast-224.0.0.0/4";
  if (((v & 0xf0000000) >>> 0) === 0xf0000000) return "reserved-240.0.0.0/4";
  return null;
}

function parseDottedIpv4Uint32(host: string): number | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  let out = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    out = ((out << 8) | n) >>> 0;
  }
  return out;
}

function parseLegacyIpv4Uint32(host: string): number | null {
  const std = parseDottedIpv4Uint32(host);
  if (std !== null) return std;
  if (!/^[0-9a-fx.]+$/i.test(host)) return null;
  try {
    const u = new URL(`http://${host}/`);
    return parseDottedIpv4Uint32(u.hostname);
  } catch {
    return null;
  }
}

function parseIpv6Groups(rawHost: string): Uint16Array | null {
  if (!rawHost.includes(":")) return null;
  let working = rawHost;

  // Handle trailing embedded dotted IPv4 (`::ffff:127.0.0.1`)
  const lastColon = working.lastIndexOf(":");
  const tail = working.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseDottedIpv4Uint32(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const nums: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
      nums.push(parseInt(tok, 16));
    }
    return nums;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]);
    if (!groups || groups.length !== 8) return null;
    return Uint16Array.from(groups);
  }

  const left = parseSide(doubleColonParts[0]);
  const right = parseSide(doubleColonParts[1]);
  if (!left || !right || left.length + right.length >= 8) return null;

  const zeroFill = new Array<number>(8 - left.length - right.length).fill(0);
  return Uint16Array.from([...left, ...zeroFill, ...right]);
}

function classifyIpv6Groups(g: Uint16Array): string | null {
  const allZeroPrefix6 =
    g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;

  if (allZeroPrefix6 && g[6] === 0 && g[7] === 0) {
    return "ipv6-unspecified-::";
  }
  if (allZeroPrefix6 && g[6] === 0 && g[7] === 1) {
    return "ipv6-loopback-::1";
  }

  // IPv4-mapped `::ffff:0:0/96`
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    const v4 = (((g[6] << 16) | g[7]) >>> 0);
    const v4Reason = classifyIpv4Uint32(v4);
    if (v4Reason) return `ipv4-mapped-${v4Reason}`;
  }

  // IPv4-compatible `::w.x.y.z`
  if (allZeroPrefix6 && (g[6] !== 0 || g[7] > 1)) {
    const v4 = (((g[6] << 16) | g[7]) >>> 0);
    const v4Reason = classifyIpv4Uint32(v4);
    if (v4Reason) return `ipv4-compatible-${v4Reason}`;
  }

  // IPv4-translated `::ffff:0:w.x.y.z` and NAT64 `64:ff9b::/96`
  if (
    (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) ||
    (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0)
  ) {
    const v4 = (((g[6] << 16) | g[7]) >>> 0);
    const v4Reason = classifyIpv4Uint32(v4);
    if (v4Reason) return `ipv6-translated-${v4Reason}`;
  }

  // 6to4 `2002::/16` embeds IPv4 in groups 1..2
  if (g[0] === 0x2002) {
    const v4 = (((g[1] << 16) | g[2]) >>> 0);
    const v4Reason = classifyIpv4Uint32(v4);
    if (v4Reason) return `ipv6-6to4-${v4Reason}`;
  }

  if ((g[0] & 0xfe00) === 0xfc00) return "ipv6-unique-local-fc00::/7";
  if ((g[0] & 0xffc0) === 0xfe80) return "ipv6-link-local-fe80::/10";
  if ((g[0] & 0xffc0) === 0xfec0) return "ipv6-site-local-fec0::/10";
  if ((g[0] & 0xff00) === 0xff00) return "ipv6-multicast-ff00::/8";
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return "ipv6-discard-100::/64";
  if (g[0] === 0x2001 && g[1] === 0x0db8) return "ipv6-documentation-2001:db8::/32";

  return null;
}

function isHostAllowlisted(
  normalizedHost: string,
  allowedHosts?: ReadonlySet<string> | readonly string[]
): boolean {
  if (!allowedHosts) return false;
  const list = Array.isArray(allowedHosts) ? allowedHosts : Array.from(allowedHosts);
  for (const raw of list) {
    const clean = raw.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
    if (!clean) continue;
    if (clean.startsWith(".")) {
      if (normalizedHost === clean.slice(1) || normalizedHost.endsWith(clean)) {
        return true;
      }
    } else if (normalizedHost === clean) {
      return true;
    }
  }
  return false;
}

/**
 * Returns a block reason string if `rawHostname` resolves syntactically to a loopback, private LAN,
 * link-local / cloud metadata (IMDS), CGNAT, multicast, or internal hostname; returns `null` when public.
 */
export function getPrivateOrReservedHostReason(
  rawHostname: string,
  allowedHosts?: ReadonlySet<string> | readonly string[]
): string | null {
  const trimmed = rawHostname.trim().toLowerCase();
  if (!trimmed) return "empty-hostname";

  const unbracketed = trimmed.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!unbracketed) return "empty-hostname";

  if (isHostAllowlisted(unbracketed, allowedHosts)) {
    return null;
  }

  // Any IPv6 zone identifier (`fe80::1%eth0` / `fe80::1%25eth0`) targets a local interface
  if (unbracketed.includes("%")) {
    return "ipv6-zone-local-interface";
  }

  if (RESERVED_EXACT_HOSTS.has(unbracketed)) {
    return `reserved-hostname-${unbracketed}`;
  }
  for (const suffix of RESERVED_HOST_SUFFIXES) {
    if (unbracketed.endsWith(suffix)) {
      return `reserved-local-domain-${suffix}`;
    }
  }

  const ipv6 = parseIpv6Groups(unbracketed);
  if (ipv6) {
    return classifyIpv6Groups(ipv6);
  }

  const ipv4 = parseLegacyIpv4Uint32(unbracketed);
  if (ipv4 !== null) {
    return classifyIpv4Uint32(ipv4);
  }

  if (!unbracketed.includes(".")) {
    return "unqualified-single-label-host";
  }

  return null;
}

export function isPrivateOrReservedHost(
  rawHostname: string,
  allowedHosts?: ReadonlySet<string> | readonly string[]
): boolean {
  return getPrivateOrReservedHostReason(rawHostname, allowedHosts) !== null;
}

/**
 * Synchronously validates that `rawUrl` is a valid `http:` or `https:` URL and, when
 * `blockPrivateNetworks !== false`, rejects loopback, private LAN, link-local/IMDS, and internal hosts.
 * Throws `SsrfBlockedError` when blocked by private-network policy.
 */
export function assertSafePublicHttpUrl(
  rawUrl: string,
  options?: SsrfValidationOptions
): string {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) {
    throw new Error("URL must not be empty.");
  }
  const unwrapped = unwrapSearchRedirectUrl(trimmed);
  let parsed: URL;
  try {
    parsed = new URL(unwrapped);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}" in "${rawUrl}"`);
  }
  if (!parsed.hostname) {
    throw new Error(`Missing hostname in URL "${rawUrl}"`);
  }

  if (options?.blockPrivateNetworks !== false) {
    const reason = getPrivateOrReservedHostReason(parsed.hostname, options?.allowedHosts);
    if (reason) {
      throw new SsrfBlockedError(parsed.href, parsed.hostname, reason);
    }
  }

  return parsed.href;
}

export function isHostExplicitlyAllowlisted(
  rawHostname: string,
  allowedHosts?: ReadonlySet<string> | readonly string[]
): boolean {
  const clean = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!clean) return false;
  return isHostAllowlisted(clean, allowedHosts);
}

export function isIpLiteralHostname(rawHostname: string): 4 | 6 | null {
  const unbracketed = rawHostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!unbracketed) return null;
  if (parseIpv6Groups(unbracketed) !== null) return 6;
  if (parseLegacyIpv4Uint32(unbracketed) !== null) return 4;
  return null;
}

export interface ValidatedConnectTarget {
  safeHref: string;
  parsedUrl: URL;
  pinnedAddress?: string;
  pinnedFamily?: 4 | 6;
  validatedAddresses?: Array<{ address: string; family: 4 | 6 }>;
}

/**
 * Validates `rawUrl` against syntactic URL + private-host rules and, when `options.dnsLookup`
 * is supplied, resolves and validates every candidate IP and returns a policy-approved
 * `(pinnedAddress, pinnedFamily)` pair for connection-time socket pinning (preventing DNS rebinding).
 */
export async function resolveAndValidateConnectAddress(
  rawUrl: string,
  options?: SsrfValidationOptions
): Promise<ValidatedConnectTarget> {
  const safeHref = assertSafePublicHttpUrl(rawUrl, options);
  const parsedUrl = new URL(safeHref);
  const unbracketed = parsedUrl.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const literalFamily = isIpLiteralHostname(unbracketed);

  if (literalFamily !== null) {
    return {
      safeHref,
      parsedUrl,
      pinnedAddress: unbracketed,
      pinnedFamily: literalFamily,
    };
  }

  if (typeof options?.dnsLookup === "function") {
    const resolvedIps = await options.dnsLookup(unbracketed);
    if (!Array.isArray(resolvedIps) || resolvedIps.length === 0) {
      throw new SsrfBlockedError(safeHref, parsedUrl.hostname, "dns-empty-resolution");
    }

    const hostAllowlisted = isHostAllowlisted(unbracketed, options.allowedHosts);
    const enforcePrivateCheck = options.blockPrivateNetworks !== false && !hostAllowlisted;

    const normalizedCandidates: Array<{ address: string; family: 4 | 6 }> = [];
    for (const rawIp of resolvedIps) {
      const cleanIp = String(rawIp ?? "")
        .trim()
        .replace(/^\[|\]$/g, "")
        .replace(/\.+$/, "");
      const fam = isIpLiteralHostname(cleanIp);
      if (fam === null) {
        throw new SsrfBlockedError(
          safeHref,
          parsedUrl.hostname,
          `dns-invalid-ip-record-${cleanIp || "empty"}`
        );
      }
      if (enforcePrivateCheck) {
        const ipReason = getPrivateOrReservedHostReason(cleanIp, options.allowedHosts);
        if (ipReason) {
          throw new SsrfBlockedError(
            safeHref,
            parsedUrl.hostname,
            `dns-rebinding-to-${cleanIp} (${ipReason})`
          );
        }
      }
      normalizedCandidates.push({ address: cleanIp, family: fam });
    }

    const selected = normalizedCandidates[0];
    return {
      safeHref,
      parsedUrl,
      pinnedAddress: selected.address,
      pinnedFamily: selected.family,
      validatedAddresses: normalizedCandidates,
    };
  }

  return { safeHref, parsedUrl };
}

/**
 * Full async SSRF validator: performs syntactic URL & private-IP checks and, when `options.dnsLookup`
 * is supplied, verifies every resolved A/AAAA record is also a public non-reserved IP address.
 */
export async function verifySafePublicHttpUrl(
  rawUrl: string,
  options?: SsrfValidationOptions
): Promise<string> {
  const res = await resolveAndValidateConnectAddress(rawUrl, options);
  return res.safeHref;
}

export function normalizePublicHttpUrl(
  rawUrl: string | null | undefined,
  options?: SsrfValidationOptions
): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    return assertSafePublicHttpUrl(rawUrl, options);
  } catch {
    return null;
  }
}
