import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export interface NetworkAccessPolicy {
  readonly allowPrivateNetwork?: boolean;
  readonly maxRedirects?: number;
  readonly lookupFn?: (
    hostname: string,
  ) => Promise<readonly { readonly address: string; readonly family: number }[]>;
}

function defaultLookup(
  hostname: string,
): Promise<readonly { readonly address: string; readonly family: number }[]> {
  return lookup(hostname, { all: true, verbatim: true });
}

function parseIpv4ToUint32(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

function extractMappedIpv4(ipv6: string): string | null {
  const normalized = ipv6.toLowerCase().split('%')[0] ?? '';
  const dottedMatch = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(normalized);
  if (dottedMatch?.[1]) return dottedMatch[1];

  const hexMatch = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);
  if (hexMatch?.[1] && hexMatch?.[2]) {
    const hi = parseInt(hexMatch[1], 16);
    const lo = parseInt(hexMatch[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

export function isNonPublicIp(address: string): boolean {
  const trimmed =
    address
      .trim()
      .replace(/^\[|\]$/g, '')
      .split('%')[0] ?? '';
  const target = extractMappedIpv4(trimmed) ?? trimmed;
  const family = isIP(target);

  if (family === 4) {
    const ip = parseIpv4ToUint32(target);
    if (ip === null) return true;
    const inRange = (baseCidr: string, maskBits: number): boolean => {
      const [baseStr] = baseCidr.split('/');
      const base = parseIpv4ToUint32(baseStr ?? '');
      if (base === null) return true;
      const mask = maskBits === 0 ? 0 : (0xffffffff << (32 - maskBits)) >>> 0;
      return (ip & mask) === (base & mask);
    };

    return (
      inRange('0.0.0.0', 8) ||
      inRange('10.0.0.0', 8) ||
      inRange('100.64.0.0', 10) ||
      inRange('127.0.0.0', 8) ||
      inRange('169.254.0.0', 16) ||
      inRange('172.16.0.0', 12) ||
      inRange('192.0.0.0', 24) ||
      inRange('192.0.2.0', 24) ||
      inRange('192.168.0.0', 16) ||
      inRange('198.18.0.0', 15) ||
      inRange('198.51.100.0', 24) ||
      inRange('203.0.113.0', 24) ||
      inRange('224.0.0.0', 4) ||
      inRange('240.0.0.0', 4)
    );
  }

  if (family === 6) {
    const lower = target.toLowerCase();
    if (lower === '::' || lower === '::1') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (
      lower.startsWith('fe8') ||
      lower.startsWith('fe9') ||
      lower.startsWith('fea') ||
      lower.startsWith('feb')
    ) {
      return true;
    }
    if (lower.startsWith('ff')) return true;
    if (lower.startsWith('2001:db8:')) return true;
    return false;
  }

  return true;
}

export function isHttpUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    if (!parsed.hostname) return false;
    if (parsed.username !== '' || parsed.password !== '') return false;
    return true;
  } catch {
    return false;
  }
}

export async function assertDestinationAllowed(
  url: string,
  policy: NetworkAccessPolicy = {},
): Promise<URL> {
  if (!isHttpUrl(url)) {
    throw new Error('Only http(s) URLs without embedded credentials are allowed.');
  }
  const parsed = new URL(url);
  const host = parsed.hostname.toLowerCase();

  if (!policy.allowPrivateNetwork && (host === 'localhost' || host.endsWith('.localhost'))) {
    throw new Error('Localhost and local network destinations are blocked by network policy.');
  }

  if (!policy.allowPrivateNetwork && isIP(host) !== 0 && isNonPublicIp(host)) {
    throw new Error('Private, loopback, link-local, or reserved IP destinations are blocked.');
  }

  if (!policy.allowPrivateNetwork && isIP(host) === 0) {
    const lookupFn = policy.lookupFn ?? defaultLookup;
    const records = await lookupFn(host);
    if (!records.length) {
      throw new Error(`DNS resolution returned no addresses for ${host}.`);
    }
    for (const record of records) {
      if (isNonPublicIp(record.address)) {
        throw new Error(
          `Resolved address ${record.address} for ${host} is not permitted by network policy.`,
        );
      }
    }
  }

  return parsed;
}
