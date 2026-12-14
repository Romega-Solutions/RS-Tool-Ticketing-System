import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { computeOvertime } from '@/lib/utils';
import { weeklySecondsForUser, baseWeeklySecondsForUser } from '@/lib/overtime-server';
import { route, requireAdmin } from '@/lib/api';

export const runtime = 'nodejs';

// POST /api/admin/timesheets/force-clock-out
// Admin-only — clock out a specific user's open session.
// Body: { userId: number, clockedOutAt?: ISO string }   // default: now
export const POST = route(async (req: Request) => {
  const adminSession = await requireAdmin();

  let body: { userId?: number; clockedOutAt?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
  }

  const userId = Number(body.userId);
  if (!Number.isInteger(userId) || userId <= 0) {
    return NextResponse.json({ error: 'userId is required' }, { status: 400 });
  }

  const admin = createAdminClient();

  const { data: open } = await admin
    .from('timesheets')
    .select('id, clocked_in_at')
    .eq('user_id', userId)
    .is('clocked_out_at', null)
    .maybeSingle();

  if (!open) {
    return NextResponse.json({ error: 'No open clock-in session for this user' }, { status: 400 });
  }

  let outDate = new Date();
  if (body.clockedOutAt) {
    const parsed = new Date(body.clockedOutAt);
    if (isNaN(parsed.getTime())) {
      return NextResponse.json({ error: 'clockedOutAt is not a valid date' }, { status: 400 });
    }
    outDate = parsed;
  }

  const inDate = new Date(open.clocked_in_at);
  if (outDate.getTime() <= inDate.getTime()) {
    return NextResponse.json({ error: 'clockedOutAt must be after clockedInAt' }, { status: 400 });
  }

  const durationSeconds = Math.round((outDate.getTime() - inDate.getTime()) / 1000);
  const [weekSecondsBefore, baseSeconds] = await Promise.all([
    weeklySecondsForUser(admin, userId, outDate),
    baseWeeklySecondsForUser(admin, userId),
  ]);
  const { isOvertime, overtimeSeconds } = computeOvertime(weekSecondsBefore, durationSeconds, baseSeconds);

  const coreUpdate = {
    clocked_out_at:   outDate.toISOString(),
    duration_seconds: durationSeconds,
    is_overtime:      isOvertime ? 1 : 0,
    overtime_seconds: isOvertime ? overtimeSeconds : null,
  };

  let { error } = await admin
    .from('timesheets')
    .update({ ...coreUpdate, clock_out_source: 'admin', clock_out_actor_id: adminSession.id })
    .eq('id', open.id);

  if (error) {
    // Pre-migration fallback if clock_out_source / clock_out_actor_id are absent.
    ({ error } = await admin.from('timesheets').update(coreUpdate).eq('id', open.id));
  }

  if (error) {
    return NextResponse.json({ error: `Force clock-out failed: ${error.message}` }, { status: 500 });
  }

  return NextResponse.json({
    success: true,
    durationSeconds,
    clockedOutAt: outDate.toISOString(),
    isOvertime,
    overtimeSeconds,
  });
});
