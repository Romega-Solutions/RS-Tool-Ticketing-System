import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '@/lib/session';

const adminSession: SessionUser = {
  id: 11,
  email: 'admin@romega-solutions.com',
  name: 'Admin',
  username: 'admin',
  role: 'admin',
  team: 'Technical',
  jobTitle: 'Admin',
  isOnboarding: false,
  toolAccess: [],
};

function mockBase() {
  vi.doMock('@/lib/session', () => ({
    getSession: vi.fn().mockResolvedValue(adminSession),
  }));
  vi.doMock('next/cache', () => ({
    revalidateTag: vi.fn(),
    unstable_cache: (fn: unknown) => fn,
  }));
}

describe('PATCH /api/admin/users — location & endDateAutoRenew', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('clears end_date and sets end_date_auto_renew when toggling indefinite auto-renew on', async () => {
    mockBase();
    let capturedUpdate: Record<string, unknown> | null = null;
    let selectCalls = 0;

    const from = vi.fn((table: string) => {
      if (table !== 'users') throw new Error(`unexpected table ${table}`);
      return {
        select: vi.fn(() => {
          selectCalls += 1;
          const row =
            selectCalls === 1
              ? {
                  role: 'ic',
                  is_active: 1,
                  tool_access: [],
                  location: null,
                  end_date: '2026-12-28',
                  end_date_auto_renew: false,
                }
              : {
                  id: 42,
                  username: 'angela2',
                  name: 'Angela Medez',
                  email: 'angela@romega-solutions.com',
                  role: 'ic',
                  team: 'Market Intelligence',
                  job_title: 'Market Analyst',
                  member_code: 'ACNG-1',
                  hourly_rate_usd: null,
                  is_active: 1,
                  api_access_enabled: true,
                  tool_access: ['marketing'],
                  date_of_birth: '1995-09-12',
                  location: 'Manila, Philippines',
                  start_date: null,
                  end_date: null,
                  end_date_auto_renew: true,
                  drive_url: null,
                  approved_hours_per_week: 15,
                  schedule_pht_start: '20:30',
                  schedule_pht_end: '00:30',
                  setup_email_sent_at: null,
                };
          return { eq: vi.fn(() => ({ maybeSingle: vi.fn().mockResolvedValue({ data: row }) })) };
        }),
        update: vi.fn((payload: Record<string, unknown>) => {
          capturedUpdate = payload;
          return { eq: vi.fn().mockResolvedValue({ error: null }) };
        }),
      };
    });
    vi.doMock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({ from })) }));

    const { PATCH } = await import('@/app/api/admin/users/route');
    const res = await PATCH(
      new Request('http://localhost/api/admin/users', {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          id: 42,
          location: 'Manila, Philippines',
          endDateAutoRenew: true,
          endDate: '2026-12-28',
        }),
      }),
    );
    const data = await res.json();

    expect(res.status).toBe(200);
    expect(capturedUpdate).toMatchObject({
      location: 'Manila, Philippines',
      end_date_auto_renew: true,
      end_date: null,
    });
    expect(data.user.location).toBe('Manila, Philippines');
    expect(data.user.endDateAutoRenew).toBe(true);
    expect(data.user.endDate).toBeNull();
  });

  it('allows POST /api/admin/users without driveUrl and persists location, endDateAutoRenew, and custom toolAccess', async () => {
    mockBase();
    let capturedInsert: Record<string, unknown> | null = null;

    const from = vi.fn((table: string) => {
      if (table !== 'users') throw new Error(`unexpected table ${table}`);
      return {
        insert: vi.fn((payload: Record<string, unknown>) => {
          capturedInsert = payload;
          return {
            select: vi.fn(() => ({
              single: vi.fn().mockResolvedValue({
                data: {
                  id: 77,
                  username: 'new_ic',
                  name: 'New IC',
                  email: 'new.ic@romega-solutions.com',
                  role: 'ic',
                  team: 'Technical',
                  job_title: 'Engineer',
                  member_code: null,
                  hourly_rate_usd: null,
                  is_active: 1,
                  api_access_enabled: false,
                  tool_access: ['onboarding', 'marketing'],
                  date_of_birth: null,
                  location: 'Cebu, Philippines',
                  start_date: null,
                  end_date: null,
                  end_date_auto_renew: true,
                  drive_url: null,
                  approved_hours_per_week: 20,
                  schedule_pht_start: '09:00',
                  schedule_pht_end: '17:00',
                  setup_email_sent_at: null,
                },
                error: null,
              }),
            })),
          };
        }),
      };
    });

    const auth = {
      admin: {
        createUser: vi.fn().mockResolvedValue({ data: { user: { id: 'auth-uuid-1' } }, error: null }),
        deleteUser: vi.fn().mockResolvedValue({ error: null }),
      },
    };
    vi.doMock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({ from, auth })) }));

    const { POST } = await import('@/app/api/admin/users/route');
    const res = await POST(
      new Request('http://localhost/api/admin/users', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'New IC',
          username: 'new_ic',
          email: 'new.ic@romega-solutions.com',
          password: 'TempPassword123',
          role: 'ic',
          team: 'Technical',
          jobTitle: 'Engineer',
          location: 'Cebu, Philippines',
          approvedHoursPerWeek: 20,
          schedulePhtStart: '09:00',
          schedulePhtEnd: '17:00',
          endDateAutoRenew: true,
          apiAccessEnabled: false,
          toolAccess: ['onboarding', 'marketing'],
        }),
      }),
    );
    const data = await res.json();

    expect(res.status).toBe(201);
    expect(capturedInsert).toMatchObject({
      location: 'Cebu, Philippines',
      end_date: null,
      end_date_auto_renew: true,
      drive_url: null,
      api_access_enabled: false,
      tool_access: ['onboarding', 'marketing'],
    });
    expect(data.user.location).toBe('Cebu, Philippines');
    expect(data.user.endDateAutoRenew).toBe(true);
    expect(data.user.apiAccessEnabled).toBe(false);
    expect(data.user.toolAccess).toEqual(['onboarding', 'marketing']);
  });
});
