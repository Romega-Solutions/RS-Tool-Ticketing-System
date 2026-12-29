import { createServerClient } from '@supabase/ssr';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PORTAL_GEO_BLOCKED_ERROR,
  evaluatePortalGeoAccess,
  isPortalGeoExemptPath,
  parsePortalAllowlistIps,
} from '@/lib/portal-geo';
import { proxy } from '@/proxy';

vi.mock('@supabase/ssr', () => ({
  createServerClient: vi.fn(() => ({
    auth: {
      getUser: vi.fn(async () => ({ data: { user: null }, error: null })),
    },
  })),
}));

const ENV_KEYS = [
  'VERCEL',
  'PORTAL_ENFORCE_GEO',
  'PORTAL_GEO_ALLOWLIST_IPS',
  'PORTAL_TRUST_EDGE_HEADERS',
  'BOT_API_TRUST_EDGE_HEADERS',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY',
] as const;

type SavedEnv = Record<(typeof ENV_KEYS)[number], string | undefined>;

describe('portal geo-lock', () => {
  let savedEnv: SavedEnv;

  beforeEach(() => {
    vi.clearAllMocks();
    savedEnv = {} as SavedEnv;
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  it('allows US (all states) and PH via Vercel and Cloudflare headers', () => {
    process.env.VERCEL = '1';

    expect(evaluatePortalGeoAccess(new Headers({ 'x-vercel-ip-country': 'US' })).allowed).toBe(true);
    expect(evaluatePortalGeoAccess(new Headers({ 'x-vercel-ip-country': 'US', 'x-vercel-ip-country-region': 'CA' })).allowed).toBe(true);
    expect(evaluatePortalGeoAccess(new Headers({ 'x-vercel-ip-country': 'US', 'x-vercel-ip-country-region': 'NY' })).allowed).toBe(true);
    expect(evaluatePortalGeoAccess(new Headers({ 'x-vercel-ip-country': 'US', 'x-vercel-ip-country-region': 'TX' })).allowed).toBe(true);
    expect(evaluatePortalGeoAccess(new Headers({ 'x-vercel-ip-country': 'PH' })).allowed).toBe(true);
    expect(evaluatePortalGeoAccess(new Headers({ 'cf-ipcountry': 'ph' })).allowed).toBe(true);
    expect(evaluatePortalGeoAccess(new Headers({ 'cf-ipcountry': 'us' })).allowed).toBe(true);
  });

  it('blocks non-US/PH, unknown, Tor, and missing country headers when VERCEL=1', () => {
    process.env.VERCEL = '1';

    for (const country of ['GB', 'SG', 'DE', 'AU', 'XX', 'T1']) {
      const decision = evaluatePortalGeoAccess(new Headers({ 'x-vercel-ip-country': country }));
      expect(decision.allowed).toBe(false);
      expect(decision.enforced).toBe(true);
    }

    const missing = evaluatePortalGeoAccess(new Headers());
    expect(missing.allowed).toBe(false);
    expect(missing.enforced).toBe(true);
  });

  it('fails open in local dev without geo headers unless PORTAL_ENFORCE_GEO=1', () => {
    const devDecision = evaluatePortalGeoAccess(new Headers());
    expect(devDecision.allowed).toBe(true);
    expect(devDecision.enforced).toBe(false);

    process.env.PORTAL_ENFORCE_GEO = '1';
    const enforcedDecision = evaluatePortalGeoAccess(new Headers());
    expect(enforcedDecision.allowed).toBe(false);
    expect(enforcedDecision.enforced).toBe(true);
  });

  it('parses PORTAL_GEO_ALLOWLIST_IPS and rejects invalid and /0 wildcard entries', () => {
    const parsed = parsePortalAllowlistIps(
      ' 203.0.113.10 , 198.51.100.0/24, 2001:db8::/32, 0.0.0.0/0, ::/0, not-an-ip, 203.0.113.10 ',
    );
    expect(parsed).toEqual(['203.0.113.10', '198.51.100.0/24', '2001:db8::/32']);

    process.env.VERCEL = '1';
    process.env.PORTAL_GEO_ALLOWLIST_IPS = '203.0.113.10,198.51.100.0/24,2001:db8::/32,0.0.0.0/0,::/0';

    expect(
      evaluatePortalGeoAccess(new Headers({
        'x-vercel-ip-country': 'DE',
        'x-vercel-forwarded-for': '203.0.113.10',
      })),
    ).toMatchObject({ allowed: true, bypassedByIp: true });

    expect(
      evaluatePortalGeoAccess(new Headers({
        'x-vercel-ip-country': 'SG',
        'cf-connecting-ip': '198.51.100.44',
      })),
    ).toMatchObject({ allowed: true, bypassedByIp: true });

    expect(
      evaluatePortalGeoAccess(new Headers({
        'x-vercel-ip-country': 'GB',
        'x-vercel-forwarded-for': '2001:db8::42',
      })),
    ).toMatchObject({ allowed: true, bypassedByIp: true });

    // Spoofed x-forwarded-for must never bypass geo-lock
    expect(
      evaluatePortalGeoAccess(new Headers({
        'x-vercel-ip-country': 'DE',
        'x-forwarded-for': '203.0.113.10',
      })).allowed,
    ).toBe(false);

    // Unlisted IP remains blocked even though /0 was present in the raw env var
    expect(
      evaluatePortalGeoAccess(new Headers({
        'x-vercel-ip-country': 'DE',
        'x-vercel-forwarded-for': '192.0.2.55',
      })).allowed,
    ).toBe(false);
  });

  it('honors PORTAL_TRUST_EDGE_HEADERS=1 for local testing of IP bypass', () => {
    process.env.PORTAL_ENFORCE_GEO = '1';
    process.env.PORTAL_TRUST_EDGE_HEADERS = '1';
    process.env.PORTAL_GEO_ALLOWLIST_IPS = '203.0.113.25';

    const decision = evaluatePortalGeoAccess(new Headers({
      'x-vercel-ip-country': 'GB',
      'x-vercel-forwarded-for': '203.0.113.25',
    }));
    expect(decision.allowed).toBe(true);
    expect(decision.bypassedByIp).toBe(true);
  });

  it('returns 403 branded HTML for blocked portal pages without leaking cookies or invoking Supabase', async () => {
    process.env.VERCEL = '1';
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'pk-test';

    for (const pathname of ['/dashboard', '/login', '/auth/callback', '/guide']) {
      const request = new NextRequest(`https://portal.romega-solutions.com${pathname}`, {
        headers: { 'x-vercel-ip-country': 'DE' },
      });

      const response = await proxy(request);
      expect(response.status).toBe(403);
      expect(response.headers.get('content-type')).toContain('text/html');
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(response.headers.get('location')).toBeNull();
      expect(await response.text()).toContain('Region Restricted');
    }

    expect(createServerClient).not.toHaveBeenCalled();
  });

  it('returns 403 JSON for blocked API routes', async () => {
    process.env.VERCEL = '1';

    for (const pathname of ['/api/tickets/projects', '/api/health']) {
      const request = new NextRequest(`https://portal.romega-solutions.com${pathname}`, {
        headers: { 'x-vercel-ip-country': 'SG' },
      });

      const response = await proxy(request);
      expect(response.status).toBe(403);
      expect(response.headers.get('content-type')).toContain('application/json');
      expect(await response.json()).toEqual({
        error: PORTAL_GEO_BLOCKED_ERROR,
        code: 'geo_restricted',
      });
    }
  });

  it('keeps exempt public, cron, and bot API paths open worldwide while blocking lookalikes', async () => {
    process.env.VERCEL = '1';
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'pk-test';

    const exemptPaths = [
      '/apply',
      '/apply/42',
      '/api/public/applications/42',
      '/api/public/talents',
      '/api/public/talents/confirm/abc',
      '/api/public/talents/revoke/abc',
      '/api/cron/auto-clock-out',
      '/api/bot/v1/me',
    ];

    for (const pathname of exemptPaths) {
      expect(isPortalGeoExemptPath(pathname)).toBe(true);
      const response = await proxy(new NextRequest(`https://portal.romega-solutions.com${pathname}`, {
        headers: { 'x-vercel-ip-country': 'GB' },
      }));
      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
    }

    const lookalikes = ['/apply-admin', '/api/cron-fake', '/api/public-internal'];
    for (const pathname of lookalikes) {
      expect(isPortalGeoExemptPath(pathname)).toBe(false);
      const response = await proxy(new NextRequest(`https://portal.romega-solutions.com${pathname}`, {
        headers: { 'x-vercel-ip-country': 'GB' },
      }));
      expect(response.status).toBe(403);
    }

    expect(createServerClient).not.toHaveBeenCalled();
  });

  it('allows US and PH requests to auth, guide, and API paths without login redirects', async () => {
    process.env.VERCEL = '1';
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = 'pk-test';

    const cases: Array<{ pathname: string; headers: Record<string, string> }> = [
      { pathname: '/auth/callback', headers: { 'x-vercel-ip-country': 'US', 'x-vercel-ip-country-region': 'NY' } },
      { pathname: '/guide', headers: { 'x-vercel-ip-country': 'US', 'x-vercel-ip-country-region': 'TX' } },
      { pathname: '/api/tickets/projects', headers: { 'x-vercel-ip-country': 'PH' } },
      { pathname: '/auth/callback', headers: { 'x-vercel-ip-country': 'US', 'x-vercel-ip-country-region': 'CA' } },
    ];

    for (const item of cases) {
      const response = await proxy(new NextRequest(`https://portal.romega-solutions.com${item.pathname}`, {
        headers: item.headers,
      }));
      expect(response.status).toBe(200);
      expect(response.headers.get('location')).toBeNull();
    }

    expect(createServerClient).not.toHaveBeenCalled();
  });
});
