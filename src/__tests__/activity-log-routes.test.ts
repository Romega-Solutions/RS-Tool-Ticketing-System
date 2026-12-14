import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '@/lib/session';

const ADMIN: SessionUser = {
  id: 1, email: 'admin@x.com', name: 'Admin', username: 'admin', role: 'admin',
  team: null, jobTitle: null, isOnboarding: false, toolAccess: [],
};

type Chain = Record<string, ReturnType<typeof vi.fn>> & { then: unknown };

// Chainable postgrest double: filters are recorded, not applied.
function chainable(result: { data: unknown; error?: unknown }): Chain {
  const obj: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'in', 'not', 'is', 'or', 'gte', 'lte', 'order', 'limit', 'neq', 'maybeSingle', 'upsert', 'delete', 'insert']) {
    obj[m] = vi.fn(() => obj);
  }
  obj.then = (resolve: (v: typeof result) => void) => resolve(result);
  return obj as Chain;
}

function mockDb(tables: Record<string, { data: unknown; error?: unknown }>) {
  const chains: Record<string, Chain> = {};
  const from = vi.fn((table: string) => {
    if (!tables[table]) throw new Error(`no mock for table ${table}`);
    chains[table] ??= chainable(tables[table]);
    return chains[table];
  });
  vi.doMock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({ from })) }));
  return chains;
}

