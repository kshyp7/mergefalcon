import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/**
 * Outbound-connection guard (SSRF protection).
 *
 * Every hostname is resolved and *every* resulting IP is classified. The checks work on the
 * resolved address, so decimal/hex/IPv4-mapped forms, trailing dots and DNS names that point
 * at internal addresses are all caught.
 *
 * - "blocked" ranges (cloud metadata, link-local, unspecified, multicast, reserved) are never
 *   allowed.
 * - "private" ranges (loopback, RFC 1918, CGNAT, IPv6 ULA) are allowed only when the hostname
 *   is listed in the caller's allowlist environment variable.
 */

export type AddressClass = 'public' | 'private' | 'blocked';

function ipv4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, octet) => (acc << 8) + Number(octet), 0) >>> 0;
}

function inV4Range(ip: string, cidr: string): boolean {
  const [base, bitsStr] = cidr.split('/');
  const bits = Number(bitsStr);
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

const BLOCKED_V4 = [
  '0.0.0.0/8', // "this network" / unspecified
  '169.254.0.0/16', // link-local, incl. 169.254.169.254 cloud metadata
  '100.100.100.200/32', // Alibaba Cloud metadata
  '192.0.0.0/24', // IETF protocol assignments
  '224.0.0.0/4', // multicast
  '240.0.0.0/4', // reserved + broadcast
];

const PRIVATE_V4 = [
  '127.0.0.0/8',
  '10.0.0.0/8',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '100.64.0.0/10', // carrier-grade NAT
  '198.18.0.0/15', // benchmarking
];

/** Expands an IPv6 address into 8 16-bit groups. */
function expandV6(ip: string): number[] | null {
  let addr = ip.toLowerCase();
  const zone = addr.indexOf('%');
  if (zone !== -1) addr = addr.slice(0, zone);
  // Embedded IPv4 tail (e.g. ::ffff:1.2.3.4)
  const lastColon = addr.lastIndexOf(':');
  const tail = addr.slice(lastColon + 1);
  if (tail.includes('.')) {
    if (!net.isIPv4(tail)) return null;
    const n = ipv4ToInt(tail);
    addr = `${addr.slice(0, lastColon + 1)}${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 && head.length !== 8) return null;
  if (missing < 0) return null;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  const parsed = groups.map((g) => parseInt(g, 16));
  return parsed.length === 8 && parsed.every((g) => Number.isFinite(g) && g >= 0 && g <= 0xffff)
    ? parsed
    : null;
}

export function classifyAddress(ip: string): AddressClass {
  if (net.isIPv4(ip)) {
    if (BLOCKED_V4.some((cidr) => inV4Range(ip, cidr))) return 'blocked';
    if (PRIVATE_V4.some((cidr) => inV4Range(ip, cidr))) return 'private';
    return 'public';
  }
  if (net.isIPv6(ip)) {
    const g = expandV6(ip);
    if (!g) return 'blocked';
    // IPv4-mapped (::ffff:a.b.c.d): always classify the embedded IPv4 address
    // (so ::ffff:0.0.0.0 and ::ffff:0:1 are caught). IPv4-compatible (::a.b.c.d) likewise,
    // except :: and ::1 which are handled below.
    const firstFiveZero = g.slice(0, 5).every((x) => x === 0);
    const v4 = `${g[6] >>> 8}.${g[6] & 0xff}.${g[7] >>> 8}.${g[7] & 0xff}`;
    if (firstFiveZero && g[5] === 0xffff) return classifyAddress(v4);
    if (firstFiveZero && g[5] === 0 && !(g[6] === 0 && g[7] <= 1)) return classifyAddress(v4);
    if (g.every((x) => x === 0)) return 'blocked'; // ::
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return 'private'; // ::1
    if ((g[0] & 0xffc0) === 0xfe80) return 'blocked'; // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return 'blocked'; // multicast
    if (g[0] === 0xfd00 && g[1] === 0x0ec2) return 'blocked'; // AWS IMDS IPv6 (fd00:ec2::/32)
    if ((g[0] & 0xfe00) === 0xfc00) return 'private'; // fc00::/7 unique local
    if (g[0] === 0x0064 && g[1] === 0xff9b) return 'blocked'; // NAT64 can reach internal IPv4
    if (g[0] === 0x2002) return 'blocked'; // 6to4 can embed internal IPv4
    if (g[0] === 0x2001 && g[1] === 0) return 'blocked'; // Teredo can embed internal IPv4
    return 'public';
  }
  return 'blocked';
}

const BLOCKED_HOSTNAMES = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
]);

/** Lower-cases, strips IPv6 brackets and a trailing dot. */
export function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

function readAllowlist(envVar: string): Set<string> {
  return new Set(
    (process.env[envVar] ?? '')
      .split(',')
      .map((entry) => normalizeHost(entry))
      .filter(Boolean)
  );
}

export class HostNotAllowedError extends Error {
  status = 400;
}

export type Resolver = (host: string) => Promise<string[]>;

const defaultResolver: Resolver = async (host) => {
  const records = await dns.lookup(host, { all: true, verbatim: true });
  return records.map((r) => r.address);
};

/**
 * Resolves `host` and checks every address. Returns the first allowed address so the caller
 * can connect to that exact IP (pinning it, which closes the DNS-rebinding window).
 */
export async function resolveAllowedHost(
  host: string,
  options: { allowlistEnv: string; purpose: string; resolver?: Resolver }
): Promise<{ host: string; address: string }> {
  const normalized = normalizeHost(host);
  if (!normalized || normalized.length > 253 || /[\s/@?#\\]/.test(normalized)) {
    throw new HostNotAllowedError(`${options.purpose} host is not valid.`);
  }
  if (BLOCKED_HOSTNAMES.has(normalized)) {
    throw new HostNotAllowedError('Access to cloud metadata hosts is blocked.');
  }
  const allowlist = readAllowlist(options.allowlistEnv);
  let addresses: string[];
  if (net.isIP(normalized)) {
    addresses = [normalized];
  } else {
    try {
      addresses = await (options.resolver ?? defaultResolver)(normalized);
    } catch {
      throw new HostNotAllowedError(`${options.purpose} host could not be resolved.`);
    }
  }
  if (addresses.length === 0) {
    throw new HostNotAllowedError(`${options.purpose} host could not be resolved.`);
  }
  for (const address of addresses) {
    const cls = classifyAddress(address);
    if (cls === 'blocked') {
      throw new HostNotAllowedError(
        'Access to cloud metadata, link-local and reserved addresses is blocked.'
      );
    }
    if (cls === 'private' && !allowlist.has(normalized)) {
      throw new HostNotAllowedError(
        `${options.purpose} host "${normalized}" is on a private network. Add it to ${options.allowlistEnv} in .env to allow it.`
      );
    }
  }
  return { host: normalized, address: addresses[0] };
}

/**
 * POSTs to `url` but connects to the already-checked `address` (TLS still verifies the
 * certificate for the URL's hostname). This closes the DNS-rebinding window between
 * resolveAllowedHost() and the request. Redirects are never followed.
 */
export async function pinnedFetch(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
  address: string,
  timeoutMs = 120_000
): Promise<Response> {
  const target = new URL(url);
  const lib = target.protocol === 'https:' ? https : http;
  const family = net.isIPv6(address) ? 6 : 4;
  return new Promise<Response>((resolve, reject) => {
    const req = lib.request(
      target,
      {
        method: init.method,
        headers: init.headers,
        lookup: ((_hostname: string, options: { all?: boolean }, callback: (...args: unknown[]) => void) => {
          if (options && options.all) callback(null, [{ address, family }]);
          else callback(null, address, family);
        }) as unknown as typeof dns.lookup,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const headers = new Headers();
          for (const [key, value] of Object.entries(res.headers)) {
            if (typeof value === 'string') headers.set(key, value);
            else if (Array.isArray(value)) headers.set(key, value.join(', '));
          }
          const status = res.statusCode ?? 502;
          const nullBody = status === 204 || status === 304 || (status >= 100 && status < 200);
          resolve(new Response(nullBody ? null : Buffer.concat(chunks), { status, headers }));
        });
        res.on('error', reject);
      }
    );
    req.on('timeout', () => req.destroy(new Error('AI provider request timed out.')));
    req.on('error', reject);
    if (init.body) req.write(init.body);
    req.end();
  });
}
