import dns from "node:dns";
import net from "node:net";

export interface DnsPinFailure {
  ok: false;
  code: "ERR_EGRESS_PRIVATE_IP" | "ERR_EGRESS_DNS_PIN_MISMATCH";
  message: string;
}

export interface PinnedDnsResolution {
  ok: true;
  hostname: string;
  addresses: dns.LookupAddress[];
  lookupFn: net.LookupFunction;
}

export type ResolveAndPinResult = PinnedDnsResolution | DnsPinFailure;

export type DnsLookupAllFn = (
  hostname: string
) => Promise<dns.LookupAddress[]>;

/**
 * Parses strict dotted-quad IPv4 string into unsigned 32-bit integer, or null.
 */
export function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function ipv4InCidr(ipv4: number, baseIp: string, prefixLen: number): boolean {
  const base = parseIpv4ToUint32(baseIp);
  if (base === null) return false;
  const mask = prefixLen === 0 ? 0 : (~0 << (32 - prefixLen)) >>> 0;
  return (ipv4 & mask) === (base & mask);
}

const RESERVED_IPV4_CIDRS: ReadonlyArray<[string, number, string]> = [
  ["0.0.0.0", 8, "RFC 1122 current-network"],
  ["10.0.0.0", 8, "RFC 1918 private"],
  ["100.64.0.0", 10, "RFC 6598 CGNAT"],
  ["127.0.0.0", 8, "RFC 1122 loopback"],
  ["169.254.0.0", 16, "RFC 3927 link-local / cloud metadata"],
  ["172.16.0.0", 12, "RFC 1918 private"],
  ["192.0.0.0", 24, "RFC 6890 IETF protocol assignments"],
  ["192.0.2.0", 24, "RFC 5737 TEST-NET-1"],
  ["192.88.99.0", 24, "RFC 7526 6to4 relay anycast"],
  ["192.168.0.0", 16, "RFC 1918 private"],
  ["198.18.0.0", 15, "RFC 2544 benchmarking"],
  ["198.51.100.0", 24, "RFC 5737 TEST-NET-2"],
  ["203.0.113.0", 24, "RFC 5737 TEST-NET-3"],
  ["224.0.0.0", 4, "RFC 5771 multicast"],
  ["240.0.0.0", 4, "RFC 1112 reserved / broadcast"],
];

/**
 * Returns true strictly for global public unicast IPv4 addresses.
 */
export function isPublicGlobalIpv4(rawIp: string): { public: boolean; reason?: string } {
  const clean = rawIp.trim();
  const num = parseIpv4ToUint32(clean);
  if (num === null) {
    return { public: false, reason: "Malformed IPv4 literal" };
  }
  for (const [base, prefix, label] of RESERVED_IPV4_CIDRS) {
    if (ipv4InCidr(num, base, prefix)) {
      return { public: false, reason: `Non-public IPv4 (${base}/${prefix} ${label})` };
    }
  }
  return { public: true };
}

/**
 * Expands any valid IPv6 address (with or without `::` and dotted IPv4 tail) into 8 16-bit words.
 */
