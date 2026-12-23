import net from 'node:net';

function ipv4ToUint32(ip: string): number {
  const parts = ip.split('.');
  if (parts.length !== 4) {
    throw new Error('Invalid IPv4 address');
  }
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) {
      throw new Error('Invalid IPv4 octet');
    }
    const octet = Number(part);
    if (octet < 0 || octet > 255) {
      throw new Error('IPv4 octet out of range');
    }
    num = ((num << 8) | octet) >>> 0;
  }
  return num;
}

function inCidr4(ipNum: number, baseStr: string, prefixLen: number): boolean {
  const base = ipv4ToUint32(baseStr);
  const mask = prefixLen === 0 ? 0 : (0xffffffff << (32 - prefixLen)) >>> 0;
  return (ipNum & mask) === (base & mask);
}

const BLOCKED_IPV4_CIDRS: Array<[string, number]> = [
  ['0.0.0.0', 8],       // "This network"
  ['10.0.0.0', 8],      // RFC1918 Private
  ['100.64.0.0', 10],   // RFC6598 CGNAT / Shared Address Space
  ['127.0.0.0', 8],     // Loopback
  ['169.254.0.0', 16],  // Link-Local & Cloud Metadata (169.254.169.254)
  ['172.16.0.0', 12],   // RFC1918 Private
  ['192.0.0.0', 24],    // IETF Protocol Assignments
  ['192.0.2.0', 24],    // TEST-NET-1
  ['192.88.99.0', 24],  // 6to4 Relay Anycast
  ['192.168.0.0', 16],  // RFC1918 Private
  ['198.18.0.0', 15],   // Benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24],  // TEST-NET-3
  ['224.0.0.0', 4],     // Multicast
  ['240.0.0.0', 4],     // Reserved / Broadcast
];

export function isPublicIpv4(ip: string): boolean {
  if (!net.isIPv4(ip)) return false;
  const num = ipv4ToUint32(ip);
  for (const [base, prefix] of BLOCKED_IPV4_CIDRS) {
    if (inCidr4(num, base, prefix)) {
      return false;
    }
  }
  return true;
}

function expandIpv6ToWords(rawIp: string): number[] {
  // Strip zone index if present (e.g. fe80::1%eth0)
  const ip = rawIp.split('%')[0].toLowerCase();

  // Handle embedded IPv4 suffix (e.g. ::ffff:127.0.0.1)
  let normalized = ip;
  const lastColon = ip.lastIndexOf(':');
  if (lastColon !== -1 && ip.slice(lastColon + 1).includes('.')) {
    const v4Part = ip.slice(lastColon + 1);
    if (!net.isIPv4(v4Part)) {
      throw new Error('Invalid embedded IPv4 in IPv6');
    }
    const v4Num = ipv4ToUint32(v4Part);
    const high = ((v4Num >>> 16) & 0xffff).toString(16);
    const low = (v4Num & 0xffff).toString(16);
    normalized = `${ip.slice(0, lastColon)}:${high}:${low}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) {
    throw new Error('Invalid IPv6 compression');
  }

  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if (missing < 0 || (halves.length === 1 && missing !== 0)) {
    throw new Error('Invalid IPv6 group count');
  }

  const full = [...left, ...new Array<string>(missing).fill('0'), ...right];
  if (full.length !== 8) {
    throw new Error('Invalid expanded IPv6 length');
  }

  return full.map((group) => {
    if (!/^[0-9a-f]{1,4}$/.test(group)) {
      throw new Error('Invalid IPv6 hex group');
    }
    return Number.parseInt(group, 16);
  });
}

function wordsToIpv4(high: number, low: number): string {
  return `${(high >>> 8) & 0xff}.${high & 0xff}.${(low >>> 8) & 0xff}.${low & 0xff}`;
}

export function isPublicIpv6(rawIp: string): boolean {
  const clean = rawIp.split('%')[0];
  if (!net.isIPv6(clean)) return false;

  const w = expandIpv6ToWords(clean);

  // :: (unspecified) and ::1 (loopback)
  const isAllZeroPrefix = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0;
  if (isAllZeroPrefix && w[6] === 0 && (w[7] === 0 || w[7] === 1)) {
    return false;
  }

  // ::/96 (IPv4-compatible IPv6)
  if (isAllZeroPrefix) {
    return false;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6) -> check mapped IPv4
  if (w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0xffff) {
    return isPublicIpv4(wordsToIpv4(w[6], w[7]));
  }

  // 64:ff9b::/96 (NAT64) -> check embedded IPv4
  if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
    return isPublicIpv4(wordsToIpv4(w[6], w[7]));
  }

  // 100::/64 (Discard-Only)
  if (w[0] === 0x0100 && w[1] === 0 && w[2] === 0 && w[3] === 0) {
    return false;
  }

  // 2001:db8::/32 (Documentation)
  if (w[0] === 0x2001 && w[1] === 0x0db8) {
    return false;
  }

  // 2002::/16 (6to4) -> block if embedded IPv4 is non-public
  if (w[0] === 0x2002) {
    return isPublicIpv4(wordsToIpv4(w[1], w[2]));
  }

  // fc00::/7 (Unique Local Address: fc00:: - fdff::)
  if ((w[0] & 0xfe00) === 0xfc00) {
    return false;
  }

  // fe80::/10 (Link-Local)
  if ((w[0] & 0xffc0) === 0xfe80) {
    return false;
  }

  // fec0::/10 (Deprecated Site-Local)
  if ((w[0] & 0xffc0) === 0xfec0) {
    return false;
  }

  // ff00::/8 (Multicast)
  if ((w[0] & 0xff00) === 0xff00) {
    return false;
  }

  return true;
}

export function isPublicIp(ip: string): boolean {
  const trimmed = ip.trim().replace(/^\[|\]$/g, '');
  if (net.isIPv4(trimmed)) {
    return isPublicIpv4(trimmed);
  }
  if (net.isIPv6(trimmed)) {
    return isPublicIpv6(trimmed);
  }
  return false;
}

export function assertPublicIp(ip: string): void {
  if (!isPublicIp(ip)) {
    throw new SsrfBlockedError('Access to private, loopback, or reserved IP addresses is forbidden');
  }
}

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SsrfBlockedError';
  }
}
