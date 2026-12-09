import { BlockList, isIP } from 'node:net';

export interface TrustedGeoResult {
  country: string | null;
  region: string | null;
  ip: string | null;
  hasGeoHeader: boolean;
}

export interface GeoAccessDecision extends TrustedGeoResult {
  allowed: boolean;
  enforced: boolean;
  bypassedByIp: boolean;
}

function cleanHeaderCode(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const decoded = decodeURIComponent(trimmed).trim();
    return decoded ? decoded.slice(0, maxLen).toUpperCase() : null;
  } catch {
    return trimmed.slice(0, maxLen).toUpperCase();
  }
}

function firstValidIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const first = raw.split(',')[0]?.trim() ?? '';
  if (!first || isIP(first) === 0) return null;
  return first;
}

/**
 * Extract client IP only from platform-overwritten edge headers when running on
 * Vercel (or when BOT_API_TRUST_EDGE_HEADERS=1 in controlled tests).
 * Never trusts generic x-forwarded-for headers.
 */
export function extractTrustedIp(headers: Headers): string | null {
  const trustEdge = process.env.VERCEL === '1' || process.env.BOT_API_TRUST_EDGE_HEADERS === '1';
  if (!trustEdge) return null;
  return (
    firstValidIp(headers.get('x-vercel-forwarded-for')) ??
    firstValidIp(headers.get('cf-connecting-ip')) ??
    null
  );
}

/**
 * Extract trusted country, region, and client IP from Vercel (or Cloudflare) edge headers.
 */
export function extractTrustedGeo(headers: Headers): TrustedGeoResult {
  const rawVercelCountry = headers.get('x-vercel-ip-country')?.trim() ?? '';
  const rawCfCountry = headers.get('cf-ipcountry')?.trim() ?? '';
  const hasGeoHeader = rawVercelCountry.length > 0 || rawCfCountry.length > 0;

  const upperCountry =
    cleanHeaderCode(rawVercelCountry, 16) ??
    cleanHeaderCode(rawCfCountry, 16);
  const country =
    upperCountry && /^[A-Z]{2}$/.test(upperCountry) && upperCountry !== 'XX' && upperCountry !== 'T1'
      ? upperCountry
      : null;

  const region =
    cleanHeaderCode(headers.get('x-vercel-ip-country-region'), 64) ??
    cleanHeaderCode(headers.get('cf-region-code'), 64);

  const ip = extractTrustedIp(headers);
  return { country, region, ip, hasGeoHeader };
}

/**
 * Default Release 3A region rule: allow Philippines (PH) or US California (US-CA).
 */
export function isAllowedRegion(country: string | null, region: string | null): boolean {
  return country === 'PH' || (country === 'US' && region === 'CA');
}

function parseIpOrCidr(raw: string):
  | { kind: 'address'; address: string; family: 'ipv4' | 'ipv6'; normalized: string }
  | { kind: 'subnet'; address: string; prefix: number; family: 'ipv4' | 'ipv6'; normalized: string }
  | null {
  if (typeof raw !== 'string' || raw.includes('\u0000')) return null;
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed) || trimmed.length > 64) return null;

  if (!trimmed.includes('/')) {
    const fam = isIP(trimmed);
    if (fam !== 4 && fam !== 6) return null;
    const normalized = fam === 6 ? trimmed.toLowerCase() : trimmed;
    return { kind: 'address', address: normalized, family: fam === 4 ? 'ipv4' : 'ipv6', normalized };
  }

  const parts = trimmed.split('/');
  if (parts.length !== 2) return null;
  const [addr, prefixRaw] = parts;
  if (!addr || !/^\d{1,3}$/.test(prefixRaw)) return null;
  const fam = isIP(addr);
  if (fam !== 4 && fam !== 6) return null;
  const prefix = Number(prefixRaw);
  const maxPrefix = fam === 4 ? 32 : 128;
  // Reject /0 wildcards to prevent allow-all bypasses.
  if (!Number.isInteger(prefix) || prefix < 1 || prefix > maxPrefix) return null;
  const cleanAddr = fam === 6 ? addr.toLowerCase() : addr;
  return {
    kind: 'subnet',
    address: cleanAddr,
    prefix,
    family: fam === 4 ? 'ipv4' : 'ipv6',
    normalized: `${cleanAddr}/${prefix}`,
  };
}

