import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { SessionUser } from '@/lib/session';
import { generateKey, hashKey } from '@/lib/bot-api/keys';
import {
  evaluateGeoAccess,
  formatGeoCode,
  isIpAllowed,
  isOriginAllowed,
  validateAllowedDomainEntry,
  validateAllowedIpEntry,
} from '@/lib/bot-api/geo';
import { resolveKeyExpiresAt, truncateUserAgent } from '@/lib/bot-api/lifecycle';
import { findLiveApiSecrets } from '@/lib/bot-api/secret-scan';

const { mockGetSession, mockCreateAdminClient, mockRevalidateTag, mockRevalidatePath } = vi.hoisted(() => ({
  mockGetSession: vi.fn(),
  mockCreateAdminClient: vi.fn(),
  mockRevalidateTag: vi.fn(),
  mockRevalidatePath: vi.fn(),
}));

vi.mock('@/lib/session', () => ({
  getSession: mockGetSession,
}));

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: mockCreateAdminClient,
}));

vi.mock('next/cache', () => ({
  revalidateTag: mockRevalidateTag,
  revalidatePath: mockRevalidatePath,
  unstable_cache: (fn: unknown) => fn,
}));

type Row = Record<string, unknown>;
type Step = { method: string; args: unknown[] };
type Call = { table: string; steps: Step[] };
type DbResult = { data?: unknown; error?: unknown; count?: number | null };

function applySteps(rows: Row[], steps: Step[]): Row[] {
  let out = rows.map((r) => ({ ...r }));
  const orders: { col: string; ascending: boolean }[] = [];
  let limitVal: number | null = null;

  for (const s of steps) {
    const [a0, a1] = s.args;
    if (s.method === 'eq') out = out.filter((r) => r[String(a0)] === a1);
    else if (s.method === 'neq') out = out.filter((r) => r[String(a0)] !== a1);
    else if (s.method === 'in') {
      const set = Array.isArray(a1) ? a1 : [];
      out = out.filter((r) => set.includes(r[String(a0)]));
    } else if (s.method === 'is') {
      out = out.filter((r) => r[String(a0)] === a1 || (a1 === null && r[String(a0)] === undefined));
    } else if (s.method === 'not') {
      const col = String(a0);
      const op = String(a1);
      const a2 = s.args[2];
      out = out.filter((r) => {
        if (op === 'is') return !(r[col] === a2 || (a2 === null && r[col] === undefined));
        if (op === 'eq') return r[col] !== a2;
        return true;
      });
    } else if (s.method === 'gt') {
      out = out.filter((r) => r[String(a0)] != null && String(r[String(a0)]) > String(a1));
    } else if (s.method === 'lte') {
      out = out.filter((r) => r[String(a0)] != null && String(r[String(a0)]) <= String(a1));
    } else if (s.method === 'contains') {
      const col = String(a0);
      const target = Array.isArray(a1) ? a1 : [];
      out = out.filter((r) => {
        const val = r[col];
        return Array.isArray(val) && target.every((item) => val.includes(item));
      });
    } else if (s.method === 'or') {
      const expr = String(a0);
      const parts = expr.split(',').map((p) => p.trim());
      out = out.filter((r) =>
        parts.some((p) => {
          const mEq = /^([a-zA-Z0-9_]+)\.eq\.(\d+)$/.exec(p);
          if (mEq) return r[mEq[1]] === Number(mEq[2]);
          const mIn = /^([a-zA-Z0-9_]+)\.in\.\(([^)]*)\)$/.exec(p);
          if (mIn) {
            const ids = mIn[2].split(',').map((n) => Number(n.trim())).filter(Number.isFinite);
            return ids.includes(Number(r[mIn[1]]));
          }
          return true;
        }),
      );
    } else if (s.method === 'order') {
      const opts = (a1 as { ascending?: boolean } | undefined) ?? {};
      orders.push({ col: String(a0), ascending: opts.ascending !== false });
    } else if (s.method === 'limit') {
      limitVal = Number(a0);
    }
  }

  if (orders.length > 0) {
    out.sort((a, b) => {
      for (const { col, ascending } of orders) {
        if (a[col] === b[col]) continue;
        if (a[col] == null) return 1;
        if (b[col] == null) return -1;
        const cmp = String(a[col]) < String(b[col]) ? -1 : 1;
        return ascending ? cmp : -cmp;
      }
      return 0;
    });
  }
  if (limitVal != null) out = out.slice(0, limitVal);
  return out;
}

