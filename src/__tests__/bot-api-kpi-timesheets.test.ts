import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { generateKey, hashKey, type ApiKey } from '@/lib/bot-api/keys';
import { safeHistory } from '@/lib/bot-api/read';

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

function splitTopLevel(expr: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  let inQuotes = false;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '\\' && inQuotes) { i++; continue; }
    if (ch === '"') inQuotes = !inQuotes;
    else if (!inQuotes) {
      if (ch === '(') depth++;
      else if (ch === ')') depth = Math.max(0, depth - 1);
      else if (ch === ',' && depth === 0) {
        parts.push(expr.slice(start, i).trim());
        start = i + 1;
      }
    }
  }
  const tail = expr.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function unquotePostgrest(raw: string): string {
  if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
    return raw.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return raw;
}

function parseValue(raw: string): unknown {
  if (raw === 'null') return null;
  if (raw === 'true') return true;
  if (raw === 'false') return false;
  if (/^-?\d+$/.test(raw)) return Number(raw);
  return unquotePostgrest(raw);
}

function resolveField(row: Row, col: string, tables: Record<string, Row[]>): unknown {
  if (col in row) return row[col];
  if (col.startsWith('work_items.')) {
    const wi = (tables.work_items ?? tables.bot_api_work_items ?? []).find(w => w.id === row.work_item_id);
    if (!wi) return undefined;
    const sub = col.slice('work_items.'.length);
    if (sub === 'projects.archived') {
      const proj = (tables.projects ?? []).find(p => p.id === wi.project_id);
      return proj?.archived;
    }
    return wi[sub];
  }
  if (col.startsWith('projects.')) {
    const proj = (tables.projects ?? []).find(p => p.id === row.project_id);
    return proj?.[col.slice('projects.'.length)];
  }
  return undefined;
}

function matchClause(row: Row, clause: string, tables: Record<string, Row[]>): boolean {
  const m = /^([a-zA-Z0-9_.]+)\.([a-zA-Z]+)\.(.*)$/.exec(clause);
  if (!m) return true;
  const [, col, op, rawVal] = m;
  const val = resolveField(row, col, tables);
  if (op === 'is') {
    const t = parseValue(rawVal);
    return val === t || (t === null && val === undefined);
  }
  const target = parseValue(rawVal);
  if (op === 'eq') return val === target;
  if (op === 'gt') return val != null && target != null && (val as string | number) > (target as string | number);
  return true;
}

function applySteps(rows: Row[], steps: Step[], tables: Record<string, Row[]>): Row[] {
  let out = rows.map(r => ({ ...r }));
  const orders: { col: string; ascending: boolean }[] = [];
  let limitVal: number | null = null;
  let rangeVal: [number, number] | null = null;

  for (const s of steps) {
    const [a0, a1] = s.args;
    if (s.method === 'eq') out = out.filter(r => resolveField(r, String(a0), tables) === a1);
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
    } else if (s.method === 'or') {
      const clauses = splitTopLevel(String(a0));
      out = out.filter(r => clauses.some(c => matchClause(r, c, tables)));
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
      const u = (tables.users ?? []).find(usr => usr.id === (r.user_id ?? r.actor_id ?? r.author_id));
      next.users = u ? { ...u } : null;
    }
    if (sel.includes('project_states(')) {
      const st = (tables.project_states ?? []).find(s => s.id === r.state_id);
      next.project_states = st ? { ...st } : null;
    }
    if (sel.includes('projects(')) {
      const proj = (tables.projects ?? []).find(p => p.id === r.project_id);
      next.projects = proj ? { ...proj } : null;
    }
    return next;
  });
}

