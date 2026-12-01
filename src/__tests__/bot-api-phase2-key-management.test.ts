import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { SessionUser } from '@/lib/session';
import { generateKey, hashKey } from '@/lib/bot-api/keys';

// [SPEC-portal-api-phase2 | BR-002 | FR-016..FR-020]
// Black-box acceptance tests for self-serve Profile & Admin key lifecycle APIs.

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

function splitTopLevel(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (ch === ',' && depth === 0) {
      parts.push(expr.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = expr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function parseValue(raw: string): unknown {
  if (raw === 'null') return null;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+$/.test(raw)) return Number(raw);
  return raw.replace(/^"(.*)"$/, '$1');
}

function matchClause(row: Row, clause: string): boolean {
  if (clause.startsWith('and(') && clause.endsWith(')')) {
    return splitTopLevel(clause.slice(4, -1)).every(sub => matchClause(row, sub));
  }
  if (clause.startsWith('or(') && clause.endsWith(')')) {
    return splitTopLevel(clause.slice(3, -1)).some(sub => matchClause(row, sub));
  }
  const m = /^([a-zA-Z0-9_]+)\.(eq|neq|gt|gte|lt|lte|is|in)\.(.*)$/.exec(clause);
  if (!m) return true;
  const [, col, op, rawVal] = m;
  const val = row[col];
  if (op === 'is') {
    const target = parseValue(rawVal);
    return val === target || (target === null && val === undefined);
  }
  if (op === 'in') {
    const inner = rawVal.replace(/^\(/, '').replace(/\)$/, '');
    const items = inner ? splitTopLevel(inner).map(parseValue) : [];
    return items.some(item => item === val);
  }
  const target = parseValue(rawVal);
  if (op === 'eq') return val === target;
  if (op === 'neq') return val !== target;
  if (val == null || target == null) return false;
  if (op === 'gt') return (val as string | number) > (target as string | number);
  if (op === 'gte') return (val as string | number) >= (target as string | number);
  if (op === 'lt') return (val as string | number) < (target as string | number);
  if (op === 'lte') return (val as string | number) <= (target as string | number);
  return true;
}

function applySteps(rows: Row[], steps: Step[]): Row[] {
  let out = rows.map(r => ({ ...r }));
  const orders: { col: string; ascending: boolean }[] = [];
  let limitVal: number | null = null;

  for (const s of steps) {
    const [a0, a1, a2] = s.args;
    if (s.method === 'eq') out = out.filter(r => r[String(a0)] === a1);
    else if (s.method === 'neq') out = out.filter(r => r[String(a0)] !== a1);
    else if (s.method === 'in') {
      const set = Array.isArray(a1) ? a1 : [];
      out = out.filter(r => set.includes(r[String(a0)]));
    } else if (s.method === 'is') {
      out = out.filter(r => r[String(a0)] === a1 || (a1 === null && r[String(a0)] === undefined));
    } else if (s.method === 'gt') out = out.filter(r => r[String(a0)] != null && (r[String(a0)] as number | string) > (a1 as number | string));
    else if (s.method === 'gte') out = out.filter(r => r[String(a0)] != null && (r[String(a0)] as number | string) >= (a1 as number | string));
    else if (s.method === 'lt') out = out.filter(r => r[String(a0)] != null && (r[String(a0)] as number | string) < (a1 as number | string));
    else if (s.method === 'lte') out = out.filter(r => r[String(a0)] != null && (r[String(a0)] as number | string) <= (a1 as number | string));
    else if (s.method === 'not') {
      const col = String(a0);
      const op = String(a1);
      out = out.filter(r => {
        if (op === 'is') return !(r[col] === a2 || (a2 === null && r[col] === undefined));
        if (op === 'eq') return r[col] !== a2;
        return true;
      });
    } else if (s.method === 'or') {
      const clauses = splitTopLevel(String(a0));
      out = out.filter(r => clauses.some(c => matchClause(r, c)));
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
        const av = a[col];
        const bv = b[col];
        if (av === bv) continue;
        if (av == null) return 1;
        if (bv == null) return -1;
        const cmp = av < bv ? -1 : 1;
        return ascending ? cmp : -cmp;
      }
      return 0;
    });
  }

  if (limitVal != null) out = out.slice(0, limitVal);
  return out;
}

