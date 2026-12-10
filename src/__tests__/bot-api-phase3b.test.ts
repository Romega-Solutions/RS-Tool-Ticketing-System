import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SupabaseClient } from '@supabase/supabase-js';
import { getTableConfig } from 'drizzle-orm/pg-core';
import { apiIdempotencyKeys, apiKeys, apiRateCounters } from '@/db/schema';
import type { SessionUser } from '@/lib/session';
import { generateKey, hashKey } from '@/lib/bot-api/keys';
import { isPortalKeyScopes, normalizePortalScopes, scopePermits } from '@/lib/bot-api/scopes';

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

function applySteps(rows: Row[], steps: Step[], tables: Record<string, Row[]>): Row[] {
  let out = rows.map((r) => ({ ...r }));
  const orders: { col: string; ascending: boolean }[] = [];
  let limitVal: number | null = null;

  for (const s of steps) {
    const [a0, a1] = s.args;
    if (s.method === 'eq') {
      const col = String(a0);
      if (col.includes('.')) {
        const [rel, relCol] = col.split('.');
        if (rel === 'projects') {
          out = out.filter((r) => {
            const p = (tables.projects ?? []).find((pr) => pr.id === r.project_id);
            return p ? p[relCol] === a1 : false;
          });
        }
      } else {
        out = out.filter((r) => r[col] === a1);
      }
    } else if (s.method === 'neq') out = out.filter((r) => r[String(a0)] !== a1);
    else if (s.method === 'in') {
      const set = Array.isArray(a1) ? a1 : [];
      out = out.filter((r) => set.includes(r[String(a0)]));
    } else if (s.method === 'is') {
      out = out.filter((r) => r[String(a0)] === a1 || (a1 === null && r[String(a0)] === undefined));
    } else if (s.method === 'gt') {
      out = out.filter((r) => r[String(a0)] != null && String(r[String(a0)]) > String(a1));
    } else if (s.method === 'lte') {
      out = out.filter((r) => r[String(a0)] != null && String(r[String(a0)]) <= String(a1));
    } else if (s.method === 'or') {
      const expr = String(a0);
      const parts = expr.split(',').map((p) => p.trim());
      out = out.filter((r) =>
        parts.some((p) => {
          if (p === 'last_used_at.is.null') return r.last_used_at == null;
          if (p.startsWith('last_used_at.lt.')) return r.last_used_at != null && String(r.last_used_at) < p.slice('last_used_at.lt.'.length);
          const mEq = /^([a-zA-Z0-9_]+)\.eq\.(\d+)$/.exec(p);
          if (mEq) return r[mEq[1]] === Number(mEq[2]);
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
        const av = a[col];
        const bv = b[col];
        const cmp = typeof av === 'number' && typeof bv === 'number'
          ? (av < bv ? -1 : 1)
          : (String(av) < String(bv) ? -1 : 1);
        return ascending ? cmp : -cmp;
      }
      return 0;
    });
  }
  if (limitVal != null) out = out.slice(0, limitVal);
  return out;
}

function hydrateRow(table: string, row: Row, tables: Record<string, Row[]>): Row {
  const out = { ...row };
  if (table === 'bot_api_work_items' || table === 'work_items') {
    if (out.updated_at_ts === undefined) out.updated_at_ts = out.updated_at ?? new Date().toISOString();
    const proj = (tables.projects ?? []).find((p) => p.id === out.project_id);
    const state = (tables.project_states ?? []).find((s) => s.id === out.state_id);
    if (proj) out.projects = { archived: proj.archived };
    if (state) out.project_states = { project_id: state.project_id, name: state.name };
  } else if (table === 'work_item_assignees') {
    const u = (tables.users ?? []).find((usr) => usr.id === out.user_id);
    if (u) out.users = { id: u.id, name: u.name };
  }
  return out;
}

function createPhase3bMockDb(tables: Record<string, Row[]>) {
  const calls: Call[] = [];
  const rateBuckets = new Map<string, number>();

  const from = vi.fn((table: string) => {
    const resolvedTable = table === 'bot_api_work_items' ? 'work_items' : table;
    const call: Call = { table: resolvedTable, steps: [] };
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
      if (resolvedTable === 'rate_limits') {
        return Promise.resolve({ data: null, error: null }).then(yes, no);
      }

      const store = tables[resolvedTable] ?? [];
      const insertStep = call.steps.find((s) => s.method === 'insert');
      const updateStep = call.steps.find((s) => s.method === 'update');
      const deleteStep = call.steps.find((s) => s.method === 'delete');
      const isSingle = call.steps.some((s) => s.method === 'single');
      const isMaybeSingle = call.steps.some((s) => s.method === 'maybeSingle');

      let resultRows: Row[] = [];

      if (insertStep) {
        const raw = insertStep.args[0];
        const items = Array.isArray(raw) ? raw : [raw];
        for (const rawItem of items) {
          const item = { ...(rawItem as Row) };
          if (resolvedTable === 'api_idempotency_keys') {
            const dup = store.some(
              (r) =>
                r.key_id === item.key_id &&
                r.method === item.method &&
                r.route === item.route &&
                r.idempotency_key === item.idempotency_key,
            );
            if (dup) {
              return Promise.resolve({
                data: null,
                error: { code: '23505', message: 'duplicate key value violates unique constraint' },
              }).then(yes, no);
            }
          }
          if (resolvedTable === 'api_keys') {
            const nowMs = Date.now();
            item.created_at = new Date(nowMs).toISOString();
            item.expires_at = item.expires_at ?? new Date(nowMs + 90 * 86400_000).toISOString();
            item.revoked_at = item.revoked_at ?? null;
            item.last_used_at = item.last_used_at ?? null;
            item.rate_read_per_min = item.rate_read_per_min ?? 120;
            item.rate_write_per_min = item.rate_write_per_min ?? 30;
            if (item.rotated_from_id != null) {
              const pred = store.find((k) => k.id === item.rotated_from_id);
              if (!pred || pred.revoked_at != null || Date.parse(String(pred.expires_at)) <= nowMs) {
                return Promise.resolve({ data: null, error: { message: 'Predecessor unavailable' } }).then(yes, no);
              }
              item.scopes = pred.scopes;
              item.user_id = pred.user_id;
              item.project_ids = pred.project_ids;
              item.rate_read_per_min = pred.rate_read_per_min;
              item.rate_write_per_min = pred.rate_write_per_min;
              item.label = pred.label;
              if (item.rotation_mode === 'instant') {
                pred.revoked_at = new Date(nowMs).toISOString();
              } else {
                pred.expires_at = new Date(Math.min(Date.parse(String(pred.expires_at)), nowMs + 86400_000)).toISOString();
              }
            }
          }
          const nextId = store.reduce((m, r) => Math.max(m, Number(r.id ?? 0)), 0) + 1;
          const row = resolvedTable === 'api_idempotency_keys' ? item : { id: nextId, ...item };
          if (resolvedTable === 'work_items') {
            row.archived = row.archived ?? 0;
            row.updated_at_ts = row.updated_at ?? new Date().toISOString();
          }
          store.push(row);
          resultRows.push(hydrateRow(table, row, tables));
        }
        tables[resolvedTable] = store;
      } else if (updateStep) {
        const patch = updateStep.args[0] as Row;
        const filterSteps = call.steps.filter((s) => !['update', 'select', 'single', 'maybeSingle'].includes(s.method));
        const matched = applySteps(store, filterSteps, tables);
        const ids = new Set(matched.map((r) => r.id));
        for (const row of store) {
          if (ids.has(row.id)) {
            Object.assign(row, patch);
            if (resolvedTable === 'work_items' && patch.updated_at) {
              row.updated_at_ts = patch.updated_at;
            }
            resultRows.push(hydrateRow(table, row, tables));
          }
        }
      } else if (deleteStep) {
        const filterSteps = call.steps.filter((s) => !['delete', 'select', 'single', 'maybeSingle'].includes(s.method));
        const matched = applySteps(store, filterSteps, tables);
        const matchedSet = new Set(matched.map((r) => JSON.stringify(r)));
        tables[resolvedTable] = store.filter((r) => !matchedSet.has(JSON.stringify(r)));
        resultRows = matched;
      } else {
        const hydrated = store.map((r) => hydrateRow(table, r, tables));
        resultRows = applySteps(hydrated, call.steps, tables);
      }

      if (isSingle) {
        return Promise.resolve(
          resultRows[0] ? { data: resultRows[0], error: null } : { data: null, error: { message: 'Not found' } },
        ).then(yes, no);
      }
      if (isMaybeSingle) {
        return Promise.resolve({ data: resultRows[0] ?? null, error: null }).then(yes, no);
      }
      return Promise.resolve({ data: resultRows, error: null, count: resultRows.length }).then(yes, no);
    };

    return query;
  });

  const rpc = vi.fn(async (fn: string, args: { p_key: number; p_bucket: string; p_window: string }) => {
    if (fn === 'api_rate_hit') {
      const k = `${args.p_key}:${args.p_bucket}:${args.p_window}`;
      const next = (rateBuckets.get(k) ?? 0) + 1;
      rateBuckets.set(k, next);
      return { data: next, error: null };
    }
    return { data: null, error: null };
  });

  return {
    db: { from, rpc } as unknown as SupabaseClient,
    calls,
    rateBuckets,
    rpc,
  };
}