function createRelationalMockDb(tables: Record<string, Row[]>) {
  const calls: Call[] = [];
  const from = vi.fn((table: string) => {
    const call: Call = { table, steps: [] };
    calls.push(call);
    const query: Record<string, unknown> = {};
    for (const method of [
      'select', 'insert', 'update', 'delete',
      'eq', 'neq', 'in', 'is', 'lt', 'lte', 'gt', 'gte',
      'or', 'filter', 'order', 'limit', 'range', 'maybeSingle', 'single', 'returns',
    ]) {
      query[method] = (...args: unknown[]) => {
        call.steps.push({ method, args });
        return query;
      };
    }

    query.then = (yes: (r: DbResult) => unknown, no: (e: unknown) => unknown) => {
      const store = tables[table] ?? [];
      const updateStep = call.steps.find(s => s.method === 'update');
      const insertStep = call.steps.find(s => s.method === 'insert');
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
        const ids = new Set(matched.map(r => r.id));
        for (const r of store) {
          if (ids.has(r.id)) Object.assign(r, patch);
        }
        resultRows = matched;
      } else {
        resultRows = applySteps(store, call.steps, tables);
      }

      if (selectStep && typeof selectStep.args[0] === 'string') {
        resultRows = attachSelectedRelations(resultRows, selectStep.args[0], tables);
      }

      if (isMaybeSingle || isSingle) {
        return Promise.resolve({ data: resultRows[0] ?? null, error: null, count: resultRows.length }).then(yes, no);
      }
      return Promise.resolve({ data: resultRows, error: null, count: resultRows.length }).then(yes, no);
    };
    return query;
  });
  const rpc = vi.fn().mockResolvedValue({ data: 1, error: null });
  return { db: { from, rpc } as unknown as SupabaseClient, calls };
}

