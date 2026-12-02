import { NextResponse } from 'next/server';
import { z } from 'zod';
import { revalidateTag } from 'next/cache';
import { createAdminClient } from '@/lib/supabase/admin';
import { hash } from 'bcryptjs';
import { normalizeRole } from '@/lib/rbac';
import { mergeNotificationPrefs } from '@/lib/notifications';
import { route, requireSession, parseBody, HttpError, badRequest, forbidden, notFound } from '@/lib/api';
import { enforceRateLimit, keyByUser } from '@/lib/rate-limit';
import { USERS_LIST_TAG } from '@/lib/cache-tags';
import { userPhotoUrl } from '@/lib/storage';

export const runtime = 'nodejs';

function noStoreRoute<Args extends unknown[]>(handler: (...args: Args) => Promise<Response>) {
  const wrapped = route(handler);
  return async (...args: Args): Promise<Response> => {
    const res = await wrapped(...args);
    res.headers.set('Cache-Control', 'private, no-store');
    return res;
  };
}

// Per-user email notification toggles. All optional + boolean; merged over the
// all-on defaults before persisting so a partial payload never wipes a key.
const notificationPrefsSchema = z.object({
  email:        z.boolean().optional(),
  mentions:     z.boolean().optional(),
  dueToday:     z.boolean().optional(),
  approvals:    z.boolean().optional(),
  projectAdded: z.boolean().optional(),
  taskAdded:    z.boolean().optional(),
});

// Identity (name, email, team, job title) is admin-owned and intentionally
// absent here — legal names and contract job titles are set by HR via
// PATCH /api/admin/users. Unknown keys are stripped by zod, so older clients
// that still send them are silently ignored rather than applied.
const profileUpdateSchema = z.object({
  password: z.string().optional(),
  reminderEnabled: z.boolean().optional(),
  reminderIntervalMinutes: z.union([z.number(), z.string()]).optional(),
  notificationPrefs: notificationPrefsSchema.optional(),
});

