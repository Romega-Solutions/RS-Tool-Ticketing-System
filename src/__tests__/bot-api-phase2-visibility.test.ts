import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { generateKey, hashKey, type ApiKey } from '@/lib/bot-api/keys';

// [SPEC-portal-api-phase2 | FR-005..FR-010 | NFR-003]
// Black-box acceptance tests for Phase 2 live account visibility & scope boundaries.

const { mockCreateAdminClient } = vi.hoisted(() => ({
  mockCreateAdminClient: vi.fn(),
}));

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: mockCreateAdminClient,
}));

type Row = Record<string, unknown>;
type Step = { method: string; args: unknown[] };
type Call = { table: string; steps: Step[] };
type DbResult = { data?: unknown; error?: unknown; count?: number | null };

function currentPhtDate(): string {
  return new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
}

function currentPhtMonday(): string {
  const pht = new Date(Date.now() + 8 * 3600_000);
  const day = pht.getUTCDay();
  const diff = day === 0 ? -6 : 1 - day;
  pht.setUTCDate(pht.getUTCDate() + diff);
  return pht.toISOString().slice(0, 10);
}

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

function matchLike(value: unknown, pattern: string, caseInsensitive: boolean): boolean {
  if (typeof value !== 'string') return false;
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
  return new RegExp(`^${escaped}$`, caseInsensitive ? 'is' : 's').test(value);
}

function resolveRelationRow(row: Row, rel: string, tables: Record<string, Row[]>): Row | null {
  const existing = row[rel];
  if (existing && typeof existing === 'object' && !Array.isArray(existing)) {
    return existing as Row;
  }
  if (rel === 'projects') {
    return (tables.projects ?? []).find(p => p.id === row.project_id) ?? null;
  }
  if (rel === 'work_items') {
    return (tables.work_items ?? tables.bot_api_work_items ?? []).find(w => w.id === row.work_item_id) ?? null;
  }
  if (rel === 'project_states') {
    return (tables.project_states ?? []).find(s => s.id === row.state_id) ?? null;
  }
  if (rel === 'users') {
    const uid = row.user_id ?? row.assigned_to ?? row.created_by ?? row.author_id ?? row.actor_id;
    return (tables.users ?? []).find(u => u.id === uid) ?? null;
  }
  if (rel === 'labels') {
    return (tables.labels ?? []).find(l => l.id === row.label_id) ?? null;
  }
  if (rel === 'onboarding_sessions') {
    return (tables.onboarding_sessions ?? []).find(s => s.id === row.onboarding_session_id) ?? null;
  }
  return null;
}

function resolveField(row: Row, path: string, tables: Record<string, Row[]>): unknown {
  if (!path.includes('.')) return row[path];
  const segments = path.split('.');
  let current: Row | null = row;
  for (let i = 0; i < segments.length - 1; i++) {
    if (!current) return undefined;
    current = resolveRelationRow(current, segments[i], tables);
  }
  return current ? current[segments[segments.length - 1]] : undefined;
}