function createLifecycleMockDb(
  tables: Record<string, Row[]>,
  options: { failOn?: (table: string, steps: Step[]) => unknown } = {},
) {
  const calls: Call[] = [];
  const from = vi.fn((table: string) => {
    const call: Call = { table, steps: [] };
    calls.push(call);
    const query: Record<string, unknown> = {};
    for (const method of [
      'select', 'insert', 'update', 'upsert', 'delete',
      'eq', 'neq', 'in', 'is', 'lt', 'lte', 'gt', 'gte',
      'not', 'ilike', 'like', 'or', 'filter', 'contains', 'overlaps',
      'order', 'limit', 'range', 'maybeSingle', 'single', 'returns', 'throwOnError',
    ]) {
      query[method] = (...args: unknown[]) => {
        call.steps.push({ method, args });
        return query;
      };
    }

    query.then = (yes: (r: DbResult) => unknown, no: (e: unknown) => unknown) => {
      const err = options.failOn?.(table, call.steps);
      if (err) {
        return Promise.resolve({ data: null, error: err }).then(yes, no);
      }

      if (table === 'rate_limits') {
        return Promise.resolve({ data: null, error: null }).then(yes, no);
      }

      const store = tables[table] ?? [];
      const insertStep = call.steps.find(s => s.method === 'insert');
      const updateStep = call.steps.find(s => s.method === 'update');
      const deleteStep = call.steps.find(s => s.method === 'delete');
      const selectStep = call.steps.find(s => s.method === 'select');
      const isSingle = call.steps.some(s => s.method === 'single');
      const isMaybeSingle = call.steps.some(s => s.method === 'maybeSingle');

      let resultRows: Row[] = [];

      if (insertStep) {
        const raw = insertStep.args[0];
        const items = Array.isArray(raw) ? raw : [raw];
        for (const rawItem of items) {
          const item = { ...(rawItem as Row) };
          if (table === 'api_keys') {
            const nowMs = Date.now();
            const nowIso = new Date(nowMs).toISOString();
            item.created_at = nowIso;
            item.expires_at = new Date(nowMs + 90 * 86400_000).toISOString();
            item.revoked_at = item.revoked_at ?? null;
            item.last_used_at = item.last_used_at ?? null;

            if (item.rotated_from_id != null) {
              const pred = store.find(k => k.id === item.rotated_from_id);
              if (!pred || pred.revoked_at != null || new Date(String(pred.expires_at)).getTime() <= nowMs) {
                return Promise.resolve({ data: null, error: { message: 'Predecessor unavailable', code: 'P0001' } }).then(yes, no);
              }
              const hasLiveSucc = store.some(k => k.rotated_from_id === pred.id && k.revoked_at == null);
              if (hasLiveSucc) {
                return Promise.resolve({ data: null, error: { message: 'Predecessor already has a live successor', code: 'P0001' } }).then(yes, no);
              }
              item.scopes = pred.scopes;
              item.user_id = pred.user_id;
              item.project_ids = pred.project_ids;
              item.rate_read_per_min = pred.rate_read_per_min;
              item.label = pred.label;
              const clampMs = Math.min(new Date(String(pred.expires_at)).getTime(), nowMs + 24 * 3600_000);
              pred.expires_at = new Date(clampMs).toISOString();
            }

            if (Array.isArray(item.scopes) && item.scopes[0] === 'portal:read') {
              const owner = (tables.users ?? []).find(u => u.id === item.user_id && u.is_active === 1 && u.api_access_enabled === true);
              if (!owner) {
                return Promise.resolve({ data: null, error: { message: 'User ineligible for API key issuance', code: 'P0001' } }).then(yes, no);
              }
              const activeLineages = store.filter(k => {
                if (k.user_id !== item.user_id || k.revoked_at != null) return false;
                if (new Date(String(k.expires_at)).getTime() <= nowMs) return false;
                if (item.rotated_from_id != null && k.id === item.rotated_from_id) return false;
                const hasLiveSucc = store.some(
                  s => s.rotated_from_id === k.id && s.revoked_at == null && new Date(String(s.expires_at)).getTime() > nowMs,
                );
                return !hasLiveSucc;
              });
              if (activeLineages.length >= 5) {
                return Promise.resolve({ data: null, error: { message: 'Active API key limit reached', code: 'P0001' } }).then(yes, no);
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
        const filterSteps = call.steps.filter(s => !['update', 'select', 'single', 'maybeSingle'].includes(s.method));
        const matched = applySteps(store, filterSteps);
        const matchedIds = new Set(matched.map(r => r.id ?? r));
        for (const row of store) {
          if (matchedIds.has(row.id ?? row)) {
            Object.assign(row, patch);
            resultRows.push({ ...row });
          }
        }
      } else if (deleteStep) {
        const filterSteps = call.steps.filter(s => !['delete', 'select', 'single', 'maybeSingle'].includes(s.method));
        const matched = applySteps(store, filterSteps);
        const matchedSet = new Set(matched.map(r => r.id));
        tables[table] = store.filter(r => !matchedSet.has(r.id));
        resultRows = matched;
      } else {
        resultRows = applySteps(store, call.steps);
      }

      if (selectStep && typeof selectStep.args[0] === 'string' && selectStep.args[0].includes('users(')) {
        resultRows = resultRows.map(r => {
          const u = (tables.users ?? []).find(usr => usr.id === r.user_id);
          return { ...r, users: u ? { ...u } : null };
        });
      }

      const selectOpts = selectStep?.args[1] as { count?: string; head?: boolean } | undefined;
      if (selectOpts?.head) {
        return Promise.resolve({ data: null, count: resultRows.length, error: null }).then(yes, no);
      }
      if (isSingle) {
        if (resultRows.length !== 1) return Promise.resolve({ data: null, error: { message: 'Not single' } }).then(yes, no);
        return Promise.resolve({ data: resultRows[0], error: null }).then(yes, no);
      }
      if (isMaybeSingle) {
        return Promise.resolve({ data: resultRows[0] ?? null, error: null }).then(yes, no);
      }
      if ((insertStep || updateStep || deleteStep) && !selectStep) {
        return Promise.resolve({ data: null, count: resultRows.length, error: null }).then(yes, no);
      }
      return Promise.resolve({
        data: resultRows,
        count: selectOpts?.count === 'exact' ? resultRows.length : null,
        error: null,
      }).then(yes, no);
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

function jsonReq(url: string, method: string, body?: unknown) {
  return new Request(url, {
    method,
    headers: body !== undefined ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function seedTables(): Record<string, Row[]> {
  const bot = generateKey();
  return {
    users: [
      {
        id: 5, name: 'Admin Five', username: 'admin5', email: 'admin5@romega.test',
        role: 'admin', team: 'Ops', job_title: 'Admin', member_code: 'RS-005',
        is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 40,
        hourly_rate_usd: 70, password_hash: '$2b$10$secret5',
      },
      {
        id: 10, name: 'Eng Lead', username: 'englead', email: 'lead@romega.test',
        role: 'lead', team: 'Engineering', job_title: 'Lead', member_code: 'RS-010',
        is_active: 1, api_access_enabled: true, tool_access: ['sales'], approved_hours_per_week: 30,
        hourly_rate_usd: 55, password_hash: '$2b$10$secret10',
      },
      {
        id: 12, name: 'Target Lead', username: 'target12', email: 'target12@romega.test',
        role: 'lead', team: 'Design', job_title: 'Design Lead', member_code: 'RS-012',
        is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 30,
        hourly_rate_usd: 50, password_hash: '$2b$10$secret12',
      },
      {
        id: 20, name: 'IC User', username: 'ic20', email: 'ic20@romega.test',
        role: 'ic', team: 'Engineering', job_title: 'Dev', member_code: 'RS-020',
        is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 20,
        hourly_rate_usd: 30, password_hash: '$2b$10$secret20',
      },
      {
        id: 21, name: 'Intern User', username: 'intern21', email: 'intern21@romega.test',
        role: 'intern', team: 'Design', job_title: 'Intern', member_code: 'RS-021',
        is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 15,
        hourly_rate_usd: 10, password_hash: '$2b$10$secret21',
      },
    ],
    api_keys: [
      {
        id: 900, label: 'Phase1 Bot', key_prefix: bot.prefix, key_hash: hashKey(bot.token),
        scopes: ['tasks:read'], project_ids: [1], user_id: null, rate_read_per_min: 120,
        created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400_000 * 30).toISOString(),
        revoked_at: null, last_used_at: null, rotated_from_id: null, created_by: 5,
      },
    ],
    audit_log: [],
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  mockRevalidateTag.mockReset();
  mockRevalidatePath.mockReset();
  process.env.BOT_API_KEY_PEPPER = randomBytes(32).toString('base64url');
});

describe('Phase 2 self-serve Profile API key lifecycle', () => {
  // [AC-25 | SPEC-portal-api-phase2 | FR-016 | FR-020]
  it('exposes isImpersonating on GET /api/profile/me and blocks PUT /api/profile/me & all key mutations during View As', async () => {
    const tables = seedTables();
    const dbMock = createLifecycleMockDb(tables);
    mockCreateAdminClient.mockReturnValue(dbMock.db);
    mockGetSession.mockResolvedValue(makeSession({ id: 10, role: 'lead', impersonatedBy: 5 }));

    const { GET: getProfileMe, PUT: putProfileMe } = await import('@/app/api/profile/me/route');
    const { GET: getKeys, POST: postKeys } = await import('@/app/api/profile/api-keys/route');
    const { DELETE: delKey } = await import('@/app/api/profile/api-keys/[id]/route');
    const { POST: rotateKey } = await import('@/app/api/profile/api-keys/[id]/rotate/route');
    const { GET: adminGetKeys } = await import('@/app/api/admin/api-keys/route');
    const { DELETE: adminDelKey } = await import('@/app/api/admin/api-keys/[id]/route');
    const { PATCH: adminToggleAccess } = await import('@/app/api/admin/users/[id]/api-access/route');

    const meRes = await getProfileMe();
    expect(meRes.status).toBe(200);
    const meBody = await meRes.json();
    expect(meBody.isImpersonating).toBe(true);

    const writeCallsBefore = dbMock.calls.filter(c => c.steps.some(s => ['insert', 'update', 'delete'].includes(s.method))).length;

    expect((await putProfileMe(jsonReq('http://local/api/profile/me', 'PUT', { name: 'Hacked' }))).status).toBe(403);
    expect((await getKeys()).status).toBe(403);
    expect((await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: 'Blocked' }))).status).toBe(403);
    expect((await rotateKey(jsonReq('http://local/api/profile/api-keys/1/rotate', 'POST', {}), { params: Promise.resolve({ id: '1' }) })).status).toBe(403);
    expect((await delKey(jsonReq('http://local/api/profile/api-keys/1', 'DELETE'), { params: Promise.resolve({ id: '1' }) })).status).toBe(403);

    // Even when impersonated user is simulated as admin, impersonatedBy != null still blocks admin endpoints
    mockGetSession.mockResolvedValue(makeSession({ id: 5, role: 'admin', impersonatedBy: 1 }));
    expect((await adminGetKeys(new Request('http://local/api/admin/api-keys'))).status).toBe(403);
    expect((await adminDelKey(jsonReq('http://local/api/admin/api-keys/900', 'DELETE'), { params: Promise.resolve({ id: '900' }) })).status).toBe(403);
    expect((await adminToggleAccess(jsonReq('http://local/api/admin/users/12/api-access', 'PATCH', { enabled: false }), { params: Promise.resolve({ id: '12' }) })).status).toBe(403);

    const writeCallsAfter = dbMock.calls.filter(c => c.steps.some(s => ['insert', 'update', 'delete'].includes(s.method))).length;
    expect(writeCallsAfter).toBe(writeCallsBefore);
  });

  // [AC-26 | SPEC-portal-api-phase2 | FR-016]
  it('blocks unauthenticated (401), ic/intern, and inactive accounts (403) on /api/profile/api-keys*', async () => {
    const tables = seedTables();
    mockCreateAdminClient.mockReturnValue(createLifecycleMockDb(tables).db);

    const { GET: getKeys, POST: postKeys } = await import('@/app/api/profile/api-keys/route');
    const { DELETE: delKey } = await import('@/app/api/profile/api-keys/[id]/route');
    const { POST: rotateKey } = await import('@/app/api/profile/api-keys/[id]/rotate/route');

    mockGetSession.mockResolvedValue(null);
    expect((await getKeys()).status).toBe(401);
    expect((await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: 'X' }))).status).toBe(401);

    for (const badSession of [
      makeSession({ id: 20, role: 'ic' }),
      makeSession({ id: 21, role: 'intern' }),
    ]) {
      mockGetSession.mockResolvedValue(badSession);
      expect((await getKeys()).status).toBe(403);
      expect((await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: 'X' }))).status).toBe(403);
      expect((await rotateKey(jsonReq('http://local/api/profile/api-keys/1/rotate', 'POST', {}), { params: Promise.resolve({ id: '1' }) })).status).toBe(403);
      expect((await delKey(jsonReq('http://local/api/profile/api-keys/1', 'DELETE'), { params: Promise.resolve({ id: '1' }) })).status).toBe(403);
    }

    // Inactive lead user -> 403
    tables.users.find(u => u.id === 10)!.is_active = 0;
    mockGetSession.mockResolvedValue(makeSession({ id: 10, role: 'lead' }));
    expect((await getKeys()).status).toBe(403);
    expect((await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: 'X' }))).status).toBe(403);
  });

  // [AC-22 | SPEC-portal-api-phase2 | FR-016 | FR-017 | FR-020]
  it('mints personal portal:read key once with no-store, redacts GET list and audit_log, and validates boundaries', async () => {
    const tables = seedTables();
    mockCreateAdminClient.mockReturnValue(createLifecycleMockDb(tables).db);
    mockGetSession.mockResolvedValue(makeSession({ id: 10, role: 'lead' }));

    const { GET: getKeys, POST: postKeys } = await import('@/app/api/profile/api-keys/route');

    // Happy path
    const createRes = await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: '  Cursor Desktop  ' }));
    expect(createRes.status).toBe(201);
    expect(createRes.headers.get('Cache-Control')).toBe('private, no-store');
    const created = await createRes.json();
    expect(created.plaintextToken).toMatch(/^rsb_live_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{43}$/);
    expect(created.key.label).toBe('Cursor Desktop');
    expect(created.key.scopes).toEqual(['portal:read']);
    expect(JSON.stringify(created.key)).not.toContain('key_hash');
    expect(JSON.stringify(created.key)).not.toContain('keyHash');

    // Audit log recorded without secret or hash
    const audit = tables.audit_log.find(a => a.action === 'api_key.created');
    expect(audit).toBeDefined();
    expect(JSON.stringify(audit)).not.toContain(created.plaintextToken);
    expect(JSON.stringify(audit)).not.toContain('keyHash');
    expect(JSON.stringify(audit)).not.toContain('key_hash');

    // Subsequent GET omits plaintextToken and keyHash
    const listRes = await getKeys();
    expect(listRes.status).toBe(200);
    const listBody = await listRes.json();
    expect(listBody.apiAccessEnabled).toBe(true);
    expect(listBody.maxActiveKeys).toBe(5);
    expect(listBody.activeCount).toBe(1);
    expect(JSON.stringify(listBody)).not.toContain(created.plaintextToken);
    expect(JSON.stringify(listBody)).not.toContain('keyHash');
    expect(JSON.stringify(listBody)).not.toContain('key_hash');

    // Boundary valid labels: 1 char and 200 chars
    expect((await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: 'a' }))).status).toBe(201);
    expect((await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: 'x'.repeat(200) }))).status).toBe(201);

    // Invalid inputs -> 400
    for (const badBody of [
      { label: '' },
      { label: '   ' },
      { label: 'x'.repeat(201) },
      { label: 'bad\u0000label' },
      { label: 123 },
      { label: 'ok', extra: true },
      {},
    ]) {
      const badRes = await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', badBody));
      expect(badRes.status).toBe(400);
    }

    // Missing PEPPER -> 503
    delete process.env.BOT_API_KEY_PEPPER;
    expect((await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: 'No Pepper' }))).status).toBe(503);
  });

  // [AC-23 | AC-24 | SPEC-portal-api-phase2 | FR-017 | FR-018]
  it('enforces 5 active-lineage cap (excluding 24h rotated predecessors), IDOR 404, single-successor 409, and revoke when disabled', async () => {
    const tables = seedTables();
    mockCreateAdminClient.mockReturnValue(createLifecycleMockDb(tables).db);
    mockGetSession.mockResolvedValue(makeSession({ id: 10, role: 'lead' }));

    const { GET: getKeys, POST: postKeys } = await import('@/app/api/profile/api-keys/route');
    const { POST: rotateKey } = await import('@/app/api/profile/api-keys/[id]/rotate/route');
    const { DELETE: delKey } = await import('@/app/api/profile/api-keys/[id]/route');

    // Seed a foreign key owned by user 12
    const foreignGen = generateKey();
    tables.api_keys.push({
      id: 777, label: 'Foreign Key', key_prefix: foreignGen.prefix, key_hash: hashKey(foreignGen.token),
      scopes: ['portal:read'], project_ids: [], user_id: 12, rate_read_per_min: 120,
      created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400_000 * 30).toISOString(),
      revoked_at: null, last_used_at: null, rotated_from_id: null, created_by: 12,
    });

    // Mint 4 keys for user 10
    const mintedIds: number[] = [];
    for (let i = 1; i <= 4; i++) {
      const r = await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: `Key ${i}` }));
      expect(r.status).toBe(201);
      mintedIds.push((await r.json()).key.id);
    }

    // Rotate Key 1 -> Key 1 becomes 24h-clamped predecessor, activeCount stays 4!
    const rot1 = await rotateKey(
      jsonReq(`http://local/api/profile/api-keys/${mintedIds[0]}/rotate`, 'POST', {}),
      { params: Promise.resolve({ id: String(mintedIds[0]) }) },
    );
    expect(rot1.status).toBe(201);
    expect(rot1.headers.get('Cache-Control')).toBe('private, no-store');
    const rotBody = await rot1.json();
    expect(rotBody.plaintextToken).toMatch(/^rsb_live_/);
    const predRow = tables.api_keys.find(k => k.id === mintedIds[0])!;
    expect(new Date(String(predRow.expires_at)).getTime()).toBeLessThanOrEqual(Date.now() + 24 * 3600_000 + 5000);

    // Second rotation of Key 1 -> 409 conflict
    const rotTwice = await rotateKey(
      jsonReq(`http://local/api/profile/api-keys/${mintedIds[0]}/rotate`, 'POST', {}),
      { params: Promise.resolve({ id: String(mintedIds[0]) }) },
    );
    expect(rotTwice.status).toBe(409);

    // With 4 active lineages + 1 rotated predecessor in grace window, activeCount is 4, so 5th key succeeds!
    const list4 = await (await getKeys()).json();
    expect(list4.activeCount).toBe(4);
    const key5Res = await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: 'Key 5' }));
    expect(key5Res.status).toBe(201);
    const key5Id = (await key5Res.json()).key.id;

    // 6th key -> 409 conflict and no row added
    const countBefore6 = tables.api_keys.length;
    const key6Res = await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: 'Key 6' }));
    expect(key6Res.status).toBe(409);
    expect(tables.api_keys.length).toBe(countBefore6);

    // IDOR 404 on foreign key (777) and Phase 1 tasks:read key (900)
    for (const targetId of ['777', '900', '99999']) {
      expect((await rotateKey(jsonReq(`http://local/api/profile/api-keys/${targetId}/rotate`, 'POST', {}), { params: Promise.resolve({ id: targetId }) })).status).toBe(404);
      expect((await delKey(jsonReq(`http://local/api/profile/api-keys/${targetId}`, 'DELETE'), { params: Promise.resolve({ id: targetId }) })).status).toBe(404);
    }

    // int4 bounds & invalid ID -> 400
    for (const badId of ['0', '-1', 'abc', '2147483648']) {
      expect((await rotateKey(jsonReq(`http://local/api/profile/api-keys/${badId}/rotate`, 'POST', {}), { params: Promise.resolve({ id: badId }) })).status).toBe(400);
      expect((await delKey(jsonReq(`http://local/api/profile/api-keys/${badId}`, 'DELETE'), { params: Promise.resolve({ id: badId }) })).status).toBe(400);
    }

    // Admin disables user 10 AI access: mint/rotate return 403, but DELETE revoke STILL succeeds (200)
    tables.users.find(u => u.id === 10)!.api_access_enabled = false;
    expect((await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: 'Blocked' }))).status).toBe(403);
    expect((await rotateKey(jsonReq(`http://local/api/profile/api-keys/${key5Id}/rotate`, 'POST', {}), { params: Promise.resolve({ id: String(key5Id) }) })).status).toBe(403);

    // NUL byte in revoke reason -> 400
    expect((await delKey(jsonReq(`http://local/api/profile/api-keys/${key5Id}`, 'DELETE', { reason: 'bad\u0000' }), { params: Promise.resolve({ id: String(key5Id) }) })).status).toBe(400);

    const revRes = await delKey(jsonReq(`http://local/api/profile/api-keys/${key5Id}`, 'DELETE', { reason: 'Cleanup' }), { params: Promise.resolve({ id: String(key5Id) }) });
    expect(revRes.status).toBe(200);
    expect((await revRes.json()).ok).toBe(true);

    // Re-revoking -> 409
    expect((await delKey(jsonReq(`http://local/api/profile/api-keys/${key5Id}`, 'DELETE'), { params: Promise.resolve({ id: String(key5Id) }) })).status).toBe(409);

    // Re-enable user 10 -> now activeCount is 4, so minting succeeds again
    tables.users.find(u => u.id === 10)!.api_access_enabled = true;
    expect((await postKeys(jsonReq('http://local/api/profile/api-keys', 'POST', { label: 'Replacement' }))).status).toBe(201);
  });
});