function mockCommon() {
  vi.doMock('@/lib/session', () => ({ getSession: vi.fn().mockResolvedValue(ADMIN) }));
  vi.doMock('@/lib/rate-limit', () => ({ enforceRateLimit: vi.fn(), keyByUser: vi.fn(() => 'k') }));
  const recordAudit = vi.fn();
  vi.doMock('@/lib/audit', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/lib/audit')>()), recordAudit }));
  return recordAudit;
}

describe('reporting line + photo routes write activity log entries', () => {
  beforeEach(() => { vi.resetModules(); vi.restoreAllMocks(); });

  async function setup() {
    const recordAudit = mockCommon();
    vi.doMock('@/lib/storage', () => ({ uploadUserPhoto: vi.fn().mockResolvedValue('users/9/p.png'), userPhotoUrl: vi.fn(() => 'https://cdn/p.png') }));
    vi.doMock('@/lib/reporting-tree-server', () => ({ loadReportingGraph: vi.fn().mockResolvedValue({}) }));
    vi.doMock('@/lib/reporting-tree', () => ({ findReportingLoop: vi.fn(() => null) }));
    mockDb({
      user_reporting: { data: { reports_to_user_id: 2, is_hidden: false } },
      user_secondary_leads: { data: [{ also_reports_to_user_id: 3 }] },
    });
    const mod = await import('@/app/api/admin/users/[id]/reporting/route');
    return { ...mod, recordAudit };
  }

  const put = (body: unknown) => new Request('http://localhost/api/admin/users/9/reporting', {
    method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const ctx = { params: Promise.resolve({ id: '9' }) };

  it('logs user.reporting_changed with the main lead and "also reports to" before/after', async () => {
    const { PUT, recordAudit } = await setup();
    const res = await PUT(put({ reportsToUserId: 5, alsoReportsToUserIds: [3, 4] }), ctx);
    expect(res.status).toBe(200);
    expect(recordAudit).toHaveBeenCalledWith({
      actorId: 1, action: 'user.reporting_changed', targetUserId: 9,
      details: { changes: { reportsTo: { from: 2, to: 5 }, alsoReportsTo: { from: [3], to: [3, 4] } } },
    });
  });

  it('logs nothing when the reporting line is unchanged', async () => {
    const { PUT, recordAudit } = await setup();
    const res = await PUT(put({ reportsToUserId: 2, alsoReportsToUserIds: [3] }), ctx);
    expect(res.status).toBe(200);
    expect(recordAudit).not.toHaveBeenCalled();
  });

  it('logs user.photo_changed without the image path or URL', async () => {
    const { POST, recordAudit } = await setup();
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const form = new FormData();
    form.append('photo', new File([png], 'p.png', { type: 'image/png' }));
    const res = await POST(new Request('http://localhost/api/admin/users/9/reporting', { method: 'POST', body: form }), ctx);
    expect(res.status).toBe(200);
    expect(recordAudit).toHaveBeenCalledWith({ actorId: 1, action: 'user.photo_changed', targetUserId: 9 });
  });
});

describe('GET /api/admin/activity — work item entries', () => {
  beforeEach(() => { vi.resetModules(); vi.restoreAllMocks(); });

  it('names the item, project and states with one batched lookup per kind, as plain text', async () => {
    mockCommon();
    const item = { id: 191, sequence_id: 12, name: 'Fix login', projects: { name: 'Website', identifier: 'WEB' } };
    const chains = mockDb({
      users: { data: [{ id: 1, name: 'Admin', role: 'admin', team: null }, { id: 7, name: 'Jane Cruz', role: 'ic', team: 'Eng' }] },
      projects: { data: [{ id: 10, name: 'Website', identifier: 'WEB' }] },
      work_item_activity: { data: [
        { id: 1, actor_id: 1, action: 'state_changed', work_item_id: 191, from_value: '1', to_value: '2', created_at: '2026-10-19T17:05:54Z', work_items: item },
        { id: 2, actor_id: 1, action: 'assigned', work_item_id: 191, from_value: null, to_value: '7', created_at: '2026-10-19T17:04:00Z', work_items: [item] },
        { id: 3, actor_id: 1, action: 'state_changed', work_item_id: 191, from_value: '2', to_value: '1', created_at: '2026-10-19T17:03:00Z', work_items: item },
      ] },
      project_states: { data: [{ id: 1, name: 'In Progress' }, { id: 2, name: 'Done' }] },
      work_item_comments: { data: [] },
      project_comments: { data: [] },
      user_session_events: { data: [] },
      weekly_reports: { data: [] },
      timesheets: { data: [] },
      attendance: { data: [] },
      presence_pings: { data: [] },
      audit_log: { data: [] },
    });
    const { GET } = await import('@/app/api/admin/activity/route');
    const res = await GET(new Request('http://localhost/api/admin/activity'));
    const body = await res.json() as { activities: Record<string, unknown>[] };

    expect(chains.project_states.in).toHaveBeenCalledTimes(1);
    expect(chains.project_states.in).toHaveBeenCalledWith('id', [1, 2]);
    expect(body.activities.find(a => a.id === 'wia-1')).toMatchObject({
      description: 'Moved "Fix login" to Done in Website',
      workItem: 'WEB-12 Fix login',
      project: 'Website',
      changes: [{ field: 'state', label: 'State', from: 'In Progress', to: 'Done' }],
    });
    expect(body.activities.find(a => a.id === 'wia-2')).toMatchObject({ description: 'Assigned Jane Cruz to "Fix login" in Website' });
    expect(JSON.stringify(body)).not.toContain('href');
  });
});

describe('GET /api/admin/activity — audit entries', () => {
  beforeEach(() => { vi.resetModules(); vi.restoreAllMocks(); });

  async function setup() {
    mockCommon();
    const chains = mockDb({
      users: { data: [
        { id: 1, name: 'Admin', role: 'admin', team: null },
        { id: 9, name: 'Jane Cruz', role: 'ic', team: 'Eng' },
      ] },
      projects: { data: [] },
      work_item_activity: { data: [] },
      work_item_comments: { data: [] },
      project_comments: { data: [] },
      user_session_events: { data: [] },
      weekly_reports: { data: [] },
      timesheets: { data: [] },
      attendance: { data: [] },
      presence_pings: { data: [] },
      audit_log: { data: [
        { id: 7, actor_id: 1, action: 'user.updated', target_user_id: 9, created_at: '2026-10-19T16:55:03Z',
          details: { changes: { hourlyRateUsd: { from: 5, to: 7.25 }, dateOfBirth: { from: '1999-03-04', to: '1999-04-03' }, team: { from: 'Eng', to: 'Ops' } } } },
        { id: 8, actor_id: 1, action: 'user.identity_changed', target_user_id: 9, created_at: '2026-10-19T16:50:00Z',
          details: { email: { from: 'jane@gmail.com', to: 'jane@romega-solutions.com' } } },
      ] },
    });
    const { GET } = await import('@/app/api/admin/activity/route');
    return { GET, chains };
  }

  it('filters one person by actor OR target (what they did and what was done to them)', async () => {
    const { GET, chains } = await setup();
    const res = await GET(new Request('http://localhost/api/admin/activity?userId=9'));
    expect(res.status).toBe(200);
    expect(chains.audit_log.or).toHaveBeenCalledWith('actor_id.eq.9,target_user_id.eq.9');
    expect(chains.audit_log.eq).not.toHaveBeenCalledWith('actor_id', 9);
  });

  it('sends field changes and the target user, but never private values or raw details', async () => {
    const { GET } = await setup();
    const res = await GET(new Request('http://localhost/api/admin/activity'));
    const body = await res.json() as { activities: Record<string, unknown>[] };
    const entry = body.activities.find(a => a.id === 'audit-7')!;
    expect(entry).toMatchObject({ userName: 'Admin', targetUserId: 9, targetUserName: 'Jane Cruz' });
    expect(entry.changes).toEqual([
      { field: 'hourlyRateUsd', label: 'Hourly rate', from: null, to: null, hidden: 'private' },
      { field: 'dateOfBirth', label: 'Birth date', from: null, to: null, hidden: 'private' },
      { field: 'team', label: 'Team', from: 'Eng', to: 'Ops' },
    ]);
    expect(entry).not.toHaveProperty('details');
    const raw = JSON.stringify(body);
    for (const secret of ['7.25', '1999-03-04', '1999-04-03', 'jane@gmail.com', 'jane@romega-solutions.com']) {
      expect(raw).not.toContain(secret);
    }
  });
});

describe('work item label routes store the label name in the activity row', () => {
  beforeEach(() => { vi.resetModules(); vi.restoreAllMocks(); });

  async function setup(labels: { data: unknown }) {
    mockCommon();
    const logActivity = vi.fn();
    vi.doMock('@/lib/tickets', () => ({
      applyLabel: vi.fn(), removeLabel: vi.fn(), logActivity,
      getWorkItemDetail: vi.fn().mockResolvedValue({ id: '191', project_id: '3' }),
    }));
    vi.doMock('@/lib/permissions', () => ({ canEditWorkItem: vi.fn().mockResolvedValue(true) }));
    mockDb({ labels });
    const mod = await import('@/app/api/tickets/work-items/[id]/labels/route');
    return { ...mod, logActivity };
  }
  const ctx = { params: Promise.resolve({ id: '191' }) };

  it('adds: "+<id>:<name>"', async () => {
    const { POST, logActivity } = await setup({ data: { name: 'Bug' } });
    const res = await POST(new Request('http://localhost/x', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ labelId: 3 }),
    }), ctx);
    expect(res.status).toBe(200);
    expect(logActivity).toHaveBeenCalledWith(191, 1, 'edited', 'label', '+3:Bug');
  });

  it('removes: "-<id>:<name>", falling back to the id alone if the name is unknown', async () => {
    const { DELETE, logActivity } = await setup({ data: null });
    const res = await DELETE(new Request('http://localhost/x?labelId=3', { method: 'DELETE' }), ctx);
    expect(res.status).toBe(200);
    expect(logActivity).toHaveBeenCalledWith(191, 1, 'edited', 'label', '-3');
  });
});