function mintKeyRow(opts: {
  id: number;
  userId: number | null;
  scopes: string[];
  projectIds?: number[];
  rateReadPerMin?: number;
  rateWritePerMin?: number;
}) {
  const gen = generateKey();
  return {
    token: gen.token,
    row: {
      id: opts.id,
      label: `key-${opts.id}`,
      key_prefix: gen.prefix,
      key_hash: hashKey(gen.token),
      scopes: opts.scopes,
      project_ids: opts.projectIds ?? [],
      rate_read_per_min: opts.rateReadPerMin ?? 120,
      rate_write_per_min: opts.rateWritePerMin ?? 30,
      user_id: opts.userId,
      created_by: opts.userId ?? 1,
      created_at: new Date().toISOString(),
      expires_at: new Date(Date.now() + 86400_000 * 30).toISOString(),
      revoked_at: null,
      last_used_at: null,
      rotated_from_id: null,
      allowed_ips: [],
      allowed_domains: [],
    },
  };
}

function seedTables() {
  return {
    users: [
      { id: 10, name: 'Lead Member', username: 'lead1', email: 'lead1@example.test', role: 'lead', is_active: 1, api_access_enabled: true, tool_access: ['projects'] },
      { id: 11, name: 'Teammate', username: 'member1', email: 'member1@example.test', role: 'ic', is_active: 1, api_access_enabled: true, tool_access: ['projects'] },
      { id: 12, name: 'Admin User', username: 'admin1', email: 'admin1@example.test', role: 'admin', is_active: 1, api_access_enabled: true, tool_access: ['projects'] },
    ],
    projects: [
      { id: 1, identifier: 'RTS', name: 'RS Portal', next_sequence: 10, archived: 0 },
      { id: 2, identifier: 'PWA', name: 'PinayMe', next_sequence: 5, archived: 0 },
      { id: 3, identifier: 'ARC', name: 'Archived Proj', next_sequence: 2, archived: 1 },
    ],
    project_members: [
      { id: 1, project_id: 1, user_id: 10, role: 'lead' },
      { id: 2, project_id: 1, user_id: 11, role: 'member' },
      { id: 3, project_id: 2, user_id: 10, role: 'member' },
      // Admin (12) is only a member of project 2, NOT project 1.
      { id: 4, project_id: 2, user_id: 12, role: 'admin' },
    ],
    project_states: [
      { id: 101, project_id: 1, name: 'To Do', group: 'unstarted', sequence: 1 },
      { id: 102, project_id: 1, name: 'Done', group: 'completed', sequence: 2 },
      { id: 201, project_id: 2, name: 'Backlog', group: 'backlog', sequence: 1 },
    ],
    work_items: [
      {
        id: 500,
        project_id: 1,
        sequence_id: 9,
        name: 'Existing Task P1',
        description: '<p>Initial</p>',
        priority: 'medium',
        state_id: 101,
        target_date: '2026-12-25',
        completed_at: null,
        archived: 0,
        archived_at: null,
        created_by: 10,
        created_at: '2026-12-09T00:00:00.000Z',
        updated_at: '2026-12-09T00:00:00.000Z',
      },
      {
        id: 600,
        project_id: 2,
        sequence_id: 4,
        name: 'Existing Task P2',
        description: '<p>P2</p>',
        priority: 'low',
        state_id: 201,
        target_date: null,
        completed_at: null,
        archived: 0,
        archived_at: null,
        created_by: 12,
        created_at: '2026-12-09T00:00:00.000Z',
        updated_at: '2026-12-09T00:00:00.000Z',
      },
    ],
    work_item_assignees: [{ id: 1, work_item_id: 500, user_id: 10 }],
    work_item_comments: [] as Row[],
    work_item_activity: [] as Row[],
    work_item_links: [] as Row[],
    api_keys: [] as Row[],
    api_audit_log: [] as Row[],
    api_idempotency_keys: [] as Row[],
    audit_log: [] as Row[],
    user_reporting: [] as Row[],
    user_secondary_leads: [] as Row[],
  };
}

