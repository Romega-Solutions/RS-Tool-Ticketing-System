import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { decideClockInAllowed } from '@/lib/overtime-policy';
import { weeklySecondsForUser, weeklyAllowanceForUser, enforceUserOpenSession } from '@/lib/overtime-server';
import { route, requireSession, parseBody, badRequest } from '@/lib/api';
import { dayOfWeekYmd, phtToday, phtWeekStartOf } from '@/lib/pht';
import { buildClockInTelemetry } from '@/lib/request-telemetry';

export const runtime = 'nodejs';

const DAY_COLS = [
  'monday_status',
  'tuesday_status',
  'wednesday_status',
  'thursday_status',
  'friday_status',
] as const;

const clockInSchema = z.object({
  confirmed: z.boolean().optional(),
  notes: z.string().optional(),
  isTouchMac: z.boolean().optional(),
});

async function autoMarkPresent(userId: number) {
  const now = new Date();
  const dow = dayOfWeekYmd(phtToday(now));
  if (dow === 0 || dow === 6) return;
  const col = DAY_COLS[dow - 1];
  const weekStart = phtWeekStartOf(now);

  const admin = createAdminClient();
  const { data: existing } = await admin
    .from('attendance')
    .select('*')
    .eq('user_id', userId)
    .eq('week_start', weekStart)
    .maybeSingle();

  if (existing) {
    if (!existing[col]) {
      const { error } = await admin
        .from('attendance')
        .update({ [col]: 'present', submitted_at: now.toISOString() })
        .eq('id', existing.id);
      if (error) console.error('[autoMarkPresent] update error:', error.message);
    }
  } else {
    const { error } = await admin.from('attendance').insert({
      user_id: userId,
      week_start: weekStart,
      [col]: 'present',
      submitted_at: now.toISOString(),
    });
    if (error) console.error('[autoMarkPresent] insert error:', error.message);
  }
}

export const POST = route(async (req: Request) => {
  const session = await requireSession();
  const body = await parseBody(req, clockInSchema);

  if (!body.confirmed) {
    throw badRequest('Clock-in confirmation is required.');
  }

  const notes = body.notes?.trim() || null;

  const admin = createAdminClient();
  const nowDate = new Date();
  // Close-on-read first: never silently resume a session that is already over
  // the cap. If the open session must end, this closes it now; the weekly total
  // below then reflects it and the gate blocks a fresh start.
  await enforceUserOpenSession(admin, session.id, nowDate);
  // Completed seconds earlier this week — fixed for the whole open session and
  // used by the weekly OT badge / browser guardrail. The open row (null
  // duration) is naturally excluded.
  const weekSecondsBefore = await weeklySecondsForUser(admin, session.id, nowDate);
  // .limit(1), not .maybeSingle(): with duplicate open rows maybeSingle errors,
  // which used to read as "no session" and insert yet another open row. The
  // earliest row is the real session, matching clock-out and the online list.
  const { data: existingWithNotes, error: existingError } = await admin
    .from('timesheets')
    .select('id, clocked_in_at, notes')
    .eq('user_id', session.id)
    .is('clocked_out_at', null)
    .order('clocked_in_at', { ascending: true })
    .limit(1);

  const existing = existingError
    ? await admin
        .from('timesheets')
        .select('id, clocked_in_at')
        .eq('user_id', session.id)
        .is('clocked_out_at', null)
        .order('clocked_in_at', { ascending: true })
        .limit(1)
        .then(result => result.data?.[0] ?? null)
    : (existingWithNotes?.[0] ?? null);

  if (existing) {
    return NextResponse.json({
      timesheetId: existing.id,
      clockedInAt: existing.clocked_in_at,
      resumed: true,
      weekSecondsBefore,
      notes: 'notes' in existing ? (existing.notes ?? null) : null,
      noteSaved: 'notes' in existing,
    });
  }

  // Weekly-allowance gate: block a NEW session once the contractor has reached
  // their weekly allowance (15h base + approved grants). Resuming an open session
  // (handled above) is always allowed; the cron enforces the ceiling on running ones.
  const allowanceSeconds = await weeklyAllowanceForUser(admin, session.id, nowDate);
  const gate = decideClockInAllowed({ weekSecondsBefore, allowanceSeconds });
  if (!gate.allowed) {
    return NextResponse.json(
      { error: 'Weekly hour limit reached. Request overtime approval to continue.', code: 'weekly_cap' },
      { status: 403 },
    );
  }

  const now = new Date().toISOString();
  const dateYmd = phtToday();
  const telemetry = buildClockInTelemetry(req.headers, { isTouchMac: body.isTouchMac });
  let noteSaved = false;
  let inserted: { id: number } | null = null;
  let insertErr: { message?: string } | null = null;

  const insertWithTelemetry = await admin
    .from('timesheets')
    .insert({ user_id: session.id, clocked_in_at: now, date: dateYmd, notes, ...telemetry })
    .select('id')
    .single();

  inserted = insertWithTelemetry.data;
  insertErr = insertWithTelemetry.error;
  noteSaved = !insertErr;

  if (insertErr) {
    // Pre-migration fallback if clock_in_* telemetry columns are not yet present.
    const fallbackWithNotes = await admin
      .from('timesheets')
      .insert({ user_id: session.id, clocked_in_at: now, date: dateYmd, notes })
      .select('id')
      .single();
    inserted = fallbackWithNotes.data;
    insertErr = fallbackWithNotes.error;
    noteSaved = !insertErr;
  }

  if (insertErr && notes) {
    const fallbackInsert = await admin
      .from('timesheets')
      .insert({ user_id: session.id, clocked_in_at: now, date: dateYmd })
      .select('id')
      .single();
    inserted = fallbackInsert.data;
    insertErr = fallbackInsert.error;
    noteSaved = false;
  }

  if (insertErr || !inserted) {
    console.error('[clock-in] insert error:', insertErr?.message);
    return NextResponse.json({ error: 'Failed to start clock-in session' }, { status: 500 });
  }

  await autoMarkPresent(session.id);

  return NextResponse.json({ timesheetId: inserted.id, clockedInAt: now, weekSecondsBefore, notes, noteSaved });
});
