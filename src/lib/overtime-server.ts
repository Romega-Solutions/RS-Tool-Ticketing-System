import { createAdminClient } from './supabase/admin';
import { weekDates, weekStartMonday, planEnforcement } from './overtime-policy';
import { WEEKLY_CAP_SECONDS } from './utils';
import { HttpError } from './api/errors';

// Server-only data helpers for the overtime policy. Kept out of the pure
// `overtime-policy` module so that stays I/O-free and unit-testable.

type Admin = ReturnType<typeof createAdminClient>;

/**
 * Completed (clocked-out) seconds for a user across the Mon–Sun week of `now`.
 * Pass `excludeTimesheetId` to leave one row out (used when re-deriving overtime
 * for the very row being edited).
 */
export async function weeklySecondsForUser(
  admin: Admin,
  userId: number,
  now: Date,
  excludeTimesheetId?: number,
): Promise<number> {
  let query = admin
    .from('timesheets')
    .select('id, duration_seconds')
    .eq('user_id', userId)
    .in('date', weekDates(now))
    .not('duration_seconds', 'is', null);
  if (excludeTimesheetId != null) query = query.neq('id', excludeTimesheetId);
  const { data } = await query;
  let sum = 0;
  for (const t of (data ?? []) as { duration_seconds: number }[]) sum += t.duration_seconds ?? 0;
  return sum;
}

/** Completed seconds this Mon–Sun week for many users at once (batched). */
export async function weeklySecondsForUsers(
  admin: Admin,
  userIds: number[],
  now: Date,
): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  if (userIds.length === 0) return out;
  const { data } = await admin
    .from('timesheets')
    .select('user_id, duration_seconds')
    .in('user_id', userIds)
    .in('date', weekDates(now))
    .not('duration_seconds', 'is', null);
  for (const t of (data ?? []) as { user_id: number; duration_seconds: number }[]) {
    out.set(t.user_id, (out.get(t.user_id) ?? 0) + (t.duration_seconds ?? 0));
  }
  return out;
}

/**
 * Approved overtime granted to a user for the Mon–Sun week of `now`, in seconds
 * (the sum of every approved request's grant for that week_start).
 */
export async function grantedOvertimeForUser(admin: Admin, userId: number, now: Date): Promise<number> {
  const { data } = await admin
    .from('overtime_requests')
    .select('granted_seconds')
    .eq('user_id', userId)
    .eq('week_start', weekStartMonday(now))
    .eq('status', 'approved');
  let sum = 0;
  for (const r of (data ?? []) as { granted_seconds: number | null }[]) sum += r.granted_seconds ?? 0;
  return sum;
}

/**
 * This user's weekly BASE in seconds = `users.approved_hours_per_week` × 3600.
 * Defaults to the 15h base when the column is absent/null or the lookup fails, so
 * it's safe before the migration runs and identical to the old flat cap then.
 */
export async function baseWeeklySecondsForUser(admin: Admin, userId: number): Promise<number> {
  try {
    const { data } = await admin.from('users').select('approved_hours_per_week').eq('id', userId).maybeSingle();
    const hrs = (data as { approved_hours_per_week?: number | null } | null)?.approved_hours_per_week;
    return hrs != null && Number.isFinite(Number(hrs)) ? Number(hrs) * 3600 : WEEKLY_CAP_SECONDS;
  } catch { return WEEKLY_CAP_SECONDS; }
}

/** Batched weekly base seconds; every requested id is present, defaulting to the 15h base. */
export async function baseWeeklySecondsForUsers(admin: Admin, userIds: number[]): Promise<Map<number, number>> {
  const out = new Map<number, number>();
  for (const id of userIds) out.set(id, WEEKLY_CAP_SECONDS);
  if (userIds.length === 0) return out;
  try {
    const { data } = await admin.from('users').select('id, approved_hours_per_week').in('id', userIds);
    for (const u of (data ?? []) as { id: number; approved_hours_per_week: number | null }[]) {
      if (u.approved_hours_per_week != null && Number.isFinite(Number(u.approved_hours_per_week))) {
        out.set(u.id, Number(u.approved_hours_per_week) * 3600);
      }
    }
  } catch { /* leave defaults */ }
  return out;
}