describe('Phase 2 Admin API key & user access management', () => {
  // [AC-27 | SPEC-portal-api-phase2 | FR-019 | FR-020]
  it('enforces admin-only access on /api/admin/api-keys* and /api/admin/users/[id]/api-access, plus admin self-block 403', async () => {
    const tables = seedTables();
    mockCreateAdminClient.mockReturnValue(createLifecycleMockDb(tables).db);

    const { GET: adminGetKeys } = await import('@/app/api/admin/api-keys/route');
    const { DELETE: adminDelKey } = await import('@/app/api/admin/api-keys/[id]/route');
    const { PATCH: toggleAccess } = await import('@/app/api/admin/users/[id]/api-access/route');

    // Non-admin (lead) -> 403
    mockGetSession.mockResolvedValue(makeSession({ id: 10, role: 'lead' }));
    expect((await adminGetKeys(new Request('http://local/api/admin/api-keys'))).status).toBe(403);
    expect((await adminDelKey(jsonReq('http://local/api/admin/api-keys/900', 'DELETE'), { params: Promise.resolve({ id: '900' }) })).status).toBe(403);
    expect((await toggleAccess(jsonReq('http://local/api/admin/users/12/api-access', 'PATCH', { enabled: false }), { params: Promise.resolve({ id: '12' }) })).status).toBe(403);

    // Admin self-block -> 403
    mockGetSession.mockResolvedValue(makeSession({ id: 5, role: 'admin' }));
    const selfRes = await toggleAccess(
      jsonReq('http://local/api/admin/users/5/api-access', 'PATCH', { enabled: false }),
      { params: Promise.resolve({ id: '5' }) },
    );
    expect(selfRes.status).toBe(403);

    // Invalid IDs / params -> 400
    expect((await toggleAccess(jsonReq('http://local/api/admin/users/2147483648/api-access', 'PATCH', { enabled: false }), { params: Promise.resolve({ id: '2147483648' }) })).status).toBe(400);
    expect((await toggleAccess(jsonReq('http://local/api/admin/users/12/api-access', 'PATCH', { enabled: 'false' }), { params: Promise.resolve({ id: '12' }) })).status).toBe(400);
    expect((await adminGetKeys(new Request('http://local/api/admin/api-keys?scope=invalid'))).status).toBe(400);
    expect((await adminGetKeys(new Request('http://local/api/admin/api-keys?userId=2147483648'))).status).toBe(400);

    // Missing target user -> 404
    expect((await toggleAccess(jsonReq('http://local/api/admin/users/9999/api-access', 'PATCH', { enabled: false }), { params: Promise.resolve({ id: '9999' }) })).status).toBe(404);
  });

  // [AC-27 | SPEC-portal-api-phase2 | FR-019 | FR-020]
  it('blocks user AI access with optional selective revokeExistingKeys and rolls back if key revocation fails', async () => {
    const tables = seedTables();
    const g1 = generateKey();
    const g2 = generateKey();
    const gRev = generateKey();
    const gExp = generateKey();
    const gOther = generateKey();

    tables.api_keys.push(
      {
        id: 1, label: 'T12 Active 1', key_prefix: g1.prefix, key_hash: hashKey(g1.token),
        scopes: ['portal:read'], project_ids: [], user_id: 12, rate_read_per_min: 120,
        created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400_000 * 30).toISOString(),
        revoked_at: null, last_used_at: null, rotated_from_id: null, created_by: 12,
      },
      {
        id: 2, label: 'T12 Active 2', key_prefix: g2.prefix, key_hash: hashKey(g2.token),
        scopes: ['portal:read'], project_ids: [], user_id: 12, rate_read_per_min: 120,
        created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400_000 * 30).toISOString(),
        revoked_at: null, last_used_at: null, rotated_from_id: null, created_by: 12,
      },
      {
        id: 3, label: 'T12 Already Revoked', key_prefix: gRev.prefix, key_hash: hashKey(gRev.token),
        scopes: ['portal:read'], project_ids: [], user_id: 12, rate_read_per_min: 120,
        created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400_000 * 30).toISOString(),
        revoked_at: '2026-10-01T00:00:00.000Z', last_used_at: null, rotated_from_id: null, created_by: 12,
      },
      {
        id: 4, label: 'T12 Already Expired', key_prefix: gExp.prefix, key_hash: hashKey(gExp.token),
        scopes: ['portal:read'], project_ids: [], user_id: 12, rate_read_per_min: 120,
        created_at: new Date().toISOString(), expires_at: '2025-01-01T00:00:00.000Z',
        revoked_at: null, last_used_at: null, rotated_from_id: null, created_by: 12,
      },
      {
        id: 5, label: 'U10 Active', key_prefix: gOther.prefix, key_hash: hashKey(gOther.token),
        scopes: ['portal:read'], project_ids: [], user_id: 10, rate_read_per_min: 120,
        created_at: new Date().toISOString(), expires_at: new Date(Date.now() + 86400_000 * 30).toISOString(),
        revoked_at: null, last_used_at: null, rotated_from_id: null, created_by: 10,
      },
    );

    mockGetSession.mockResolvedValue(makeSession({ id: 5, role: 'admin' }));
    const { PATCH: toggleAccess } = await import('@/app/api/admin/users/[id]/api-access/route');
    const { GET: adminGetKeys } = await import('@/app/api/admin/api-keys/route');
    const { DELETE: adminDelKey } = await import('@/app/api/admin/api-keys/[id]/route');

    // 1. Rollback test: inject failure when revoking api_keys during toggle
    mockCreateAdminClient.mockReturnValue(createLifecycleMockDb(tables, {
      failOn: (table, steps) => (table === 'api_keys' && steps.some(s => s.method === 'update') ? { message: 'db write error' } : null),
    }).db);
    const failRes = await toggleAccess(
      jsonReq('http://local/api/admin/users/12/api-access', 'PATCH', { enabled: false, revokeExistingKeys: true }),
      { params: Promise.resolve({ id: '12' }) },
    );
    expect(failRes.status).toBe(500);
    // Rolled back to true
    expect(tables.users.find(u => u.id === 12)!.api_access_enabled).toBe(true);

    // 2. Successful block WITHOUT revoking existing keys
    mockCreateAdminClient.mockReturnValue(createLifecycleMockDb(tables).db);
    const blockOnly = await toggleAccess(
      jsonReq('http://local/api/admin/users/12/api-access', 'PATCH', { enabled: false, revokeExistingKeys: false }),
      { params: Promise.resolve({ id: '12' }) },
    );
    expect(blockOnly.status).toBe(200);
    expect(await blockOnly.json()).toMatchObject({ ok: true, userId: 12, apiAccessEnabled: false, revokedKeyCount: 0 });
    expect(tables.api_keys.find(k => k.id === 1)!.revoked_at).toBeNull();

    // 3. Block WITH revokeExistingKeys: true -> revokes ONLY non-expired active keys for user 12 (ids 1 & 2)
    const blockAndRevoke = await toggleAccess(
      jsonReq('http://local/api/admin/users/12/api-access', 'PATCH', { enabled: false, revokeExistingKeys: true }),
      { params: Promise.resolve({ id: '12' }) },
    );
    expect(blockAndRevoke.status).toBe(200);
    expect(await blockAndRevoke.json()).toMatchObject({ ok: true, userId: 12, apiAccessEnabled: false, revokedKeyCount: 2 });
    expect(tables.api_keys.find(k => k.id === 1)!.revoked_by).toBe(5);
    expect(tables.api_keys.find(k => k.id === 2)!.revoked_by).toBe(5);
    expect(tables.api_keys.find(k => k.id === 3)!.revoked_at).toBe('2026-10-01T00:00:00.000Z'); // untouched
    expect(tables.api_keys.find(k => k.id === 4)!.revoked_at).toBeNull(); // expired untouched
    expect(tables.api_keys.find(k => k.id === 5)!.revoked_at).toBeNull(); // other user untouched

    // 4. GET /api/admin/api-keys summary & query filters + DELETE /api/admin/api-keys/[id] on bot key 900
    const listAll = await adminGetKeys(new Request('http://local/api/admin/api-keys'));
    expect(listAll.status).toBe(200);
    const listAllBody = await listAll.json();
    expect(listAllBody.summary).toMatchObject({ total: 6, portalKeys: 5, botKeys: 1 });
    expect(JSON.stringify(listAllBody)).not.toContain('key_hash');
    expect(JSON.stringify(listAllBody)).not.toContain('keyHash');

    const byUserRes = await adminGetKeys(new Request('http://local/api/admin/api-keys?userId=12'));
    expect(byUserRes.status).toBe(200);
    const byUserBody = await byUserRes.json();
    expect(byUserBody.keys.map((k: { id: number }) => k.id).sort((a: number, b: number) => a - b)).toEqual([1, 2, 3, 4]);

    const byScopeRes = await adminGetKeys(new Request('http://local/api/admin/api-keys?scope=tasks:read'));
    expect(byScopeRes.status).toBe(200);
    const byScopeBody = await byScopeRes.json();
    expect(byScopeBody.keys.map((k: { id: number }) => k.id)).toEqual([900]);

    const byStatusRevoked = await adminGetKeys(new Request('http://local/api/admin/api-keys?status=revoked'));
    expect(byStatusRevoked.status).toBe(200);
    const byStatusRevokedBody = await byStatusRevoked.json();
    expect(byStatusRevokedBody.keys.map((k: { id: number }) => k.id).sort((a: number, b: number) => a - b)).toEqual([1, 2, 3]);

    const byStatusExpired = await adminGetKeys(new Request('http://local/api/admin/api-keys?status=expired'));
    expect(byStatusExpired.status).toBe(200);
    const byStatusExpiredBody = await byStatusExpired.json();
    expect(byStatusExpiredBody.keys.map((k: { id: number }) => k.id)).toEqual([4]);

    const byCombined = await adminGetKeys(new Request('http://local/api/admin/api-keys?userId=12&scope=portal:read&status=revoked'));
    expect(byCombined.status).toBe(200);
    const byCombinedBody = await byCombined.json();
    expect(byCombinedBody.keys.map((k: { id: number }) => k.id).sort((a: number, b: number) => a - b)).toEqual([1, 2, 3]);

    const delBot = await adminDelKey(
      jsonReq('http://local/api/admin/api-keys/900', 'DELETE', { reason: 'Retire bot' }),
      { params: Promise.resolve({ id: '900' }) },
    );
    expect(delBot.status).toBe(200);
    expect(tables.api_keys.find(k => k.id === 900)!.revoked_by).toBe(5);
  });

  // [AC-27 | SPEC-portal-api-phase2 | FR-019]
  it('exposes apiAccessEnabled on GET /api/admin/users and rejects string-coerced body.id on PATCH /api/admin/users', async () => {
    const tables = seedTables();
    tables.users.find(u => u.id === 12)!.api_access_enabled = false;
    mockCreateAdminClient.mockReturnValue(createLifecycleMockDb(tables).db);
    mockGetSession.mockResolvedValue(makeSession({ id: 5, role: 'admin' }));

    const { GET: getUsers, PATCH: patchUsers } = await import('@/app/api/admin/users/route');

    const getRes = await getUsers();
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    const user12 = getBody.users.find((u: { id: number }) => u.id === 12);
    expect(user12.apiAccessEnabled).toBe(false);
    expect(JSON.stringify(getBody)).not.toContain('password_hash');

    // Type mismatch: string "5" must NOT bypass self-edit checks via loose equality
    const coercedRes = await patchUsers(jsonReq('http://local/api/admin/users', 'PATCH', { id: '5', isActive: 0 }));
    expect(coercedRes.status).toBe(400);
  });
});