function createPhase3aMockDb(
  tables: Record<string, Row[]>,
  options: { failInsertError?: { message: string } | null } = {},
) {
  const calls: Call[] = [];
  const from = vi.fn((table: string) => {
    const call: Call = { table, steps: [] };
    calls.push(call);
    const query: Record<string, unknown> = {};
    for (const method of [
      'select', 'insert', 'update', 'upsert', 'delete',
      'eq', 'neq', 'in', 'is', 'lt', 'lte', 'gt', 'gte',
      'not', 'or', 'contains', 'order', 'limit', 'maybeSingle', 'single',
    ]) {
      query[method] = (...args: unknown[]) => {
        call.steps.push({ method, args });
        return query;
      };
    }

    query.then = (yes: (r: DbResult) => unknown, no: (e: unknown) => unknown) => {
      if (table === 'rate_limits') {
        return Promise.resolve({ data: null, error: null }).then(yes, no);
      }

      const store = tables[table] ?? [];
      const insertStep = call.steps.find((s) => s.method === 'insert');
      const updateStep = call.steps.find((s) => s.method === 'update');
      const deleteStep = call.steps.find((s) => s.method === 'delete');
      const isSingle = call.steps.some((s) => s.method === 'single');
      const isMaybeSingle = call.steps.some((s) => s.method === 'maybeSingle');

      let resultRows: Row[] = [];

      if (insertStep) {
        if (table === 'api_keys' && options.failInsertError) {
          return Promise.resolve({ data: null, error: options.failInsertError }).then(yes, no);
        }
        const raw = insertStep.args[0];
        const items = Array.isArray(raw) ? raw : [raw];
        for (const rawItem of items) {
          const item = { ...(rawItem as Row) };
          if (table === 'api_keys') {
            const nowMs = Date.now();
            item.created_at = new Date(nowMs).toISOString();
            item.expires_at = item.expires_at ?? new Date(nowMs + 90 * 86_400_000).toISOString();
            item.revoked_at = item.revoked_at ?? null;
            item.last_used_at = item.last_used_at ?? null;
            item.allowed_ips = item.allowed_ips ?? [];
            item.allowed_domains = item.allowed_domains ?? [];
            item.expiry_reminded_at = item.expiry_reminded_at ?? null;

            if (item.rotated_from_id != null) {
              const pred = store.find((k) => k.id === item.rotated_from_id);
              if (!pred || pred.revoked_at != null || Date.parse(String(pred.expires_at)) <= nowMs) {
                return Promise.resolve({ data: null, error: { message: 'Predecessor unavailable' } }).then(yes, no);
              }
              const hasLiveSucc = store.some((k) => k.rotated_from_id === pred.id && k.revoked_at == null);
              if (hasLiveSucc) {
                return Promise.resolve({ data: null, error: { message: 'Predecessor already has a live successor' } }).then(yes, no);
              }
              item.allowed_ips = pred.allowed_ips ?? [];
              item.allowed_domains = pred.allowed_domains ?? [];
              if (item.rotation_mode === 'instant') {
                pred.revoked_at = new Date(nowMs).toISOString();
                pred.revoked_by = item.created_by ?? pred.user_id;
                pred.revoke_reason = 'Instant roll replacement';
              } else {
                item.rotation_mode = 'graceful';
                pred.expires_at = new Date(Math.min(Date.parse(String(pred.expires_at)), nowMs + 24 * 3600_000)).toISOString();
              }
            }
          }
          const nextId = store.reduce((m, r) => Math.max(m, Number(r.id ?? 0)), 0) + 1;
          const row = { id: nextId, ...item };
          store.push(row);
          resultRows.push({ ...row });
        }
        tables[table] = store;
      } else if (updateStep) {
        const patch = updateStep.args[0] as Row;
        const filterSteps = call.steps.filter((s) => !['update', 'select', 'single', 'maybeSingle'].includes(s.method));
        const matched = applySteps(store, filterSteps);
        const matchedIds = new Set(matched.map((r) => r.id));
        for (const row of store) {
          if (matchedIds.has(row.id)) {
            Object.assign(row, patch);
            resultRows.push({ ...row });
          }
        }
      } else if (deleteStep) {
        const filterSteps = call.steps.filter((s) => !['delete', 'select', 'single', 'maybeSingle'].includes(s.method));
        const matched = applySteps(store, filterSteps);
        const matchedIds = new Set(matched.map((r) => r.id));
        tables[table] = store.filter((r) => !matchedIds.has(r.id));
        resultRows = matched;
      } else {
        resultRows = applySteps(store, call.steps);
      }

      if (isSingle) {
        if (resultRows.length !== 1) return Promise.resolve({ data: null, error: { message: 'Not single' } }).then(yes, no);
        return Promise.resolve({ data: resultRows[0], error: null }).then(yes, no);
      }
      if (isMaybeSingle) {
        return Promise.resolve({ data: resultRows[0] ?? null, error: null }).then(yes, no);
      }
      return Promise.resolve({ data: resultRows, error: null }).then(yes, no);
    };

    return query;
  });

  const rpc = vi.fn().mockResolvedValue({ data: 1, error: null });
  return { db: { from, rpc } as unknown as SupabaseClient, calls, tables };
}

