// Shared SSRF protection for the resolver and proxy functions.
// Since both functions now accept arbitrary URLs (to support any site that
// serves video), every outbound URL — including redirect hops — must be
// validated to be http(s) and resolve only to public IP addresses.

import dns from 'node:dns/promises';
import net from 'node:net';

const dnsCache = new Map(); // hostname -> { ips, expires }
const DNS_TTL_MS = 60_000;

function isPrivateIPv4(ip) {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // multicast, reserved, broadcast
  return false;
}

function isPrivateIPv6(ip) {
  const lower = ip.toLowerCase();
  const withoutZone = lower.split('%')[0];
  if (withoutZone === '::' || withoutZone === '::1') return true;
  // IPv4-mapped (::ffff:a.b.c.d or ::ffff:xxxx:xxxx)
  const mapped = withoutZone.match(/^::ffff:([0-9a-f:.]+)$/);
  if (mapped) {
    const tail = mapped[1];
    if (net.isIPv4(tail)) return isPrivateIPv4(tail);
    const hextets = tail.split(':');
    if (hextets.length === 2) {
      const hi = Number.parseInt(hextets[0], 16);
      const lo = Number.parseInt(hextets[1], 16);
      const v4 = [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff].join('.');
      return isPrivateIPv4(v4);
    }
  }
  if (withoutZone.startsWith('fc') || withoutZone.startsWith('fd')) return true; // ULA fc00::/7
  if (/^fe[89ab]/.test(withoutZone)) return true; // link-local fe80::/10
  if (withoutZone.startsWith('ff')) return true; // multicast
  if (withoutZone.startsWith('64:ff9b:')) return true; // NAT64
  if (withoutZone.startsWith('2001:db8:')) return true; // documentation
  return false;
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return isPrivateIPv4(ip);
  if (net.isIPv6(ip)) return isPrivateIPv6(ip);
  return true;
}

function isBlockedHostname(host) {
  const lower = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!lower) return true;
  if (lower === 'localhost' || lower.endsWith('.localhost')) return true;
  if (lower.endsWith('.local') || lower.endsWith('.internal') || lower.endsWith('.home.arpa')) return true;
  if (lower === 'metadata.google.internal') return true;
  if (net.isIP(lower)) return isPrivateIp(lower);
  // Single-label hostnames are almost always internal.
  if (!lower.includes('.')) return true;
  return false;
}

/**
 * Parse and syntactically validate a URL. Throws an Error with .code set.
 */
export function parsePublicUrl(raw, { allowHttp = true } = {}) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    const err = new Error('Invalid URL.');
    err.code = 'invalid_url';
    throw err;
  }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) {
    const err = new Error('Only http(s) URLs are supported.');
    err.code = 'invalid_url';
    throw err;
  }
  if (url.username || url.password) {
    const err = new Error('URLs with credentials are not allowed.');
    err.code = 'invalid_url';
    throw err;
  }
  if (isBlockedHostname(url.hostname)) {
    const err = new Error('That host is not allowed.');
    err.code = 'blocked_host';
    throw err;
  }
  return url;
}

async function lookupPublicIps(hostname) {
  const now = Date.now();
  const cached = dnsCache.get(hostname);
  if (cached && cached.expires > now) return cached.ips;

  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  const ips = records.map((r) => r.address);
  if (!ips.length) {
    const err = new Error('Host could not be resolved.');
    err.code = 'blocked_host';
    throw err;
  }
  if (ips.some((ip) => isPrivateIp(ip))) {
    const err = new Error('That host resolves to a private address.');
    err.code = 'blocked_host';
    throw err;
  }
  dnsCache.set(hostname, { ips, expires: now + DNS_TTL_MS });
  if (dnsCache.size > 500) {
    // Drop the oldest entry.
    dnsCache.delete(dnsCache.keys().next().value);
  }
  return ips;
}

/**
 * Validate a URL and make sure its host resolves only to public IPs.
 * Returns the parsed URL. Throws an Error with .code set.
 */
export async function assertPublicUrl(raw, options = {}) {
  const url = parsePublicUrl(raw, options);
  if (!net.isIP(url.hostname.replace(/^\[|\]$/g, ''))) {
    try {
      await lookupPublicIps(url.hostname);
    } catch (err) {
      if (err?.code === 'blocked_host') throw err;
      const wrapped = new Error('That host could not be resolved.');
      wrapped.code = 'blocked_host';
      throw wrapped;
    }
  }
  return url;
}