function makeSession(overrides: Partial<SessionUser> = {}): SessionUser {
  return {
    id: 10,
    username: 'lead1',
    name: 'Lead Member',
    email: 'lead1@example.test',
    role: 'lead',
    team: 'Tech',
    jobTitle: 'Lead',
    isOnboarding: false,
    toolAccess: ['projects'],
    ...overrides,
  };
}

const PH_GEO = { 'x-vercel-ip-country': 'PH', 'x-vercel-ip-country-region': '00' };

function botReq(url: string, token: string, opts: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    ...PH_GEO,
    ...(opts.headers ?? {}),
  };
  const init: RequestInit = { method: opts.method ?? 'GET', headers };
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
  }
  return new Request(url, init);
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.BOT_API_KEY_PEPPER = randomBytes(32).toString('hex');
});

afterEach(() => {
  delete process.env.BOT_API_KEY_PEPPER;
});

describe('Release 3B migration 0025 & Drizzle schema', () => {
  it('enforces transactional DDL, SECURITY INVOKER, write:minute rate bucket, CRUD scopes, and idempotency storage', () => {
    const sql0025 = readFileSync('drizzle/0025_api_key_crud_scopes.sql', 'utf8');
    expect(sql0025.trim().startsWith('--')).toBe(true);
    expect(sql0025.includes('BEGIN;') && sql0025.trim().endsWith('COMMIT;')).toBe(true);
    expect(sql0025.includes('SECURITY DEFINER')).toBe(false);
    expect(sql0025.includes('SECURITY INVOKER')).toBe(true);
    expect(sql0025.includes("IN ('read:minute', 'write:minute')")).toBe(true);
    expect(sql0025.includes("ARRAY['portal:read', 'portal:create', 'portal:update', 'portal:delete']::text[]")).toBe(true);
    expect(sql0025.includes('CREATE TABLE IF NOT EXISTS public.api_idempotency_keys')).toBe(true);
    expect(sql0025.includes('ALTER TABLE public.api_idempotency_keys ENABLE ROW LEVEL SECURITY')).toBe(true);
    expect(sql0025.includes('GRANT SELECT, INSERT, UPDATE, DELETE ON public.api_idempotency_keys TO service_role')).toBe(true);
    expect(sql0025.includes('REVOKE ALL ON FUNCTION public.api_key_lifecycle_trigger() FROM PUBLIC, anon, authenticated, service_role')).toBe(true);

    expect(getTableConfig(apiKeys).columns.find((c) => c.name === 'rate_write_per_min')?.notNull).toBe(true);
    expect(getTableConfig(apiRateCounters).enableRLS).toBe(true);
    expect(getTableConfig(apiIdempotencyKeys).name).toBe('api_idempotency_keys');
    expect(getTableConfig(apiIdempotencyKeys).enableRLS).toBe(true);
  });

  it('normalizes portal scopes and keeps tasks:read strictly isolated', () => {
    expect(normalizePortalScopes(['portal:delete', 'portal:read', 'portal:delete'])).toEqual(['portal:read', 'portal:delete']);
    expect(normalizePortalScopes(['tasks:read'])).toBeNull();
    expect(normalizePortalScopes(['portal:read', 'tasks:read'])).toBeNull();
    expect(isPortalKeyScopes(['portal:create'])).toBe(true);
    expect(isPortalKeyScopes(['tasks:read'])).toBe(false);
    expect(scopePermits(['tasks:read'], 'portal:create')).toBe(false);
    expect(scopePermits(['portal:read'], 'portal:create')).toBe(false);
    expect(scopePermits(['portal:create'], 'tasks:read')).toBe(false);
    expect(scopePermits(['portal:create'], 'portal:create')).toBe(true);
  });
});