/** This user's weekly allowance: their approved-hours base + approved grants this week. */
export async function weeklyAllowanceForUser(admin: Admin, userId: number, now: Date): Promise<number> {
  const [base, grants] = await Promise.all([
    baseWeeklySecondsForUser(admin, userId),
    grantedOvertimeForUser(admin, userId, now),
  ]);
  return base + grants;
}

/**
 * Weekly allowance for many users at once (batched), for the Mon–Sun week of
 * `now`. Every requested user is present in the map, seeded with their
 * approved-hours base; an approved grant adds on top. Non-fatal: a failed lookup
 * leaves everyone at the 15h base so enforcement still runs.
 */
export async function weeklyAllowanceForUsers(admin: Admin, userIds: number[], now: Date): Promise<Map<number, number>> {
  const out = await baseWeeklySecondsForUsers(admin, userIds);
  if (userIds.length === 0) return out;
  const { data } = await admin
    .from('overtime_requests')
    .select('user_id, granted_seconds')
    .in('user_id', userIds)
    .eq('week_start', weekStartMonday(now))
    .eq('status', 'approved');
  for (const r of (data ?? []) as { user_id: number; granted_seconds: number | null }[]) {
    out.set(r.user_id, (out.get(r.user_id) ?? WEEKLY_CAP_SECONDS) + (r.granted_seconds ?? 0));
  }
  return out;
}

/**
 * Close-on-read enforcement. If `userId` has an open session that the weekly-cap
 * policy says must end now, close it server-side immediately — write
 * clocked_out_at + duration + overtime.
 * Returns the close result, or null when there was nothing to close.
 *
 * This is what makes the 15h cap real without trusting the browser guardrail or
 * waiting for the daily cron: call it on any presence read and merely using the
 * app enforces the cap. It only writes when a session is genuinely over.
 */
type AutoClosePayload = {
  clocked_out_at: string;
  duration_seconds: number;
  is_overtime: number;
  overtime_seconds: number | null;
};

async function closeTimesheetAuto(admin: Admin, rowId: number, coreUpdate: AutoClosePayload) {
  const { error } = await admin
    .from('timesheets')
    .update({ ...coreUpdate, clock_out_source: 'auto' })
    .eq('id', rowId);
  if (!error) return null;
  // Pre-migration fallback if clock_out_source is not yet present.
  const fallback = await admin.from('timesheets').update(coreUpdate).eq('id', rowId);
  return fallback.error;
}

export async function enforceUserOpenSession(
  admin: Admin,
  userId: number,
  now: Date,
): Promise<{ closed: true; durationSeconds: number; reason: string } | null> {
  const { data: open } = await admin
    .from('timesheets')
    .select('id, clocked_in_at')
    .eq('user_id', userId)
    .is('clocked_out_at', null)
    .maybeSingle();
  if (!open) return null;

  const [weekSecondsBefore, allowanceSeconds, baseSeconds] = await Promise.all([
    weeklySecondsForUser(admin, userId, now),
    weeklyAllowanceForUser(admin, userId, now),
    baseWeeklySecondsForUser(admin, userId),
  ]);

  const plan = planEnforcement({
    clockedInAt:       open.clocked_in_at as string,
    weekSecondsBefore,
    allowanceSeconds,
    baseSeconds,
    now,
  });
  if (!plan.close) return null;

  const error = await closeTimesheetAuto(admin, open.id as number, {
    clocked_out_at:   now.toISOString(),
    duration_seconds: plan.durationSeconds,
    is_overtime:      plan.isOvertime ? 1 : 0,
    overtime_seconds: plan.overtimeSeconds,
  });
  if (error) {
    console.error('[enforceUserOpenSession] update failed:', error.message);
    return null;
  }

  return { closed: true, durationSeconds: plan.durationSeconds, reason: plan.reason };
}

type SweepResult = {
  closed:  Array<{ userId: number; durationSeconds: number; reason: string }>;
  skipped: Array<{ userId: number; reason: string }>;
};

/**
 * Batched weekly-allowance sweep: close every open session the policy says must
 * end now (each user's allowance = 15h base + approved grants this week, for
 * every role incl. admins; 16h absolute single-session ceiling for everyone).
 * This is the SINGLE sweep used by both the daily cron and the throttled activity
 * backstop, so the ceiling is enforced identically no matter what triggers it.
 */
