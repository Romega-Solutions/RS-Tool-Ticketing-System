import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '@/lib/session';
import {
  resolveSidebarToolFromPath,
  SIDEBAR_TOOLS,
  toolUsageWindowBucket,
} from '@/lib/tool-catalog';
import { aggregateToolUsage, parseToolUsageRange } from '@/lib/tool-usage';

describe('SIDEBAR_TOOLS & resolveSidebarToolFromPath', () => {
  it('defines all 22 unique sidebar tools across Workspace, Team Tools, and Admin', () => {
    expect(SIDEBAR_TOOLS).toHaveLength(22);
    expect(SIDEBAR_TOOLS.filter((t) => t.section === 'workspace')).toHaveLength(7);
    expect(SIDEBAR_TOOLS.filter((t) => t.section === 'team_tools')).toHaveLength(9);
    expect(SIDEBAR_TOOLS.filter((t) => t.section === 'admin')).toHaveLength(6);

    const keys = new Set(SIDEBAR_TOOLS.map((t) => t.key));
    const hrefs = new Set(SIDEBAR_TOOLS.map((t) => t.href));
    expect(keys.size).toBe(22);
    expect(hrefs.size).toBe(22);
  });

  it('resolves exact and nested paths, distinguishes /attendance/requests, and ignores non-sidebar routes', () => {
    expect(resolveSidebarToolFromPath('/attendance/requests')?.key).toBe('time-approvals');
    expect(resolveSidebarToolFromPath('/attendance/requests?tab=pending')?.key).toBe('time-approvals');
    expect(resolveSidebarToolFromPath('/attendance/')?.key).toBe('attendance');
    expect(resolveSidebarToolFromPath('/projects/rs-portal/tasks/12')?.key).toBe('projects');
    expect(resolveSidebarToolFromPath('/learning/4')?.key).toBe('learning');
    expect(resolveSidebarToolFromPath('/rates')?.key).toBe('admin-rates');
    expect(resolveSidebarToolFromPath('/profile')).toBeNull();
    expect(resolveSidebarToolFromPath('/login')).toBeNull();
    expect(resolveSidebarToolFromPath('/api/health')).toBeNull();
  });

  it('floors timestamps to 15-minute UTC window buckets', () => {
    expect(toolUsageWindowBucket(new Date('2026-12-10T01:14:59.999Z'))).toBe('2026-12-10T01:00:00.000Z');
    expect(toolUsageWindowBucket(new Date('2026-12-10T01:15:00.000Z'))).toBe('2026-12-10T01:15:00.000Z');
    expect(toolUsageWindowBucket(new Date('2026-12-10T01:29:10.000Z'))).toBe('2026-12-10T01:15:00.000Z');
  });
});

describe('parseToolUsageRange & aggregateToolUsage', () => {
  it('supports preset days and custom PHT date ranges, rejecting invalid inputs', () => {
    const now = new Date('2026-12-10T04:00:00Z'); // Dec 10 PHT
    expect(parseToolUsageRange(new URLSearchParams({ days: '7' }), now)).toEqual({
      ok: true,
      fromYmd: '2026-12-04',
      toYmd: '2026-12-10',
      fromIso: '2026-12-03T16:00:00.000Z',
      toIso: '2026-12-10T15:59:59.999Z',
      days: 7,
    });
    expect(parseToolUsageRange(new URLSearchParams({ from: '2026-12-01', to: '2026-12-05' }), now)).toMatchObject({
      ok: true,
      days: 5,
    });
    expect(parseToolUsageRange(new URLSearchParams({ days: '99' }), now)).toMatchObject({ ok: false });
    expect(parseToolUsageRange(new URLSearchParams({ from: '2026-12-05', to: '2026-12-01' }), now)).toMatchObject({ ok: false });
  });

  it('aggregates visits, eligibility, device counts, and status tiers', () => {
    const result = aggregateToolUsage({
      users: [
        { id: 1, role: 'admin', team: 'Management', isActive: true, toolAccess: [] },
        { id: 2, role: 'lead', team: 'Technical', isActive: true, toolAccess: ['pm'] },
        { id: 3, role: 'ic', team: 'Technical', isActive: true, toolAccess: [] },
        { id: 4, role: 'ic', team: 'Technical', isActive: false, toolAccess: [] },
      ],
      directReportLeadIds: new Set([2]),
      events: [
        { user_id: 1, tool_key: 'projects', device_type: 'desktop', created_at: '2026-12-09T10:00:00Z' },
        { user_id: 2, tool_key: 'projects', device_type: 'mobile', created_at: '2026-12-09T11:00:00Z' },
        { user_id: 3, tool_key: 'projects', device_type: 'desktop', created_at: '2026-12-09T12:00:00Z' },
        { user_id: 2, tool_key: 'time-approvals', device_type: 'desktop', created_at: '2026-12-09T09:00:00Z' },
      ],
    });

    const projectsRow = result.tools.find((t) => t.toolKey === 'projects')!;
    expect(projectsRow).toMatchObject({
      visits: 3,
      uniqueUsers: 3,
      eligibleUsers: 3,
      adoptionPct: 100,
      lastUsedAt: '2026-12-09T12:00:00Z',
      deviceBreakdown: { desktop: 2, mobile: 1, tablet: 0, unknown: 0 },
      status: 'low',
    });

    const approvalsRow = result.tools.find((t) => t.toolKey === 'time-approvals')!;
    expect(approvalsRow.eligibleUsers).toBe(2); // admin (1) + lead with direct report (2)

    const adminUsersRow = result.tools.find((t) => t.toolKey === 'admin-users')!;
    expect(adminUsersRow.eligibleUsers).toBe(1);
    expect(adminUsersRow.status).toBe('unused');

    expect(result.summary.totalTools).toBe(22);
    expect(result.summary.totalVisits).toBe(4);
    expect(result.summary.lowUsageTools).toBe(2);
    expect(result.summary.unusedTools).toBe(20);
  });
});