describe('Release 3B task write endpoints & scope/project boundaries', () => {
  it('blocks portal:read-only and tasks:read keys with 403 scope_denied on all write routes and mutates nothing', async () => {
    const tables = seedTables();
    const readOnlyPortal = mintKeyRow({ id: 1, userId: 10, scopes: ['portal:read'] });
    const botKey = mintKeyRow({ id: 2, userId: null, scopes: ['tasks:read'], projectIds: [1] });
    const createOnly = mintKeyRow({ id: 3, userId: 10, scopes: ['portal:create'] });
    tables.api_keys.push(readOnlyPortal.row, botKey.row, createOnly.row);

    const mock = createPhase3bMockDb(tables);
    mockCreateAdminClient.mockReturnValue(mock.db);

    const { POST: postTask, GET: getTasks } = await import('@/app/api/bot/v1/tasks/route');
    const { PATCH: patchTask, DELETE: delTask } = await import('@/app/api/bot/v1/tasks/[id]/route');
    const { POST: postComment } = await import('@/app/api/bot/v1/tasks/[id]/comments/route');

    for (const token of [readOnlyPortal.token, botKey.token]) {
      const r1 = await postTask(botReq('http://local/api/bot/v1/tasks', token, { method: 'POST', body: { project_id: 1, name: 'Blocked' } }));
      const r2 = await patchTask(botReq('http://local/api/bot/v1/tasks/500', token, { method: 'PATCH', body: { name: 'Blocked' } }), { params: Promise.resolve({ id: '500' }) });
      const r3 = await delTask(botReq('http://local/api/bot/v1/tasks/500', token, { method: 'DELETE' }), { params: Promise.resolve({ id: '500' }) });
      const r4 = await postComment(botReq('http://local/api/bot/v1/tasks/500/comments', token, { method: 'POST', body: { body: '<p>Hi</p>' } }), { params: Promise.resolve({ id: '500' }) });

      for (const res of [r1, r2, r3, r4]) {
        expect(res.status).toBe(403);
        expect((await res.json()).error.code).toBe('scope_denied');
      }
    }

    // Write-only key (portal:create without portal:read) cannot GET tasks or PATCH/DELETE tasks.
    const rGet = await getTasks(botReq('http://local/api/bot/v1/tasks?project=1', createOnly.token));
    const rPatch = await patchTask(botReq('http://local/api/bot/v1/tasks/500', createOnly.token, { method: 'PATCH', body: { name: 'X' } }), { params: Promise.resolve({ id: '500' }) });
    const rDel = await delTask(botReq('http://local/api/bot/v1/tasks/500', createOnly.token, { method: 'DELETE' }), { params: Promise.resolve({ id: '500' }) });
    expect(rGet.status).toBe(403);
    expect(rPatch.status).toBe(403);
    expect(rDel.status).toBe(403);

    expect(tables.work_items.length).toBe(2);
    expect(tables.work_items[0].name).toBe('Existing Task P1');
    expect(tables.work_items[0].archived).toBe(0);
    expect(tables.work_item_comments.length).toBe(0);
  });

  it('enforces hard project-member boundaries (even for Admins) and key-level project_ids pins', async () => {
    const tables = seedTables();
    // Admin (user 12) has CRUD scopes, but is only a member of project 2 (NOT project 1).
    const adminCrud = mintKeyRow({ id: 10, userId: 12, scopes: ['portal:read', 'portal:create', 'portal:update', 'portal:delete'] });
    // Lead (user 10) belongs to projects 1 & 2, but pins this key strictly to project 2.
    const pinnedLead = mintKeyRow({ id: 11, userId: 10, scopes: ['portal:read', 'portal:create', 'portal:update', 'portal:delete'], projectIds: [2] });
    tables.api_keys.push(adminCrud.row, pinnedLead.row);

    const mock = createPhase3bMockDb(tables);
    mockCreateAdminClient.mockReturnValue(mock.db);

    const { GET: getTasks, POST: postTask } = await import('@/app/api/bot/v1/tasks/route');
    const { PATCH: patchTask, DELETE: delTask } = await import('@/app/api/bot/v1/tasks/[id]/route');
    const { POST: postComment } = await import('@/app/api/bot/v1/tasks/[id]/comments/route');

    // Admin cannot create/update/delete/comment in project 1 where Admin is not in project_members.
    const adminCreateP1 = await postTask(botReq('http://local/api/bot/v1/tasks', adminCrud.token, { method: 'POST', body: { project_id: 1, name: 'Outside' } }));
    expect(adminCreateP1.status).toBe(403);
    expect((await adminCreateP1.json()).error.code).toBe('project_forbidden');

    const adminPatchP1 = await patchTask(botReq('http://local/api/bot/v1/tasks/500', adminCrud.token, { method: 'PATCH', body: { name: 'Outside' } }), { params: Promise.resolve({ id: '500' }) });
    const adminDelP1 = await delTask(botReq('http://local/api/bot/v1/tasks/500', adminCrud.token, { method: 'DELETE' }), { params: Promise.resolve({ id: '500' }) });
    const adminCommentP1 = await postComment(botReq('http://local/api/bot/v1/tasks/500/comments', adminCrud.token, { method: 'POST', body: { body: '<p>No</p>' } }), { params: Promise.resolve({ id: '500' }) });
    expect(adminPatchP1.status).toBe(404);
    expect(adminDelP1.status).toBe(404);
    expect(adminCommentP1.status).toBe(404);

    // Lead's pinned key ([2]) cannot read or write project 1 even though Lead is a member of project 1.
    const pinnedReadP1 = await getTasks(botReq('http://local/api/bot/v1/tasks?project=1', pinnedLead.token));
    const pinnedCreateP1 = await postTask(botReq('http://local/api/bot/v1/tasks', pinnedLead.token, { method: 'POST', body: { project_id: 1, name: 'Outside pin' } }));
    const pinnedPatchP1 = await patchTask(botReq('http://local/api/bot/v1/tasks/500', pinnedLead.token, { method: 'PATCH', body: { name: 'Outside pin' } }), { params: Promise.resolve({ id: '500' }) });
    expect(pinnedReadP1.status).toBe(404);
    expect(pinnedCreateP1.status).toBe(403);
    expect(pinnedPatchP1.status).toBe(404);

    // Lead's pinned key CAN write inside pinned project 2.
    const pinnedCreateP2 = await postTask(botReq('http://local/api/bot/v1/tasks', pinnedLead.token, { method: 'POST', body: { project_id: 2, name: 'Allowed P2' } }));
    expect(pinnedCreateP2.status).toBe(201);
  });

  it('creates, updates, comments, and soft-deletes tasks inside permitted projects with sanitization and activity logs', async () => {
    const tables = seedTables();
    const crudKey = mintKeyRow({ id: 20, userId: 10, scopes: ['portal:read', 'portal:create', 'portal:update', 'portal:delete'] });
    tables.api_keys.push(crudKey.row);

    const mock = createPhase3bMockDb(tables);
    mockCreateAdminClient.mockReturnValue(mock.db);

    const { POST: postTask } = await import('@/app/api/bot/v1/tasks/route');
    const { PATCH: patchTask, DELETE: delTask } = await import('@/app/api/bot/v1/tasks/[id]/route');
    const { POST: postComment } = await import('@/app/api/bot/v1/tasks/[id]/comments/route');

    // Create task
    const createRes = await postTask(botReq('http://local/api/bot/v1/tasks', crudKey.token, {
      method: 'POST',
      body: {
        project_id: 1,
        name: 'Ship Release 3B',
        description: '<p>Details</p><script>alert(1)</script>',
        priority: 'urgent',
        due: '2026-12-25',
        assignee_ids: [10, 11],
      },
    }));
    expect(createRes.status).toBe(201);
    const createdBody = await createRes.json();
    expect(createdBody.v).toBe(1);
    expect(createdBody.data.project_id).toBe(1);
    expect(createdBody.data.sequence).toBe(10);
    expect(createdBody.data.name).toBe('Ship Release 3B');
    expect(createdBody.data.pri).toBe('urgent');
    expect(createdBody.data.due).toBe('2026-12-25');
    expect(createdBody.data.desc).toBe('Details');
    expect(createdBody.data.assignees.map((a: { id: number }) => a.id)).toEqual([10, 11]);
    expect(tables.projects[0].next_sequence).toBe(11);

    const newTaskId = createdBody.data.id;

    // Update task to Done state
    const patchRes = await patchTask(
      botReq(`http://local/api/bot/v1/tasks/${newTaskId}`, crudKey.token, {
        method: 'PATCH',
        body: { state_id: 102, name: 'Shipped Release 3B', assignee_ids: [11] },
      }),
      { params: Promise.resolve({ id: String(newTaskId) }) },
    );
    expect(patchRes.status).toBe(200);
    const patchedBody = await patchRes.json();
    expect(patchedBody.data.state_id).toBe(102);
    expect(patchedBody.data.state).toBe('Done');
    expect(patchedBody.data.name).toBe('Shipped Release 3B');
    expect(patchedBody.data.assignees).toEqual([{ id: 11, name: 'Teammate' }]);

    // Create comment
    const commentRes = await postComment(
      botReq(`http://local/api/bot/v1/tasks/${newTaskId}/comments`, crudKey.token, {
        method: 'POST',
        body: { body: '<p>Verified</p><img src=x onerror=alert(1)>' },
      }),
      { params: Promise.resolve({ id: String(newTaskId) }) },
    );
    expect(commentRes.status).toBe(201);
    const commentBody = await commentRes.json();
    expect(commentBody.data.body).toBe('Verified');
    expect(commentBody.data.author_id).toBe(10);

    // Delete (archive) task
    const delRes = await delTask(
      botReq(`http://local/api/bot/v1/tasks/${newTaskId}`, crudKey.token, { method: 'DELETE' }),
      { params: Promise.resolve({ id: String(newTaskId) }) },
    );
    expect(delRes.status).toBe(200);
    const delBody = await delRes.json();
    expect(delBody.data.archived).toBe(true);

    // Subsequent delete on already archived task returns 404
    const delAgain = await delTask(
      botReq(`http://local/api/bot/v1/tasks/${newTaskId}`, crudKey.token, { method: 'DELETE' }),
      { params: Promise.resolve({ id: String(newTaskId) }) },
    );
    expect(delAgain.status).toBe(404);
    expect(tables.work_item_activity.map((a) => a.action)).toEqual([
      'created',
      'state_changed',
      'edited',
      'unassigned',
      'commented',
      'archived',
    ]);
  });

  it('deduplicates POST writes via Idempotency-Key (24h window) and rejects mismatched payloads with 409', async () => {
    const tables = seedTables();
    const key = mintKeyRow({ id: 30, userId: 10, scopes: ['portal:create'] });
    tables.api_keys.push(key.row);

    const mock = createPhase3bMockDb(tables);
    mockCreateAdminClient.mockReturnValue(mock.db);

    const { POST: postTask } = await import('@/app/api/bot/v1/tasks/route');
    const { POST: postComment } = await import('@/app/api/bot/v1/tasks/[id]/comments/route');

    const first = await postTask(botReq('http://local/api/bot/v1/tasks', key.token, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'task-create-001' },
      body: { project_id: 1, name: 'Idempotent Task' },
    }));
    expect(first.status).toBe(201);
    const firstJson = await first.json();
    expect(first.headers.get('X-Idempotent-Replay')).toBeNull();

    // Exact replay (different JSON key order) returns original record without creating a duplicate.
    const replay = await postTask(botReq('http://local/api/bot/v1/tasks', key.token, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'task-create-001' },
      body: JSON.stringify({ name: 'Idempotent Task', project_id: 1 }),
    }));
    expect(replay.status).toBe(201);
    expect(replay.headers.get('X-Idempotent-Replay')).toBe('true');
    const replayJson = await replay.json();
    expect(replayJson.data.id).toBe(firstJson.data.id);
    expect(tables.work_items.filter((w) => w.name === 'Idempotent Task').length).toBe(1);

    // Same Idempotency-Key with different body -> 409 conflict.
    const conflict = await postTask(botReq('http://local/api/bot/v1/tasks', key.token, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'task-create-001' },
      body: { project_id: 1, name: 'Different Name' },
    }));
    expect(conflict.status).toBe(409);
    expect((await conflict.json()).error.code).toBe('idempotency_conflict');

    // Invalid Idempotency-Key -> 400.
    const badHeader = await postTask(botReq('http://local/api/bot/v1/tasks', key.token, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'bad key with spaces!' },
      body: { project_id: 1, name: 'Bad Header' },
    }));
    expect(badHeader.status).toBe(400);

    // Expired idempotency record (>24h) allows a new write.
    tables.api_idempotency_keys[0].expires_at = new Date(Date.now() - 1000).toISOString();
    const afterExpiry = await postTask(botReq('http://local/api/bot/v1/tasks', key.token, {
      method: 'POST',
      headers: { 'Idempotency-Key': 'task-create-001' },
      body: { project_id: 1, name: 'Idempotent Task' },
    }));
    expect(afterExpiry.status).toBe(201);
    expect(afterExpiry.headers.get('X-Idempotent-Replay')).toBeNull();
    expect((await afterExpiry.json()).data.id).not.toBe(firstJson.data.id);

    // Comment idempotency replay.
    const c1 = await postComment(
      botReq('http://local/api/bot/v1/tasks/500/comments', key.token, {
        method: 'POST',
        headers: { 'Idempotency-Key': 'comment-001' },
        body: { body: '<p>Once</p>' },
      }),
      { params: Promise.resolve({ id: '500' }) },
    );
    const c2 = await postComment(
      botReq('http://local/api/bot/v1/tasks/500/comments', key.token, {
        method: 'POST',
        headers: { 'Idempotency-Key': 'comment-001' },
        body: { body: '<p>Once</p>' },
      }),
      { params: Promise.resolve({ id: '500' }) },
    );
    expect(c1.status).toBe(201);
    expect(c2.status).toBe(201);
    expect(c2.headers.get('X-Idempotent-Replay')).toBe('true');
    expect(tables.work_item_comments.length).toBe(1);
  });

  it('enforces 30 req/min write:minute limit returning 429 with Retry-After, isolated from read:minute', async () => {
    const tables = seedTables();
    const key = mintKeyRow({ id: 40, userId: 10, scopes: ['portal:read', 'portal:update'], rateReadPerMin: 120, rateWritePerMin: 30 });
    tables.api_keys.push(key.row);

    const mock = createPhase3bMockDb(tables);
    mockCreateAdminClient.mockReturnValue(mock.db);

    const { GET: getTasks } = await import('@/app/api/bot/v1/tasks/route');
    const { PATCH: patchTask } = await import('@/app/api/bot/v1/tasks/[id]/route');

    for (let i = 1; i <= 30; i++) {
      const res = await patchTask(
        botReq('http://local/api/bot/v1/tasks/500', key.token, { method: 'PATCH', body: { name: `Update ${i}` } }),
        { params: Promise.resolve({ id: '500' }) },
      );
      expect(res.status).toBe(200);
    }

    const limited = await patchTask(
      botReq('http://local/api/bot/v1/tasks/500', key.token, { method: 'PATCH', body: { name: 'Update 31' } }),
      { params: Promise.resolve({ id: '500' }) },
    );
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get('Retry-After'))).toBeGreaterThanOrEqual(1);
    expect((await limited.json()).error.code).toBe('rate_limited');

    // Read bucket remains available.
    const readRes = await getTasks(botReq('http://local/api/bot/v1/tasks?project=1', key.token));
    expect(readRes.status).toBe(200);
  });
});