function buildTables(): { tables: Record<string, Row[]>; adminToken: string; leadToken: string; taskBotToken: string } {
  process.env.BOT_API_KEY_PEPPER = randomBytes(32).toString('base64url');
  const adminGen = generateKey();
  const leadGen = generateKey();
  const taskBotGen = generateKey();

  const keys: ApiKey[] = [
    {
      id: 1,
      label: 'admin-kpi',
      key_prefix: adminGen.prefix,
      key_hash: hashKey(adminGen.token),
      scopes: ['portal:read'],
      project_ids: [],
      user_id: 21,
      rate_read_per_min: 120,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      revoked_at: null,
      last_used_at: null,
    },
    {
      id: 2,
      label: 'lead-kpi',
      key_prefix: leadGen.prefix,
      key_hash: hashKey(leadGen.token),
      scopes: ['portal:read'],
      project_ids: [],
      user_id: 58,
      rate_read_per_min: 120,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      revoked_at: null,
      last_used_at: null,
    },
    {
      id: 3,
      label: 'static-task-bot',
      key_prefix: taskBotGen.prefix,
      key_hash: hashKey(taskBotGen.token),
      scopes: ['tasks:read'],
      project_ids: [13],
      user_id: null,
      rate_read_per_min: 120,
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      revoked_at: null,
      last_used_at: null,
    },
  ];

  const users: Row[] = [
    {
      id: 21, name: 'Duane Vargas', username: 'duane', email: 'duane-secret@example.invalid',
      role: 'admin', team: 'Technical', job_title: 'Head of AI Operations', is_active: 1,
      api_access_enabled: true, tool_access: [], approved_hours_per_week: 40,
      schedule_pht_start: '20:00', schedule_pht_end: '00:00', start_date: '2025-02-01',
      hourly_rate_usd: 999, date_of_birth: '1990-01-01', drive_url: 'https://drive.example.invalid/secret',
    },
    {
      id: 58, name: 'Kirk Henrich Gamo', username: 'kirk', email: 'kirk-secret@example.invalid',
      role: 'lead', team: 'Technical', job_title: 'Full-Stack Developer Lead', is_active: 1,
      api_access_enabled: true, tool_access: [], approved_hours_per_week: 15,
      schedule_pht_start: '21:00', schedule_pht_end: '00:00', start_date: '2026-09-21',
      hourly_rate_usd: 45, date_of_birth: '2001-05-05', drive_url: 'https://drive.example.invalid/kirk',
    },
    {
      id: 73, name: 'Belle Bridget Lastimosa', username: 'belle', email: 'belle-secret@example.invalid',
      role: 'intern', team: 'Technical', job_title: 'Full-Stack Developer Intern', is_active: 1,
      api_access_enabled: false, tool_access: [], approved_hours_per_week: 30,
      schedule_pht_start: '18:00', schedule_pht_end: '00:00', start_date: '2026-10-12',
      hourly_rate_usd: 25, date_of_birth: '2002-06-06', drive_url: 'https://drive.example.invalid/belle',
    },
    {
      id: 78, name: 'Paulo Mercado', username: 'paulo', email: 'paulo-secret@example.invalid',
      role: 'ic', team: 'Technical', job_title: 'AI & CX Support', is_active: 1,
      api_access_enabled: false, tool_access: [], approved_hours_per_week: 10,
      schedule_pht_start: '22:00', schedule_pht_end: '00:00', start_date: '2026-12-02',
      hourly_rate_usd: 30, date_of_birth: '2000-07-07', drive_url: 'https://drive.example.invalid/paulo',
    },
  ];

  const projects: Row[] = [
    { id: 13, identifier: 'PWA', slug: 'pm-website-and-application-general', name: 'PM Website and Application', archived: 0 },
    { id: 3, identifier: 'RTS', slug: 'romega-portal-general', name: 'Romega Portal - General', archived: 0 },
  ];

  const project_states: Row[] = [
    { id: 74, project_id: 13, name: 'To Do', group: 'unstarted', sequence: 1 },
    { id: 75, project_id: 13, name: 'In Progress', group: 'started', sequence: 2 },
    { id: 76, project_id: 13, name: 'In Review', group: 'started', sequence: 3 },
    { id: 77, project_id: 13, name: 'Done', group: 'completed', sequence: 4 },
    { id: 14, project_id: 3, name: 'To Do', group: 'unstarted', sequence: 1 },
    { id: 17, project_id: 3, name: 'Done', group: 'completed', sequence: 4 },
  ];

  const work_items: Row[] = [
    {
      id: 247, project_id: 13, sequence_id: 34, name: '<b>Check packages</b>', priority: 'medium',
      state_id: 77, target_date: '2026-12-11', archived: 0, parent_id: null,
      created_at: '2026-11-09T15:04:50Z', updated_at: '2026-12-07T08:27:10Z',
      updated_at_ts: '2026-12-07T08:27:10.000000Z', completed_at: '2026-12-07T08:27:11Z',
    },
    {
      id: 284, project_id: 13, sequence_id: 71, name: 'Prove repo matches prod', priority: 'high',
      state_id: 76, target_date: '2026-12-11', archived: 0, parent_id: 244,
      created_at: '2026-11-27T07:26:37Z', updated_at: '2026-12-03T15:29:21Z',
      updated_at_ts: '2026-12-03T15:29:21.000000Z', completed_at: null,
    },
    {
      id: 299, project_id: 3, sequence_id: 105, name: 'Portal API KPI', priority: 'urgent',
      state_id: 14, target_date: '2027-01-01', archived: 0, parent_id: null,
      created_at: '2026-12-13T05:52:00Z', updated_at: '2026-12-13T05:52:00Z',
      updated_at_ts: '2026-12-13T05:52:00.000000Z', completed_at: null,
    },
  ];

  const work_item_assignees: Row[] = [
    { id: 1, work_item_id: 247, user_id: 73 },
    { id: 2, work_item_id: 284, user_id: 58 },
    { id: 3, work_item_id: 299, user_id: 21 },
  ];

  const work_item_links: Row[] = [
    { id: 1, work_item_id: 247, title: 'PR 35', url: 'https://github.com/Romega-Solutions/PM_App/pull/35' },
    { id: 2, work_item_id: 247, title: 'XSS Link', url: 'javascript:alert(1)' },
  ];

  const work_item_activity: Row[] = [
    // Task 247: 1 self-toggle by Belle (excluded) + 2 send-backs by Duane + original_due moved Nov 13 -> Dec 11
    { id: 1, work_item_id: 247, actor_id: 73, action: 'state_changed', from_value: '76', to_value: '75', created_at: '2026-11-27T10:00:00Z', created_at_ts: '2026-11-27T10:00:00.000000Z' },
    { id: 2, work_item_id: 247, actor_id: 21, action: 'state_changed', from_value: '76', to_value: '75', created_at: '2026-11-28T13:39:00Z', created_at_ts: '2026-11-28T13:39:00.000000Z' },
    { id: 3, work_item_id: 247, actor_id: 21, action: 'state_changed', from_value: '76', to_value: '75', created_at: '2026-12-01T15:20:00Z', created_at_ts: '2026-12-01T15:20:00.000000Z' },
    { id: 4, work_item_id: 247, actor_id: 21, action: 'edited', from_value: 'target_date:2026-11-13', to_value: 'target_date:2026-12-04', created_at: '2026-11-24T14:00:00Z', created_at_ts: '2026-11-24T14:00:00.000000Z' },
    { id: 5, work_item_id: 247, actor_id: 21, action: 'edited', from_value: 'target_date:2026-12-04', to_value: 'target_date:2026-12-11', created_at: '2026-12-01T14:00:00Z', created_at_ts: '2026-12-01T14:00:00.000000Z' },
    // Task 284: moved Dec 4 -> Dec 11
    { id: 6, work_item_id: 284, actor_id: 21, action: 'edited', from_value: 'target_date:2026-12-04', to_value: 'target_date:2026-12-11', created_at: '2026-12-08T17:57:21Z', created_at_ts: '2026-12-08T17:57:21.000000Z' },
  ];

  const work_item_comments: Row[] = [
    ...Array.from({ length: 6 }, (_, i) => ({
      id: i + 1,
      work_item_id: 247,
      author_id: i % 2 === 0 ? 73 : 21,
      body: `<p>Comment ${i + 1}</p>`,
      created_at: `2026-12-0${i + 1}T10:00:00Z`,
      deleted_at: null,
    })),
    {
      id: 7,
      work_item_id: 247,
      author_id: 21,
      body: '<p>Deleted secret comment</p>',
      created_at: '2026-12-07T10:00:00Z',
      deleted_at: '2026-12-07T11:00:00Z',
    },
  ];

  const attendance: Row[] = [
    {
      id: 1, user_id: 58, week_start: '2026-12-07',
      monday_status: 'present', tuesday_status: 'present', wednesday_status: 'present',
      thursday_status: 'present', friday_status: 'present', saturday_status: null, sunday_status: null,
      notes: '<i>Clean week</i>', submitted_at: '2026-12-07T12:00:00Z', edited_by: 21, edited_at: '2026-12-08T01:00:00Z',
    },
    {
      id: 2, user_id: 73, week_start: '2026-12-07',
      monday_status: 'present', tuesday_status: 'present', wednesday_status: 'present',
      thursday_status: 'present', friday_status: 'present', saturday_status: null, sunday_status: null,
      notes: null, submitted_at: '2026-12-07T10:00:00Z', edited_by: null, edited_at: null,
    },
  ];

  const overtime_requests: Row[] = [
    { id: 1, user_id: 58, week_start: '2026-12-07', status: 'approved', granted_seconds: 1800 },
  ];

  const timesheets: Row[] = [
    {
      id: 101, user_id: 58, date: '2026-12-07',
      clocked_in_at: '2026-12-07T13:00:00Z', clocked_out_at: '2026-12-07T16:05:00Z',
      duration_seconds: 11100, overtime_seconds: 300, edited_by: 21, edited_at: '2026-12-08T02:00:00Z',
    },
    {
      id: 102, user_id: 73, date: '2026-12-07',
      clocked_in_at: '2026-12-07T10:00:00Z', clocked_out_at: '2026-12-07T16:00:00Z',
      duration_seconds: 21600, overtime_seconds: 0, edited_by: null, edited_at: null,
    },
    {
      id: 103, user_id: 78, date: '2026-12-08',
      clocked_in_at: '2026-12-08T14:00:00Z', clocked_out_at: '2026-12-08T16:01:00Z',
      duration_seconds: 7260, overtime_seconds: 60, edited_by: null, edited_at: null,
    },
  ];

  return {
    adminToken: adminGen.token,
    leadToken: leadGen.token,
    taskBotToken: taskBotGen.token,
    tables: {
      api_keys: keys as unknown as Row[],
      api_audit_log: [],
      api_rate_counters: [],
      users,
      project_members: [{ user_id: 58, project_id: 13 }],
      user_reporting: [{ user_id: 73, reports_to_user_id: 58, is_hidden: false }],
      user_secondary_leads: [],
      projects,
      project_states,
      work_items,
      bot_api_work_items: work_items,
      work_item_assignees,
      work_item_links,
      work_item_activity,
      bot_api_work_item_activity: work_item_activity,
      work_item_comments,
      bot_api_work_item_comments: work_item_comments,
      attendance,
      overtime_requests,
      timesheets,
    },
  };
}