describe('GET /api/admin/activity — sessions, comments, and filters', () => {
  beforeEach(() => { vi.resetModules(); vi.restoreAllMocks(); });

  it('includes Admin-only IP and session telemetry and surfaces sanitized task & project comments', async () => {
    mockCommon();
    const chains = mockDb({
      users: { data: [
        { id: 1, name: 'Admin', role: 'admin', team: 'Management' },
        { id: 7, name: 'Jane Cruz', role: 'lead', team: 'Technical' },
      ] },
      projects: { data: [{ id: 3, name: 'RS Portal', identifier: 'RTS' }] },
      work_item_activity: { data: [] },
      work_item_comments: { data: [
        {
          id: 11,
          author_id: 7,
          body: '<p>Shipped <strong>API</strong> &amp; tests</p>',
          created_at: '2026-12-09T09:00:00Z',
          work_items: { id: 50, project_id: 3, sequence_id: 14, name: 'API Keys UI', projects: { id: 3, name: 'RS Portal', identifier: 'RTS' } },
        },
      ] },
      project_comments: { data: [
        {
          id: 22,
          project_id: 3,
          author_id: 1,
          body: '<p>Ready for QA</p>',
          created_at: '2026-12-09T08:30:00Z',
          projects: { id: 3, name: 'RS Portal', identifier: 'RTS' },
        },
      ] },
      user_session_events: { data: [
        {
          id: 33,
          user_id: 7,
          event_type: 'login',
          ip: '203.0.113.99',
          country: 'PH',
          region: '00',
          city: 'Manila',
          device_type: 'desktop',
          browser: 'Chrome 131',
          os: 'macOS',
          created_at: '2026-12-09T08:00:00Z',
        },
      ] },
      weekly_reports: { data: [] },
      timesheets: { data: [] },
      attendance: { data: [] },
      presence_pings: { data: [] },
      audit_log: { data: [] },
    });

    const { GET } = await import('@/app/api/admin/activity/route');
    const res = await GET(new Request('http://localhost/api/admin/activity'));
    expect(res.status).toBe(200);
    const body = await res.json() as { activities: Record<string, unknown>[]; projects: unknown[] };

    expect(chains.work_item_activity.neq).toHaveBeenCalledWith('action', 'commented');
    expect(chains.work_item_comments.is).toHaveBeenCalledWith('deleted_at', null);
    expect(body.projects).toEqual([{ id: 3, name: 'RS Portal', identifier: 'RTS' }]);

    const sess = body.activities.find(a => a.id === 'sess-33');
    expect(sess).toMatchObject({
      type: 'session',
      sessionEvent: 'login',
      description: 'Signed in',
      ip: '203.0.113.99',
      location: 'Manila, PH',
      deviceType: 'desktop',
      browser: 'Chrome 131',
      os: 'macOS',
    });

    const wic = body.activities.find(a => a.id === 'wic-11');
    expect(wic).toMatchObject({
      type: 'comment',
      project: 'RS Portal',
      projectId: 3,
      commentExcerpt: 'Shipped API & tests',
    });

    const pc = body.activities.find(a => a.id === 'pc-22');
    expect(pc).toMatchObject({
      type: 'comment',
      description: 'Commented on project RS Portal',
      project: 'RS Portal',
      projectId: 3,
      commentExcerpt: 'Ready for QA',
    });
  });

  it('filters by date range, type, projectId, role, and team, and returns 400 on invalid filters', async () => {
    mockCommon();
    mockDb({
      users: { data: [
        { id: 1, name: 'Admin', role: 'admin', team: 'Management' },
        { id: 7, name: 'Jane Cruz', role: 'lead', team: 'Technical' },
      ] },
      projects: { data: [{ id: 3, name: 'RS Portal', identifier: 'RTS' }] },
      work_item_activity: { data: [] },
      work_item_comments: { data: [
        {
          id: 11,
          author_id: 7,
          body: '<p>In range</p>',
          created_at: '2026-12-09T04:00:00Z',
          work_items: { id: 50, project_id: 3, sequence_id: 14, name: 'API Keys UI', projects: { id: 3, name: 'RS Portal', identifier: 'RTS' } },
        },
        {
          id: 12,
          author_id: 1,
          body: '<p>Different project & old date</p>',
          created_at: '2026-11-01T04:00:00Z',
          work_items: { id: 51, project_id: 99, sequence_id: 1, name: 'Other', projects: { id: 99, name: 'Other', identifier: 'OTH' } },
        },
      ] },
      project_comments: { data: [] },
      user_session_events: { data: [] },
      weekly_reports: { data: [] },
      timesheets: { data: [] },
      attendance: { data: [] },
      presence_pings: { data: [] },
      audit_log: { data: [] },
    });

    const { GET } = await import('@/app/api/admin/activity/route');

    const bad = await GET(new Request('http://localhost/api/admin/activity?type=bogus'));
    expect(bad.status).toBe(400);

    const badDates = await GET(new Request('http://localhost/api/admin/activity?from=2026-12-10&to=2026-12-01'));
    expect(badDates.status).toBe(400);

    const filtered = await GET(new Request(
      'http://localhost/api/admin/activity?from=2026-12-08&to=2026-12-09&type=comment&projectId=3&role=lead&team=Technical',
    ));
    expect(filtered.status).toBe(200);
    const body = await filtered.json() as { activities: { id: string }[] };
    expect(body.activities.map(a => a.id)).toEqual(['wic-11']);
  });

  it('includes clock-in/out IP, geo, device/browser, auto/admin sources, and falls back pre-migration', async () => {
    mockCommon();
    mockDb({
      users: { data: [
        { id: 1, name: 'Admin', role: 'admin', team: 'Management' },
        { id: 7, name: 'Ricardo Salvador', role: 'ic', team: 'Sales' },
      ] },
      projects: { data: [] },
      work_item_activity: { data: [] },
      work_item_comments: { data: [] },
      project_comments: { data: [] },
      user_session_events: { data: [] },
      weekly_reports: { data: [] },
      timesheets: { data: [
        {
          id: 10,
          user_id: 7,
          clocked_in_at: '2026-12-12T14:04:48Z',
          clocked_out_at: '2026-12-12T15:56:42Z',
          clock_in_ip: '203.0.113.10',
          clock_in_country: 'PH',
          clock_in_region: '00',
          clock_in_city: 'Makati',
          clock_in_device_type: 'mobile',
          clock_in_browser: 'Chrome 131',
          clock_in_os: 'Android',
          clock_out_ip: '203.0.113.11',
          clock_out_country: 'PH',
          clock_out_region: '00',
          clock_out_city: 'Quezon City',
          clock_out_device_type: 'desktop',
          clock_out_browser: 'Safari 18',
          clock_out_os: 'macOS',
          clock_out_source: 'user',
          clock_out_actor_id: null,
        },
        {
          id: 11,
          user_id: 7,
          clocked_in_at: '2026-12-13T01:00:00Z',
          clocked_out_at: '2026-12-13T05:00:00Z',
          clock_in_ip: '203.0.113.10',
          clock_out_source: 'auto',
        },
        {
          id: 12,
          user_id: 7,
          clocked_in_at: '2026-12-13T06:00:00Z',
          clocked_out_at: '2026-12-13T08:00:00Z',
          clock_in_ip: '203.0.113.10',
          clock_out_source: 'admin',
          clock_out_actor_id: 1,
        },
      ] },
      attendance: { data: [] },
      presence_pings: { data: [] },
      audit_log: { data: [] },
    });

    const { GET } = await import('@/app/api/admin/activity/route');
    const res = await GET(new Request('http://localhost/api/admin/activity?type=clock'));
    expect(res.status).toBe(200);
    const body = await res.json() as { activities: Record<string, unknown>[] };

    expect(body.activities.find(a => a.id === 'ts-in-10')).toMatchObject({
      type: 'clock',
      clockEvent: 'in',
      description: 'Clocked in',
      ip: '203.0.113.10',
      location: 'Makati, PH',
      deviceType: 'mobile',
      browser: 'Chrome 131',
      os: 'Android',
    });

    expect(body.activities.find(a => a.id === 'ts-out-10')).toMatchObject({
      type: 'clock',
      clockEvent: 'out',
      clockSource: 'user',
      description: 'Clocked out',
      ip: '203.0.113.11',
      location: 'Quezon City, PH',
      deviceType: 'desktop',
      browser: 'Safari 18',
      os: 'macOS',
    });

    const autoOut = body.activities.find(a => a.id === 'ts-out-11');
    expect(autoOut).toMatchObject({
      type: 'clock',
      clockEvent: 'out',
      clockSource: 'auto',
      description: 'Auto clocked out',
    });
    expect(autoOut?.ip).toBeUndefined();

    const adminOut = body.activities.find(a => a.id === 'ts-out-12');
    expect(adminOut).toMatchObject({
      type: 'clock',
      clockEvent: 'out',
      clockSource: 'admin',
      clockActorName: 'Admin',
      description: 'Clocked out by admin',
    });
    expect(adminOut?.ip).toBeUndefined();
  });

  it('falls back gracefully on clock events when 0027 columns do not exist yet', async () => {
    mockCommon();
    let callNum = 0;
    const baseData = [{ id: 15, user_id: 7, clocked_in_at: '2026-12-12T10:00:00Z', clocked_out_at: '2026-12-12T12:00:00Z' }];
    const tsChain = () => {
      const obj: Record<string, unknown> = {};
      for (const m of ['select', 'eq', 'in', 'or', 'lte', 'order', 'limit']) obj[m] = vi.fn(() => obj);
      obj.then = (resolve: (v: unknown) => void) => {
        callNum += 1;
        resolve(callNum === 1 ? { data: null, error: { message: 'column clock_in_ip does not exist' } } : { data: baseData, error: null });
      };
      return obj;
    };
    vi.doMock('@/lib/supabase/admin', () => ({
      createAdminClient: vi.fn(() => ({
        from: vi.fn((table: string) => {
          if (table === 'timesheets') return tsChain();
          if (table === 'users') return chainable({ data: [{ id: 7, name: 'Ricardo Salvador', role: 'ic', team: 'Sales' }] });
          return chainable({ data: [] });
        }),
      })),
    }));

    const { GET } = await import('@/app/api/admin/activity/route');
    const res = await GET(new Request('http://localhost/api/admin/activity?type=clock'));
    expect(res.status).toBe(200);
    const body = await res.json() as { activities: { id: string }[] };
    expect(body.activities.map(a => a.id)).toEqual(['ts-out-15', 'ts-in-15']);
  });
});