export function parseIpv6ToWords(rawIp: string): number[] | null {
  const zoneIdx = rawIp.indexOf("%");
  const withoutZone = zoneIdx >= 0 ? rawIp.slice(0, zoneIdx) : rawIp;
  const trimmed = withoutZone.trim().toLowerCase();
  if (!trimmed || !trimmed.includes(":")) return null;

  let working = trimmed;
  // Handle dotted-quad tail such as ::ffff:127.0.0.1
  const lastColon = working.lastIndexOf(":");
  const tail = working.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseIpv4ToUint32(tail);
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const dblSplit = working.split("::");
  if (dblSplit.length > 2) return null;

  const parseGroups = (segment: string): number[] | null => {
    if (!segment) return [];
    const parts = segment.split(":");
    const out: number[] = [];
    for (const p of parts) {
      if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
      out.push(parseInt(p, 16));
    }
    return out;
  };

  if (dblSplit.length === 1) {
    const groups = parseGroups(dblSplit[0] ?? "");
    if (!groups || groups.length !== 8) return null;
    return groups;
  }

  const left = parseGroups(dblSplit[0] ?? "");
  const right = parseGroups(dblSplit[1] ?? "");
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/**
 * Returns true strictly for global public unicast IPv6 addresses.
 * Rejects ::, ::1, ::ffff:0:0/96 non-public mapped IPv4, NAT64 64:ff9b::, ULA fc00::/7,
 * link-local fe80::/10, multicast ff00::/8, Teredo 2001::/32, and documentation 2001:db8::/32.
 */
export function isPublicGlobalIpv6(rawIp: string): { public: boolean; reason?: string } {
  const words = parseIpv6ToWords(rawIp);
  if (!words) {
    return { public: false, reason: "Malformed IPv6 address" };
  }

  const [w0, w1, w2, w3, w4, w5, w6, w7] = words as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];

  // Unspecified ::/128 or Loopback ::1/128
  if (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && w5 === 0 && w6 === 0 && (w7 === 0 || w7 === 1)) {
    return { public: false, reason: w7 === 0 ? "IPv6 unspecified (::)" : "IPv6 loopback (::1)" };
  }

  // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96 or translated ::ffff:0:0:0/96
  if (
    (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0 && (w5 === 0xffff || w5 === 0)) ||
    (w0 === 0 && w1 === 0 && w2 === 0 && w3 === 0 && w4 === 0xffff && w5 === 0)
  ) {
    const v4Str = `${(w6 >>> 8) & 0xff}.${w6 & 0xff}.${(w7 >>> 8) & 0xff}.${w7 & 0xff}`;
    const v4Check = isPublicGlobalIpv4(v4Str);
    if (!v4Check.public) {
      return { public: false, reason: `IPv4-mapped IPv6 targeting non-public ${v4Str}: ${v4Check.reason}` };
    }
    return { public: true };
  }

  // NAT64 well-known 64:ff9b::/96 & local 64:ff9b:1::/48 -> embedded IPv4
  if (w0 === 0x0064 && w1 === 0xff9b && (w2 === 0 || w2 === 0x0001)) {
    const v4Str = `${(w6 >>> 8) & 0xff}.${w6 & 0xff}.${(w7 >>> 8) & 0xff}.${w7 & 0xff}`;
    const v4Check = isPublicGlobalIpv4(v4Str);
    if (!v4Check.public) {
      return { public: false, reason: `NAT64 embedded non-public IPv4 ${v4Str}` };
    }
    return { public: false, reason: "NAT64 prefix disallowed for outbound SSRF hygiene" };
  }

  // Discard 100::/64
  if (w0 === 0x0100 && w1 === 0 && w2 === 0 && w3 === 0) {
    return { public: false, reason: "IPv6 discard prefix (100::/64)" };
  }

  // Documentation 2001:db8::/32
  if (w0 === 0x2001 && w1 === 0x0db8) {
    return { public: false, reason: "IPv6 documentation prefix (2001:db8::/32)" };
  }

  // Teredo 2001::/32 & 6to4 2002::/16 (tunneling mechanisms rejected by security baseline)
  if ((w0 === 0x2001 && w1 === 0x0000) || w0 === 0x2002) {
    return { public: false, reason: "IPv6 tunneling prefix (Teredo/6to4) disallowed" };
  }

  // Unique Local Addresses fc00::/7 (includes fd00::/8 AWS IPv6 metadata fd00:ec2::254)
  if ((w0 & 0xfe00) === 0xfc00) {
    return { public: false, reason: "IPv6 ULA private prefix (fc00::/7)" };
  }

  // Link-Local fe80::/10 & deprecated Site-Local fec0::/10
  if ((w0 & 0xffc0) === 0xfe80 || (w0 & 0xffc0) === 0xfec0) {
    return { public: false, reason: "IPv6 link-local / site-local prefix" };
  }

  // Multicast ff00::/8
  if ((w0 & 0xff00) === 0xff00) {
    return { public: false, reason: "IPv6 multicast prefix (ff00::/8)" };
  }

  // Standard Global Unicast (2000::/3)
  if ((w0 & 0xe000) !== 0x2000) {
    return { public: false, reason: "IPv6 non-global unicast prefix" };
  }

  return { public: true };
}

export function isPublicGlobalIp(rawIp: string): { public: boolean; family: 4 | 6 | 0; reason?: string } {
  const clean = rawIp.trim();
  const ver = net.isIP(clean);
  if (ver === 4) {
    const res = isPublicGlobalIpv4(clean);
    return { public: res.public, family: 4, reason: res.reason };
  }
  if (ver === 6) {
    const res = isPublicGlobalIpv6(clean);
    return { public: res.public, family: 6, reason: res.reason };
  }
  return { public: false, family: 0, reason: `Not a valid IP literal: "${rawIp}"` };
}

/**
 * Strips brackets and zone/IPv4-mapped prefixes so socket.remoteAddress checks
 * compare cleanly against pinned DNS addresses.
 */
export function normalizeSocketRemoteIp(remoteIp: string): string {
  let clean = remoteIp.trim().toLowerCase();
  if (clean.startsWith("[") && clean.endsWith("]")) {
    clean = clean.slice(1, -1);
  }
  if (clean.startsWith("::ffff:")) {
    const tail = clean.slice(7);
    if (net.isIPv4(tail)) {
      return tail;
    }
  }
  return clean;
}