function matchClause(row: Row, clause: string, tables: Record<string, Row[]>): boolean {
  if (clause.startsWith('and(') && clause.endsWith(')')) {
    return splitTopLevel(clause.slice(4, -1)).every(sub => matchClause(row, sub, tables));
  }
  if (clause.startsWith('or(') && clause.endsWith(')')) {
    return splitTopLevel(clause.slice(3, -1)).some(sub => matchClause(row, sub, tables));
  }
  const m = /^([a-zA-Z0-9_.]+)\.(eq|neq|gt|gte|lt|lte|is|in|ilike|like)\.(.*)$/.exec(clause);
  if (!m) return true;
  const [, col, op, rawVal] = m;
  const val = resolveField(row, col, tables);
  if (op === 'is') {
    const target = parseValue(rawVal);
    return val === target || (target === null && val === undefined);
  }
  if (op === 'in') {
    const inner = rawVal.replace(/^\(/, '').replace(/\)$/, '');
    const items = inner ? splitTopLevel(inner).map(parseValue) : [];
    return items.some(item => item === val);
  }
  if (op === 'ilike') return matchLike(val, rawVal, true);
  if (op === 'like') return matchLike(val, rawVal, false);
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

function applySteps(rows: Row[], steps: Step[], tables: Record<string, Row[]>): Row[] {
  let out = rows.map(r => ({ ...r }));
  const orders: { col: string; ascending: boolean }[] = [];
  let limitVal: number | null = null;
  let rangeVal: [number, number] | null = null;

  for (const s of steps) {
    const [a0, a1, a2] = s.args;
    if (s.method === 'eq') out = out.filter(r => resolveField(r, String(a0), tables) === a1);
    else if (s.method === 'neq') out = out.filter(r => resolveField(r, String(a0), tables) !== a1);
    else if (s.method === 'in') {
      const set = Array.isArray(a1) ? a1 : [];
      out = out.filter(r => set.includes(resolveField(r, String(a0), tables)));
    } else if (s.method === 'is') {
      out = out.filter(r => {
        const v = resolveField(r, String(a0), tables);
        return v === a1 || (a1 === null && v === undefined);
      });
    } else if (s.method === 'gt') {
      out = out.filter(r => {
        const v = resolveField(r, String(a0), tables);
        return v != null && (v as number | string) > (a1 as number | string);
      });
    } else if (s.method === 'gte') {
      out = out.filter(r => {
        const v = resolveField(r, String(a0), tables);
        return v != null && (v as number | string) >= (a1 as number | string);
      });
    } else if (s.method === 'lt') {
      out = out.filter(r => {
        const v = resolveField(r, String(a0), tables);
        return v != null && (v as number | string) < (a1 as number | string);
      });
    } else if (s.method === 'lte') {
      out = out.filter(r => {
        const v = resolveField(r, String(a0), tables);
        return v != null && (v as number | string) <= (a1 as number | string);
      });
    } else if (s.method === 'ilike') out = out.filter(r => matchLike(resolveField(r, String(a0), tables), String(a1), true));
    else if (s.method === 'like') out = out.filter(r => matchLike(resolveField(r, String(a0), tables), String(a1), false));
    else if (s.method === 'not') {
      const col = String(a0);
      const op = String(a1);
      out = out.filter(r => {
        const v = resolveField(r, col, tables);
        if (op === 'is') return !(v === a2 || (a2 === null && v === undefined));
        if (op === 'eq') return v !== a2;
        if (op === 'in') {
          const list = Array.isArray(a2)
            ? a2
            : String(a2).replace(/^\(/, '').replace(/\)$/, '').split(',').filter(Boolean).map(parseValue);
          return !list.includes(v);
        }
        return true;
      });
    } else if (s.method === 'or') {
      const clauses = splitTopLevel(String(a0));
      out = out.filter(r => clauses.some(c => matchClause(r, c, tables)));
    } else if (s.method === 'contains') {
      out = out.filter(r => {
        const v = resolveField(r, String(a0), tables);
        return Array.isArray(v) && Array.isArray(a1) && (a1 as unknown[]).every(item => v.includes(item));
      });
    } else if (s.method === 'overlaps') {
      out = out.filter(r => {
        const v = resolveField(r, String(a0), tables);
        return Array.isArray(v) && Array.isArray(a1) && (a1 as unknown[]).some(item => v.includes(item));
      });
    } else if (s.method === 'order') {
      const opts = (a1 as { ascending?: boolean } | undefined) ?? {};
      orders.push({ col: String(a0), ascending: opts.ascending !== false });
    } else if (s.method === 'limit') {
      limitVal = Number(a0);
    } else if (s.method === 'range') {
      rangeVal = [Number(a0), Number(a1)];
    }
  }

  if (orders.length > 0) {
    out.sort((a, b) => {
      for (const { col, ascending } of orders) {
        const av = resolveField(a, col, tables);
        const bv = resolveField(b, col, tables);
        if (av === bv) continue;
        if (av == null) return 1;
        if (bv == null) return -1;
        const cmp = (av as string | number) < (bv as string | number) ? -1 : 1;
        return ascending ? cmp : -cmp;
      }
      return 0;
    });
  }

  if (rangeVal) out = out.slice(rangeVal[0], rangeVal[1] + 1);
  if (limitVal != null) out = out.slice(0, limitVal);
  return out;
}

function attachSelectedRelations(rows: Row[], sel: string, tables: Record<string, Row[]>): Row[] {
  return rows.map(r => {
    const next = { ...r };
    if (sel.includes('users(') || sel.includes('users!')) {
      const uid = r.user_id ?? r.assigned_to ?? r.created_by ?? r.author_id ?? r.actor_id;
      const u = (tables.users ?? []).find(usr => usr.id === uid);
      next.users = u ? { ...u } : null;
    }
    if (sel.includes('onboarding_sessions(') || sel.includes('onboarding_sessions!')) {
      const sess = (tables.onboarding_sessions ?? []).find(s => s.id === r.onboarding_session_id);
      next.onboarding_sessions = sess ? { ...sess } : null;
    }
    if (sel.includes('projects(') || sel.includes('projects!')) {
      const proj = (tables.projects ?? []).find(p => p.id === r.project_id);
      next.projects = proj ? { ...proj } : null;
    }
    if (sel.includes('project_states(') || sel.includes('project_states!')) {
      const st = (tables.project_states ?? []).find(s => s.id === r.state_id);
      next.project_states = st ? { ...st } : null;
    }
    if (sel.includes('work_items(') || sel.includes('work_items!')) {
      const wi = (tables.work_items ?? tables.bot_api_work_items ?? []).find(w => w.id === r.work_item_id);
      if (wi) {
        const proj = (tables.projects ?? []).find(p => p.id === wi.project_id);
        next.work_items = { ...wi, projects: proj ? { ...proj } : null };
      } else {
        next.work_items = null;
      }
    }
    if (sel.includes('labels(') || sel.includes('labels!')) {
      const lbl = (tables.labels ?? []).find(l => l.id === r.label_id);
      next.labels = lbl ? { ...lbl } : null;
    }
    return next;
  });
}

function createRelationalMockDb(
  tables: Record<string, Row[]>,
  options: { failOnTable?: (table: string, steps: Step[]) => unknown; rateCount?: number } = {},
) {
  const calls: Call[] = [];
  const from = vi.fn((table: string) => {
    const call: Call = { table, steps: [] };
    calls.push(call);
    const query: Record<string, unknown> = {};
    const methods = [
      'select', 'insert', 'update', 'upsert', 'delete',
      'eq', 'neq', 'in', 'is', 'lt', 'lte', 'gt', 'gte',
      'not', 'ilike', 'like', 'or', 'filter', 'contains', 'overlaps',
      'order', 'limit', 'range', 'maybeSingle', 'single', 'returns', 'throwOnError',
    ];
    for (const method of methods) {
      query[method] = (...args: unknown[]) => {
        call.steps.push({ method, args });
        return query;
      };
    }

    query.then = (yes: (r: DbResult) => unknown, no: (e: unknown) => unknown) => {
      const injectedErr = options.failOnTable?.(table, call.steps);
      if (injectedErr) {
        return Promise.resolve({ data: null, error: injectedErr }).then(yes, no);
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
        for (const item of items) {
          const nextId = store.reduce((m, r) => Math.max(m, Number(r.id ?? 0)), 0) + 1;
          const row = { id: nextId, ...(item as Row) };
          store.push(row);
          resultRows.push({ ...row });
        }
        tables[table] = store;
      } else if (updateStep) {
        const patch = updateStep.args[0] as Row;
        const filterSteps = call.steps.filter(s => !['update', 'select', 'single', 'maybeSingle'].includes(s.method));
        const matched = applySteps(store, filterSteps, tables);
        const matchedIds = new Set(matched.map(r => r.id ?? r));
        for (const row of store) {
          if (matchedIds.has(row.id ?? row)) {
            Object.assign(row, patch);
            resultRows.push({ ...row });
          }
        }
      } else if (deleteStep) {
        const filterSteps = call.steps.filter(s => !['delete', 'select', 'single', 'maybeSingle'].includes(s.method));
        const matched = applySteps(store, filterSteps, tables);
        const matchedSet = new Set(matched.map(r => r.id));
        tables[table] = store.filter(r => !matchedSet.has(r.id));
        resultRows = matched;
      } else {
        resultRows = applySteps(store, call.steps, tables);
      }

      if (selectStep && typeof selectStep.args[0] === 'string') {
        resultRows = attachSelectedRelations(resultRows, selectStep.args[0], tables);
      }

      const selectOpts = selectStep?.args[1] as { count?: string; head?: boolean } | undefined;
      if (selectOpts?.head) {
        return Promise.resolve({ data: null, count: resultRows.length, error: null }).then(yes, no);
      }
      if (isSingle) {
        if (resultRows.length !== 1) {
          return Promise.resolve({ data: null, error: { message: 'Expected single row' } }).then(yes, no);
        }
        return Promise.resolve({ data: resultRows[0], error: null }).then(yes, no);
      }
      if (isMaybeSingle) {
        return Promise.resolve({ data: resultRows[0] ?? null, error: null }).then(yes, no);
      }
      if ((insertStep || updateStep || deleteStep) && !selectStep) {
        return Promise.resolve({ data: null, error: null }).then(yes, no);
      }
      return Promise.resolve({
        data: resultRows,
        count: selectOpts?.count === 'exact' ? resultRows.length : null,
        error: null,
      }).then(yes, no);
    };

    return query;
  });

  const rpc = vi.fn().mockResolvedValue({ data: options.rateCount ?? 1, error: null });
  return { db: { from, rpc } as unknown as SupabaseClient, calls, from, rpc, tables };
}

type PortalKeyRow = ApiKey & Row & { user_id: number | null };

function mintPortalKey(userId: number | null, scopes: string[] = ['portal:read'], projectIds: number[] = []) {
  const gen = generateKey();
  const key: PortalKeyRow = {
    id: 100 + (userId ?? 0),
    label: scopes.includes('tasks:read') ? 'bot-phase1' : `personal-u${userId}`,
    key_prefix: gen.prefix,
    key_hash: hashKey(gen.token),
    scopes,
    project_ids: projectIds,
    rate_read_per_min: 120,
    expires_at: new Date(Date.now() + 86400_000 * 30).toISOString(),
    revoked_at: null,
    last_used_at: null,
    user_id: userId,
  };
  return { token: gen.token, key };
}

function buildBaseTables(): Record<string, Row[]> {
  const today = currentPhtDate();
  const monday = currentPhtMonday();
  const ts = '2026-10-16 15:46:18.387301+00';
  const tsIso = '2026-10-16T15:46:18.387301Z';

  return {
    api_keys: [],
    api_audit_log: [],
    users: [
      {
        id: 1, name: 'Founder One', username: 'founder1', email: 'founder1@romega.test',
        role: 'founder', team: 'Executive', job_title: 'Founder', member_code: 'RS-001',
        is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 40,
        hourly_rate_usd: 95, password_hash: '$2b$10$secret',
      },
      {
        id: 2, name: 'CEO User', username: 'ceo1', email: 'ceo@romega.test',
        role: 'ceo', team: 'Executive', job_title: 'CEO', member_code: 'RS-002',
        is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 40,
        hourly_rate_usd: 90, password_hash: '$2b$10$secret',
      },
      {
        id: 3, name: 'Owner User', username: 'owner1', email: 'owner@romega.test',
        role: 'owner', team: 'Executive', job_title: 'Owner', member_code: 'RS-003',
        is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 40,
        hourly_rate_usd: 85, password_hash: '$2b$10$secret',
      },
      {
        id: 4, name: 'Admin User', username: 'admin1', email: 'admin@romega.test',
        role: 'admin', team: 'Operations', job_title: 'Ops Admin', member_code: 'RS-004',
        is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 40,
        hourly_rate_usd: 75, password_hash: '$2b$10$secret',
      },
      {
        id: 10, name: 'Eng Lead', username: 'englead', email: 'englead@romega.test',
        role: 'lead', team: 'Engineering', job_title: 'Engineering Lead', member_code: 'RS-010',
        is_active: 1, api_access_enabled: true, tool_access: ['sales', 'pm'], approved_hours_per_week: 30,
        hourly_rate_usd: 55, password_hash: '$2b$10$secret',
      },
      {
        id: 11, name: 'NoTeam Lead', username: 'noteamlead', email: 'noteam@romega.test',
        role: 'lead', team: null, job_title: 'Advisory Lead', member_code: 'RS-011',
        is_active: 1, api_access_enabled: true, tool_access: ['research'], approved_hours_per_week: 20,
        hourly_rate_usd: 50, password_hash: '$2b$10$secret',
      },
      {
        id: 12, name: 'EmptyTeam Lead', username: 'emptyteamlead', email: 'emptyteam@romega.test',
        role: 'lead', team: '', job_title: 'Special Lead', member_code: 'RS-012',
        is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 20,
        hourly_rate_usd: 50, password_hash: '$2b$10$secret',
      },
      {
        id: 20, name: 'Eng IC', username: 'engic', email: 'engic@romega.test',
        role: 'ic', team: 'Engineering', job_title: 'Developer', member_code: 'RS-020',
        is_active: 1, api_access_enabled: true, tool_access: ['sales'], approved_hours_per_week: 25,
        hourly_rate_usd: 35, password_hash: '$2b$10$secret',
      },
      {
        id: 21, name: 'Design Intern', username: 'intern1', email: 'intern@romega.test',
        role: 'intern', team: 'Design', job_title: 'Intern', member_code: 'RS-021',
        is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 15,
        hourly_rate_usd: 10, password_hash: '$2b$10$secret',
      },
      {
        id: 22, name: 'NoTeam Peer', username: 'noteampeer', email: 'noteampeer@romega.test',
        role: 'ic', team: null, job_title: 'Contractor', member_code: 'RS-022',
        is_active: 1, api_access_enabled: false, tool_access: [], approved_hours_per_week: 15,
        hourly_rate_usd: 30, password_hash: '$2b$10$secret',
      },
      {
        id: 23, name: 'EmptyTeam Peer', username: 'emptyteampeer', email: 'emptyteampeer@romega.test',
        role: 'ic', team: '', job_title: 'Contractor', member_code: 'RS-023',
        is_active: 1, api_access_enabled: false, tool_access: [], approved_hours_per_week: 15,
        hourly_rate_usd: 30, password_hash: '$2b$10$secret',
      },
      {
        id: 24, name: 'Inactive Eng', username: 'inactiveeng', email: 'inactive@romega.test',
        role: 'ic', team: 'Engineering', job_title: 'Former Dev', member_code: 'RS-024',
        is_active: 0, api_access_enabled: true, tool_access: [], approved_hours_per_week: 15,
        hourly_rate_usd: 30, password_hash: '$2b$10$secret',
      },
    ],
    user_reporting: [
      { id: 1, user_id: 20, reports_to_user_id: 10, is_hidden: false }, // Eng IC (20) reports to Eng Lead (10)
      { id: 2, user_id: 24, reports_to_user_id: 11, is_hidden: false }, // Inactive Eng (24) reports to NoTeam Lead (11)
    ],
    user_secondary_leads: [
      { user_id: 21, also_reports_to_user_id: 1 }, // Non-empty secondary lead link under Founder
    ],
    projects: [
      { id: 1, identifier: 'ALPHA', name: 'Alpha Portal', archived: 0, created_at: ts, updated_at: ts },
      { id: 2, identifier: 'BETA', name: 'Beta Secret', archived: 0, created_at: ts, updated_at: ts },
      { id: 3, identifier: 'ARCH', name: 'Archived Old', archived: 1, created_at: ts, updated_at: ts },
    ],
    project_members: [
      { id: 1, project_id: 1, user_id: 10 }, // Eng Lead (10) is ONLY in Project 1
    ],
    project_states: [
      { id: 11, project_id: 1, name: 'Todo', group: 'unstarted', sequence: 1 },
      { id: 12, project_id: 2, name: 'Secret Todo', group: 'unstarted', sequence: 1 },
      { id: 13, project_id: 3, name: 'Archived Todo', group: 'unstarted', sequence: 1 },
    ],
    bot_api_work_items: [
      {
        id: 101, project_id: 1, sequence_id: 1, name: 'Alpha Task', state_id: 11,
        state_name: 'Todo', priority: 'high', target_date: today, description: '<p>Alpha</p>',
        archived: 0, updated_at: ts, updated_at_ts: tsIso,
      },
      {
        id: 202, project_id: 2, sequence_id: 1, name: 'Beta Task', state_id: 12,
        state_name: 'Secret Todo', priority: 'urgent', target_date: today, description: '<p>Beta</p>',
        archived: 0, updated_at: ts, updated_at_ts: tsIso,
      },
      {
        id: 303, project_id: 3, sequence_id: 1, name: 'Archived Task', state_id: 13,
        state_name: 'Archived Todo', priority: 'low', target_date: today, description: '<p>Old</p>',
        archived: 0, updated_at: ts, updated_at_ts: tsIso,
      },
    ],
    work_items: [
      {
        id: 101, project_id: 1, sequence_id: 1, name: 'Alpha Task', state_id: 11,
        priority: 'high', target_date: today, description: '<p>Alpha</p>',
        archived: 0, updated_at: ts,
      },
      {
        id: 202, project_id: 2, sequence_id: 1, name: 'Beta Task', state_id: 12,
        priority: 'urgent', target_date: today, description: '<p>Beta</p>',
        archived: 0, updated_at: ts,
      },
      {
        id: 303, project_id: 3, sequence_id: 1, name: 'Archived Task', state_id: 13,
        priority: 'low', target_date: today, description: '<p>Old</p>',
        archived: 0, updated_at: ts,
      },
    ],
    work_item_assignees: [
      { id: 1, work_item_id: 101, user_id: 10 },
      { id: 2, work_item_id: 202, user_id: 4 },
    ],
    work_item_links: [
      { id: 1, work_item_id: 101, title: 'Alpha Spec', url: 'https://example.invalid/spec' },
    ],
    work_item_labels: [],
    labels: [],
    work_item_comments: [
      { id: 1, work_item_id: 101, user_id: 10, body: 'Alpha comment', deleted_at: null, created_at: ts, updated_at: ts },
    ],
    bot_api_work_item_comments: [
      {
        id: 1, work_item_id: 101, author_id: 10, author_name: 'Eng Lead',
        body: 'Alpha comment', deleted_at: null, created_at: ts, updated_at: ts, updated_at_ts: tsIso,
      },
      {
        id: 2, work_item_id: 202, author_id: 4, author_name: 'Admin User',
        body: 'Beta comment', deleted_at: null, created_at: ts, updated_at: ts, updated_at_ts: tsIso,
      },
    ],
    work_item_activity: [
      {
        id: 1, work_item_id: 101, actor_id: 10, action: 'state_changed',
        from_value: '11', to_value: '12', created_at: ts,
      },
    ],
    bot_api_work_item_activity: [
      {
        id: 1, work_item_id: 101, actor_id: 10, actor_name: 'Eng Lead',
        action: 'state_changed', from_value: '11', to_value: '12',
        created_at: ts, created_at_ts: tsIso,
      },
      {
        id: 2, work_item_id: 202, actor_id: 4, actor_name: 'Admin User',
        action: 'created', from_value: null, to_value: null,
        created_at: ts, created_at_ts: tsIso,
      },
    ],
    attendance: [
      {
        id: 1, user_id: 10, week_start: monday,
        monday_status: 'present', tuesday_status: 'wfh', wednesday_status: 'present',
        thursday_status: 'present', friday_status: 'present', saturday_status: null, sunday_status: null,
        notes: 'Eng Lead note', submitted_at: ts, edited_by: null, edited_at: null,
      },
      {
        id: 2, user_id: 20, week_start: monday,
        monday_status: 'present', tuesday_status: 'present', wednesday_status: 'present',
        thursday_status: 'present', friday_status: 'present', saturday_status: null, sunday_status: null,
        notes: 'Eng IC note', submitted_at: ts, edited_by: null, edited_at: null,
      },
      {
        id: 3, user_id: 21, week_start: monday,
        monday_status: 'present', tuesday_status: 'present', wednesday_status: 'present',
        thursday_status: 'present', friday_status: 'present', saturday_status: null, sunday_status: null,
        notes: 'Intern outside tree', submitted_at: ts, edited_by: null, edited_at: null,
      },
    ],
    timesheets: [
      { id: 1, user_id: 10, date: today, duration_seconds: 3600, clocked_in_at: ts, clocked_out_at: ts },
      { id: 2, user_id: 20, date: today, duration_seconds: 7200, clocked_in_at: ts, clocked_out_at: ts },
    ],
    overtime_requests: [],
    timesheet_edit_requests: [
      {
        id: 50, user_id: 20, timesheet_id: 2, date: today,
        current_clock_in: '09:00', current_clock_out: '17:00',
        requested_clock_in: '08:30', requested_clock_out: '17:00',
        reason: 'Early call', document_name: null, document_path: 'private/doc.pdf',
        status: 'pending', requested_at: ts, decided_by: null, decided_at: null,
        decision_comment: null, stage: 'supervisor', supervisor_id: 10,
        supervisor_decision: null, supervisor_note: null, supervisor_decided_at: null,
      },
      {
        id: 51, user_id: 21, timesheet_id: 99, date: today,
        current_clock_in: '09:00', current_clock_out: '17:00',
        requested_clock_in: '08:00', requested_clock_out: '17:00',
        reason: 'Other team edit', document_name: null, document_path: null,
        status: 'pending', requested_at: ts, decided_by: null, decided_at: null,
        decision_comment: null, stage: 'supervisor', supervisor_id: 4,
        supervisor_decision: null, supervisor_note: null, supervisor_decided_at: null,
      },
    ],
    weekly_reports: [
      {
        id: 1, user_id: 10, week_start: monday,
        client_engagements: '["Client A"]', risks: '[]', ideas: 'Eng Lead idea', meetings: '[]',
        submitted_at: ts, updated_at: ts,
      },
      {
        id: 2, user_id: 20, week_start: monday,
        client_engagements: '["Client B"]', risks: '[]', ideas: 'Eng IC idea', meetings: '[]',
        submitted_at: ts, updated_at: ts,
      },
      {
        id: 3, user_id: 11, week_start: monday,
        client_engagements: '["NoTeam Lead work"]', risks: '[]', ideas: 'Lead 11 idea', meetings: '[]',
        submitted_at: ts, updated_at: ts,
      },
      {
        id: 4, user_id: 22, week_start: monday,
        client_engagements: '["NoTeam Peer work"]', risks: '[]', ideas: 'Peer 22 idea', meetings: '[]',
        submitted_at: ts, updated_at: ts,
      },
      {
        id: 5, user_id: 12, week_start: monday,
        client_engagements: '["EmptyTeam Lead work"]', risks: '[]', ideas: 'Lead 12 idea', meetings: '[]',
        submitted_at: ts, updated_at: ts,
      },
      {
        id: 6, user_id: 23, week_start: monday,
        client_engagements: '["EmptyTeam Peer work"]', risks: '[]', ideas: 'Peer 23 idea', meetings: '[]',
        submitted_at: ts, updated_at: ts,
      },
      {
        id: 7, user_id: 21, week_start: monday,
        client_engagements: '["Design Intern work"]', risks: '[]', ideas: 'Intern idea', meetings: '[]',
        submitted_at: ts, updated_at: ts,
      },
    ],
    candidates: [
      {
        id: 1, application_code: 'APP-1', full_name: 'Alice Applicant', email: 'alice@example.invalid',
        phone: '555-0100', position: 'Engineer', position_id: 1, source: 'LinkedIn',
        status: 'screening', rating: 4, notes: 'Strong candidate', linkedin_url: 'https://linkedin.com/in/alice',
        location: 'Manila', website: 'https://alice.example.invalid', summary: 'Summary',
        skills: ['TypeScript'], experience: [], education: [], certifications: [], languages: ['English'],
        parsed_at: ts, assigned_to: 10, created_by: 4, is_public_talent: false, consent_status: 'granted',
        consent_token: 'SECRET_CONSENT_TOKEN', consent_agreed_ip: '203.0.113.1', resume_url: 'https://private.bucket/resume.pdf',
        created_at: ts, updated_at: ts,
      },
    ],
    positions: [
      {
        id: 1, job_title: 'Senior Engineer', slug: 'senior-engineer', location: 'Remote',
        job_description: 'Build portal APIs', is_open: true, placement_type: 'internal',
        compensation: 'Competitive', employment_type: 'full_time', openings: 2,
        created_by: 4, created_at: ts, updated_at: ts, client: 'LEGACY_CLIENT',
      },
    ],
    onboarders: [
      {
        id: 1, candidate_id: 1, user_id: 20, full_name: 'Alice Onboarder',
        personal_email: 'alice.p@example.invalid', romega_email: 'alice@romega.test',
        phone: '555-0101', onboarder_type: 'contractor', role_title: 'Developer',
        team: 'Engineering', direct_supervisor: 'Eng Lead', direct_supervisor_id: 10,
        onboarding_lead: 'Admin User', onboarding_lead_id: 4, onboarding_session_id: 1,
        meeting_availability: 'Mon AM', onboarding_form_submitted_at: ts, status: 'in_progress',
        sow_sent_at: ts, sow_signed_at: ts, teams_installed_at: ts, gmail_created_at: null,
        signature_set_at: null, jibble_invited_at: null, wise_setup_at: null,
        group_chats_joined_at: null, orientation_done_at: null, start_date: today,
        notes: 'Ready for Day 1', created_at: ts, updated_at: ts,
        onboarding_form_token_hash: 'SECRET_FORM_HASH',
        contractor_payment_details: { hourly_rate: 40, wise_tag: '@alice_secret', bank_account_number: '999888' },
      },
    ],
    onboarding_sessions: [
      { id: 1, session_date: today, status: 'scheduled' },
    ],
    leads: [
      {
        id: 1, name: 'Acme Lead', email: 'lead@acme.invalid', company: 'Acme Corp',
        stage: 'qualified', value: 12000, notes: 'Follow up Friday', assigned_to: 10,
        created_at: ts, updated_at: ts,
      },
    ],
    status_drafts: [
      {
        id: 1, week_start: monday, stats: { tasks_done: 5 }, draft: 'Weekly PM draft',
        model: 'gemini-2.5-flash', tokens_in: 100, tokens_out: 200, generated_at: ts, generated_by: 10,
      },
    ],
    briefings: [
      {
        id: 1, date: today, stats: { open_leads: 3 }, narrative: 'CEO daily briefing',
        model: 'gemini-2.5-flash', tokens_in: 150, tokens_out: 250, generated_at: ts, generated_by: 2,
      },
    ],
    content_drafts: [
      {
        id: 1, source_title: 'Launch Post', source_type: 'blog', source_content: 'Draft content',
        outputs: { newsletter_html: '<p>Newsletter</p>' }, model: 'gemini-2.5-flash',
        tokens_in: 80, tokens_out: 160, created_at: ts, created_by: 4,
      },
    ],
    research_posts: [
      {
        id: 1, title: 'AI Safety', slug: 'ai-safety', summary: 'Summary text',
        cover_image_path: null, body_html: '<p>Published research</p>', published: true,
        published_at: ts, author_id: 11, author_name: 'NoTeam Lead', created_at: ts, updated_at: ts,
      },
    ],
    presence_pings: [],
    lms_courses: [],
    lms_lessons: [],
    lms_course_assignments: [],
    lms_lesson_completions: [],
  };
}

function rowToObj(cols: string[], row: unknown[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  cols.forEach((col, i) => {
    obj[col] = row[i];
  });
  return obj;
}

beforeEach(() => {
  vi.restoreAllMocks();
  process.env.BOT_API_KEY_PEPPER = randomBytes(32).toString('base64url');
});

describe('Phase 2 live account visibility resolver & scope boundaries', () => {
  // [AC-11 | SPEC-portal-api-phase2 | FR-005 | FR-006]
  it.each([
    ['founder', 1, 'Founder'],
    ['ceo', 2, 'Founder'],
    ['owner', 3, 'Admin'],
    ['admin', 4, 'Admin'],
  ])('normalizes active %s role to admin visibility with all non-pay tools (%s)', async (rawRole, userId, expectedDisplay) => {
    const tables = buildBaseTables();
    const { token, key } = mintPortalKey(userId);
    tables.api_keys.push(key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);

    const { GET: getMe } = await import('@/app/api/bot/v1/me/route');
    const { GET: getProjects } = await import('@/app/api/bot/v1/projects/route');
    const { GET: getAdminOverview } = await import('@/app/api/bot/v1/admin/overview/route');
    const { GET: getSales } = await import('@/app/api/bot/v1/sales/leads/route');

    const headers = { Authorization: `Bearer ${token}` };
    const meRes = await getMe(new Request('http://local/api/bot/v1/me', { headers }));
    expect(meRes.status).toBe(200);
    const meBody = await meRes.json();
    expect(meBody.data.account).toMatchObject({
      id: userId,
      role: 'admin',
      role_display: expectedDisplay,
      is_admin: true,
      has_time_approvals: true,
    });
    for (const tool of [
      'dashboard', 'projects', 'tasks', 'attendance', 'time_approvals', 'weekly_reports',
      'recruiting', 'onboarding', 'sales', 'pm', 'ceo', 'marketing', 'research', 'admin_overview',
    ]) {
      expect(meBody.data.account.visible_tools).toContain(tool);
    }

    const projRes = await getProjects(new Request('http://local/api/bot/v1/projects', { headers }));
    expect(projRes.status).toBe(200);
    const projBody = await projRes.json();
    const projIds = projBody.data.rows.map((r: unknown[]) => rowToObj(projBody.data.cols, r).id);
    expect(projIds.sort()).toEqual([1, 2]); // Archived project 3 excluded, both active projects 1 & 2 included

    expect((await getAdminOverview(new Request('http://local/api/bot/v1/admin/overview', { headers }))).status).toBe(200);
    expect((await getSales(new Request('http://local/api/bot/v1/sales/leads', { headers }))).status).toBe(200);
  });

  // [AC-12 | AC-16 | SPEC-portal-api-phase2 | FR-006 | FR-007]
  it('resolves lead with partial tool_access, project membership, and active direct reports', async () => {
    const tables = buildBaseTables();
    const { token, key } = mintPortalKey(10); // Eng Lead: tool_access=['sales','pm'], project 1, direct report 20
    tables.api_keys.push(key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);

    const { GET: getMe } = await import('@/app/api/bot/v1/me/route');
    const { GET: getSales } = await import('@/app/api/bot/v1/sales/leads/route');
    const { GET: getPm } = await import('@/app/api/bot/v1/pm/status-drafts/route');
    const { GET: getTimeApprovals } = await import('@/app/api/bot/v1/time-approvals/route');
    const { GET: getRecruiting } = await import('@/app/api/bot/v1/recruiting/candidates/route');
    const { GET: getOnboarding } = await import('@/app/api/bot/v1/onboarding/onboarders/route');
    const { GET: getCeo } = await import('@/app/api/bot/v1/ceo/briefings/route');
    const { GET: getMarketing } = await import('@/app/api/bot/v1/marketing/content-drafts/route');
    const { GET: getResearch } = await import('@/app/api/bot/v1/research/posts/route');
    const { GET: getAdminOverview } = await import('@/app/api/bot/v1/admin/overview/route');

    const headers = { Authorization: `Bearer ${token}` };
    const meRes = await getMe(new Request('http://local/api/bot/v1/me', { headers }));
    expect(meRes.status).toBe(200);
    const meBody = await meRes.json();
    expect(meBody.data.account.role).toBe('lead');
    expect(meBody.data.account.is_admin).toBe(false);
    expect(meBody.data.account.has_time_approvals).toBe(true);
    for (const allowed of ['dashboard', 'projects', 'tasks', 'attendance', 'time_approvals', 'weekly_reports', 'sales', 'pm']) {
      expect(meBody.data.account.visible_tools).toContain(allowed);
    }
    for (const denied of ['recruiting', 'onboarding', 'ceo', 'marketing', 'research', 'admin_overview']) {
      expect(meBody.data.account.visible_tools).not.toContain(denied);
    }

    expect((await getSales(new Request('http://local/api/bot/v1/sales/leads', { headers }))).status).toBe(200);
    expect((await getPm(new Request('http://local/api/bot/v1/pm/status-drafts', { headers }))).status).toBe(200);

    const taRes = await getTimeApprovals(new Request('http://local/api/bot/v1/time-approvals', { headers }));
    expect(taRes.status).toBe(200);
    const taBody = await taRes.json();
    const taIds = taBody.data.rows.map((r: unknown[]) => rowToObj(taBody.data.cols, r).id);
    expect(taIds).toEqual([50]); // Only supervisor_id=10 or user_id=10, never id=51 (supervisor_id=4)

    for (const [fn, path] of [
      [getRecruiting, '/api/bot/v1/recruiting/candidates'],
      [getOnboarding, '/api/bot/v1/onboarding/onboarders'],
      [getCeo, '/api/bot/v1/ceo/briefings'],
      [getMarketing, '/api/bot/v1/marketing/content-drafts'],
      [getResearch, '/api/bot/v1/research/posts'],
      [getAdminOverview, '/api/bot/v1/admin/overview'],
    ] as const) {
      const deniedRes = await fn(new Request(`http://local${path}`, { headers }));
      expect(deniedRes.status).toBe(403);
      expect((await deniedRes.json()).error.code).toBe('tool_denied');
    }
  });

  // [AC-12 | AC-16 | SPEC-portal-api-phase2 | FR-007]
  it('denies time-approvals for a lead with zero active direct reports (ignoring inactive reports)', async () => {
    const tables = buildBaseTables();
    // User 11 (NoTeam Lead) only has inactive user 24 in user_reporting -> hasDirectReports must be false
    const { token, key } = mintPortalKey(11);
    tables.api_keys.push(key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);

    const { GET: getMe } = await import('@/app/api/bot/v1/me/route');
    const { GET: getTimeApprovals } = await import('@/app/api/bot/v1/time-approvals/route');
    const headers = { Authorization: `Bearer ${token}` };

    const meRes = await getMe(new Request('http://local/api/bot/v1/me', { headers }));
    expect(meRes.status).toBe(200);
    const meBody = await meRes.json();
    expect(meBody.data.account.has_time_approvals).toBe(false);
    expect(meBody.data.account.visible_tools).not.toContain('time_approvals');

    const taRes = await getTimeApprovals(new Request('http://local/api/bot/v1/time-approvals', { headers }));
    expect(taRes.status).toBe(403);
    expect((await taRes.json()).error.code).toBe('tool_denied');
  });

  // [AC-12 | SPEC-portal-api-phase2 | FR-007 | FR-012]
  it('scopes lead weekly-reports and attendance to team / reporting tree, and scopes null or empty team strictly to self', async () => {
    const tables = buildBaseTables();
    const kEng = mintPortalKey(10); // Engineering team, reports_to: [20]
    const kNullTeam = mintPortalKey(11); // team: null (must NOT see user 22 whose team is also null)
    const kEmptyTeam = mintPortalKey(12); // team: '' (must NOT see user 23 whose team is also '')
    tables.api_keys.push(kEng.key, kNullTeam.key, kEmptyTeam.key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);

    const { GET: getWeeklyReports } = await import('@/app/api/bot/v1/weekly-reports/route');
    const { GET: getAttendance } = await import('@/app/api/bot/v1/attendance/route');

    // Engineering lead sees active Engineering team members (10, 20), NOT inactive 24 or Design 21
    const wrEng = await getWeeklyReports(new Request('http://local/api/bot/v1/weekly-reports', {
      headers: { Authorization: `Bearer ${kEng.token}` },
    }));
    expect(wrEng.status).toBe(200);
    const wrEngBody = await wrEng.json();
    const wrEngUserIds = wrEngBody.data.rows.map((r: unknown[]) => rowToObj(wrEngBody.data.cols, r).user_id);
    expect(wrEngUserIds.sort((a: number, b: number) => a - b)).toEqual([10, 20]);

    // Attendance for Engineering lead sees self (10) + reporting tree (20), NOT 21
    const attEng = await getAttendance(new Request('http://local/api/bot/v1/attendance', {
      headers: { Authorization: `Bearer ${kEng.token}` },
    }));
    expect(attEng.status).toBe(200);
    const attEngBody = await attEng.json();
    const attEngUserIds = attEngBody.data.rows.map((r: unknown[]) => rowToObj(attEngBody.data.cols, r).user_id);
    expect(attEngUserIds.sort((a: number, b: number) => a - b)).toEqual([10, 20]);

    // Lead with team === null sees strictly self (11), never peer 22 with team === null
    const wrNull = await getWeeklyReports(new Request('http://local/api/bot/v1/weekly-reports', {
      headers: { Authorization: `Bearer ${kNullTeam.token}` },
    }));
    expect(wrNull.status).toBe(200);
    const wrNullBody = await wrNull.json();
    expect(wrNullBody.data.rows.map((r: unknown[]) => rowToObj(wrNullBody.data.cols, r).user_id)).toEqual([11]);

    // Lead with team === '' sees strictly self (12), never peer 23 with team === ''
    const wrEmpty = await getWeeklyReports(new Request('http://local/api/bot/v1/weekly-reports', {
      headers: { Authorization: `Bearer ${kEmptyTeam.token}` },
    }));
    expect(wrEmpty.status).toBe(200);
    const wrEmptyBody = await wrEmpty.json();
    expect(wrEmptyBody.data.rows.map((r: unknown[]) => rowToObj(wrEmptyBody.data.cols, r).user_id)).toEqual([12]);
  });

  // [AC-12 | AC-17 | SPEC-portal-api-phase2 | FR-007 | FR-009 | FR-012]
  it('scopes lead dashboard to visible projects and team/reporting tree, includes user_secondary_leads, and excludes is_hidden users', async () => {
    const ts = '2026-10-16 15:46:18.387301+00';
    const monday = currentPhtMonday();
    const tables = buildBaseTables();
    tables.users.push(
      {
        id: 25, name: 'Hidden Report', username: 'hidden25', email: 'hidden25@romega.test',
        role: 'ic', team: 'Design', job_title: 'Designer', member_code: 'RS-025',
        is_active: 1, api_access_enabled: false, tool_access: [], approved_hours_per_week: 20,
        hourly_rate_usd: 30, password_hash: '$2b$10$secret',
      },
      {
        id: 26, name: 'Secondary Report', username: 'sec26', email: 'sec26@romega.test',
        role: 'ic', team: 'Design', job_title: 'Designer', member_code: 'RS-026',
        is_active: 1, api_access_enabled: false, tool_access: [], approved_hours_per_week: 20,
        hourly_rate_usd: 30, password_hash: '$2b$10$secret',
      },
    );
    tables.user_reporting.push({ id: 3, user_id: 25, reports_to_user_id: 10, is_hidden: true });
    tables.user_secondary_leads.push({ user_id: 26, also_reports_to_user_id: 10 });
    tables.attendance.push(
      {
        id: 4, user_id: 25, week_start: monday,
        monday_status: 'present', tuesday_status: 'present', wednesday_status: 'present',
        thursday_status: 'present', friday_status: 'present', saturday_status: null, sunday_status: null,
        notes: 'Hidden user attendance', submitted_at: ts, edited_by: null, edited_at: null,
      },
      {
        id: 5, user_id: 26, week_start: monday,
        monday_status: 'wfh', tuesday_status: 'wfh', wednesday_status: 'wfh',
        thursday_status: 'wfh', friday_status: 'wfh', saturday_status: null, sunday_status: null,
        notes: 'Secondary report attendance', submitted_at: ts, edited_by: null, edited_at: null,
      },
    );

    const kEng = mintPortalKey(10); // project 1, team Engineering, primary report 20, secondary report 26, hidden 25
    const kNullTeam = mintPortalKey(11); // visibleProjectIds = [], team: null
    const kEmptyTeam = mintPortalKey(12); // visibleProjectIds = [], team: ''
    tables.api_keys.push(kEng.key, kNullTeam.key, kEmptyTeam.key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);

    const { GET: getDashboard } = await import('@/app/api/bot/v1/dashboard/route');
    const { GET: getAttendance } = await import('@/app/api/bot/v1/attendance/route');

    // 1. Attendance for Eng Lead includes secondary-lead subordinate (26) while excluding is_hidden: true user (25) and unrelated 21
    const attRes = await getAttendance(new Request('http://local/api/bot/v1/attendance', {
      headers: { Authorization: `Bearer ${kEng.token}` },
    }));
    expect(attRes.status).toBe(200);
    const attBody = await attRes.json();
    const attUserIds = attBody.data.rows.map((r: unknown[]) => rowToObj(attBody.data.cols, r).user_id);
    expect(attUserIds.sort((a: number, b: number) => a - b)).toEqual([10, 20, 26]);
    expect(attUserIds).not.toContain(25);

    // 2. Dashboard for Eng Lead filters projects to visibleProjectIds=[1] and counts team/reporting tree
    const d10 = await getDashboard(new Request('http://local/api/bot/v1/dashboard', {
      headers: { Authorization: `Bearer ${kEng.token}` },
    }));
    expect(d10.status).toBe(200);
    const d10Body = await d10.json();
    expect(d10Body.data.workspace_priorities.active_projects).toBe(1);
    expect(d10Body.data.project_health.map((p: { id: number }) => p.id)).toEqual([1]);
    expect(d10Body.data.attendance_today.total).toBe(3); // 10, 20, 26 (25 excluded)
    expect(d10Body.data.attendance_today.present).toBeGreaterThanOrEqual(0);
    expect(d10Body.data.attendance_today.present).toBeLessThanOrEqual(3);
    expect(d10Body.data.reports_summary).toEqual({ submitted: 2, total: 2 }); // Engineering team: 10, 20
    const d10Json = JSON.stringify(d10Body.data);
    expect(d10Json).not.toContain('Beta Task');
    expect(d10Json).not.toContain('Beta Secret');
    expect(d10Json).not.toContain('Archived Task');

    // 3. Dashboard for leads with empty visibleProjectIds=[] and team=null or team=''
    for (const tok of [kNullTeam.token, kEmptyTeam.token]) {
      const dRes = await getDashboard(new Request('http://local/api/bot/v1/dashboard', {
        headers: { Authorization: `Bearer ${tok}` },
      }));
      expect(dRes.status).toBe(200);
      const dBody = await dRes.json();
      expect(dBody.data.project_health).toEqual([]);
      expect(dBody.data.my_tasks).toEqual([]);
      expect(dBody.data.upcoming_deadlines).toEqual([]);
      expect(dBody.data.blockers).toEqual([]);
      expect(dBody.data.recent_activity).toEqual([]);
      expect(dBody.data.workspace_priorities).toEqual({
        open_tasks: 0,
        active_blockers: 0,
        due_in_14_days: 0,
        active_projects: 0,
      });
      expect(dBody.data.attendance_today).toEqual({ present: 0, total: 1 });
      expect(dBody.data.reports_summary).toEqual({ submitted: 1, total: 1 });
    }
  });

  // [AC-17 | SPEC-portal-api-phase2 | FR-009 | FR-010]
  it('scopes lead projects and tasks strictly to project_members and returns uniform 404 on foreign or archived IDs', async () => {
    const tables = buildBaseTables();
    const { token, key } = mintPortalKey(10); // Member of project 1 only
    tables.api_keys.push(key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);

    const { GET: getProjects } = await import('@/app/api/bot/v1/projects/route');
    const { GET: getStates } = await import('@/app/api/bot/v1/projects/[id]/states/route');
    const { GET: getTasks } = await import('@/app/api/bot/v1/tasks/route');
    const { GET: getTask } = await import('@/app/api/bot/v1/tasks/[id]/route');

    const headers = { Authorization: `Bearer ${token}` };
    const pRes = await getProjects(new Request('http://local/api/bot/v1/projects', { headers }));
    expect(pRes.status).toBe(200);
    const pBody = await pRes.json();
    expect(pBody.data.rows.map((r: unknown[]) => rowToObj(pBody.data.cols, r).id)).toEqual([1]);

    const t1Res = await getTasks(new Request('http://local/api/bot/v1/tasks?project=1', { headers }));
    expect(t1Res.status).toBe(200);
    const t1Body = await t1Res.json();
    expect(t1Body.data.rows.map((r: unknown[]) => rowToObj(t1Body.data.cols, r).id)).toEqual([101]);

    const t2Res = await getTasks(new Request('http://local/api/bot/v1/tasks?project=2', { headers }));
    expect(t2Res.status).toBe(404);
    expect((await t2Res.json()).error.code).toBe('not_found');

    const s2 = await getStates(new Request('http://local/api/bot/v1/projects/2/states', { headers }), { params: Promise.resolve({ id: '2' }) });
    const s3 = await getStates(new Request('http://local/api/bot/v1/projects/3/states', { headers }), { params: Promise.resolve({ id: '3' }) });
    const k202 = await getTask(new Request('http://local/api/bot/v1/tasks/202', { headers }), { params: Promise.resolve({ id: '202' }) });
    const k999 = await getTask(new Request('http://local/api/bot/v1/tasks/999999', { headers }), { params: Promise.resolve({ id: '999999' }) });

    for (const res of [s2, s3, k202, k999]) {
      expect(res.status).toBe(404);
      expect((await res.json()).error).toEqual({ code: 'not_found', msg: expect.any(String) });
    }
  });

  // [AC-13 | SPEC-portal-api-phase2 | FR-008 | NFR-003]
  it.each([
    ['ineligible ic role', { role: 'ic' }],
    ['ineligible intern role', { role: 'intern' }],
    ['inactive user (is_active: 0)', { is_active: 0 }],
    ['blocked user (api_access_enabled: false)', { api_access_enabled: false }],
  ])('immediately denies %s with 403 access_disabled on next request with zero auth cache', async (_label, mutation) => {
    const tables = buildBaseTables();
    const { token, key } = mintPortalKey(10); // starts as active Eng Lead
    tables.api_keys.push(key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);

    const { GET: getSales } = await import('@/app/api/bot/v1/sales/leads/route');
    const headers = { Authorization: `Bearer ${token}` };

    const first = await getSales(new Request('http://local/api/bot/v1/sales/leads', { headers }));
    expect(first.status).toBe(200);

    // Mutate user row live in DB without touching api_keys
    const ownerRow = tables.users.find(u => u.id === 10)!;
    Object.assign(ownerRow, mutation);

    const second = await getSales(new Request('http://local/api/bot/v1/sales/leads', { headers }));
    expect(second.status).toBe(403);
    expect((await second.json()).error.code).toBe('access_disabled');
  });

  // [AC-3 | SPEC-portal-api-phase2 | FR-008]
  it('returns 401 unauthorized when portal:read key references a missing user row', async () => {
    const tables = buildBaseTables();
    const { token, key } = mintPortalKey(9999);
    tables.api_keys.push(key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);

    const { GET: getMe } = await import('@/app/api/bot/v1/me/route');
    const res = await getMe(new Request('http://local/api/bot/v1/me', { headers: { Authorization: `Bearer ${token}` } }));
    expect(res.status).toBe(401);
    expect((await res.json()).error).toEqual({ code: 'unauthorized', msg: 'Invalid credentials' });
  });

  // [AC-5 | SPEC-portal-api-phase2 | FR-005]
  it('fails closed with 503 unavailable when visibility DB query errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const tables = buildBaseTables();
    const { token, key } = mintPortalKey(10);
    tables.api_keys.push(key);
    const dbMock = createRelationalMockDb(tables, {
      failOnTable: table => (table === 'user_reporting' ? { message: 'db timeout' } : null),
    });
    mockCreateAdminClient.mockReturnValue(dbMock.db);

    const { GET: getMe } = await import('@/app/api/bot/v1/me/route');
    const res = await getMe(new Request('http://local/api/bot/v1/me', { headers: { Authorization: `Bearer ${token}` } }));
    expect(res.status).toBe(503);
    expect((await res.json()).error).toEqual({ code: 'unavailable', msg: 'Service unavailable' });
  });

  // [AC-14 | AC-15 | SPEC-portal-api-phase2 | FR-005 | FR-009]
  it('preserves Phase 1 tasks:read key without user lookup on Phase 1 routes and rejects all 13 Phase 2 routes with 403 scope_denied', async () => {
    const tables = buildBaseTables();
    const { token, key } = mintPortalKey(null, ['tasks:read'], [1]);
    tables.api_keys.push(key);
    const dbMock = createRelationalMockDb(tables);
    mockCreateAdminClient.mockReturnValue(dbMock.db);

    const headers = { Authorization: `Bearer ${token}` };
    const { GET: getMe } = await import('@/app/api/bot/v1/me/route');
    const { GET: getProjects } = await import('@/app/api/bot/v1/projects/route');
    const { GET: getStates } = await import('@/app/api/bot/v1/projects/[id]/states/route');
    const { GET: getTasks } = await import('@/app/api/bot/v1/tasks/route');
    const { GET: getTask } = await import('@/app/api/bot/v1/tasks/[id]/route');
    const { GET: getComments } = await import('@/app/api/bot/v1/tasks/[id]/comments/route');
    const { GET: getActivity } = await import('@/app/api/bot/v1/tasks/[id]/activity/route');

    const meRes = await getMe(new Request('http://local/api/bot/v1/me', { headers }));
    expect(meRes.status).toBe(200);
    const meBody = await meRes.json();
    expect(meBody.data.scopes).toEqual(['tasks:read']);
    expect(meBody.data.project_ids).toEqual([1]);
    expect(meBody.data.account).toBeUndefined();
    expect(dbMock.calls.some(c => c.table === 'users')).toBe(false);

    const pRes = await getProjects(new Request('http://local/api/bot/v1/projects', { headers }));
    expect(pRes.status).toBe(200);
    const pBody = await pRes.json();
    expect(pBody.data.rows.map((r: unknown[]) => rowToObj(pBody.data.cols, r).id)).toEqual([1]);

    const sRes = await getStates(new Request('http://local/api/bot/v1/projects/1/states', { headers }), { params: Promise.resolve({ id: '1' }) });
    expect(sRes.status).toBe(200);
    const sBody = await sRes.json();
    expect(sBody.data.rows.map((r: unknown[]) => rowToObj(sBody.data.cols, r).id)).toEqual([11]);

    const tRes = await getTasks(new Request('http://local/api/bot/v1/tasks?project=1', { headers }));
    expect(tRes.status).toBe(200);
    const tBody = await tRes.json();
    expect(tBody.data.rows.map((r: unknown[]) => rowToObj(tBody.data.cols, r).id)).toEqual([101]);

    const tdRes = await getTask(new Request('http://local/api/bot/v1/tasks/101', { headers }), { params: Promise.resolve({ id: '101' }) });
    expect(tdRes.status).toBe(200);
    const tdBody = await tdRes.json();
    expect(tdBody.data.id).toBe(101);

    const cRes = await getComments(new Request('http://local/api/bot/v1/tasks/101/comments', { headers }), { params: Promise.resolve({ id: '101' }) });
    expect(cRes.status).toBe(200);
    const cBody = await cRes.json();
    expect(cBody.data.rows.length).toBe(1);
    const commentObj = rowToObj(cBody.data.cols, cBody.data.rows[0]);
    expect(commentObj).toMatchObject({ id: 1, author_name: 'Eng Lead', body: 'Alpha comment' });

    const aRes = await getActivity(new Request('http://local/api/bot/v1/tasks/101/activity', { headers }), { params: Promise.resolve({ id: '101' }) });
    expect(aRes.status).toBe(200);
    const aBody = await aRes.json();
    expect(aBody.data.rows.length).toBe(1);
    const activityObj = rowToObj(aBody.data.cols, aBody.data.rows[0]);
    expect(activityObj).toMatchObject({
      actor_name: 'Eng Lead',
      action: 'state_changed',
      from: '11',
      to: '12',
    });

    const phase2Routes = [
      ['/api/bot/v1/dashboard', (await import('@/app/api/bot/v1/dashboard/route')).GET],
      ['/api/bot/v1/attendance', (await import('@/app/api/bot/v1/attendance/route')).GET],
      ['/api/bot/v1/time-approvals', (await import('@/app/api/bot/v1/time-approvals/route')).GET],
      ['/api/bot/v1/weekly-reports', (await import('@/app/api/bot/v1/weekly-reports/route')).GET],
      ['/api/bot/v1/recruiting/candidates', (await import('@/app/api/bot/v1/recruiting/candidates/route')).GET],
      ['/api/bot/v1/recruiting/positions', (await import('@/app/api/bot/v1/recruiting/positions/route')).GET],
      ['/api/bot/v1/onboarding/onboarders', (await import('@/app/api/bot/v1/onboarding/onboarders/route')).GET],
      ['/api/bot/v1/sales/leads', (await import('@/app/api/bot/v1/sales/leads/route')).GET],
      ['/api/bot/v1/pm/status-drafts', (await import('@/app/api/bot/v1/pm/status-drafts/route')).GET],
      ['/api/bot/v1/ceo/briefings', (await import('@/app/api/bot/v1/ceo/briefings/route')).GET],
      ['/api/bot/v1/marketing/content-drafts', (await import('@/app/api/bot/v1/marketing/content-drafts/route')).GET],
      ['/api/bot/v1/research/posts', (await import('@/app/api/bot/v1/research/posts/route')).GET],
      ['/api/bot/v1/admin/overview', (await import('@/app/api/bot/v1/admin/overview/route')).GET],
    ] as const;

    const auditCountBefore = tables.api_audit_log.length;
    for (const [path, handler] of phase2Routes) {
      const denied = await handler(new Request(`http://local${path}`, { headers }));
      expect(denied.status).toBe(403);
      const body = await denied.json();
      expect(body.error.code).toBe('scope_denied');
      expect(body.data).toBeUndefined();
    }
    expect(tables.api_audit_log.length).toBe(auditCountBefore + 13);
  });
});