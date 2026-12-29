import { NextResponse } from 'next/server';
import {
  extractTrustedGeo,
  isIpAllowed,
  validateAllowedIpEntry,
  type GeoAccessDecision,
} from '@/lib/bot-api/geo';

export const PORTAL_GEO_BLOCKED_ERROR = 'Access restricted to United States and Philippines';

function matchesPathPrefix(pathname: string, prefix: string): boolean {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

/**
 * Parse and validate comma-separated IPv4/IPv6 addresses or non-/0 CIDRs
 * for emergency portal geo-lock bypass.
 */
export function parsePortalAllowlistIps(raw?: string | null): string[] {
  const source = raw ?? process.env.PORTAL_GEO_ALLOWLIST_IPS ?? '';
  if (!source.trim()) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of source.split(',')) {
    const normalized = validateAllowedIpEntry(part);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      result.push(normalized);
    }
  }
  return result;
}

/**
 * Portal geo-lock country allowlist: United States (all states) and Philippines.
 */
export function isPortalGeoAllowedCountry(country: string | null): boolean {
  return country === 'US' || country === 'PH';
}

/**
 * Routes exempt from the portal-level proxy geo-lock:
 * - Static assets
 * - Public /apply job application form (open worldwide)
 * - Public /api/public/* routes (marketing-site apply, talents, GDPR consent links)
 * - Vercel Cron /api/cron/* routes (authenticated via CRON_SECRET)
 * - Bot API /api/bot/v1/* routes (enforced by bot-api/auth.ts with US/PH + per-key IP allowlist + audit log)
 */
export function isPortalGeoExemptPath(pathname: string): boolean {
  if (
    matchesPathPrefix(pathname, '/_next/static') ||
    matchesPathPrefix(pathname, '/_next/image') ||
    matchesPathPrefix(pathname, '/images') ||
    pathname === '/favicon.ico' ||
    pathname === '/icon.png'
  ) {
    return true;
  }

  return (
    matchesPathPrefix(pathname, '/apply') ||
    matchesPathPrefix(pathname, '/api/public') ||
    matchesPathPrefix(pathname, '/api/cron') ||
    matchesPathPrefix(pathname, '/api/bot/v1')
  );
}

/**
 * Evaluate portal-level geo-lock access for a request.
 * Fails open in local development when VERCEL !== '1', PORTAL_ENFORCE_GEO !== '1',
 * and no edge geo headers are present.
 */
export function evaluatePortalGeoAccess(
  headers: Headers,
  allowlistIps?: readonly string[] | null,
): GeoAccessDecision {
  const geo = extractTrustedGeo(headers);
  const enforced =
    process.env.VERCEL === '1' ||
    process.env.PORTAL_ENFORCE_GEO === '1' ||
    geo.hasGeoHeader;

  if (!enforced) {
    return { ...geo, allowed: true, enforced: false, bypassedByIp: false };
  }
  if (isPortalGeoAllowedCountry(geo.country)) {
    return { ...geo, allowed: true, enforced: true, bypassedByIp: false };
  }

  const ips =
    allowlistIps !== undefined
      ? allowlistIps
      : parsePortalAllowlistIps(process.env.PORTAL_GEO_ALLOWLIST_IPS);
  if (isIpAllowed(geo.ip, ips)) {
    return { ...geo, allowed: true, enforced: true, bypassedByIp: true };
  }

  return { ...geo, allowed: false, enforced: true, bypassedByIp: false };
}

/**
 * Dependency-free branded HTML page for blocked portal requests.
 */
export function portalGeoBlockedHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="robots" content="noindex" />
<title>Region Restricted · Romega Solutions</title>
</head>
<body style="margin:0;background:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a">
  <div style="min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px">
    <div style="max-width:460px;width:100%;background:#fff;border-radius:16px;box-shadow:0 10px 40px rgba(13,33,56,.12);padding:40px 32px;text-align:center">
      <div style="width:56px;height:56px;border-radius:14px;background:#0a84d6;margin:0 auto 20px;display:flex;align-items:center;justify-content:center;color:#fff;font-size:26px;font-weight:700" aria-hidden="true">
        &#128274;
      </div>
      <h1 style="margin:0 0 10px;font-size:22px;line-height:1.3">Region Restricted</h1>
      <p style="margin:0;font-size:15px;line-height:1.6;color:#475569">
        Access to Romega Portal is restricted to the United States and the Philippines.
      </p>
      <p style="margin:14px 0 0;font-size:13px;line-height:1.6;color:#64748b">
        If you believe you should have access, please contact your Romega Solutions administrator.
      </p>
      <p style="margin-top:28px;font-size:12px;color:#cbd5e1">Romega Solutions</p>
    </div>
  </div>
</body>
</html>`;
}

/**
 * Return HTTP 403 JSON for blocked API routes or branded HTML for blocked pages.
 * Never attaches auth/session cookies or redirects.
 */
export function createPortalGeoBlockedResponse(pathname: string): NextResponse {
  if (matchesPathPrefix(pathname, '/api')) {
    return NextResponse.json(
      { error: PORTAL_GEO_BLOCKED_ERROR, code: 'geo_restricted' },
      {
        status: 403,
        headers: {
          'Cache-Control': 'private, no-store',
          'X-Robots-Tag': 'noindex',
        },
      },
    );
  }

  return new NextResponse(portalGeoBlockedHtml(), {
    status: 403,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Robots-Tag': 'noindex',
    },
  });
}
