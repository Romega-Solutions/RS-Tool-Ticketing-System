import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '@/lib/session';

const IC_USER: SessionUser = {
  id: 7,
  email: 'ricardo@romega-solutions.com',
  name: 'Ricardo Salvador',
  username: 'ricardo',
  role: 'ic',
  team: 'Sales',
  jobTitle: 'Sales Rep',
  isOnboarding: false,
  toolAccess: [],
};

const ADMIN_USER: SessionUser = {
  id: 1,
  email: 'duane@romega-solutions.com',
  name: 'Duane Vargas',
  username: 'duane',
  role: 'admin',
  team: 'Technical',
  jobTitle: 'Founder',
  isOnboarding: false,
  toolAccess: [],
};

describe('clock telemetry capture and fallbacks', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    vi.doUnmock('@/lib/overtime-server');
    vi.doUnmock('@/lib/session');
    vi.doUnmock('@/lib/supabase/admin');
  });

  it('POST /api/presence/clock-in saves client IP, geo, device, browser, and OS telemetry', async () => {
    const insertedPayloads: Record<string, unknown>[] = [];
    const attendanceChain = {
      select: vi.fn(() => attendanceChain),
      eq: vi.fn(() => attendanceChain),
      maybeSingle: vi.fn().mockResolvedValue({ data: { id: 1, monday_status: 'present', tuesday_status: 'present', wednesday_status: 'present', thursday_status: 'present', friday_status: 'present' }, error: null }),
    };

    const timesheetsFrom = vi.fn(() => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      in: vi.fn().mockReturnThis(),
      not: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({ data: [], error: null }),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
      insert: vi.fn((payload: Record<string, unknown>) => {
        insertedPayloads.push(payload);
        return {
          select: vi.fn(() => ({
            single: vi.fn().mockResolvedValue({ data: { id: 42 }, error: null }),
          })),
        };
      }),
    }));

    vi.doMock('@/lib/session', () => ({ getSession: vi.fn().mockResolvedValue(IC_USER) }));
    vi.doMock('@/lib/overtime-server', () => ({
      enforceUserOpenSession: vi.fn().mockResolvedValue(null),
      weeklySecondsForUser: vi.fn().mockResolvedValue(0),
      weeklyAllowanceForUser: vi.fn().mockResolvedValue(15 * 3600),
    }));
    vi.doMock('@/lib/supabase/admin', () => ({
      createAdminClient: vi.fn(() => ({
        from: vi.fn((table: string) => (table === 'timesheets' ? timesheetsFrom() : attendanceChain)),
      })),
    }));

    const { POST } = await import('@/app/api/presence/clock-in/route');
    const req = new Request('http://localhost/api/presence/clock-in', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-vercel-forwarded-for': '203.0.113.88',
        'x-vercel-ip-country': 'PH',
        'x-vercel-ip-country-region': '00',
        'x-vercel-ip-city': 'Makati',
        'sec-ch-ua': '"Google Chrome";v="132", "Chromium";v="132"',
        'sec-ch-ua-mobile': '?1',
        'sec-ch-ua-platform': '"Android"',
      },
      body: JSON.stringify({ confirmed: true, notes: 'Starting shift' }),
    });

    const res = await POST(req);
    expect(res.status).toBe(200);
    expect(insertedPayloads[0]).toMatchObject({
      user_id: 7,
      notes: 'Starting shift',
      clock_in_ip: '203.0.113.88',
      clock_in_country: 'PH',
      clock_in_region: '00',
      clock_in_city: 'Makati',
      clock_in_device_type: 'mobile',
      clock_in_browser: 'Chrome 132',
      clock_in_os: 'Android',
    });
  });

  it('POST /api/presence/clock-out saves clock_out telemetry and source user, with pre-migration fallback', async () => {
    const updates: Record<string, unknown>[] = [];
    let attempt = 0;

    const timesheetsMock = () => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({
        data: [{ id: 42, clocked_in_at: new Date(Date.now() - 3600_000).toISOString() }],
        error: null,
      }),
      update: vi.fn((payload: Record<string, unknown>) => {
        updates.push(payload);
        attempt += 1;
        return {
          eq: vi.fn().mockResolvedValue(
            attempt === 1 ? { error: { message: 'column clock_out_ip does not exist' } } : { error: null },
          ),
        };
      }),
    });

    vi.doMock('@/lib/session', () => ({ getSession: vi.fn().mockResolvedValue(IC_USER) }));
    vi.doMock('@/lib/overtime-server', () => ({
      weeklySecondsForUser: vi.fn().mockResolvedValue(0),
      baseWeeklySecondsForUser: vi.fn().mockResolvedValue(15 * 3600),
    }));
    vi.doMock('@/lib/supabase/admin', () => ({
      createAdminClient: vi.fn(() => ({ from: vi.fn(() => timesheetsMock()) })),
    }));

    const { POST } = await import('@/app/api/presence/clock-out/route');
    const res = await POST(new Request('http://localhost/api/presence/clock-out', {
      method: 'POST',
      headers: {
        'x-vercel-forwarded-for': '203.0.113.90',
        'x-vercel-ip-country': 'PH',
        'x-vercel-ip-city': 'Pasig',
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
      },
    }));

    expect(res.status).toBe(200);
    expect(updates[0]).toMatchObject({
      clock_out_ip: '203.0.113.90',
      clock_out_country: 'PH',
      clock_out_city: 'Pasig',
      clock_out_device_type: 'desktop',
      clock_out_browser: 'Chrome 131',
      clock_out_os: 'macOS',
      clock_out_source: 'user',
    });
    expect(updates[1]).not.toHaveProperty('clock_out_ip');
  });

  it('POST /api/admin/timesheets/force-clock-out stamps clock_out_source admin and admin actor ID', async () => {
    const updates: Record<string, unknown>[] = [];
    const timesheetsMock = () => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({
        data: { id: 55, clocked_in_at: new Date(Date.now() - 1800_000).toISOString() },
        error: null,
      }),
      update: vi.fn((payload: Record<string, unknown>) => {
        updates.push(payload);
        return { eq: vi.fn().mockResolvedValue({ error: null }) };
      }),
    });

    vi.doMock('@/lib/session', () => ({ getSession: vi.fn().mockResolvedValue(ADMIN_USER) }));
    vi.doMock('@/lib/overtime-server', () => ({
      weeklySecondsForUser: vi.fn().mockResolvedValue(0),
      baseWeeklySecondsForUser: vi.fn().mockResolvedValue(15 * 3600),
    }));
    vi.doMock('@/lib/supabase/admin', () => ({
      createAdminClient: vi.fn(() => ({ from: vi.fn(() => timesheetsMock()) })),
    }));

    const { POST } = await import('@/app/api/admin/timesheets/force-clock-out/route');
    const res = await POST(new Request('http://localhost/api/admin/timesheets/force-clock-out', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId: 7 }),
    }));

    expect(res.status).toBe(200);
    expect(updates[0]).toMatchObject({
      clock_out_source: 'admin',
      clock_out_actor_id: 1,
    });
    expect(updates[0]).not.toHaveProperty('clock_out_ip');
  });

  it('enforceUserOpenSession marks clock_out_source as auto without telemetry', async () => {
    const updates: Record<string, unknown>[] = [];
    const openRow = { id: 99, clocked_in_at: new Date(Date.now() - 17 * 3600_000).toISOString() };

    const adminStub = {
      from: vi.fn((table: string) => {
        if (table === 'overtime_requests') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            then: (resolve: (v: unknown) => void) => resolve({ data: [] }),
          };
        }
        if (table === 'users') {
          return {
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: { approved_hours_per_week: 15 } }),
          };
        }
        const tsObj: Record<string, unknown> = {
          select: vi.fn(() => tsObj),
          eq: vi.fn(() => tsObj),
          in: vi.fn(() => tsObj),
          not: vi.fn(() => tsObj),
          is: vi.fn(() => tsObj),
          maybeSingle: vi.fn().mockResolvedValue({ data: openRow }),
          update: vi.fn((payload: Record<string, unknown>) => {
            updates.push(payload);
            return { eq: vi.fn().mockResolvedValue({ error: null }) };
          }),
          then: (resolve: (v: unknown) => void) => resolve({ data: [] }),
        };
        return tsObj;
      }),
    };

    const { enforceUserOpenSession } = await import('@/lib/overtime-server');
    const res = await enforceUserOpenSession(adminStub as never, 7, new Date());
    expect(res?.closed).toBe(true);
    expect(updates[0]).toMatchObject({ clock_out_source: 'auto' });
    expect(updates[0]).not.toHaveProperty('clock_out_ip');
  });

  it('treats isTouchMac as iPadOS tablet on clock-in and clock-out', async () => {
    const inserted: Record<string, unknown>[] = [];
    const updated: Record<string, unknown>[] = [];

    const attendanceChain = {
      select: vi.fn(() => attendanceChain),
      eq: vi.fn(() => attendanceChain),
      maybeSingle: vi.fn().mockResolvedValue({
        data: { id: 1, monday_status: 'present', tuesday_status: 'present', wednesday_status: 'present', thursday_status: 'present', friday_status: 'present' },
        error: null,
      }),
    };

    const timesheetsInMock = () => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({ data: [], error: null }),
      insert: vi.fn((payload: Record<string, unknown>) => {
        inserted.push(payload);
        return {
          select: vi.fn(() => ({
            single: vi.fn().mockResolvedValue({ data: { id: 77 }, error: null }),
          })),
        };
      }),
    });

    const timesheetsOutMock = () => ({
      select: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      is: vi.fn().mockReturnThis(),
      order: vi.fn().mockResolvedValue({
        data: [{ id: 77, clocked_in_at: new Date(Date.now() - 1800_000).toISOString() }],
        error: null,
      }),
      update: vi.fn((payload: Record<string, unknown>) => {
        updated.push(payload);
        return { eq: vi.fn().mockResolvedValue({ error: null }) };
      }),
    });

    vi.doMock('@/lib/session', () => ({ getSession: vi.fn().mockResolvedValue(IC_USER) }));
    vi.doMock('@/lib/overtime-server', () => ({
      enforceUserOpenSession: vi.fn().mockResolvedValue(null),
      weeklySecondsForUser: vi.fn().mockResolvedValue(0),
      weeklyAllowanceForUser: vi.fn().mockResolvedValue(15 * 3600),
      baseWeeklySecondsForUser: vi.fn().mockResolvedValue(15 * 3600),
    }));

    let mode: 'in' | 'out' = 'in';
    vi.doMock('@/lib/supabase/admin', () => ({
      createAdminClient: vi.fn(() => ({
        from: vi.fn((table: string) => {
          if (table !== 'timesheets') return attendanceChain;
          return mode === 'in' ? timesheetsInMock() : timesheetsOutMock();
        }),
      })),
    }));

    const ipadHeaders = {
      'content-type': 'application/json',
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15',
    };

    const { POST: clockIn } = await import('@/app/api/presence/clock-in/route');
    const inRes = await clockIn(new Request('http://localhost/api/presence/clock-in', {
      method: 'POST',
      headers: ipadHeaders,
      body: JSON.stringify({ confirmed: true, isTouchMac: true }),
    }));
    expect(inRes.status).toBe(200);
    expect(inserted[0]).toMatchObject({
      clock_in_device_type: 'tablet',
      clock_in_os: 'iPadOS',
      clock_in_browser: 'Safari 18',
    });

    mode = 'out';
    const { POST: clockOut } = await import('@/app/api/presence/clock-out/route');
    const outRes = await clockOut(new Request('http://localhost/api/presence/clock-out', {
      method: 'POST',
      headers: ipadHeaders,
      body: JSON.stringify({ isTouchMac: true }),
    }));
    expect(outRes.status).toBe(200);
    expect(updated[0]).toMatchObject({
      clock_out_device_type: 'tablet',
      clock_out_os: 'iPadOS',
      clock_out_browser: 'Safari 18',
      clock_out_source: 'user',
    });
  });
});