export function isPinnedIpMatched(remoteIp: string | undefined, pinned: ReadonlyArray<dns.LookupAddress>): boolean {
  if (!remoteIp) return false;
  const normRemote = normalizeSocketRemoteIp(remoteIp);
  return pinned.some((entry) => normalizeSocketRemoteIp(entry.address) === normRemote);
}

/**
 * Performs ONE DNS lookup (`{ all: true }`), rejects immediately if ANY resolved IP
 * is non-public/reserved (preventing dual-stack / DNS rebinding leaks), and constructs a
 * Node 24.22.3 `autoSelectFamily`-compatible custom `net.LookupFunction` returning the
 * already-pinned IP set without a second OS lookup.
 */
export async function resolveAndPinPublicHost(
  hostname: string,
  options?: {
    allowLocalLoopbackForTest?: boolean;
    dnsLookupAll?: DnsLookupAllFn;
  }
): Promise<ResolveAndPinResult> {
  const normalizedHost = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!normalizedHost) {
    return {
      ok: false,
      code: "ERR_EGRESS_PRIVATE_IP",
      message: "Empty hostname cannot be resolved.",
    };
  }

  let rawAddresses: dns.LookupAddress[];
  if (
    options?.allowLocalLoopbackForTest &&
    (normalizedHost === "127.0.0.1" || normalizedHost === "localhost")
  ) {
    rawAddresses = [{ address: "127.0.0.1", family: 4 }];
  } else {
    const lookupImpl: DnsLookupAllFn =
      options?.dnsLookupAll ??
      (async (h: string) => dns.promises.lookup(h, { all: true, verbatim: true }));
    rawAddresses = await lookupImpl(normalizedHost);
  }

  if (!Array.isArray(rawAddresses) || rawAddresses.length === 0) {
    return {
      ok: false,
      code: "ERR_EGRESS_DNS_PIN_MISMATCH",
      message: `DNS resolution returned zero addresses for "${normalizedHost}".`,
    };
  }

  const validated: dns.LookupAddress[] = [];
  for (const rec of rawAddresses) {
    if (
      options?.allowLocalLoopbackForTest &&
      (normalizedHost === "127.0.0.1" || normalizedHost === "localhost") &&
      rec.address === "127.0.0.1"
    ) {
      validated.push({ address: "127.0.0.1", family: 4 });
      continue;
    }

    const check = isPublicGlobalIp(rec.address);
    if (!check.public || check.family === 0) {
      return {
        ok: false,
        code: "ERR_EGRESS_PRIVATE_IP",
        message: `Blocked DNS record ${rec.address} for "${normalizedHost}": ${check.reason ?? "non-public IP"}`,
      };
    }
    validated.push({ address: rec.address, family: check.family });
  }

  // Node 24.22.3 net.Socket autoSelectFamily calls lookup(host, { all: true, ... }, cb).
  // Both `{ all: true }` (returns LookupAddress[]) and scalar calls must be handled cleanly.
  const lookupFn: net.LookupFunction = (
    reqHost: string,
    lookupOptionsOrCb:
      | number
      | dns.LookupOptions
      | ((err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void),
    maybeCb?: (err: NodeJS.ErrnoException | null, address: string | dns.LookupAddress[], family?: number) => void
  ) => {
    const cb = typeof lookupOptionsOrCb === "function" ? lookupOptionsOrCb : maybeCb;
    const opts = typeof lookupOptionsOrCb === "object" && lookupOptionsOrCb !== null ? lookupOptionsOrCb : undefined;
    const familyFilter =
      typeof lookupOptionsOrCb === "number"
        ? lookupOptionsOrCb
        : opts?.family === 4 || opts?.family === 6
          ? opts.family
          : 0;

    if (!cb) return;

    const cleanReqHost = reqHost.trim().toLowerCase().replace(/\.+$/, "");
    if (cleanReqHost !== normalizedHost) {
      const mismatchErr = new Error(
        `DNS pin mismatch: expected "${normalizedHost}" but got "${cleanReqHost}"`
      ) as NodeJS.ErrnoException;
      mismatchErr.code = "ERR_EGRESS_DNS_PIN_MISMATCH";
      cb(mismatchErr, "");
      return;
    }

    const filtered =
      familyFilter === 4 || familyFilter === 6
        ? validated.filter((v) => v.family === familyFilter)
        : validated;

    if (filtered.length === 0) {
      const noFamilyErr = new Error(
        `No pinned IPv${familyFilter} record available for "${normalizedHost}"`
      ) as NodeJS.ErrnoException;
      noFamilyErr.code = "ENOTFOUND";
      cb(noFamilyErr, "");
      return;
    }

    if (opts?.all) {
      cb(null, filtered.map((item) => ({ address: item.address, family: item.family })));
      return;
    }

    const first = filtered[0]!;
    cb(null, first.address, first.family);
  };

  return {
    ok: true,
    hostname: normalizedHost,
    addresses: validated,
    lookupFn,
  };
}