describe('Release 3B key management (scopes, project pinning, rotation, demotion auto-revoke)', () => {
  it('mints keys with selected scopes and member projectIds, preserves them on rotation, and auto-revokes write-only keys on demotion', async () => {
    const tables = seedTables();
    const mock = createPhase3bMockDb(tables);
    mockCreateAdminClient.mockReturnValue(mock.db);
    mockGetSession.mockResolvedValue(makeSession({ id: 10, role: 'lead' }));

    const { GET: getKeys, POST: postKeys } = await import('@/app/api/profile/api-keys/route');
    const { POST: rotateKey } = await import('@/app/api/profile/api-keys/[id]/rotate/route');
    const { PATCH: patchAdminUser } = await import('@/app/api/admin/users/route');

    // GET returns active member projects (excluding archived project 3).
    const listBefore = await getKeys();
    expect(listBefore.status).toBe(200);
    const listJson = await listBefore.json();
    expect(listJson.availableProjects.map((p: { id: number }) => p.id)).toEqual([2, 1]);

    // Reject pinning to a project user is not a member of or archived project.
    const badProj = await postKeys(new Request('http://local/api/profile/api-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...PH_GEO },
      body: JSON.stringify({ label: 'Bad Pin', scopes: ['portal:create'], projectIds: [3] }),
    }));
    expect(badProj.status).toBe(403);

    // Mint write-only key pinned to project 1.
    const created = await postKeys(new Request('http://local/api/profile/api-keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...PH_GEO },
      body: JSON.stringify({
        label: 'Task Writer',
        scopes: ['portal:create', 'portal:update'],
        projectIds: [1],
      }),
    }));
    expect(created.status).toBe(201);
    const createdJson = await created.json();
    expect(createdJson.key.scopes).toEqual(['portal:create', 'portal:update']);
    expect(createdJson.key.projectIds).toEqual([1]);

    // Rotate key -> preserves scopes and projectIds.
    const rotated = await rotateKey(
      new Request(`http://local/api/profile/api-keys/${createdJson.key.id}/rotate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...PH_GEO },
        body: JSON.stringify({ mode: 'instant' }),
      }),
      { params: Promise.resolve({ id: String(createdJson.key.id) }) },
    );
    expect(rotated.status).toBe(201);
    const rotatedJson = await rotated.json();
    expect(rotatedJson.key.scopes).toEqual(['portal:create', 'portal:update']);
    expect(rotatedJson.key.projectIds).toEqual([1]);

    // Admin demotes Lead (10) to IC -> auto-revokes ALL active personal keys including write-only keys!
    mockGetSession.mockResolvedValue(makeSession({ id: 12, role: 'admin' }));
    const demote = await patchAdminUser(new Request('http://local/api/admin/users', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 10, role: 'ic' }),
    }));
    expect(demote.status).toBe(200);
    const remainingActive = tables.api_keys.filter((k) => k.user_id === 10 && k.revoked_at == null);
    expect(remainingActive.length).toBe(0);
  });
});