describe('KPI & timesheets read-only Portal API (Option A)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('serves GET /api/bot/v1/timesheets for admin with clock-in/out sessions, schedules, and zero PII/pay leaks', async () => {
    const fx = buildTables();
    const mock = createRelationalMockDb(fx.tables);
    mockCreateAdminClient.mockReturnValue(mock.db);

    const { GET } = await import('@/app/api/bot/v1/timesheets/route');
    const res = await GET(
      new Request('http://local/api/bot/v1/timesheets?start=2026-12-01&end=2026-12-10', {
        headers: { Authorization: `Bearer ${fx.adminToken}` },
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.cols).toEqual([
      'id', 'user_id', 'name', 'team', 'role', 'date',
      'clocked_in_at', 'clocked_out_at', 'duration_seconds', 'overtime_seconds',
      'edited_by_name', 'edited_at',
      'schedule_pht_start', 'schedule_pht_end', 'approved_hours_per_week', 'start_date', 'trunc',
    ]);
    expect(body.data.rows).toHaveLength(3);
    const kirkRow = Object.fromEntries(body.data.cols.map((c: string, i: number) => [c, body.data.rows[0][i]]));
    expect(kirkRow.clocked_in_at).toBe('2026-12-07T13:00:00.000000Z');
    expect(kirkRow.clocked_out_at).toBe('2026-12-07T16:05:00.000000Z');
    expect(kirkRow.edited_by_name).toBe('Duane Vargas');
    expect(kirkRow.schedule_pht_start).toBe('21:00');
    expect(kirkRow.schedule_pht_end).toBe('00:00');
    expect(kirkRow.approved_hours_per_week).toBe(15);

    const serialized = JSON.stringify(body);
    expect(/hourly_rate_usd|secret@example\.invalid|1990-01-01|drive\.example\.invalid/.test(serialized)).toBe(false);
    expect(mock.calls.some(c => c.steps.some(s => s.method === 'select' && String(s.args[0]).includes('*')))).toBe(false);
  });

  it('scopes GET /api/bot/v1/timesheets to reporting tree for leads and blocks tasks:read-only keys', async () => {
    const fx = buildTables();
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(fx.tables).db);

    const { GET } = await import('@/app/api/bot/v1/timesheets/route');
    const leadRes = await GET(
      new Request('http://local/api/bot/v1/timesheets?start=2026-12-01&end=2026-12-10', {
        headers: { Authorization: `Bearer ${fx.leadToken}` },
      }),
    );
    expect(leadRes.status).toBe(200);
    const leadBody = await leadRes.json();
    const uidCol = leadBody.data.cols.indexOf('user_id');
    // Lead 58 sees self (58) and direct report (73), NOT out-of-tree Paulo (78)
    expect(leadBody.data.rows.map((r: unknown[]) => r[uidCol])).toEqual([58, 73]);

    const blockedUserRes = await GET(
      new Request('http://local/api/bot/v1/timesheets?start=2026-12-01&end=2026-12-10&user_id=78', {
        headers: { Authorization: `Bearer ${fx.leadToken}` },
      }),
    );
    expect(blockedUserRes.status).toBe(200);
    expect((await blockedUserRes.json()).data.rows).toEqual([]);

    const taskKeyRes = await GET(
      new Request('http://local/api/bot/v1/timesheets?start=2026-12-01&end=2026-12-10', {
        headers: { Authorization: `Bearer ${fx.taskBotToken}` },
      }),
    );
    expect(taskKeyRes.status).toBe(403);
    expect((await taskKeyRes.json()).error.code).toBe('scope_denied');
  });

  it('validates date window bounds (>62 days, inverted, malformed) on timesheets and kpi/snapshot', async () => {
    const fx = buildTables();
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(fx.tables).db);

    const tsRoute = await import('@/app/api/bot/v1/timesheets/route');
    const snapRoute = await import('@/app/api/bot/v1/kpi/snapshot/route');

    for (const handler of [tsRoute.GET, snapRoute.GET]) {
      for (const qs of [
        '',
        'start=2026-12-01',
        'start=2026-12-10&end=2026-12-01',
        'start=2026-10-01&end=2026-12-15', // > 62 days
        'start=2026-02-30&end=2026-03-01',
        'start=2026-12-01&end=2026-12-10&unknown=1',
      ]) {
        const res = await handler(
          new Request(`http://local/api/bot/v1/test?${qs}`, {
            headers: { Authorization: `Bearer ${fx.adminToken}` },
          }),
        );
        expect(res.status).toBe(400);
      }
    }
  });

  it('serves GET /api/bot/v1/kpi/snapshot with derived original_due, non-assignee send_backs, bounded comments, and safe links', async () => {
    const fx = buildTables();
    const mock = createRelationalMockDb(fx.tables);
    mockCreateAdminClient.mockReturnValue(mock.db);

    const { GET } = await import('@/app/api/bot/v1/kpi/snapshot/route');
    const res = await GET(
      new Request('http://local/api/bot/v1/kpi/snapshot?start=2026-12-01&end=2026-12-10', {
        headers: { Authorization: `Bearer ${fx.adminToken}` },
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.untrusted).toEqual(['members', 'attendance_weeks', 'timesheets', 'projects', 'tasks']);
    expect(body.data.window).toEqual({ start: '2026-12-01', end: '2026-12-10' });
    expect(body.data.members).toHaveLength(4);
    expect(body.data.attendance_weeks.records).toHaveLength(2);
    expect(body.data.attendance_weeks.overtime_grants).toHaveLength(1);
    expect(body.data.timesheets).toHaveLength(3);
    expect(body.data.projects).toHaveLength(2);

    const tasks = body.data.tasks as Row[];
    const t247 = tasks.find(t => t.id === 247)!;
    expect(t247.name).toBe('Check packages');
    expect(t247.due).toBe('2026-12-11');
    expect(t247.original_due).toBe('2026-11-13');
    expect(t247.completed_at).toBe('2026-12-07T08:27:11.000000Z');
    expect((t247.send_backs as Row[]).length).toBe(2);
    expect(t247.links).toEqual([['PR 35', 'https://github.com/Romega-Solutions/PM_App/pull/35']]);
    expect((t247.latest_comments as Row[]).length).toBe(5);
    expect((t247.latest_comments as Row[])[0].body).toBe('Comment 6');

    const t284 = tasks.find(t => t.id === 284)!;
    expect(t284.original_due).toBe('2026-12-04');
    expect(t284.parent_id).toBe(244);

    const serialized = JSON.stringify(body);
    expect(/hourly_rate_usd|secret@example\.invalid|Deleted secret comment|javascript:|drive\.example\.invalid/.test(serialized)).toBe(false);
    expect(mock.calls.some(c => c.steps.some(s => s.method === 'select' && String(s.args[0]).includes('*')))).toBe(false);
  });

  it('isolates GET /api/bot/v1/kpi/snapshot by lead scope and denies tasks:read-only keys', async () => {
    const fx = buildTables();
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(fx.tables).db);

    const { GET } = await import('@/app/api/bot/v1/kpi/snapshot/route');
    const leadRes = await GET(
      new Request('http://local/api/bot/v1/kpi/snapshot?start=2026-12-01&end=2026-12-10&projects=3,13&user_ids=58,78', {
        headers: { Authorization: `Bearer ${fx.leadToken}` },
      }),
    );
    expect(leadRes.status).toBe(200);
    const body = await leadRes.json();
    expect((body.data.members as Row[]).map(m => m.id)).toEqual([58]);
    expect((body.data.projects as Row[]).map(p => p.id)).toEqual([13]);
    expect((body.data.tasks as Row[]).every(t => t.project_id === 13)).toBe(true);

    const taskKeyRes = await GET(
      new Request('http://local/api/bot/v1/kpi/snapshot?start=2026-12-01&end=2026-12-10', {
        headers: { Authorization: `Bearer ${fx.taskBotToken}` },
      }),
    );
    expect(taskKeyRes.status).toBe(403);
  });

  it('enriches GET /api/bot/v1/tasks with parent_id/timestamps/opt-in assignees and keeps target_date edits safe', async () => {
    const fx = buildTables();
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(fx.tables).db);

    const { GET } = await import('@/app/api/bot/v1/tasks/route');
    const res = await GET(
      new Request('http://local/api/bot/v1/tasks?project=13&fields=id,name,parent_id,created_at,completed_at,assignees', {
        headers: { Authorization: `Bearer ${fx.adminToken}` },
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.untrusted).toEqual(['name', 'assignees']);
    expect(body.data.cols).toEqual(['id', 'name', 'parent_id', 'created_at', 'completed_at', 'assignees']);
    const first = Object.fromEntries(body.data.cols.map((c: string, i: number) => [c, body.data.rows[0][i]]));
    expect(first.parent_id).toBe(244);
    expect(first.assignees).toEqual([{ id: 58, name: 'Kirk Henrich Gamo' }]);

    expect(safeHistory('edited', 'target_date:2026-12-04')).toBe('target_date:2026-12-04');
    expect(safeHistory('edited', 'target_date:')).toBe('target_date:');
    expect(safeHistory('edited', 'target_date:2026-02-30')).toBeNull();
    expect(safeHistory('edited', 'cycle:1')).toBeNull();
  });
});