function makeSession(overrides: Partial<SessionUser> = {}): SessionUser {
  return {
    id: 10,
    email: 'lead@romega.test',
    name: 'Eng Lead',
    username: 'englead',
    role: 'lead',
    team: 'Engineering',
    jobTitle: 'Lead',
    isOnboarding: false,
    toolAccess: ['sales'],
    ...overrides,
  };
}

function jsonReq(url: string, method: string, body?: unknown, extraHeaders: Record<string, string> = {}) {
  return new Request(url, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...extraHeaders,
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

const origEnv = { ...process.env };

beforeEach(() => {
  vi.restoreAllMocks();
  mockRevalidateTag.mockReset();
  mockRevalidatePath.mockReset();
  process.env.BOT_API_KEY_PEPPER = randomBytes(32).toString('base64url');
  delete process.env.VERCEL;
  delete process.env.BOT_API_ENFORCE_GEO;
  delete process.env.BOT_API_TRUST_EDGE_HEADERS;
  process.env.CRON_SECRET = 'cron-test-secret';
});

afterEach(() => {
  process.env = { ...origEnv };
});

describe('Release 3A: migration, geo/IP controls, expiry, instant roll, auto-revoke & activity logs', () => {
  it('validates drizzle/0023_api_key_controls.sql safety and lifecycle definitions', () => {
    const sql = readFileSync('drizzle/0023_api_key_controls.sql', 'utf8');
    expect(sql.includes('BEGIN;') && sql.trim().endsWith('COMMIT;')).toBe(true);
    expect(sql.includes('SECURITY DEFINER')).toBe(false);
    expect(sql.includes('SECURITY INVOKER')).toBe(true);
    expect(sql.includes("interval '1 day'")).toBe(true);
    expect(sql.includes("interval '365 days'")).toBe(true);
    expect(sql.includes("NEW.rotation_mode = 'instant'")).toBe(true);
    expect(sql.includes("revoke_reason = 'Instant roll replacement'")).toBe(true);
    for (const col of ['allowed_ips', 'allowed_domains', 'rotation_mode', 'expiry_reminded_at', 'user_agent', 'outcome']) {
      expect(sql.includes(col)).toBe(true);
    }
    expect(sql.includes('ALTER TABLE public.api_keys ENABLE ROW LEVEL SECURITY')).toBe(true);
    expect(sql.includes('ALTER TABLE public.api_audit_log ENABLE ROW LEVEL SECURITY')).toBe(true);
  });

  it('evaluates US and PH geo rules, cf-ipcountry fallback, IP/CIDR allowlists, and Origin allowlists', () => {
    process.env.VERCEL = '1';

    expect(evaluateGeoAccess(new Headers({ 'x-vercel-ip-country': 'PH' })).allowed).toBe(true);
    expect(evaluateGeoAccess(new Headers({ 'cf-ipcountry': 'ph' })).allowed).toBe(true);
    expect(evaluateGeoAccess(new Headers({ 'x-vercel-ip-country': 'US', 'x-vercel-ip-country-region': 'CA' })).allowed).toBe(true);
    expect(evaluateGeoAccess(new Headers({ 'x-vercel-ip-country': 'US', 'x-vercel-ip-country-region': 'NY' })).allowed).toBe(true);
    expect(evaluateGeoAccess(new Headers({ 'x-vercel-ip-country': 'US', 'x-vercel-ip-country-region': 'TX' })).allowed).toBe(true);
    expect(evaluateGeoAccess(new Headers({ 'x-vercel-ip-country': 'DE' })).allowed).toBe(false);
    expect(evaluateGeoAccess(new Headers()).allowed).toBe(false);

    // Per-key IP allowlist bypasses geo block only for trusted Vercel/CF edge IPs
    const blockedHeaders = new Headers({
      'x-vercel-ip-country': 'DE',
      'x-vercel-forwarded-for': '203.0.113.42',
    });
    expect(evaluateGeoAccess(blockedHeaders, ['203.0.113.0/24']).allowed).toBe(true);
    expect(evaluateGeoAccess(blockedHeaders, ['198.51.100.0/24']).allowed).toBe(false);

    // Spoofed x-forwarded-for never grants bypass
    const spoofed = new Headers({
      'x-vercel-ip-country': 'DE',
      'x-forwarded-for': '203.0.113.42',
    });
    expect(evaluateGeoAccess(spoofed, ['203.0.113.42']).allowed).toBe(false);

    // IP/CIDR & domain validation
    expect(validateAllowedIpEntry('203.0.113.10')).toBe('203.0.113.10');
    expect(validateAllowedIpEntry('2001:db8::/32')).toBe('2001:db8::/32');
    expect(validateAllowedIpEntry('0.0.0.0/0')).toBeNull();
    expect(validateAllowedIpEntry('::/0')).toBeNull();
    expect(validateAllowedIpEntry('not-an-ip')).toBeNull();

    expect(isIpAllowed('2001:db8::1', ['2001:db8::/32'])).toBe(true);
    expect(validateAllowedDomainEntry('https://App.Example.com/')).toBeNull();
    expect(validateAllowedDomainEntry('https://App.Example.com')).toBe('https://app.example.com');
    expect(validateAllowedDomainEntry('*.example.com')).toBeNull();
    expect(isOriginAllowed('https://app.example.com', ['https://app.example.com'])).toBe(true);
    expect(isOriginAllowed('https://app.example.com', ['app.example.com'])).toBe(true);
    expect(isOriginAllowed('https://evil.example.com', ['app.example.com'])).toBe(false);
    expect(formatGeoCode('PH', '00')).toBe('PH');
    expect(formatGeoCode('US', 'CA')).toBe('US-CA');
    expect(formatGeoCode('DE', null)).toBe('DE');
  });

  it('enforces geo-lock and per-key IP/Origin allowlists on /api/bot/v1/* and audits outcomes', async () => {
    process.env.VERCEL = '1';
    const gen = generateKey();
    const tables: Record<string, Row[]> = {
      users: [{ id: 10, name: 'Eng Lead', username: 'englead', role: 'lead', team: 'Eng', job_title: 'Lead', is_active: 1, api_access_enabled: true, tool_access: [] }],
      api_keys: [{
        id: 1, label: 'bot-geo', key_prefix: gen.prefix, key_hash: hashKey(gen.token),
        scopes: ['tasks:read'], project_ids: [1], rate_read_per_min: 120,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(), revoked_at: null, last_used_at: null,
        allowed_ips: ['203.0.113.0/24'], allowed_domains: ['https://bot-ui.example.com'],
      }],
      api_audit_log: [],
    };
    mockCreateAdminClient.mockReturnValue(createPhase3aMockDb(tables).db);

    const { botRoute } = await import('@/lib/bot-api/auth');
    const { me } = await import('@/lib/bot-api/read');
    const handler = botRoute('tasks:read', me, '/api/bot/v1/me');

    // PH succeeds
    const phRes = await handler(new Request('http://local/api/bot/v1/me', {
      headers: { Authorization: `Bearer ${gen.token}`, 'x-vercel-ip-country': 'PH' },
    }));
    expect(phRes.status).toBe(200);

    // US-CA succeeds
    const caRes = await handler(new Request('http://local/api/bot/v1/me', {
      headers: { Authorization: `Bearer ${gen.token}`, 'x-vercel-ip-country': 'US', 'x-vercel-ip-country-region': 'CA' },
    }));
    expect(caRes.status).toBe(200);

    // US-NY succeeds (all US states allowed)
    const nyRes = await handler(new Request('http://local/api/bot/v1/me', {
      headers: {
        Authorization: `Bearer ${gen.token}`,
        'x-vercel-ip-country': 'US',
        'x-vercel-ip-country-region': 'NY',
      },
    }));
    expect(nyRes.status).toBe(200);

    // GB without allowlisted IP returns 403 geo_restricted
    const gbRes = await handler(new Request('http://local/api/bot/v1/me', {
      headers: {
        Authorization: `Bearer ${gen.token}`,
        'x-vercel-ip-country': 'GB',
        'x-vercel-forwarded-for': '198.51.100.9',
      },
    }));
    expect(gbRes.status).toBe(403);
    expect((await gbRes.json()).error.code).toBe('geo_restricted');

    // Outside US/PH with allowlisted IP succeeds
    const ipBypassRes = await handler(new Request('http://local/api/bot/v1/me', {
      headers: {
        Authorization: `Bearer ${gen.token}`,
        'x-vercel-ip-country': 'DE',
        'x-vercel-forwarded-for': '203.0.113.77',
      },
    }));
    expect(ipBypassRes.status).toBe(200);

    // Allowlisted Origin succeeds with matching ACAO header; non-allowlisted Origin fails 403 without ACAO
    const goodOrigin = await handler(new Request('http://local/api/bot/v1/me', {
      headers: {
        Authorization: `Bearer ${gen.token}`,
        'x-vercel-ip-country': 'PH',
        Origin: 'https://bot-ui.example.com',
      },
    }));
    expect(goodOrigin.status).toBe(200);
    expect(goodOrigin.headers.get('Access-Control-Allow-Origin')).toBe('https://bot-ui.example.com');

    const badOrigin = await handler(new Request('http://local/api/bot/v1/me', {
      headers: {
        Authorization: `Bearer ${gen.token}`,
        'x-vercel-ip-country': 'PH',
        Origin: 'https://other.example.com',
      },
    }));
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.has('Access-Control-Allow-Origin')).toBe(false);

    expect(tables.api_audit_log.some((l) => l.outcome === 'geo_blocked' && l.country === 'GB')).toBe(true);
    expect(tables.api_audit_log.some((l) => l.outcome === 'allowed' && l.country === 'DE')).toBe(true);
  });

  it('supports 30/60/90/365d custom expiration, rejects 0d/366d, and geo-blocks /api/profile/api-keys* outside US/PH', async () => {
    process.env.VERCEL = '1';
    const tables: Record<string, Row[]> = {
      users: [{ id: 10, name: 'Eng Lead', email: 'lead@romega.test', role: 'lead', is_active: 1, api_access_enabled: true }],
      api_keys: [],
      api_audit_log: [],
      audit_log: [],
    };
    mockCreateAdminClient.mockReturnValue(createPhase3aMockDb(tables).db);
    mockGetSession.mockResolvedValue(makeSession({ id: 10, role: 'lead' }));

    const { POST: postKeys } = await import('@/app/api/profile/api-keys/route');

    // Blocked region -> 403 geo_restricted + audit log
    const blocked = await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: 'Blocked', expiresInDays: 30 }, {
      'x-vercel-ip-country': 'JP',
      'x-vercel-forwarded-for': '198.51.100.10',
    }));
    expect(blocked.status).toBe(403);
    expect((await blocked.json()).code).toBe('geo_restricted');
    expect(tables.api_audit_log.some((l) => l.outcome === 'geo_blocked' && l.user_id === 10 && l.country === 'JP')).toBe(true);

    // Valid presets 30d, 60d, 90d, 365d from US and PH
    for (const [idx, days] of [30, 60, 90, 365].entries()) {
      const res = await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', {
        label: `Key ${days}d`,
        expiresInDays: days,
      }, idx % 2 === 0
        ? { 'x-vercel-ip-country': 'PH' }
        : { 'x-vercel-ip-country': 'US', 'x-vercel-ip-country-region': 'CA' }));
      expect(res.status).toBe(201);
      const data = await res.json();
      const diffDays = (Date.parse(data.key.expiresAt) - Date.parse(data.key.createdAt)) / 86_400_000;
      expect(Math.abs(diffDays - days)).toBeLessThan(0.05);
    }

    // Invalid bounds 0d and 366d and past/far-future ISO dates -> 400
    for (const bad of [
      { label: 'Zero', expiresInDays: 0 },
      { label: 'OverYear', expiresInDays: 366 },
      { label: 'Past', expiresAt: new Date(Date.now() - 86_400_000).toISOString() },
      { label: 'TooFar', expiresAt: new Date(Date.now() + 366 * 86_400_000).toISOString() },
    ]) {
      const res = await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', bad, { 'x-vercel-ip-country': 'PH' }));
      expect(res.status).toBe(400);
    }

    // Lifecycle helper bounds directly
    expect(() => resolveKeyExpiresAt({ expiresInDays: 365 })).not.toThrow();
    expect(() => resolveKeyExpiresAt({ expiresInDays: 0 })).toThrow();
    expect(() => resolveKeyExpiresAt({ expiresInDays: 366 })).toThrow();
  });

  it('performs Instant Roll (immediate revoke) vs Graceful Rotate (24h clamp)', async () => {
    process.env.VERCEL = '1';
    const k1 = generateKey();
    const k2 = generateKey();
    const tables: Record<string, Row[]> = {
      users: [{ id: 10, name: 'Eng Lead', email: 'lead@romega.test', role: 'lead', is_active: 1, api_access_enabled: true }],
      api_keys: [
        {
          id: 1, label: 'Instant Key', key_prefix: k1.prefix, key_hash: hashKey(k1.token),
          scopes: ['portal:read'], project_ids: [], user_id: 10, rate_read_per_min: 120,
          created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString(),
          revoked_at: null, last_used_at: null, rotated_from_id: null,
        },
        {
          id: 2, label: 'Graceful Key', key_prefix: k2.prefix, key_hash: hashKey(k2.token),
          scopes: ['portal:read'], project_ids: [], user_id: 10, rate_read_per_min: 120,
          created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString(),
          revoked_at: null, last_used_at: null, rotated_from_id: null,
        },
      ],
      api_audit_log: [],
      audit_log: [],
    };
    mockCreateAdminClient.mockReturnValue(createPhase3aMockDb(tables).db);
    mockGetSession.mockResolvedValue(makeSession({ id: 10, role: 'lead' }));

    const { POST: rotateKey } = await import('@/app/api/profile/api-keys/[id]/rotate/route');

    const instantRes = await rotateKey(
      jsonReq('http://local/api/profile/api-keys/1/rotate', 'POST', { mode: 'instant', expiresInDays: 60 }, { 'x-vercel-ip-country': 'PH' }),
      { params: Promise.resolve({ id: '1' }) },
    );
    expect(instantRes.status).toBe(201);
    const instantBody = await instantRes.json();
    expect(instantBody.mode).toBe('instant');
    expect(tables.api_keys.find((k) => k.id === 1)?.revoked_at).not.toBeNull();

    const gracefulRes = await rotateKey(
      jsonReq('http://local/api/profile/api-keys/2/rotate', 'POST', { mode: 'graceful', expiresInDays: 30 }, { 'x-vercel-ip-country': 'PH' }),
      { params: Promise.resolve({ id: '2' }) },
    );
    expect(gracefulRes.status).toBe(201);
    const pred2 = tables.api_keys.find((k) => k.id === 2)!;
    expect(pred2.revoked_at).toBeNull();
    expect(Date.parse(String(pred2.expires_at))).toBeLessThanOrEqual(Date.now() + 24 * 3600_000 + 5000);
  });

  it('auto-revokes active portal:read keys on demotion below Lead or deactivation in PATCH /api/admin/users', async () => {
    const kLead = generateKey();
    const kAdmin = generateKey();
    const tables: Record<string, Row[]> = {
      users: [
        {
          id: 5, username: 'admin5', name: 'Admin', email: 'admin5@romega.test',
          role: 'admin', team: 'Ops', job_title: null, member_code: null, hourly_rate_usd: null,
          is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 40,
        },
        {
          id: 10, username: 'englead', name: 'Eng Lead', email: 'lead@romega.test',
          role: 'lead', team: 'Engineering', job_title: null, member_code: null, hourly_rate_usd: null,
          is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 30,
        },
        {
          id: 11, username: 'secadmin', name: 'Second Admin', email: 'sec@romega.test',
          role: 'admin', team: 'Ops', job_title: null, member_code: null, hourly_rate_usd: null,
          is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 40,
        },
      ],
      api_keys: [
        {
          id: 100, label: 'Lead Key', key_prefix: kLead.prefix, key_hash: hashKey(kLead.token),
          scopes: ['portal:read'], project_ids: [], user_id: 10, rate_read_per_min: 120,
          created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          revoked_at: null,
        },
        {
          id: 101, label: 'Second Admin Key', key_prefix: kAdmin.prefix, key_hash: hashKey(kAdmin.token),
          scopes: ['portal:read'], project_ids: [], user_id: 11, rate_read_per_min: 120,
          created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          revoked_at: null,
        },
      ],
      work_item_assignees: [],
      project_members: [],
      audit_log: [],
    };
    mockCreateAdminClient.mockReturnValue(createPhase3aMockDb(tables).db);
    mockGetSession.mockResolvedValue(makeSession({ id: 5, role: 'admin' }));

    const { PATCH: patchUsers } = await import('@/app/api/admin/users/route');

    // Demote lead -> ic revokes key 100
    const demoteRes = await patchUsers(jsonReq('http://local/api/admin/users', 'PATCH', { id: 10, role: 'ic' }));
    expect(demoteRes.status).toBe(200);
    expect(tables.api_keys.find((k) => k.id === 100)?.revoked_at).not.toBeNull();
    expect(tables.api_keys.find((k) => k.id === 100)?.revoke_reason).toBe('Role demoted below Lead');

    // Deactivate admin -> revokes key 101
    const deactivateRes = await patchUsers(jsonReq('http://local/api/admin/users', 'PATCH', { id: 11, isActive: 0 }));
    expect(deactivateRes.status).toBe(200);
    expect(tables.api_keys.find((k) => k.id === 101)?.revoked_at).not.toBeNull();
    expect(tables.api_keys.find((k) => k.id === 101)?.revoke_reason).toBe('User account deactivated');
  });

  it('serves admin allowlist PATCH, admin & profile Activity Logs without secret leakage, and 7-day expiry reminders', async () => {
    const k10 = generateKey();
    const k12 = generateKey();
    const tables: Record<string, Row[]> = {
      users: [
        { id: 5, name: 'Admin', email: 'admin5@romega.test', role: 'admin', is_active: 1, hourly_rate_usd: 99 },
        { id: 10, name: 'Lead Ten', email: 'lead10@romega.test', role: 'lead', is_active: 1, hourly_rate_usd: 55 },
        { id: 12, name: 'Lead Twelve', email: 'lead12@romega.test', role: 'lead', is_active: 1, hourly_rate_usd: 60 },
      ],
      api_keys: [
        {
          id: 1, label: 'Expiring Soon', key_prefix: k10.prefix, key_hash: hashKey(k10.token),
          scopes: ['portal:read'], project_ids: [], user_id: 10, rate_read_per_min: 120,
          created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 3 * 86_400_000).toISOString(),
          revoked_at: null, expiry_reminded_at: null, allowed_ips: [], allowed_domains: [],
        },
        {
          id: 2, label: 'Long Lifetime', key_prefix: k12.prefix, key_hash: hashKey(k12.token),
          scopes: ['portal:read'], project_ids: [], user_id: 12, rate_read_per_min: 120,
          created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 30 * 86_400_000).toISOString(),
          revoked_at: null, expiry_reminded_at: null, allowed_ips: [], allowed_domains: [],
        },
      ],
      api_audit_log: [
        {
          id: 1, key_id: 1, user_id: 10, key_prefix: k10.prefix, bot_label: 'Expiring Soon',
          key_scopes: ['portal:read'], request_id: 'rid-1', method: 'GET', route: '/api/bot/v1/me',
          task_id: null, status: 200, error_code: null, duration_ms: 12, ip: '203.0.113.5',
          country: 'PH', region: '00', outcome: 'allowed', user_agent: 'Cursor/1.0',
          created_at: '2026-12-10T01:00:00.000Z',
        },
        {
          id: 2, key_id: 2, user_id: 12, key_prefix: k12.prefix, bot_label: 'Long Lifetime',
          key_scopes: ['portal:read'], request_id: 'rid-2', method: 'GET', route: '/api/bot/v1/tasks',
          task_id: null, status: 403, error_code: 'geo_restricted', duration_ms: 5, ip: '198.51.100.8',
          country: 'DE', region: null, outcome: 'geo_blocked', user_agent: 'curl/8.0',
          created_at: '2026-12-10T01:01:00.000Z',
        },
      ],
      notifications: [],
      audit_log: [],
    };
    mockCreateAdminClient.mockReturnValue(createPhase3aMockDb(tables).db);

    // Admin allowlist PATCH
    mockGetSession.mockResolvedValue(makeSession({ id: 5, role: 'admin' }));
    const { PATCH: patchAllowlist } = await import('@/app/api/admin/api-keys/[id]/route');
    const badPatch = await patchAllowlist(
      jsonReq('http://local/api/admin/api-keys/1', 'PATCH', { allowedIps: ['0.0.0.0/0'] }),
      { params: Promise.resolve({ id: '1' }) },
    );
    expect(badPatch.status).toBe(400);

    const goodPatch = await patchAllowlist(
      jsonReq('http://local/api/admin/api-keys/1', 'PATCH', {
        allowedIps: ['203.0.113.10', '203.0.113.10'],
        allowedDomains: ['https://app.example.com'],
      }),
      { params: Promise.resolve({ id: '1' }) },
    );
    expect(goodPatch.status).toBe(200);
    const patchBody = await goodPatch.json();
    expect(patchBody.allowedIps).toEqual(['203.0.113.10']);
    expect(patchBody.allowedDomains).toEqual(['https://app.example.com']);

    // Admin Activity Logs
    const { GET: adminLogs } = await import('@/app/api/admin/api-keys/logs/route');
    const adminLogRes = await adminLogs(new Request('http://local/api/admin/api-keys/logs?outcome=geo_blocked&country=DE'));
    expect(adminLogRes.status).toBe(200);
    const adminLogBody = await adminLogRes.json();
    expect(adminLogBody.logs).toHaveLength(1);
    expect(adminLogBody.logs[0].ownerName).toBe('Lead Twelve');
    expect(adminLogBody.logs[0].location).toBe('DE');
    expect(JSON.stringify(adminLogBody)).not.toContain('key_hash');
    expect(JSON.stringify(adminLogBody)).not.toContain('hourly_rate_usd');

    // Profile Activity Logs scoped strictly to user 10
    mockGetSession.mockResolvedValue(makeSession({ id: 10, role: 'lead' }));
    const { GET: profileLogs } = await import('@/app/api/profile/api-keys/logs/route');
    const profRes = await profileLogs(new Request('http://local/api/profile/api-keys/logs'));
    expect(profRes.status).toBe(200);
    const profBody = await profRes.json();
    expect(profBody.logs).toHaveLength(1);
    expect(profBody.logs[0].keyLabel).toBe('Expiring Soon');
    expect(profBody.logs[0].location).toBe('PH');

    // 7-day pre-expiry reminder cron
    const { GET: expiryCron } = await import('@/app/api/cron/api-key-expiry-reminders/route');
    const cronRes = await expiryCron(new Request('http://local/api/cron/api-key-expiry-reminders', {
      headers: { Authorization: 'Bearer cron-test-secret' },
    }));
    expect(cronRes.status).toBe(200);
    const cronBody = await cronRes.json();
    expect(cronBody.notified).toBe(1);
    expect(tables.notifications).toHaveLength(1);
    expect(tables.notifications[0].user_id).toBe(10);
    expect(tables.notifications[0].type).toBe('api_key_expiring');
    expect(tables.api_keys.find((k) => k.id === 1)?.expiry_reminded_at).not.toBeNull();

    // Re-running cron is idempotent
    const cronSecond = await expiryCron(new Request('http://local/api/cron/api-key-expiry-reminders', {
      headers: { Authorization: 'Bearer cron-test-secret' },
    }));
    expect((await cronSecond.json()).notified).toBe(0);
  });

  it('scrubs secrets in User-Agent logs and detects live tokens in secret scanner', () => {
    const synthetic = 'rsb_live_' + 'AbCdEf12_' + 'a'.repeat(43);
    expect(truncateUserAgent(`Bot ${synthetic} Agent`)).toBe('Bot [redacted] Agent');
    expect(findLiveApiSecrets(`const x = "${synthetic}";`)).toEqual([{ line: 1 }]);
    expect(findLiveApiSecrets('const prefix = "rsb_live_AbCdEf12...";')).toEqual([]);
  });

  it('rejects accidentally committed live rsb_live_ tokens across all tracked repository files', () => {
    const raw = execFileSync('git', ['ls-files', '-z'], { encoding: 'buffer' });
    const files = raw.toString('utf8').split('\0').filter(Boolean);
    expect(files.length).toBeGreaterThan(0);

    const hits: string[] = [];
    for (const file of files) {
      let buf: Buffer;
      try {
        buf = readFileSync(file);
      } catch {
        continue;
      }
      if (buf.includes(0)) continue;
      for (const finding of findLiveApiSecrets(buf.toString('utf8'))) {
        hits.push(`${file}:${finding.line}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