export const GET = noStoreRoute(async () => {
  const session = await requireSession();

  const admin = createAdminClient();
  const [
    { data: user, error: userErr },
    { data: teamRows, error: teamErr },
    { data: jobTitleRows, error: jobErr },
  ] = await Promise.all([
    admin.from('users').select('*').eq('id', session.id).maybeSingle(),
    admin.from('users').select('team').not('team', 'is', null).eq('is_active', 1),
    admin.from('users').select('job_title').not('job_title', 'is', null).eq('is_active', 1),
  ]);

  if (userErr || teamErr || jobErr) {
    console.error('[profile/me] load failed:', userErr ?? teamErr ?? jobErr);
    throw new HttpError(500, 'Failed to load profile');
  }
  if (!user) throw notFound('User not found');

  // Reporting line + photo (portal-owned). No reports_to = the founder by default.
  const [{ data: rep }, { data: secondary }, { data: dept }] = await Promise.all([
    admin.from('user_reporting').select('reports_to_user_id, photo_path').eq('user_id', session.id).maybeSingle(),
    admin.from('user_secondary_leads').select('also_reports_to_user_id').eq('user_id', session.id),
    user.team ? admin.from('departments').select('color').eq('name', user.team).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  const leadIds = [rep?.reports_to_user_id, ...(secondary ?? []).map(s => s.also_reports_to_user_id)].filter((id): id is number => id != null);
  const { data: leads } = leadIds.length
    ? await admin.from('users').select('id, name').in('id', leadIds)
    : { data: [] as { id: number; name: string }[] };
  const nameOf = (id: number) => leads?.find(l => l.id === id)?.name ?? null;

  const availableTeams = [...new Set(
    (teamRows ?? [])
      .map((r: { team: string | null }) => r.team)
      .filter((t): t is string => Boolean(t))
  )].sort();

  const availableJobTitles = [...new Set(
    (jobTitleRows ?? [])
      .map((r: { job_title: string | null }) => r.job_title)
      .filter((t): t is string => Boolean(t))
  )].sort();

  return NextResponse.json({
    isImpersonating: session.impersonatedBy != null,
    user: {
      id: user.id,
      username: user.username,
      name: user.name,
      email: user.email,
      role: normalizeRole(user.role),
      team: user.team,
      jobTitle: user.job_title,
      hourlyRateUsd: user.hourly_rate_usd == null ? null : Number(user.hourly_rate_usd),
      isActive: Boolean(user.is_active),
      apiAccessEnabled: Boolean(user.api_access_enabled ?? true),
      reminderEnabled: Boolean(user.reminder_enabled ?? 1),
      reminderIntervalMinutes: user.reminder_interval_minutes ?? 120,
      notificationPrefs: mergeNotificationPrefs(user.notification_prefs),
    },
    reporting: {
      reportsToName:      rep?.reports_to_user_id ? nameOf(rep.reports_to_user_id) : null,
      alsoReportsToNames: (secondary ?? []).map(s => nameOf(s.also_reports_to_user_id)).filter(Boolean),
      photoUrl:           userPhotoUrl(rep?.photo_path),
      departmentColor:    dept?.color ?? null,
    },
    availableTeams,
    availableJobTitles,
  });
});

export const PUT = noStoreRoute(async (req: Request) => {
  const session = await requireSession();
  if (session.impersonatedBy != null) {
    throw forbidden('Profile settings cannot be modified while viewing as another user');
  }
  await enforceRateLimit({ key: keyByUser('profile-me-write', session.id), limit: 20, windowSeconds: 60 });
  const body = await parseBody(req, profileUpdateSchema);

  const password = String(body.password || '');

  const VALID_INTERVALS = [30, 60, 120, 180];
  const payload: Record<string, string | number | null> = {
    updated_at: new Date().toISOString(),
  };

  if (body.reminderEnabled !== undefined) {
    payload.reminder_enabled = body.reminderEnabled ? 1 : 0;
  }
  if (body.reminderIntervalMinutes !== undefined && VALID_INTERVALS.includes(Number(body.reminderIntervalMinutes))) {
    payload.reminder_interval_minutes = Number(body.reminderIntervalMinutes);
  }

  const admin = createAdminClient();

  // Merge the (partial) toggle payload over current prefs so we never clobber a
  // key the client didn't send. jsonb column → store the resolved object.
  if (body.notificationPrefs !== undefined) {
    const { data: current, error: currentErr } = await admin
      .from('users').select('notification_prefs').eq('id', session.id).maybeSingle();
    if (currentErr) {
      console.error('[profile/me] notification prefs lookup failed:', currentErr);
      throw new HttpError(500, 'Failed to load notification preferences');
    }
    if (!current) throw notFound('User not found');
    const merged = { ...mergeNotificationPrefs(current.notification_prefs), ...body.notificationPrefs };
    (payload as Record<string, unknown>).notification_prefs = merged;
  }

  if (password) {
    if (password.length < 8) {
      throw badRequest('Password must be at least 8 characters');
    }
    payload.password_hash = await hash(password, 10);
  }

  const { error: updateErr } = await admin.from('users').update(payload).eq('id', session.id);
  if (updateErr) {
    console.error('[profile/me] update failed:', updateErr);
    throw new HttpError(500, 'Failed to update profile');
  }
  revalidateTag(USERS_LIST_TAG, { expire: 0 });

  const { data: updated, error: updatedErr } = await admin.from('users').select('*').eq('id', session.id).maybeSingle();
  if (updatedErr) {
    console.error('[profile/me] post-update read failed:', updatedErr);
    throw new HttpError(500, 'Failed to load updated profile');
  }
  if (!updated) throw notFound('User not found');

  return NextResponse.json({
    success: true,
    isImpersonating: session.impersonatedBy != null,
    user: {
      id: updated.id,
      username: updated.username,
      name: updated.name,
      email: updated.email,
      role: normalizeRole(updated.role),
      team: updated.team,
      jobTitle: updated.job_title,
      hourlyRateUsd: updated.hourly_rate_usd == null ? null : Number(updated.hourly_rate_usd),
      isActive: Boolean(updated.is_active),
      apiAccessEnabled: Boolean(updated.api_access_enabled ?? true),
      reminderEnabled: Boolean(updated.reminder_enabled ?? 1),
      reminderIntervalMinutes: updated.reminder_interval_minutes ?? 120,
      notificationPrefs: mergeNotificationPrefs(updated.notification_prefs),
    },
  });
});