describe('POST /api/telemetry/tool-usage & GET /api/admin/tool-usage', () => {
  beforeEach(() => { vi.resetModules(); vi.restoreAllMocks(); });

  const LEAD: SessionUser = {
    id: 7, email: 'lead@x.com', name: 'Lead', username: 'lead', role: 'lead',
    team: 'Technical', jobTitle: null, isOnboarding: false, toolAccess: ['pm'],
  };
  const ADMIN: SessionUser = {
    id: 1, email: 'admin@x.com', name: 'Admin', username: 'admin', role: 'admin',
    team: 'Management', jobTitle: null, isOnboarding: false, toolAccess: [],
  };

  it('skips impersonation and unauthorized paths, and deduplicates authorized sidebar visits', async () => {
    const upsert = vi.fn().mockResolvedValue({ error: null });
    vi.doMock('@/lib/supabase/admin', () => ({
      createAdminClient: vi.fn(() => ({ from: vi.fn(() => ({ upsert })) })),
    }));
    vi.doMock('@/lib/rate-limit', () => ({ enforceRateLimit: vi.fn(), keyByUser: vi.fn(() => 'k') }));

    const getSession = vi.fn()
      .mockResolvedValueOnce({ ...LEAD, impersonatedBy: 1 })
      .mockResolvedValueOnce(LEAD)
      .mockResolvedValueOnce(LEAD);
    vi.doMock('@/lib/session', () => ({ getSession }));

    const { POST } = await import('@/app/api/telemetry/tool-usage/route');

    const resImp = await POST(new Request('http://localhost/api/telemetry/tool-usage', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: '/projects' }),
    }));
    expect(await resImp.json()).toEqual({ ok: true, recorded: false });

    const resForbidden = await POST(new Request('http://localhost/api/telemetry/tool-usage', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: '/admin/users' }),
    }));
    expect(await resForbidden.json()).toEqual({ ok: true, recorded: false });

    const resOk = await POST(new Request('http://localhost/api/telemetry/tool-usage', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X) Chrome/131.0.0.0' },
      body: JSON.stringify({ path: '/projects/rs-portal' }),
    }));
    expect(await resOk.json()).toEqual({ ok: true, recorded: true, toolKey: 'projects' });
    expect(upsert).toHaveBeenCalledWith(
      expect.objectContaining({ user_id: 7, tool_key: 'projects', path: '/projects/rs-portal', device_type: 'desktop' }),
      { onConflict: 'user_id,tool_key,window_bucket', ignoreDuplicates: true },
    );
  });

  it('enforces admin role and gracefully handles missing tool_usage_events table', async () => {
    vi.doMock('@/lib/session', () => ({ getSession: vi.fn().mockResolvedValue(LEAD) }));
    const { GET: getAsLead } = await import('@/app/api/admin/tool-usage/route');
    const forbidden = await getAsLead(new Request('http://localhost/api/admin/tool-usage'));
    expect(forbidden.status).toBe(403);

    vi.resetModules();
    vi.doMock('@/lib/session', () => ({ getSession: vi.fn().mockResolvedValue(ADMIN) }));
    const makeChain = (res: { data: unknown; error?: unknown }) => {
      const obj: Record<string, unknown> = {};
      for (const m of ['select', 'gte', 'lte', 'order', 'limit']) obj[m] = vi.fn(() => obj);
      obj.then = (resolve: (v: typeof res) => void) => resolve(res);
      return obj;
    };
    vi.doMock('@/lib/supabase/admin', () => ({
      createAdminClient: vi.fn(() => ({
        from: vi.fn((table: string) => {
          if (table === 'users') return makeChain({ data: [{ id: 1, role: 'admin', team: 'Management', is_active: 1, tool_access: [] }] });
          if (table === 'user_reporting') return makeChain({ data: [] });
          if (table === 'tool_usage_events') return makeChain({ data: null, error: { code: '42P01', message: 'relation "public.tool_usage_events" does not exist' } });
          throw new Error(`unexpected table ${table}`);
        }),
      })),
    }));

    const { GET: getAsAdmin } = await import('@/app/api/admin/tool-usage/route');
    const res = await getAsAdmin(new Request('http://localhost/api/admin/tool-usage?days=30'));
    expect(res.status).toBe(200);
    const body = await res.json() as { migrationRequired: boolean; summary: { totalTools: number }; tools: unknown[] };
    expect(body.migrationRequired).toBe(true);
    expect(body.summary.totalTools).toBe(22);
    expect(body.tools).toHaveLength(22);
  });
});