export async function sweepOpenSessions(admin: Admin, now: Date): Promise<SweepResult> {
  const { data: openRows, error: openErr } = await admin
    .from('timesheets')
    .select('id, user_id, clocked_in_at')
    .is('clocked_out_at', null);
  if (openErr) throw new HttpError(500, openErr.message);

  const rows = (openRows ?? []) as { id: number; user_id: number; clocked_in_at: string }[];
  const userIds = [...new Set(rows.map(r => r.user_id))];

  const weekSecByUserId = new Map<number, number>();
  let allowanceByUserId = new Map<number, number>();
  let baseByUserId = new Map<number, number>();

  if (userIds.length > 0) {
    // Completed seconds this Mon–Sun per user (open sessions have null duration
    // so they're naturally excluded and counted via elapsed in planEnforcement).
    const { data: ts, error: tsErr } = await admin
      .from('timesheets')
      .select('user_id, duration_seconds')
      .in('user_id', userIds)
      .in('date', weekDates(now))
      .not('duration_seconds', 'is', null);
    if (tsErr) throw new HttpError(500, tsErr.message);
    for (const t of (ts ?? []) as { user_id: number; duration_seconds: number }[]) {
      weekSecByUserId.set(t.user_id, (weekSecByUserId.get(t.user_id) ?? 0) + t.duration_seconds);
    }

    // Each user's weekly allowance = their approved-hours base + grants this week;
    // baseByUserId is the same base alone, used to measure the OT slice.
    allowanceByUserId = await weeklyAllowanceForUsers(admin, userIds, now);
    baseByUserId = await baseWeeklySecondsForUsers(admin, userIds);
  }

  const closed:  SweepResult['closed']  = [];
  const skipped: SweepResult['skipped'] = [];

  for (const row of rows) {
    const plan = planEnforcement({
      clockedInAt:       row.clocked_in_at,
      weekSecondsBefore: weekSecByUserId.get(row.user_id) ?? 0,
      allowanceSeconds:  allowanceByUserId.get(row.user_id) ?? WEEKLY_CAP_SECONDS,
      baseSeconds:       baseByUserId.get(row.user_id) ?? WEEKLY_CAP_SECONDS,
      now,
    });

    if (!plan.close) {
      skipped.push({ userId: row.user_id, reason: plan.reason });
      continue;
    }

    const upErr = await closeTimesheetAuto(admin, row.id, {
      clocked_out_at:   now.toISOString(),
      duration_seconds: plan.durationSeconds,
      is_overtime:      plan.isOvertime ? 1 : 0,
      overtime_seconds: plan.overtimeSeconds,
    });

    if (upErr) {
      skipped.push({ userId: row.user_id, reason: `update failed: ${upErr.message}` });
      continue;
    }

    closed.push({ userId: row.user_id, durationSeconds: plan.durationSeconds, reason: plan.reason });
  }

  return { closed, skipped };
}

// Throttle so app activity can drive the sweep without running it on every
// request. Module-level state persists across requests on a warm (reused)
// serverless instance; separate instances each sweep independently and
// idempotently. ~60s keeps the cap honest without hammering the DB.
let lastSweepAt = 0;
const SWEEP_THROTTLE_MS = 60_000;

/**
 * Activity-driven backstop. Runs the full sweep at most once per throttle
 * window. Call from frequently-hit presence endpoints so a user who clocks in
 * and then walks away (never reloading the app) is still capped within ~60s as
 * long as *anyone* is using the app — without waiting for the daily cron. Never
 * throws; failures are logged so the presence response is unaffected.
 */
export async function maybeSweepOpenSessions(admin: Admin, now: Date): Promise<void> {
  if (now.getTime() - lastSweepAt < SWEEP_THROTTLE_MS) return;
  lastSweepAt = now.getTime(); // claim the window before awaiting to avoid stampedes
  try {
    await sweepOpenSessions(admin, now);
  } catch (err) {
    console.error('[maybeSweepOpenSessions] sweep failed:', err instanceof Error ? err.message : err);
  }
}
