import { beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { generateKey, hashKey, type ApiKey } from '@/lib/bot-api/keys';

// [SPEC-portal-api-phase2 | BR-001 | BR-003 | FR-009..FR-015 | NFR-001 | NFR-002 | NFR-004]
// Black-box acceptance tests for all 13 Phase 2 /api/bot/v1/* endpoints and Phase 1 extensions.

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
  let inQuotes = false;
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '\\' && inQuotes) {
      i++;
      continue;
    }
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

function matchLike(value: unknown, pattern: string, caseInsensitive: boolean): boolean {
  if (typeof value !== 'string') return false;
  const escaped = unquotePostgrest(pattern).replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%/g, '.*').replace(/_/g, '.');
  return new RegExp(`^${escaped}$`, caseInsensitive ? 'is' : 's').test(value);
}

function matchImatch(value: unknown, rawPattern: string): boolean {
  if (typeof value !== 'string') return false;
  const pattern = unquotePostgrest(rawPattern);
  try {
    return new RegExp(pattern, 'i').test(value);
  } catch {
    return value.toLowerCase().includes(pattern.toLowerCase());
  }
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
    const uid = row.user_id ?? row.assigned_to ?? row.created_by ?? row.actor_id;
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
  const m = /^([a-zA-Z0-9_.]+)\.(eq|neq|gt|gte|lt|lte|is|in|ilike|like|imatch)\.(.*)$/.exec(clause);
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
  if (op === 'imatch') return matchImatch(val, rawVal);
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
    else if (s.method === 'filter') {
      const col = String(a0);
      const op = String(a1);
      if (op === 'imatch') {
        out = out.filter(r => matchImatch(resolveField(r, col, tables), String(a2)));
      } else {
        out = out.filter(r => matchClause(r, `${col}.${op}.${String(a2)}`, tables));
      }
    } else if (s.method === 'not') {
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
      const u = (tables.users ?? []).find(usr => usr.id === (r.user_id ?? r.assigned_to ?? r.created_by ?? r.actor_id));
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
        const st = (tables.project_states ?? []).find(s => s.id === wi.state_id);
        next.work_items = { ...wi, projects: proj ? { ...proj } : null, project_states: st ? { ...st } : null };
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
  options: { failOnTable?: (table: string, steps: Step[]) => unknown; rateCount?: number; rateError?: unknown } = {},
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
      const injectedErr = options.failOnTable?.(table, call.steps);
      if (injectedErr) {
        return Promise.resolve({ data: null, error: injectedErr }).then(yes, no);
      }

      const store = tables[table] ?? [];
      const insertStep = call.steps.find(s => s.method === 'insert');
      const updateStep = call.steps.find(s => s.method === 'update');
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
        if (resultRows.length !== 1) return Promise.resolve({ data: null, error: { message: 'Expected single row' } }).then(yes, no);
        return Promise.resolve({ data: resultRows[0], error: null }).then(yes, no);
      }
      if (isMaybeSingle) {
        return Promise.resolve({ data: resultRows[0] ?? null, error: null }).then(yes, no);
      }
      if ((insertStep || updateStep) && !selectStep) {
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

  const rpc = vi.fn().mockResolvedValue(
    options.rateError
      ? { data: null, error: options.rateError }
      : { data: options.rateCount ?? 1, error: null },
  );

  return { db: { from, rpc } as unknown as SupabaseClient, calls, from, rpc, tables };
}

type PortalKeyRow = ApiKey & Row & { user_id: number | null };

function mintKey(userId: number | null, scopes: string[] = ['portal:read'], projectIds: number[] = []) {
  const gen = generateKey();
  const key: PortalKeyRow = {
    id: 500 + (userId ?? 0),
    label: scopes.includes('tasks:read') ? 'bot-phase1' : `key-u${userId}`,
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

function buildSeedTables(): Record<string, Row[]> {
  const today = currentPhtDate();
  const monday = currentPhtMonday();
  const pgTs = '2026-10-16 15:46:18.387301+00';
  const tsIso = '2026-10-16T15:46:18.387301Z';
  const longText = 'A'.repeat(2000);

  return {
    api_keys: [],
    api_audit_log: [],
    users: [
      {
        id: 1, name: 'Founder Root', username: 'founder', email: 'founder@romega.test',
        role: 'founder', team: 'Executive', job_title: 'Founder', member_code: 'RS-001',
        is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 40,
        hourly_rate_usd: 55.00, password_hash: '$2b$10$SUPER_SECRET_HASH',
        date_of_birth: '1990-01-01', drive_url: 'https://drive.google.com/private-founder',
        notification_prefs: { email: true },
      },
      {
        id: 10, name: 'Sales Lead', username: 'saleslead', email: 'saleslead@romega.test',
        role: 'lead', team: 'Sales', job_title: 'Sales Lead', member_code: 'RS-010',
        is_active: 1, api_access_enabled: true, tool_access: ['sales'], approved_hours_per_week: 30,
        hourly_rate_usd: 45.00, password_hash: '$2b$10$LEAD_SECRET_HASH',
        date_of_birth: '1994-05-05', drive_url: 'https://drive.google.com/private-lead',
        notification_prefs: { email: false },
      },
      {
        id: 20, name: 'Staff Member', username: 'staff1', email: 'staff@romega.test',
        role: 'ic', team: 'Sales', job_title: 'Account Exec', member_code: 'RS-020',
        is_active: 1, api_access_enabled: true, tool_access: [], approved_hours_per_week: 25,
        hourly_rate_usd: 32.50, password_hash: '$2b$10$STAFF_SECRET_HASH',
        date_of_birth: '1997-08-08', drive_url: 'https://drive.google.com/private-staff',
        notification_prefs: {},
      },
    ],
    user_reporting: [{ id: 1, user_id: 20, reports_to_user_id: 10 }],
    user_secondary_leads: [],
    projects: [
      { id: 1, identifier: 'ALPHA', name: 'Alpha Project', archived: 0, created_at: pgTs, updated_at: pgTs },
      { id: 2, identifier: 'BETA', name: 'Beta Project', archived: 0, created_at: pgTs, updated_at: pgTs },
    ],
    project_members: [{ id: 1, project_id: 1, user_id: 10 }],
    project_states: [
      { id: 11, project_id: 1, name: 'In Progress', group: 'started', sequence: 1 },
      { id: 12, project_id: 2, name: 'Backlog', group: 'unstarted', sequence: 1 },
    ],
    bot_api_work_items: [
      {
        id: 101, project_id: 1, sequence_id: 1, name: '<script>alert(1)</script>Task One', state_id: 11,
        state_name: 'In Progress', priority: 'high', target_date: today,
        description: '<script>alert(1)</script><p>Task body</p>', archived: 0,
        updated_at: pgTs, updated_at_ts: tsIso,
      },
    ],
    work_items: [
      {
        id: 101, project_id: 1, sequence_id: 1, name: '<script>alert(1)</script>Task One', state_id: 11,
        priority: 'high', target_date: today, description: '<script>alert(1)</script><p>Task body</p>',
        archived: 0, updated_at: pgTs,
      },
    ],
    work_item_assignees: [{ id: 1, work_item_id: 101, user_id: 1 }],
    labels: [
      { id: 1, name: 'blocker', color: '#ff0000' },
      { id: 2, name: '<script>alert(1)</script>Blocked', color: '#cc0000' },
    ],
    work_item_labels: [
      { id: 1, work_item_id: 101, label_id: 1 },
      { id: 2, work_item_id: 101, label_id: 2 },
    ],
    work_item_activity: [
      {
        id: 1, work_item_id: 101, actor_id: 1, action: 'updated',
        field: 'status', old_value: '<script>x</script>Todo', new_value: 'In Progress',
        created_at: pgTs,
      },
    ],
    bot_api_work_item_comments: [],
    bot_api_work_item_activity: [],
    attendance: [
      {
        id: 1, user_id: 1, week_start: monday,
        monday_status: 'present', tuesday_status: 'present', wednesday_status: 'wfh',
        thursday_status: 'present', friday_status: 'present', saturday_status: null, sunday_status: null,
        notes: '<script>xss</script>On time', submitted_at: pgTs, edited_by: 1, edited_at: pgTs,
      },
      {
        id: 2, user_id: 10, week_start: '2026-11-30',
        monday_status: 'wfh', tuesday_status: 'present', wednesday_status: 'present',
        thursday_status: 'leave', friday_status: 'present', saturday_status: null, sunday_status: null,
        notes: 'Nov 30 week', submitted_at: pgTs, edited_by: null, edited_at: null,
      },
    ],
    timesheets: [
      { id: 1, user_id: 1, date: today, duration_seconds: 7200, clocked_in_at: pgTs, clocked_out_at: pgTs },
      { id: 2, user_id: 10, date: '2026-12-01', duration_seconds: 14400, clocked_in_at: pgTs, clocked_out_at: pgTs },
    ],
    overtime_requests: [
      {
        id: 1, user_id: 20, week_start: monday, status: 'approved',
        reason: '<b>Release</b> night', requested_at: pgTs, decided_by: 1, decided_at: pgTs,
        approved_until: pgTs, granted_seconds: 3600,
      },
    ],
    timesheet_edit_requests: [
      {
        id: 10, user_id: 20, timesheet_id: 2, date: today,
        current_clock_in: '09:00', current_clock_out: '17:00',
        requested_clock_in: '08:30', requested_clock_out: '17:00',
        reason: 'Forgot clock-in', document_name: 'proof.pdf', document_path: 'bucket/secret-proof.pdf',
        status: 'pending', requested_at: pgTs, decided_by: null, decided_at: null,
        decision_comment: null, stage: 'supervisor', supervisor_id: 10,
        supervisor_decision: null, supervisor_note: 'Checking', supervisor_decided_at: null,
        supervisor_reminded_at: pgTs,
      },
    ],
    weekly_reports: [
      {
        id: 1, user_id: 1, week_start: monday,
        client_engagements: '[{"client":"Acme","note":"<script>x</script>Met"}]',
        risks: '["Delay risk"]',
        meetings: 'not-valid-json{<script>bad</script>}',
        ideas: 'Ship phase 2',
        submitted_at: pgTs, updated_at: pgTs,
      },
      {
        id: 2, user_id: 10, week_start: '2025-11-03',
        client_engagements: '["Beta"]', risks: '[]', meetings: '[]', ideas: 'Pipeline review',
        submitted_at: pgTs, updated_at: pgTs,
      },
    ],
    candidates: [
      {
        id: 30, application_code: 'CAND-30', full_name: 'Bob Candidate', email: 'bob@example.invalid',
        phone: '555-2222', position: 'Backend Engineer', position_id: 5, source: 'Referral',
        status: 'interview', rating: 5, notes: '<script>alert(1)</script>Great',
        linkedin_url: 'https://linkedin.com/in/bob', location: 'Cebu',
        website: 'javascript:alert(1)', summary: longText,
        skills: ['Node.js', '<img src=x onerror=alert(1)>Postgres'],
        experience: [{ role: 'Dev', years: 5 }],
        education: [{ school: 'UP' }],
        certifications: ['AWS'],
        languages: ['English'],
        parsed_at: pgTs, assigned_to: 1, created_by: 1, is_public_talent: true,
        consent_status: 'granted',
        consent_token: 'SECRET_CONSENT_TOKEN_XYZ',
        consent_agreed_ip: '198.51.100.42',
        resume_url: 'https://private.storage/bob-resume.pdf?token=secret',
        created_at: pgTs, updated_at: pgTs,
      },
      {
        id: 29, application_code: 'CAND-29', full_name: 'Cara Second', email: 'cara@example.invalid',
        phone: '555-3333', position: 'QA Engineer', position_id: 5, source: 'LinkedIn',
        status: 'new', rating: 3, notes: 'Second candidate',
        linkedin_url: 'https://linkedin.com/in/cara', location: 'Manila',
        website: 'https://cara.example.invalid', summary: 'Short summary',
        skills: ['Vitest'], experience: [], education: [], certifications: [], languages: ['English'],
        parsed_at: pgTs, assigned_to: 1, created_by: 1, is_public_talent: false,
        consent_status: 'pending', created_at: pgTs, updated_at: pgTs,
      },
    ],
    positions: [
      {
        id: 5, job_title: 'Backend Engineer', slug: 'backend-engineer', location: 'Remote',
        job_description: '<p>Design APIs</p>', is_open: true, placement_type: 'internal',
        compensation: '$3k', employment_type: 'full_time', openings: 1,
        created_by: 1, created_at: pgTs, updated_at: pgTs, client: 'LEGACY_UNUSED_CLIENT',
      },
    ],
    onboarders: [
      {
        id: 40, candidate_id: 30, user_id: 20, full_name: 'Dan Onboarder',
        personal_email: 'dan@example.invalid', romega_email: 'dan@romega.test',
        phone: '555-4444', onboarder_type: 'contractor', role_title: 'Engineer',
        team: 'Engineering', direct_supervisor: 'Sales Lead', direct_supervisor_id: 10,
        onboarding_lead: 'Founder Root', onboarding_lead_id: 1, onboarding_session_id: 7,
        meeting_availability: 'Tue PM', onboarding_form_submitted_at: pgTs, status: 'in_progress',
        sow_sent_at: pgTs, sow_signed_at: pgTs, teams_installed_at: pgTs, gmail_created_at: pgTs,
        signature_set_at: null, jibble_invited_at: null, wise_setup_at: null,
        group_chats_joined_at: null, orientation_done_at: null, start_date: today,
        notes: 'Onboarding active', created_at: pgTs, updated_at: pgTs,
        onboarding_form_token_hash: 'SECRET_ONBOARDER_HASH',
        contractor_payment_details: { hourly_rate: 40.00, wise_tag: '@dan_wise_secret', bank_account_number: '1234567890' },
        google_meet_url: 'https://meet.google.com/secret-room-code',
      },
    ],
    onboarding_sessions: [
      { id: 7, session_date: today, status: 'scheduled' },
    ],
    leads: [
      {
        id: 1, name: 'Lead One', email: 'lead1@acme.invalid', company: 'Acme Inc',
        stage: 'proposal', value: 25000, notes: '<b>Hot</b> lead', assigned_to: 10,
        created_at: pgTs, updated_at: pgTs,
      },
      {
        id: 2, name: 'Lead Two', email: 'lead2@beta.invalid', company: 'Beta LLC',
        stage: 'discovery', value: 10000, notes: 'Cold lead', assigned_to: 1,
        created_at: pgTs, updated_at: pgTs,
      },
    ],
    status_drafts: [
      {
        id: 1, week_start: '2026-11-30',
        stats: { completed: 12, nested_html: '<script>evil()</script>clean' },
        draft: longText, model: 'gemini-2.5-flash', tokens_in: 100, tokens_out: 300,
        generated_at: pgTs, generated_by: 1,
      },
    ],
    briefings: [
      {
        id: 1, date: '2026-12-01',
        stats: { headcount: 25, alert: '<script>x</script>ok' },
        narrative: longText, model: 'gemini-2.5-flash', tokens_in: 120, tokens_out: 400,
        generated_at: pgTs, generated_by: 1,
      },
    ],
    content_drafts: [
      {
        id: 1, source_title: 'Q4 Launch', source_type: 'newsletter', source_content: 'Source body',
        outputs: { newsletter_html: '<script>steal()</script><h1>Launch</h1><p>' + longText + '</p>', linkedin: 'Post' },
        model: 'gemini-2.5-flash', tokens_in: 90, tokens_out: 210, created_at: pgTs, created_by: 1,
      },
    ],
    research_posts: [
      {
        id: 1, title: 'Research Article', slug: 'research-article', summary: 'Article summary',
        cover_image_path: 'covers/art.png',
        body_html: `<script>alert(1)</script><p>${longText}</p>`,
        published: true, published_at: pgTs, author_id: 1, author_name: 'Founder Root',
        created_at: pgTs, updated_at: pgTs,
      },
    ],
    presence_pings: [
      {
        id: 1, from_user_id: 1, from_name: 'Founder Root', from_photo_url: 'https://private.photo/secret.jpg',
        to_user_id: 20, status: 'acknowledged', message: '<script>x</script>Ping',
        response_message: 'Here!', created_at: pgTs, deadline_at: pgTs,
        acknowledged_at: pgTs, missed_at: null,
      },
    ],
    lms_courses: [{ id: 1, title: 'Security 101' }],
    lms_lessons: [{ id: 1, course_id: 1, title: 'Lesson 1' }],
    lms_course_assignments: [{ id: 1, course_id: 1, user_id: 20 }],
    lms_lesson_completions: [{ id: 1, lesson_id: 1, user_id: 20 }],
  };
}

function rowToObj(cols: string[], row: unknown[]): Record<string, unknown> {
  const obj: Record<string, unknown> = {};
  cols.forEach((c, idx) => {
    obj[c] = row[idx];
  });
  return obj;
}

const FORBIDDEN_SECRET_PATTERNS = [
  'hourly_rate_usd',
  'contractor_payment_details',
  'wise_tag',
  'bank_account_number',
  'password_hash',
  'SUPER_SECRET_HASH',
  'LEAD_SECRET_HASH',
  'STAFF_SECRET_HASH',
  'SECRET_CONSENT_TOKEN_XYZ',
  '198.51.100.42',
  'consent_token',
  'consent_agreed_ip',
  'resume_url',
  'onboarding_form_token_hash',
  'SECRET_ONBOARDER_HASH',
  'secret-room-code',
  'google_meet_url',
  'secret-proof.pdf',
  'document_path',
  'from_photo_url',
  'private.photo/secret.jpg',
  'private-founder',
  'date_of_birth',
  'notification_prefs',
  'key_hash',
  '@dan_wise_secret',
  '1234567890',
];

function assertNoSecretsOrPayRates(payload: unknown) {
  const serialized = JSON.stringify(payload);
  for (const forbidden of FORBIDDEN_SECRET_PATTERNS) {
    expect(serialized).not.toContain(forbidden);
  }
}

beforeEach(() => {
  vi.restoreAllMocks();
  process.env.BOT_API_KEY_PEPPER = randomBytes(32).toString('base64url');
});

describe('Phase 2 /api/bot/v1/* endpoints contract', () => {
  // [AC-18 | SPEC-portal-api-phase2 | BR-003 | NFR-002]
  it('never defines a /api/bot/v1/rates route file', () => {
    expect(existsSync('src/app/api/bot/v1/rates/route.ts')).toBe(false);
  });

  // [AC-1 | AC-18 | AC-19 | SPEC-portal-api-phase2 | FR-009..FR-015 | NFR-002]
  it('serves all 13 Phase 2 endpoints for active founder with allowlisted fields, headers, and zero pay/secret leaks', async () => {
    const tables = buildSeedTables();
    const { token, key } = mintKey(1); // Founder (normalized admin)
    tables.api_keys.push(key);
    const dbMock = createRelationalMockDb(tables);
    mockCreateAdminClient.mockReturnValue(dbMock.db);
    const headers = { Authorization: `Bearer ${token}` };

    const routes: Array<{ path: string; load: () => Promise<{ GET: (r: Request) => Promise<Response> }>; kind: 'object' | 'list'; expectedCols?: string[] }> = [
      {
        path: '/api/bot/v1/dashboard',
        load: () => import('@/app/api/bot/v1/dashboard/route'),
        kind: 'object',
      },
      {
        path: '/api/bot/v1/attendance',
        load: () => import('@/app/api/bot/v1/attendance/route'),
        kind: 'list',
        expectedCols: ['user_id', 'name', 'team', 'role', 'member_code', 'week_start', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'notes', 'submitted_at', 'edited_at', 'edited_by_name', 'timesheet_seconds_total', 'allowance_seconds', 'open_clocked_in_at', 'trunc'],
      },
      {
        path: '/api/bot/v1/time-approvals',
        load: () => import('@/app/api/bot/v1/time-approvals/route'),
        kind: 'list',
        expectedCols: ['id', 'user_id', 'requester_name', 'timesheet_id', 'date', 'current_clock_in', 'current_clock_out', 'requested_clock_in', 'requested_clock_out', 'reason', 'document_name', 'has_document', 'status', 'stage', 'requested_at', 'supervisor_id', 'supervisor_name', 'supervisor_decision', 'supervisor_note', 'supervisor_decided_at', 'decided_by', 'decided_by_name', 'decided_at', 'decision_comment', 'trunc'],
      },
      {
        path: '/api/bot/v1/weekly-reports',
        load: () => import('@/app/api/bot/v1/weekly-reports/route'),
        kind: 'list',
        expectedCols: ['user_id', 'name', 'role', 'team', 'job_title', 'report_id', 'week_start', 'submitted_at', 'updated_at', 'client_engagements', 'risks', 'meetings', 'ideas', 'trunc'],
      },
      {
        path: '/api/bot/v1/recruiting/candidates',
        load: () => import('@/app/api/bot/v1/recruiting/candidates/route'),
        kind: 'list',
        expectedCols: ['id', 'application_code', 'full_name', 'email', 'phone', 'position', 'position_id', 'source', 'status', 'rating', 'notes', 'linkedin_url', 'location', 'website', 'summary', 'skills', 'experience', 'education', 'certifications', 'languages', 'parsed_at', 'assigned_to', 'created_by', 'is_public_talent', 'consent_status', 'created_at', 'updated_at', 'trunc'],
      },
      {
        path: '/api/bot/v1/recruiting/positions',
        load: () => import('@/app/api/bot/v1/recruiting/positions/route'),
        kind: 'list',
        expectedCols: ['id', 'job_title', 'slug', 'location', 'job_description', 'is_open', 'placement_type', 'compensation', 'employment_type', 'openings', 'applicant_count', 'created_by', 'created_by_name', 'created_at', 'updated_at', 'trunc'],
      },
      {
        path: '/api/bot/v1/onboarding/onboarders',
        load: () => import('@/app/api/bot/v1/onboarding/onboarders/route'),
        kind: 'list',
        expectedCols: ['id', 'candidate_id', 'user_id', 'full_name', 'personal_email', 'romega_email', 'phone', 'onboarder_type', 'role_title', 'team', 'direct_supervisor', 'direct_supervisor_id', 'onboarding_lead', 'onboarding_lead_id', 'status', 'start_date', 'sow_sent_at', 'sow_signed_at', 'onboarding_form_submitted_at', 'meeting_availability', 'session_date', 'session_status', 'day1_completed_count', 'day1_total_count', 'notes', 'created_at', 'updated_at', 'trunc'],
      },
      {
        path: '/api/bot/v1/sales/leads',
        load: () => import('@/app/api/bot/v1/sales/leads/route'),
        kind: 'list',
        expectedCols: ['id', 'name', 'email', 'company', 'stage', 'value', 'notes', 'assigned_to', 'assigned_to_name', 'created_at', 'updated_at', 'trunc'],
      },
      {
        path: '/api/bot/v1/pm/status-drafts',
        load: () => import('@/app/api/bot/v1/pm/status-drafts/route'),
        kind: 'list',
        expectedCols: ['id', 'week_start', 'stats', 'draft', 'model', 'tokens_in', 'tokens_out', 'generated_at', 'generated_by', 'trunc'],
      },
      {
        path: '/api/bot/v1/ceo/briefings',
        load: () => import('@/app/api/bot/v1/ceo/briefings/route'),
        kind: 'list',
        expectedCols: ['id', 'date', 'stats', 'narrative', 'model', 'tokens_in', 'tokens_out', 'generated_at', 'generated_by', 'trunc'],
      },
      {
        path: '/api/bot/v1/marketing/content-drafts',
        load: () => import('@/app/api/bot/v1/marketing/content-drafts/route'),
        kind: 'list',
        expectedCols: ['id', 'source_title', 'source_type', 'source_content', 'outputs', 'model', 'tokens_in', 'tokens_out', 'created_at', 'created_by', 'trunc'],
      },
      {
        path: '/api/bot/v1/research/posts',
        load: () => import('@/app/api/bot/v1/research/posts/route'),
        kind: 'list',
        expectedCols: ['id', 'title', 'slug', 'summary', 'cover_url', 'body', 'published', 'published_at', 'author_id', 'author_name', 'created_at', 'updated_at', 'trunc'],
      },
      {
        path: '/api/bot/v1/admin/overview',
        load: () => import('@/app/api/bot/v1/admin/overview/route'),
        kind: 'object',
      },
    ];

    for (const r of routes) {
      const { GET } = await r.load();
      const res = await GET(new Request(`http://local${r.path}`, { headers }));
      expect(res.status, `${r.path} status`).toBe(200);
      expect(res.headers.get('Cache-Control')).toBe('private, no-store');
      expect(res.headers.get('Vary')).toBe('Authorization');
      expect(res.headers.get('X-Request-Id')).toBeTruthy();
      expect(res.headers.get('ETag')).toBeTruthy();

      const body = await res.json();
      expect(body.v).toBe(1);
      expect(body.rid).toBe(res.headers.get('X-Request-Id'));
      expect(Array.isArray(body.untrusted)).toBe(true);
      assertNoSecretsOrPayRates(body);

      if (r.kind === 'list') {
        expect(body.data.cols).toEqual(r.expectedCols);
        expect(Array.isArray(body.data.rows)).toBe(true);
        expect(body.data.rows.length).toBeGreaterThan(0);
      } else if (r.path === '/api/bot/v1/dashboard') {
        for (const k of ['date_pht', 'is_friday_report_due', 'my_hours', 'attendance_today', 'reports_summary', 'workspace_priorities', 'my_tasks', 'upcoming_deadlines', 'blockers', 'project_health', 'recent_activity', 'trunc']) {
          expect(k in body.data).toBe(true);
        }
        expect(JSON.stringify(body.data)).not.toContain('<script>');
        expect(body.data.blockers.length + body.data.recent_activity.length).toBeGreaterThan(0);
      } else if (r.path === '/api/bot/v1/admin/overview') {
        for (const k of ['overtime_requests', 'overtime_trunc', 'presence_pings', 'presence_pings_trunc', 'lms_summary', 'staff_directory', 'staff_trunc', 'trunc']) {
          expect(k in body.data).toBe(true);
        }
      }
    }

    // Verify DB select() calls on sensitive tables never requested wildcard or secret/pay columns
    const sensitiveSelects = dbMock.calls
      .filter(c => ['users', 'candidates', 'onboarders', 'timesheet_edit_requests', 'presence_pings'].includes(c.table))
      .flatMap(c => c.steps.filter(s => s.method === 'select').map(s => String(s.args[0] ?? '')));
    for (const sel of sensitiveSelects) {
      expect(sel).not.toBe('*');
      expect(sel).not.toContain('hourly_rate_usd');
      expect(sel).not.toContain('contractor_payment_details');
      expect(sel).not.toContain('consent_token');
      expect(sel).not.toContain('onboarding_form_token_hash');
      expect(sel).not.toContain('password_hash');
      expect(sel).not.toContain('from_photo_url');
    }
  });

  // [AC-1 | SPEC-portal-api-phase2 | FR-009]
  it('returns /api/bot/v1/me with account metadata for portal:read without email or secrets', async () => {
    const tables = buildSeedTables();
    const { token, key } = mintKey(10); // Sales Lead
    tables.api_keys.push(key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);

    const { GET: getMe } = await import('@/app/api/bot/v1/me/route');
    const res = await getMe(new Request('http://local/api/bot/v1/me', {
      headers: { Authorization: `Bearer ${token}` },
    }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.scopes).toEqual(['portal:read']);
    expect(body.data.account).toMatchObject({
      id: 10,
      name: 'Sales Lead',
      username: 'saleslead',
      role: 'lead',
      role_display: 'Lead',
      team: 'Sales',
      job_title: 'Sales Lead',
      has_time_approvals: true,
      is_admin: false,
    });
    expect(body.data.account.email).toBeUndefined();
    assertNoSecretsOrPayRates(body);
  });

  // [AC-20 | SPEC-portal-api-phase2 | FR-013 | FR-014 | NFR-004]
  it('sanitizes HTML, enforces 1500 vs 16000 full=1 truncation, cleans JSONB & weekly_reports JSON strings, and normalizes timestamps', async () => {
    const tables = buildSeedTables();
    const { token, key } = mintKey(1);
    tables.api_keys.push(key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);
    const headers = { Authorization: `Bearer ${token}` };

    // 1. research/posts default vs full=1 + timestamp normalization + XSS strip
    const { GET: getPosts } = await import('@/app/api/bot/v1/research/posts/route');
    const compactPost = await getPosts(new Request('http://local/api/bot/v1/research/posts', { headers }));
    expect(compactPost.status).toBe(200);
    const compactBody = await compactPost.json();
    const pRow = rowToObj(compactBody.data.cols, compactBody.data.rows[0]);
    expect(String(pRow.body)).not.toContain('<script>');
    expect(String(pRow.body).length).toBeLessThanOrEqual(1500);
    expect(pRow.trunc).toBe(true);
    expect(pRow.created_at).toBe('2026-10-16T15:46:18.387301Z');
    expect(compactBody.untrusted).toEqual(expect.arrayContaining(['title', 'summary', 'body', 'author_name']));

    const fullPost = await getPosts(new Request('http://local/api/bot/v1/research/posts?full=1', { headers }));
    expect(fullPost.status).toBe(200);
    const fullBody = await fullPost.json();
    const fullRow = rowToObj(fullBody.data.cols, fullBody.data.rows[0]);
    expect(String(fullRow.body).length).toBeGreaterThan(1500);
    expect(fullRow.trunc).toBe(false);

    // 2. marketing/content-drafts JSONB cleanJson strips HTML inside outputs.newsletter_html + full=1 expansion
    const { GET: getMarketing } = await import('@/app/api/bot/v1/marketing/content-drafts/route');
    const mRes = await getMarketing(new Request('http://local/api/bot/v1/marketing/content-drafts', { headers }));
    expect(mRes.status).toBe(200);
    const mBody = await mRes.json();
    const mRow = rowToObj(mBody.data.cols, mBody.data.rows[0]);
    expect(JSON.stringify(mRow.outputs)).not.toContain('<script>');
    expect(String((mRow.outputs as { newsletter_html: string }).newsletter_html).length).toBeLessThanOrEqual(1500);
    expect(mRow.trunc).toBe(true);

    const mFullRes = await getMarketing(new Request('http://local/api/bot/v1/marketing/content-drafts?full=1', { headers }));
    expect(mFullRes.status).toBe(200);
    const mFullBody = await mFullRes.json();
    const mFullRow = rowToObj(mFullBody.data.cols, mFullBody.data.rows[0]);
    expect(String((mFullRow.outputs as { newsletter_html: string }).newsletter_html).length).toBeGreaterThan(1500);
    expect(mFullRow.trunc).toBe(false);

    // 3. recruiting/candidates JSONB cleanJson + unsafe website link stripped to null + full=1 expansion
    const { GET: getCandidates } = await import('@/app/api/bot/v1/recruiting/candidates/route');
    const cRes = await getCandidates(new Request('http://local/api/bot/v1/recruiting/candidates', { headers }));
    expect(cRes.status).toBe(200);
    const cBody = await cRes.json();
    const cRow = rowToObj(cBody.data.cols, cBody.data.rows[0]);
    expect(cRow.id).toBe(30); // ordered id DESC
    expect(JSON.stringify(cRow.skills)).not.toContain('onerror');
    expect(cRow.website).toBeNull();
    expect(String(cRow.summary).length).toBeLessThanOrEqual(1500);
    expect(cRow.trunc).toBe(true);

    const cFullRes = await getCandidates(new Request('http://local/api/bot/v1/recruiting/candidates?full=1', { headers }));
    expect(cFullRes.status).toBe(200);
    const cFullBody = await cFullRes.json();
    const cFullRow = rowToObj(cFullBody.data.cols, cFullBody.data.rows[0]);
    expect(String(cFullRow.summary).length).toBe(2000);
    expect(cFullRow.trunc).toBe(false);

    // 4. pm/status-drafts & ceo/briefings default 1500 truncation vs full=1 up to 16000
    const { GET: getStatusDrafts } = await import('@/app/api/bot/v1/pm/status-drafts/route');
    const pmCompact = await getStatusDrafts(new Request('http://local/api/bot/v1/pm/status-drafts', { headers }));
    expect(pmCompact.status).toBe(200);
    const pmCompactBody = await pmCompact.json();
    const pmCompactRow = rowToObj(pmCompactBody.data.cols, pmCompactBody.data.rows[0]);
    expect(String(pmCompactRow.draft).length).toBeLessThanOrEqual(1500);
    expect(pmCompactRow.trunc).toBe(true);

    const pmFull = await getStatusDrafts(new Request('http://local/api/bot/v1/pm/status-drafts?full=1', { headers }));
    expect(pmFull.status).toBe(200);
    const pmFullBody = await pmFull.json();
    const pmFullRow = rowToObj(pmFullBody.data.cols, pmFullBody.data.rows[0]);
    expect(String(pmFullRow.draft).length).toBe(2000);
    expect(pmFullRow.trunc).toBe(false);

    const { GET: getBriefings } = await import('@/app/api/bot/v1/ceo/briefings/route');
    const ceoCompact = await getBriefings(new Request('http://local/api/bot/v1/ceo/briefings', { headers }));
    expect(ceoCompact.status).toBe(200);
    const ceoCompactBody = await ceoCompact.json();
    const ceoCompactRow = rowToObj(ceoCompactBody.data.cols, ceoCompactBody.data.rows[0]);
    expect(String(ceoCompactRow.narrative).length).toBeLessThanOrEqual(1500);
    expect(ceoCompactRow.trunc).toBe(true);

    const ceoFull = await getBriefings(new Request('http://local/api/bot/v1/ceo/briefings?full=1', { headers }));
    expect(ceoFull.status).toBe(200);
    const ceoFullBody = await ceoFull.json();
    const ceoFullRow = rowToObj(ceoFullBody.data.cols, ceoFullBody.data.rows[0]);
    expect(String(ceoFullRow.narrative).length).toBe(2000);
    expect(ceoFullRow.trunc).toBe(false);

    // full=1 still caps at 16000 and sets trunc=true when exceeded
    tables.status_drafts.push({
      id: 2, week_start: '2026-11-23', stats: {}, draft: 'B'.repeat(16500),
      model: 'gemini-2.5-flash', tokens_in: 10, tokens_out: 20, generated_at: '2026-10-16 15:46:18.387301+00', generated_by: 1,
    });
    const pmCap = await getStatusDrafts(new Request('http://local/api/bot/v1/pm/status-drafts?week_start=2026-11-23&full=1', { headers }));
    expect(pmCap.status).toBe(200);
    const pmCapBody = await pmCap.json();
    const pmCapRow = rowToObj(pmCapBody.data.cols, pmCapBody.data.rows[0]);
    expect(String(pmCapRow.draft).length).toBe(16000);
    expect(pmCapRow.trunc).toBe(true);

    // 5. weekly-reports JSON string parsing + malformed JSON fallback
    const { GET: getWeekly } = await import('@/app/api/bot/v1/weekly-reports/route');
    const wRes = await getWeekly(new Request('http://local/api/bot/v1/weekly-reports', { headers }));
    expect(wRes.status).toBe(200);
    const wBody = await wRes.json();
    const wRow = rowToObj(wBody.data.cols, wBody.data.rows[0]);
    expect(Array.isArray(wRow.client_engagements)).toBe(true);
    expect(JSON.stringify(wRow.client_engagements)).not.toContain('<script>');
    expect(typeof wRow.meetings).toBe('string'); // Malformed JSON falls back to sanitized text()
    expect(String(wRow.meetings)).not.toContain('<script>');
  });

  // [AC-21 | SPEC-portal-api-phase2 | FR-011..FR-015 | NFR-004]
  it('computes monthly attendance rollups across weekday/weekend boundaries and paginates with cursor', async () => {
    const pgTs = '2026-12-02 09:00:00+00';
    const tables = buildSeedTables();
    tables.users = tables.users.filter(u => u.id === 1 || u.id === 10);
    tables.attendance = [
      {
        id: 1, user_id: 1, week_start: '2026-12-07',
        monday_status: 'present', tuesday_status: 'wfh', wednesday_status: 'leave',
        thursday_status: 'absent', friday_status: 'present', saturday_status: 'present', sunday_status: null,
        notes: 'Dec 7 week', submitted_at: pgTs, edited_by: null, edited_at: null,
      },
      {
        id: 2, user_id: 10, week_start: '2026-11-30',
        monday_status: 'wfh', tuesday_status: 'present', wednesday_status: 'present',
        thursday_status: 'leave', friday_status: 'present', saturday_status: null, sunday_status: null,
        notes: 'Nov 30 week', submitted_at: pgTs, edited_by: null, edited_at: null,
      },
    ];
    tables.timesheets = [
      { id: 1, user_id: 1, date: '2026-12-08', duration_seconds: 7200, clocked_in_at: pgTs, clocked_out_at: pgTs },
      { id: 2, user_id: 10, date: '2026-12-01', duration_seconds: 14400, clocked_in_at: pgTs, clocked_out_at: pgTs },
      { id: 3, user_id: 10, date: '2026-11-30', duration_seconds: 9999, clocked_in_at: pgTs, clocked_out_at: pgTs },
    ];

    const { token, key } = mintKey(1);
    tables.api_keys.push(key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);
    const headers = { Authorization: `Bearer ${token}` };

    const { GET: getAttendance } = await import('@/app/api/bot/v1/attendance/route');

    const p1 = await getAttendance(new Request('http://local/api/bot/v1/attendance?month=2026-12&limit=1', { headers }));
    expect(p1.status).toBe(200);
    const p1Body = await p1.json();
    expect(p1Body.data.rows.length).toBe(1);
    expect(typeof p1Body.data.next).toBe('string');
    const r1 = rowToObj(p1Body.data.cols, p1Body.data.rows[0]);
    expect(r1).toMatchObject({
      user_id: 1,
      month: '2026-12',
      present: 2,
      wfh: 1,
      leave: 1,
      absent: 1,
      weekend_work: 1,
      total_seconds: 7200,
    });
    expect(typeof r1.workdays).toBe('number');
    expect(Number(r1.workdays)).toBeGreaterThanOrEqual(3);

    const p2 = await getAttendance(new Request(`http://local/api/bot/v1/attendance?month=2026-12&limit=1&cursor=${encodeURIComponent(p1Body.data.next)}`, { headers }));
    expect(p2.status).toBe(200);
    const p2Body = await p2.json();
    expect(p2Body.data.rows.length).toBe(1);
    expect(p2Body.data.next).toBeNull();
    const r2 = rowToObj(p2Body.data.cols, p2Body.data.rows[0]);
    expect(r2).toMatchObject({
      user_id: 10,
      month: '2026-12',
      present: 3,
      wfh: 0,
      leave: 1,
      absent: 0,
      weekend_work: 0,
      total_seconds: 14400,
    });
    expect(typeof r2.workdays).toBe('number');
    expect(Number(r2.workdays)).toBeGreaterThanOrEqual(3);
  });

  // [AC-21 | SPEC-portal-api-phase2 | FR-011..FR-015 | NFR-004]
  it('supports positive q literal matches, route filters across Phase 2 endpoints, and fields= subset projection on object routes', async () => {
    const pgTs = '2026-10-16 15:46:18.387301+00';
    const tables = buildSeedTables();
    tables.timesheet_edit_requests.push({
      id: 11, user_id: 10, timesheet_id: 2, date: '2026-12-01',
      current_clock_in: '09:00', current_clock_out: '17:00',
      requested_clock_in: '08:30', requested_clock_out: '17:00',
      reason: 'Approved edit', document_name: null, document_path: null,
      status: 'approved', requested_at: pgTs, decided_by: 1, decided_at: pgTs,
      decision_comment: 'OK', stage: 'done', supervisor_id: 1,
      supervisor_decision: 'approved', supervisor_note: null, supervisor_decided_at: pgTs,
      supervisor_reminded_at: null,
    });
    tables.weekly_reports.push({
      id: 3, user_id: 20, week_start: '2025-11-03',
      client_engagements: '[]', risks: '[]', meetings: '[]', ideas: 'Draft',
      submitted_at: null, updated_at: pgTs,
    });
    tables.positions.push({
      id: 6, job_title: 'Contract Designer', slug: 'contract-designer', location: 'Manila',
      job_description: '<p>UI/UX</p>', is_open: false, placement_type: 'client',
      compensation: '$2k', employment_type: 'contractual', openings: 1,
      created_by: 1, created_at: pgTs, updated_at: pgTs,
    });
    tables.onboarders[0].status = 'day_one';
    tables.onboarders.push({
      id: 41, candidate_id: 29, user_id: 20, full_name: 'Eva Intern',
      personal_email: 'eva@example.invalid', romega_email: 'eva@romega.test',
      phone: '555-5555', onboarder_type: 'intern', role_title: 'QA Intern',
      team: 'QA', direct_supervisor: 'Sales Lead', direct_supervisor_id: 10,
      onboarding_lead: 'Founder Root', onboarding_lead_id: 1, onboarding_session_id: 7,
      meeting_availability: 'Wed AM', onboarding_form_submitted_at: pgTs, status: 'pre_onboarding',
      sow_sent_at: null, sow_signed_at: null, teams_installed_at: null, gmail_created_at: null,
      signature_set_at: null, jibble_invited_at: null, wise_setup_at: null,
      group_chats_joined_at: null, orientation_done_at: null, start_date: '2026-12-01',
      notes: 'Intern onboarding', created_at: pgTs, updated_at: pgTs,
    });
    tables.leads.push({
      id: 3, name: 'Regex C++ Lead', email: 'plus+tag@gamma.invalid', company: 'Gamma.Corp',
      stage: 'won', value: 5000, notes: 'Tier+1', assigned_to: 1,
      created_at: pgTs, updated_at: pgTs,
    });
    tables.status_drafts.push({
      id: 2, week_start: '2026-11-23', stats: {}, draft: 'Prior week draft',
      model: 'gemini-2.5-flash', tokens_in: 50, tokens_out: 100, generated_at: pgTs, generated_by: 1,
    });
    tables.briefings.push({
      id: 2, date: '2026-11-30', stats: {}, narrative: 'Prior day briefing',
      model: 'gemini-2.5-flash', tokens_in: 60, tokens_out: 120, generated_at: pgTs, generated_by: 1,
    });
    tables.content_drafts.push({
      id: 2, source_title: 'Blog Post', source_type: 'blog', source_content: 'Blog content',
      outputs: { linkedin: 'Blog summary' }, model: 'gemini-2.5-flash',
      tokens_in: 40, tokens_out: 80, created_at: pgTs, created_by: 1,
    });
    tables.research_posts.push({
      id: 2, title: 'Unpublished Draft', slug: 'unpublished-draft', summary: 'Draft summary',
      cover_image_path: null, body_html: '<p>Draft body</p>', published: false,
      published_at: null, author_id: 1, author_name: 'Founder Root', created_at: pgTs, updated_at: pgTs,
    });

    const { token, key } = mintKey(1);
    tables.api_keys.push(key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);
    const headers = { Authorization: `Bearer ${token}` };

    const idsFrom = async (res: Response, idCol = 'id') => {
      expect(res.status).toBe(200);
      const body = await res.json();
      return body.data.rows.map((r: unknown[]) => rowToObj(body.data.cols, r)[idCol]);
    };

    // q= positive literal match (including '.' and '+') and negative non-match
    const { GET: getLeads } = await import('@/app/api/bot/v1/sales/leads/route');
    expect(await idsFrom(await getLeads(new Request('http://local/api/bot/v1/sales/leads?q=acme.invalid', { headers })))).toEqual([1]);
    expect(await idsFrom(await getLeads(new Request('http://local/api/bot/v1/sales/leads?q=acmexinvalid', { headers })))).toEqual([]);
    expect(await idsFrom(await getLeads(new Request(`http://local/api/bot/v1/sales/leads?q=${encodeURIComponent('C++')}`, { headers })))).toEqual([3]);
    expect(await idsFrom(await getLeads(new Request('http://local/api/bot/v1/sales/leads?q=nonexistent-lead-xyz', { headers })))).toEqual([]);
    expect(await idsFrom(await getLeads(new Request('http://local/api/bot/v1/sales/leads?stage=proposal&assigned_to=10', { headers })))).toEqual([1]);
    expect(await idsFrom(await getLeads(new Request('http://local/api/bot/v1/sales/leads?stage=won&assigned_to=1', { headers })))).toEqual([3]);

    // time-approvals filters
    const { GET: getTimeApprovals } = await import('@/app/api/bot/v1/time-approvals/route');
    expect(await idsFrom(await getTimeApprovals(new Request('http://local/api/bot/v1/time-approvals?status=pending&stage=supervisor&user_id=20', { headers })))).toEqual([10]);
    expect(await idsFrom(await getTimeApprovals(new Request('http://local/api/bot/v1/time-approvals?status=approved&stage=done&user_id=10', { headers })))).toEqual([11]);

    // weekly-reports filters (fixed past Monday 2025-11-03 never collides with currentPhtMonday())
    const { GET: getWeekly } = await import('@/app/api/bot/v1/weekly-reports/route');
    expect(await idsFrom(await getWeekly(new Request('http://local/api/bot/v1/weekly-reports?week=2025-11-03&user_id=10', { headers })), 'user_id')).toEqual([10]);
    expect(await idsFrom(await getWeekly(new Request('http://local/api/bot/v1/weekly-reports?week=2025-11-03&submitted=true', { headers })), 'user_id')).toEqual([10]);
    const unsubmittedIds = await idsFrom(await getWeekly(new Request('http://local/api/bot/v1/weekly-reports?week=2025-11-03&submitted=false', { headers })), 'user_id');
    expect(unsubmittedIds).toContain(20);
    expect(unsubmittedIds).not.toContain(10);

    // recruiting/candidates filters
    const { GET: getCandidates } = await import('@/app/api/bot/v1/recruiting/candidates/route');
    expect(await idsFrom(await getCandidates(new Request('http://local/api/bot/v1/recruiting/candidates?status=interview', { headers })))).toEqual([30]);
    expect(await idsFrom(await getCandidates(new Request('http://local/api/bot/v1/recruiting/candidates?source=LinkedIn', { headers })))).toEqual([29]);
    expect(await idsFrom(await getCandidates(new Request('http://local/api/bot/v1/recruiting/candidates?position_id=5', { headers })))).toEqual([30, 29]);
    expect(await idsFrom(await getCandidates(new Request('http://local/api/bot/v1/recruiting/candidates?position_id=999', { headers })))).toEqual([]);

    // recruiting/positions filters
    const { GET: getPositions } = await import('@/app/api/bot/v1/recruiting/positions/route');
    expect(await idsFrom(await getPositions(new Request('http://local/api/bot/v1/recruiting/positions?is_open=true&placement_type=internal&employment_type=full_time', { headers })))).toEqual([5]);
    expect(await idsFrom(await getPositions(new Request('http://local/api/bot/v1/recruiting/positions?is_open=false&placement_type=client&employment_type=contractual', { headers })))).toEqual([6]);

    // onboarding/onboarders filters
    const { GET: getOnboarders } = await import('@/app/api/bot/v1/onboarding/onboarders/route');
    expect(await idsFrom(await getOnboarders(new Request('http://local/api/bot/v1/onboarding/onboarders?status=day_one&type=contractor', { headers })))).toEqual([40]);
    expect(await idsFrom(await getOnboarders(new Request('http://local/api/bot/v1/onboarding/onboarders?status=pre_onboarding&type=intern', { headers })))).toEqual([41]);

    // pm/status-drafts, ceo/briefings, marketing/content-drafts, research/posts filters
    const { GET: getStatusDrafts } = await import('@/app/api/bot/v1/pm/status-drafts/route');
    expect(await idsFrom(await getStatusDrafts(new Request('http://local/api/bot/v1/pm/status-drafts?week_start=2026-11-30', { headers })))).toEqual([1]);
    expect(await idsFrom(await getStatusDrafts(new Request('http://local/api/bot/v1/pm/status-drafts?week_start=2026-11-23', { headers })))).toEqual([2]);

    const { GET: getBriefings } = await import('@/app/api/bot/v1/ceo/briefings/route');
    expect(await idsFrom(await getBriefings(new Request('http://local/api/bot/v1/ceo/briefings?date=2026-12-01', { headers })))).toEqual([1]);
    expect(await idsFrom(await getBriefings(new Request('http://local/api/bot/v1/ceo/briefings?date=2026-11-30', { headers })))).toEqual([2]);

    const { GET: getMarketing } = await import('@/app/api/bot/v1/marketing/content-drafts/route');
    expect(await idsFrom(await getMarketing(new Request('http://local/api/bot/v1/marketing/content-drafts?source_type=newsletter', { headers })))).toEqual([1]);
    expect(await idsFrom(await getMarketing(new Request('http://local/api/bot/v1/marketing/content-drafts?source_type=blog', { headers })))).toEqual([2]);

    const { GET: getPosts } = await import('@/app/api/bot/v1/research/posts/route');
    expect(await idsFrom(await getPosts(new Request('http://local/api/bot/v1/research/posts?published=true', { headers })))).toEqual([1]);
    expect(await idsFrom(await getPosts(new Request('http://local/api/bot/v1/research/posts?published=false', { headers })))).toEqual([2]);

    // ?fields= subset projection on /dashboard and /admin/overview
    const { GET: getDashboard } = await import('@/app/api/bot/v1/dashboard/route');
    const dProj = await getDashboard(new Request('http://local/api/bot/v1/dashboard?fields=date_pht,my_hours', { headers }));
    expect(dProj.status).toBe(200);
    const dProjBody = await dProj.json();
    expect(Object.keys(dProjBody.data).sort()).toEqual(['date_pht', 'my_hours']);
    expect(dProjBody.untrusted).toEqual([]);

    const { GET: getAdminOverview } = await import('@/app/api/bot/v1/admin/overview/route');
    const aProj = await getAdminOverview(new Request('http://local/api/bot/v1/admin/overview?fields=staff_directory,staff_trunc', { headers }));
    expect(aProj.status).toBe(200);
    const aProjBody = await aProj.json();
    expect(Object.keys(aProjBody.data).sort()).toEqual(['staff_directory', 'staff_trunc']);
    expect(aProjBody.untrusted).toEqual(['staff_directory']);
  });

  // [AC-21 | SPEC-portal-api-phase2 | FR-011 | FR-015 | NFR-004]
  it('validates query parameters strictly (boundaries, null/empty, type-mismatch, duplicates, unknown fields, injection)', async () => {
    const tables = buildSeedTables();
    const { token, key } = mintKey(1);
    tables.api_keys.push(key);
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);
    const headers = { Authorization: `Bearer ${token}` };

    const { GET: getAttendance } = await import('@/app/api/bot/v1/attendance/route');
    const { GET: getCandidates } = await import('@/app/api/bot/v1/recruiting/candidates/route');
    const { GET: getWeekly } = await import('@/app/api/bot/v1/weekly-reports/route');
    const { GET: getOnboarders } = await import('@/app/api/bot/v1/onboarding/onboarders/route');
    const { GET: getLeads } = await import('@/app/api/bot/v1/sales/leads/route');
    const { GET: getBriefings } = await import('@/app/api/bot/v1/ceo/briefings/route');
    const { GET: getAdminOverview } = await import('@/app/api/bot/v1/admin/overview/route');

    // Valid boundaries & paging
    expect((await getAttendance(new Request('http://local/api/bot/v1/attendance?week=2026-11-30', { headers }))).status).toBe(200);
    const monthRes = await getAttendance(new Request('http://local/api/bot/v1/attendance?month=2026-12&limit=1', { headers }));
    expect(monthRes.status).toBe(200);
    const monthBody = await monthRes.json();
    expect(monthBody.data.cols).toEqual(['user_id', 'name', 'team', 'role', 'month', 'present', 'wfh', 'leave', 'absent', 'weekend_work', 'workdays', 'total_seconds', 'trunc']);
    expect(typeof monthBody.data.next).toBe('string');

    // Cursor pagination round-trip on candidates (2 rows seeded, limit=1)
    const page1 = await getCandidates(new Request('http://local/api/bot/v1/recruiting/candidates?limit=1', { headers }));
    expect(page1.status).toBe(200);
    const page1Body = await page1.json();
    expect(page1Body.data.rows.length).toBe(1);
    expect(typeof page1Body.data.next).toBe('string');
    const page2 = await getCandidates(new Request(`http://local/api/bot/v1/recruiting/candidates?limit=1&cursor=${encodeURIComponent(page1Body.data.next)}`, { headers }));
    expect(page2.status).toBe(200);
    const page2Body = await page2.json();
    expect(page2Body.data.rows.length).toBe(1);
    expect(page2Body.data.next).toBeNull();

    // Injection-shaped q search string treated literally (never SQL error)
    const sqliRes = await getLeads(new Request(`http://local/api/bot/v1/sales/leads?q=${encodeURIComponent("' OR 1=1; -- %_")}`, { headers }));
    expect(sqliRes.status).toBe(200);
    expect((await sqliRes.json()).data.rows).toEqual([]);

    // Invalid / boundary / type-mismatch / duplicate / NUL inputs -> 400 invalid_request
    const badRequests: Array<Promise<Response>> = [
      getAttendance(new Request('http://local/api/bot/v1/attendance?week=2026-12-01&month=2026-12', { headers })), // mutual exclusion
      getAttendance(new Request('http://local/api/bot/v1/attendance?month=2026-13', { headers })), // invalid month
      getAttendance(new Request('http://local/api/bot/v1/attendance?week=not-a-date', { headers })), // bad date
      getAttendance(new Request('http://local/api/bot/v1/attendance?limit=0', { headers })), // below min
      getAttendance(new Request('http://local/api/bot/v1/attendance?limit=101', { headers })), // above max
      getAttendance(new Request('http://local/api/bot/v1/attendance?limit=10&limit=20', { headers })), // duplicate param
      getAttendance(new Request('http://local/api/bot/v1/attendance?unknown=1', { headers })), // unknown param
      getAttendance(new Request('http://local/api/bot/v1/attendance?fields=hourly_rate_usd', { headers })), // disallowed field
      getAttendance(new Request('http://local/api/bot/v1/attendance?fields=user_id,user_id', { headers })), // duplicate field
      getCandidates(new Request('http://local/api/bot/v1/recruiting/candidates?cursor=corrupt-cursor', { headers })), // bad cursor
      getCandidates(new Request('http://local/api/bot/v1/recruiting/candidates?full=2', { headers })), // bad full
      getCandidates(new Request(`http://local/api/bot/v1/recruiting/candidates?q=${'x'.repeat(201)}`, { headers })), // q > 200
      getCandidates(new Request('http://local/api/bot/v1/recruiting/candidates?q=bad%00null', { headers })), // NUL byte
      getWeekly(new Request('http://local/api/bot/v1/weekly-reports?user_id=abc', { headers })), // type mismatch
      getWeekly(new Request('http://local/api/bot/v1/weekly-reports?submitted=maybe', { headers })), // invalid bool
      getOnboarders(new Request('http://local/api/bot/v1/onboarding/onboarders?type=fulltime', { headers })), // invalid enum
      getBriefings(new Request('http://local/api/bot/v1/ceo/briefings?date=2026-02-30', { headers })), // impossible calendar date
      getAdminOverview(new Request('http://local/api/bot/v1/admin/overview?fields=hourly_rate_usd', { headers })), // invalid object field
    ];

    for (const reqPromise of badRequests) {
      const res = await reqPromise;
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error.code).toBe('invalid_request');
      expect(body.data).toBeUndefined();
    }
  });

  // [AC-2 | AC-4 | AC-5 | AC-21 | SPEC-portal-api-phase2 | BR-001 | NFR-001]
  it('enforces GET-only 405, Origin 403, conditional 304, rate-limit 429, and fail-closed 503 across Phase 2 routes', async () => {
    const tables = buildSeedTables();
    const { token, key } = mintKey(1);
    tables.api_keys.push(key);
    const dbMock = createRelationalMockDb(tables);
    mockCreateAdminClient.mockReturnValue(dbMock.db);
    const headers = { Authorization: `Bearer ${token}` };

    const salesMod = await import('@/app/api/bot/v1/sales/leads/route');

    // Unsupported HTTP methods -> 405 Allow: GET without hitting business tables
    for (const method of ['HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const fn = salesMod[method];
      const res = await fn(new Request('http://local/api/bot/v1/sales/leads', { method, headers }));
      expect(res.status).toBe(405);
      expect(res.headers.get('Allow')).toBe('GET');
    }
    expect(dbMock.calls.some(c => c.table === 'leads')).toBe(false);

    // Browser Origin denied with zero CORS headers
    const originRes = await salesMod.GET(new Request('http://local/api/bot/v1/sales/leads', {
      headers: { ...headers, Origin: 'https://evil.example.invalid' },
    }));
    expect(originRes.status).toBe(403);
    expect((await originRes.json()).error.code).toBe('origin_denied');
    expect([...originRes.headers.keys()].some(k => k.startsWith('access-control-'))).toBe(false);

    // Conditional 304 matches strong ETag and wildcard *, while weak W/ tag mismatches -> 200
    const first = await salesMod.GET(new Request('http://local/api/bot/v1/sales/leads', { headers }));
    const tag = first.headers.get('ETag')!;
    const condMatch = await salesMod.GET(new Request('http://local/api/bot/v1/sales/leads', {
      headers: { ...headers, 'If-None-Match': tag },
    }));
    expect(condMatch.status).toBe(304);
    expect(await condMatch.text()).toBe('');
    expect(condMatch.headers.get('X-Request-Id')).toBeTruthy();
    expect(condMatch.headers.get('Cache-Control')).toBe('private, no-store');

    const wildcardMatch = await salesMod.GET(new Request('http://local/api/bot/v1/sales/leads', {
      headers: { ...headers, 'If-None-Match': '*' },
    }));
    expect(wildcardMatch.status).toBe(304);
    expect(await wildcardMatch.text()).toBe('');
    expect(wildcardMatch.headers.get('X-Request-Id')).toBeTruthy();
    expect(wildcardMatch.headers.get('Cache-Control')).toBe('private, no-store');

    const weakMismatch = await salesMod.GET(new Request('http://local/api/bot/v1/sales/leads', {
      headers: { ...headers, 'If-None-Match': `W/${tag}` },
    }));
    expect(weakMismatch.status).toBe(200);
    expect((await weakMismatch.json()).data.rows.length).toBeGreaterThan(0);

    // Rate limit exceeded -> 429 Retry-After even with If-None-Match
    const limitedDb = createRelationalMockDb(tables, { rateCount: 121 });
    mockCreateAdminClient.mockReturnValue(limitedDb.db);
    const rateRes = await salesMod.GET(new Request('http://local/api/bot/v1/sales/leads', {
      headers: { ...headers, 'If-None-Match': tag },
    }));
    expect(rateRes.status).toBe(429);
    expect(Number(rateRes.headers.get('Retry-After'))).toBeGreaterThan(0);

    // Fail-closed 503 when api_audit_log fails or pepper is missing
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const auditFailDb = createRelationalMockDb(tables, {
      failOnTable: t => (t === 'api_audit_log' ? { message: 'audit down' } : null),
    });
    mockCreateAdminClient.mockReturnValue(auditFailDb.db);
    const auditFailRes = await salesMod.GET(new Request('http://local/api/bot/v1/sales/leads', {
      headers: { ...headers, 'If-None-Match': tag },
    }));
    expect(auditFailRes.status).toBe(503);
    expect(auditFailRes.headers.has('ETag')).toBe(false);
    expect((await auditFailRes.json()).error).toEqual({ code: 'unavailable', msg: 'Service unavailable' });

    delete process.env.BOT_API_KEY_PEPPER;
    mockCreateAdminClient.mockReturnValue(createRelationalMockDb(tables).db);
    const noPepperRes = await salesMod.GET(new Request('http://local/api/bot/v1/sales/leads', { headers }));
    expect(noPepperRes.status).toBe(503);
  });
});