/**
 * Validate and normalize a single IPv4, IPv6, or CIDR allowlist entry.
 */
export function validateAllowedIpEntry(raw: string): string | null {
  return parseIpOrCidr(raw)?.normalized ?? null;
}

/**
 * Match a client IP against an allowlist of IPv4/IPv6 addresses and CIDRs.
 */
export function isIpAllowed(clientIp: string | null, allowedIps: readonly string[] | null | undefined): boolean {
  if (!clientIp || !allowedIps || allowedIps.length === 0) return false;
  const clientFam = isIP(clientIp);
  if (clientFam !== 4 && clientFam !== 6) return false;

  const blockList = new BlockList();
  let added = false;
  for (const entry of allowedIps) {
    const parsed = parseIpOrCidr(entry);
    if (!parsed) continue;
    try {
      if (parsed.kind === 'address') {
        blockList.addAddress(parsed.address, parsed.family);
      } else {
        blockList.addSubnet(parsed.address, parsed.prefix, parsed.family);
      }
      added = true;
    } catch {
      // Ignore invalid entries defensively; write routes validate entries upfront.
    }
  }
  if (!added) return false;
  return blockList.check(clientIp, clientFam === 4 ? 'ipv4' : 'ipv6');
}

/**
 * Validate and normalize an allowed domain or origin entry.
 * Accepts full http(s) origins (e.g. https://app.example.com) or bare host[:port].
 */
export function validateAllowedDomainEntry(raw: string): string | null {
  if (typeof raw !== 'string' || raw.includes('\u0000')) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 255 || /[\s*?#@]/.test(trimmed)) return null;

  const hasScheme = /^https?:\/\//i.test(trimmed);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) && !hasScheme) return null;

  try {
    const url = new URL(hasScheme ? trimmed : `https://${trimmed}`);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password || url.search || url.hash) return null;
    const afterAuthority = trimmed.slice(hasScheme ? url.protocol.length + 2 : 0);
    if (afterAuthority.includes('/')) return null;
    const hostname = url.hostname.toLowerCase();
    if (!hostname) return null;
    if (hostname.startsWith('.') || hostname.endsWith('.') || hostname.startsWith('-') || hostname.endsWith('-')) {
      return null;
    }
    return hasScheme ? url.origin.toLowerCase() : url.host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Check whether an Origin header matches an explicit per-key allowed_domains entry.
 */
export function isOriginAllowed(
  originHeader: string | null,
  allowedDomains: readonly string[] | null | undefined,
): boolean {
  if (!originHeader || !allowedDomains || allowedDomains.length === 0) return false;
  let originUrl: URL;
  try {
    originUrl = new URL(originHeader);
  } catch {
    return false;
  }
  if ((originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') || originUrl.origin === 'null') {
    return false;
  }
  if (originUrl.username || originUrl.password) return false;

  const originLower = originUrl.origin.toLowerCase();
  const hostLower = originUrl.host.toLowerCase();

  for (const entry of allowedDomains) {
    const normalized = validateAllowedDomainEntry(entry);
    if (!normalized) continue;
    if (normalized.startsWith('http://') || normalized.startsWith('https://')) {
      if (normalized === originLower) return true;
    } else if (normalized === hostLower) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluate Release 3A geo-lock policy for a request, with optional per-key IP bypass.
 */
export function evaluateGeoAccess(
  headers: Headers,
  allowedIps?: readonly string[] | null,
): GeoAccessDecision {
  const geo = extractTrustedGeo(headers);
  const enforced =
    process.env.VERCEL === '1' ||
    process.env.BOT_API_ENFORCE_GEO === '1' ||
    geo.hasGeoHeader;

  if (!enforced) {
    return { ...geo, allowed: true, enforced: false, bypassedByIp: false };
  }
  if (isAllowedRegion(geo.country, geo.region)) {
    return { ...geo, allowed: true, enforced: true, bypassedByIp: false };
  }
  if (isIpAllowed(geo.ip, allowedIps)) {
    return { ...geo, allowed: true, enforced: true, bypassedByIp: true };
  }
  return { ...geo, allowed: false, enforced: true, bypassedByIp: false };
}

/**
 * Format compact geo label for activity logs (e.g. PH, US-CA, DE).
 */
export function formatGeoCode(country: string | null, region: string | null): string | null {
  if (!country) return null;
  if (country === 'PH') return 'PH';
  if (region) return `${country}-${region}`;
  return country;
}
