import { redirect } from 'next/navigation';
import { getSession } from '@/lib/session';
import { canAccessAdmin } from '@/lib/rbac';
import { createAdminClient } from '@/lib/supabase/admin';
import { UsersAdminTabs } from '@/components/users-admin-tabs';
import { userPhotoUrl } from '@/lib/storage';

export default async function AdminUsersPage() {
  const session = await getSession();
  if (!session || !canAccessAdmin(session.role)) redirect('/dashboard');

  const admin = createAdminClient();
  const { data } = await admin
    .from('users')
    .select('id, username, name, email, role, team, job_title, member_code, hourly_rate_usd, is_active, api_access_enabled, tool_access, date_of_birth, location, start_date, end_date, end_date_auto_renew, drive_url, approved_hours_per_week, schedule_pht_start, schedule_pht_end, setup_email_sent_at')
    .order('name');
  const rawUsers = data ?? [];
  const [{ data: reporting }, { data: secondary }, { data: docRows }] = await Promise.all([
    admin.from('user_reporting').select('user_id, reports_to_user_id, photo_path, is_hidden'),
    admin.from('user_secondary_leads').select('user_id, also_reports_to_user_id'),
    admin
      .from('user_documents')
      .select('id, user_id, file_name, mime_type, size_bytes, created_at')
      .order('created_at', { ascending: false }),
  ]);
  const reportingByUser = new Map((reporting ?? []).map(r => [r.user_id as number, r]));
  const docsByUser = new Map<number, Array<{ id: number; userId: number; fileName: string; mimeType: string; sizeBytes: number; createdAt: string }>>();
  for (const row of (docRows ?? []) as Array<Record<string, unknown>>) {
    const uid = Number(row.user_id);
    const list = docsByUser.get(uid) ?? [];
    list.push({
      id:        Number(row.id),
      userId:    uid,
      fileName:  String(row.file_name),
      mimeType:  String(row.mime_type),
      sizeBytes: Number(row.size_bytes),
      createdAt: String(row.created_at),
    });
    docsByUser.set(uid, list);
  }

  const allUsers = rawUsers.map((u: Record<string, unknown>) => ({
    id:            u.id as number,
    username:      u.username as string,
    name:          u.name as string,
    email:         u.email as string,
    role:          u.role as string,
    team:          u.team as string | null,
    jobTitle:      u.job_title as string | null,
    memberCode:    u.member_code as string | null,
    hourlyRateUsd: u.hourly_rate_usd == null ? null : Number(u.hourly_rate_usd),
    isActive:      Boolean(u.is_active),
    apiAccessEnabled: Boolean(u.api_access_enabled ?? true),
    toolAccess:    Array.isArray(u.tool_access) ? (u.tool_access as string[]) : [],
    dateOfBirth:   (u.date_of_birth as string | null) ?? null,
    location:      (u.location as string | null) ?? null,
    startDate:     (u.start_date as string | null) ?? null,
    endDate:       (u.end_date as string | null) ?? null,
    endDateAutoRenew: Boolean(u.end_date_auto_renew ?? false),
    driveUrl:      (u.drive_url as string | null) ?? null,
    documents:     docsByUser.get(u.id as number) ?? [],
    approvedHoursPerWeek: u.approved_hours_per_week == null ? 15 : Number(u.approved_hours_per_week),
    schedulePhtStart: (u.schedule_pht_start as string | null) ?? null,
    schedulePhtEnd:   (u.schedule_pht_end as string | null) ?? null,
    setupEmailSentAt: (u.setup_email_sent_at as string | null) ?? null,
    reportsToUserId: (reportingByUser.get(u.id as number)?.reports_to_user_id as number | null) ?? null,
    alsoReportsToUserIds: (secondary ?? []).filter(s => s.user_id === u.id).map(s => s.also_reports_to_user_id as number),
    photoUrl: userPhotoUrl(reportingByUser.get(u.id as number)?.photo_path as string | null),
    isHidden: Boolean(reportingByUser.get(u.id as number)?.is_hidden),
  }));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-serif font-bold text-(--rs-neutral-grey-900)">User Management</h1>
        <p className="text-sm text-(--rs-neutral-grey-500) mt-1">
          Manage team accounts, roles, and per-user settings.
        </p>
      </div>

      <UsersAdminTabs initialUsers={allUsers} currentUserId={session.id} />
    </div>
  );
}
