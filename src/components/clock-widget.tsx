'use client';

import { useState, useEffect, useRef } from 'react';
import { AlertTriangle, Loader2, Lock, LogIn, LogOut, Send } from 'lucide-react';
import { formatDuration, weeklyBudget, WEEKLY_CAP_SECONDS } from '@/lib/utils';
import { isClockInCapLocked, type WeeklyCapRequestStatus } from '@/lib/overtime-policy';
import { detectTouchMac } from '@/lib/client-device';
import { ClockOutReminderBanner } from '@/components/clock-out-reminder-banner';
import { OvertimeGuardrailDialog } from '@/components/overtime-guardrail-dialog';

type WidgetState = 'loading' | 'out' | 'in';
type PendingAction = 'clock-in' | 'clock-out' | null;

// Remembers (per browser session) that the "you're over the weekly limit"
// prompt was dismissed for the current week, so it doesn't re-pop on every
// page navigation.
const OVERCAP_ACK_KEY = 'rs-overcap-ack';

// Monday (local) of the current week as YYYY-MM-DD.
function currentWeekKey(): string {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  const dow = d.getDay();
  d.setDate(d.getDate() + (dow === 0 ? -6 : 1 - dow));
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function ClockConfirmDialog({
  action,
  noteDraft,
  onNoteChange,
  onCancel,
  onConfirm,
  busy,
  elapsed,
  error,
}: {
  action: Exclude<PendingAction, null>;
  noteDraft: string;
  onNoteChange: (value: string) => void;
  onCancel: () => void;
  onConfirm: () => void;
  busy: boolean;
  elapsed: number;
  error: string;
}) {
  const isClockIn = action === 'clock-in';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 px-4">
      <div className="w-full max-w-md rounded-2xl border border-(--rs-neutral-grey-200) bg-white shadow-2xl">
        <div className="border-b border-(--rs-neutral-grey-100) px-5 py-4">
          <div className="flex items-start gap-3">
            <div className="mt-0.5 rounded-full bg-yellow-100 p-2 text-yellow-700">
              <AlertTriangle className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-base font-serif font-semibold text-(--rs-neutral-grey-900)">
                {isClockIn ? 'Confirm Clock-In' : 'Confirm Clock-Out'}
              </h2>
              <p className="mt-1 text-sm text-(--rs-neutral-grey-500)">
                {isClockIn
                  ? 'Double-check before starting your session. This will make you appear as clocked in across the app.'
                  : 'Double-check before ending your current session. This will stop your live timer everywhere.'}
              </p>
            </div>
          </div>
        </div>

        <div className="space-y-4 px-5 py-4">
          <div className="rounded-xl border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) px-4 py-3 text-sm text-(--rs-neutral-grey-700)">
            {isClockIn ? (
              <p>Starting now will begin a new tracked session immediately.</p>
            ) : (
              <p>Current tracked duration: <span className="font-semibold text-(--rs-neutral-grey-900)">{formatDuration(elapsed)}</span></p>
            )}
          </div>

          <div>
            <label htmlFor="clock-note" className="block text-sm font-medium text-(--rs-neutral-grey-700)">
              {isClockIn ? 'Session note (optional)' : 'Session note'}
            </label>
            <p className="mt-1 text-xs text-(--rs-neutral-grey-400)">
              {isClockIn
                ? 'Add a quick purpose, location, or reminder for this clock-in.'
                : 'Review the note attached to this session before clocking out.'}
            </p>
            <textarea
              id="clock-note"
              value={noteDraft}
              onChange={e => onNoteChange(e.target.value)}
              rows={4}
              maxLength={300}
              readOnly={!isClockIn}
              placeholder={isClockIn ? 'Example: Client meeting in Makati office, finishing API review.' : 'No note saved for this session.'}
              className="mt-2 w-full rounded-lg border border-(--rs-neutral-grey-200) bg-white px-3 py-2 text-sm text-(--rs-neutral-grey-800) outline-none transition-colors focus:border-(--rs-primary-300) focus:ring-3 focus:ring-(--rs-primary-100) disabled:opacity-60 read-only:bg-(--rs-neutral-grey-50) read-only:text-(--rs-neutral-grey-500)"
            />
            <div className="mt-1 text-right text-[10px] text-(--rs-neutral-grey-400)">
              {noteDraft.length}/300
            </div>
          </div>

          {error && (
            <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              {error}
            </p>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-(--rs-neutral-grey-100) px-5 py-4">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="rounded-lg border border-(--rs-neutral-grey-200) px-3 py-2 text-sm font-medium text-(--rs-neutral-grey-600) transition-colors hover:bg-(--rs-neutral-grey-50) disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={busy}
            className={`inline-flex items-center gap-2 rounded-lg px-3 py-2 text-sm font-medium text-white transition-colors disabled:opacity-50 ${
              isClockIn ? 'bg-(--rs-primary-600) hover:bg-(--rs-primary-700)' : 'bg-red-600 hover:bg-red-700'
            }`}
          >
            {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : isClockIn ? <LogIn className="w-4 h-4" /> : <LogOut className="w-4 h-4" />}
            {isClockIn ? 'Start Clock-In' : 'Confirm Clock-Out'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Personal weekly-budget meter for the dark sidebar: how much of the weekly
// allowance (15h base + any approved overtime grant) is used and how much is
// left. Live-ticks via `elapsed` while clocked in; still shows completed-week
// usage when clocked out. The allowance is a hard ceiling, so there is no
// "overtime overflow" state — at the ceiling it simply reads "Limit reached".
function WeeklyBudgetBar({ weekSecondsBefore, elapsed, allowanceSeconds }: { weekSecondsBefore: number; elapsed: number; allowanceSeconds: number }) {
  const { usedSeconds, remainingSeconds, capSeconds, percentUsed } =
    weeklyBudget(weekSecondsBefore, elapsed, allowanceSeconds);
  const reached = remainingSeconds === 0;
  const fillColor = reached ? 'bg-amber-400' : percentUsed >= 80 ? 'bg-amber-300' : 'bg-green-400';
  const fmtHours = (s: number) => (s / 3600).toFixed(s % 3600 === 0 ? 0 : 1);

  return (
    <div className="px-3 pt-1.5">
      <div className="flex items-center justify-between text-[10px] mb-1">
        <span className="text-white/45">{fmtHours(usedSeconds)}h / {fmtHours(capSeconds)}h this week</span>
        <span className={reached ? 'font-semibold text-amber-300' : 'text-white/70'}>
          {reached ? 'Limit reached' : `${formatDuration(remainingSeconds)} left`}
        </span>
      </div>
      <div className="h-1.5 w-full overflow-hidden rounded-full bg-white/10">
        <div
          className={`h-full rounded-full transition-all ${fillColor}`}
          style={{ width: `${Math.max(percentUsed, 2)}%` }}
        />
      </div>
    </div>
  );
}

export function ClockWidget({
  collapsed = false,
  variant = 'sidebar',
}: {
  collapsed?: boolean;
  variant?: 'sidebar' | 'topbar';
}) {
  const [state, setState] = useState<WidgetState>('loading');
  const [sessionNote, setSessionNote] = useState('');
  const [noteSaved, setNoteSaved] = useState(true);
  const [noteDraft, setNoteDraft] = useState('');
  const [elapsed, setElapsed] = useState(0);
  const [weekSecondsBefore, setWeekSecondsBefore] = useState(0);
  // This week's hard ceiling = 15h base + any approved overtime grant.
  const [weekAllowance, setWeekAllowance] = useState(WEEKLY_CAP_SECONDS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [pendingAction, setPendingAction] = useState<PendingAction>(null);
  const [reminderEnabled, setReminderEnabled] = useState(true);
  const [reminderIntervalMinutes, setReminderIntervalMinutes] = useState(120);
  const [reminderVisible, setReminderVisible] = useState(false);
  const [limitDialogVisible, setLimitDialogVisible] = useState(false);
  const [limitWeekTotal, setLimitWeekTotal] = useState(0);
  const [dialogVariant, setDialogVariant] = useState<'crossed' | 'on-open'>('crossed');
  const [otRequestState, setOtRequestState] = useState<'idle' | 'sending' | 'pending' | 'error'>('idle');
  // This week's overtime-request status, used to lock the Clock In button once
  // the user is at/over the 15h cap (and to unlock it again once approved).
  const [weekRequestStatus, setWeekRequestStatus] = useState<WeeklyCapRequestStatus>('none');
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const elapsedRef = useRef(0);
  const weekBeforeRef = useRef(0);
  const allowanceRef = useRef(WEEKLY_CAP_SECONDS);
  const lastReminderFiredRef = useRef<number>(0);
  const overtimeHandledRef = useRef(false);

  function startTimer(sinceIso: string) {
    if (timerRef.current) clearInterval(timerRef.current);
    const calc = () => Math.max(0, Math.round((Date.now() - new Date(sinceIso).getTime()) / 1000));
    const initial = calc();
    setElapsed(initial);
    elapsedRef.current = initial;
    timerRef.current = setInterval(() => {
      const val = calc();
      setElapsed(val);
      elapsedRef.current = val;
    }, 1000);
  }

  function stopTimer() {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    setElapsed(0);
  }

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch('/api/presence').then(r => r.json()),
      fetch('/api/profile/me').then(r => r.json()),
    ])
      .then(([presenceData, profileData]: [
        { openSession?: { clockedInAt: string; notes?: string | null } | null; weekSecondsBefore?: number; weekAllowanceSeconds?: number },
        { user?: { reminderEnabled?: boolean; reminderIntervalMinutes?: number } }
      ]) => {
        if (cancelled) return;
        if (profileData.user) {
          setReminderEnabled(profileData.user.reminderEnabled ?? true);
          setReminderIntervalMinutes(profileData.user.reminderIntervalMinutes ?? 120);
        }
        const wsb = presenceData.weekSecondsBefore ?? 0;
        setWeekSecondsBefore(wsb);
        weekBeforeRef.current = wsb;
        const allowance = presenceData.weekAllowanceSeconds ?? WEEKLY_CAP_SECONDS;
        setWeekAllowance(allowance);
        allowanceRef.current = allowance;
        if (presenceData.openSession?.clockedInAt) {
          setSessionNote(presenceData.openSession.notes ?? '');
          setNoteSaved(true);
          startTimer(presenceData.openSession.clockedInAt);
          setState('in');
        } else {
          setState('out');
          // Opened the app already at the weekly allowance — close-on-read clocked
          // them out server-side. Record this week's request status (for the CTA
          // label) and surface the request-overtime prompt once per week (per
          // browser session) unless a request is already open/approved.
          if (wsb >= allowance) {
            let acked = false;
            try { acked = sessionStorage.getItem(OVERCAP_ACK_KEY) === currentWeekKey(); } catch { /* no sessionStorage */ }
            const showOnOpenPrompt = () => {
              if (cancelled || acked) return;
              setLimitWeekTotal(wsb);
              setDialogVariant('on-open');
              setOtRequestState('idle');
              setLimitDialogVisible(true);
            };
            fetch('/api/presence/overtime-request')
              .then(r => r.json())
              .then((d: { request?: { status: string; approved_until: string | null } | null }) => {
                if (cancelled) return;
                const req = d.request;
                const pending = req?.status === 'pending';
                const approved = !!req && req.status === 'approved' && !!req.approved_until
                  && new Date(req.approved_until).getTime() > Date.now();
                setWeekRequestStatus(approved ? 'approved' : pending ? 'pending' : 'none');
                // Already requested or actively approved → no nagging prompt.
                if (pending || approved) return;
                showOnOpenPrompt();
              })
              .catch(() => { if (!cancelled) { setWeekRequestStatus('none'); showOnOpenPrompt(); } });
          }
        }
      })
      .catch(() => { if (!cancelled) setState('out'); });
    return () => {
      cancelled = true;
      if (timerRef.current) clearInterval(timerRef.current);
    };
    // Mount-only fetch; intentionally runs once.
  }, []);

  useEffect(() => {
    if (state !== 'in' || !reminderEnabled) return;
    const intervalSec = reminderIntervalMinutes * 60;
    const check = () => {
      const n = Math.floor(elapsedRef.current / intervalSec);
      if (n > 0 && n > lastReminderFiredRef.current) {
        lastReminderFiredRef.current = n;
        setReminderVisible(true);
      }
    };
    check();
    const id = setInterval(check, 30_000);
    return () => clearInterval(id);
  }, [state, reminderEnabled, reminderIntervalMinutes]);

  // Weekly-allowance guardrail. The allowance (15h base + any approved overtime
  // grant) is hard-enforced server-side; this mirrors it in the browser using
  // the week-to-date total (completed seconds before this session + live
  // elapsed). When it reaches the allowance the user is clocked out and shown
  // the request-overtime dialog. No role is exempt (a 16h single-session safety
  // ceiling still applies server-side). There is no persistent "on overtime"
  // state — approved time simply raises the allowance, so up to the ceiling it
  // reads as ordinary hours.
  useEffect(() => {
    if (state !== 'in') return;
    const check = () => {
      if (weekBeforeRef.current + elapsedRef.current < allowanceRef.current) return;
      if (overtimeHandledRef.current) return;
      overtimeHandledRef.current = true;

      setLimitWeekTotal(weekBeforeRef.current + elapsedRef.current);
      setDialogVariant('crossed');
      setLimitDialogVisible(true);
      void confirmClockOut();
    };
    check();
    const id = setInterval(check, 15_000);
    return () => clearInterval(id);
    // confirmClockOut is a stable function declaration; only fired once at the allowance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state]);

  async function requestOvertime() {
    setOtRequestState('sending');
    try {
      const res = await fetch('/api/presence/overtime-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (!res.ok) throw new Error('request failed');
      setOtRequestState('pending');
      // Keep the button locked but reflect that approval is now pending.
      setWeekRequestStatus('pending');
    } catch {
      setOtRequestState('error');
    }
  }

  // Open the request-overtime dialog from the locked Clock In control. Reuses
  // the on-open guardrail dialog (request flow + "notify your attendance admin"
  // messaging); shows the pending state if a request is already filed.
  function openOvertimeRequest() {
    setLimitWeekTotal(weekSecondsBefore);
    setDialogVariant('on-open');
    setOtRequestState(weekRequestStatus === 'pending' ? 'pending' : 'idle');
    setLimitDialogVisible(true);
  }

  function dismissReminder() {
    setReminderVisible(false);
  }

  function dismissLimitDialog() {
    // Remember dismissal for this week so the on-open prompt doesn't nag on every
    // navigation. The mid-session ('crossed') alert is not remembered.
    if (dialogVariant === 'on-open') {
      try { sessionStorage.setItem(OVERCAP_ACK_KEY, currentWeekKey()); } catch { /* no sessionStorage */ }
    }
    setLimitDialogVisible(false);
  }

  function openClockInConfirm() {
    setError('');
    setNoteDraft(sessionNote);
    setPendingAction('clock-in');
  }

  function openClockOutConfirm() {
    setError('');
    setPendingAction('clock-out');
  }

  function closeConfirm() {
    if (busy) return;
    setPendingAction(null);
  }

  async function confirmClockIn() {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/presence/clock-in', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true, notes: noteDraft, isTouchMac: detectTouchMac() }),
      });
      const data = (await res.json()) as { clockedInAt?: string; error?: string; notes?: string | null; noteSaved?: boolean; weekSecondsBefore?: number };
      if (!res.ok) {
        setError(data.error ?? 'Failed to clock in');
        return;
      }

      const ts = data.clockedInAt!;
      const wsb = data.weekSecondsBefore ?? 0;
      setWeekSecondsBefore(wsb);
      weekBeforeRef.current = wsb;
      setSessionNote(data.notes ?? noteDraft.trim());
      setNoteSaved(data.noteSaved ?? true);
      startTimer(ts);
      setState('in');
      setPendingAction(null);
      // Fresh session — re-arm the overtime guardrail.
      overtimeHandledRef.current = false;
      setLimitDialogVisible(false);
      setOtRequestState('idle');
    } catch {
      setError('Request failed');
    } finally {
      setBusy(false);
    }
  }

  async function confirmClockOut() {
    setBusy(true);
    setError('');
    try {
      const res = await fetch('/api/presence/clock-out', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isTouchMac: detectTouchMac() }),
      });
      const data = (await res.json().catch(() => ({}))) as { error?: string; alreadyClockedOut?: boolean };
      if (!res.ok) {
        setError(data.error ?? 'Failed to clock out');
        return;
      }

      // Roll the just-finished session into the week total so the budget bar
      // stays accurate without waiting for a reload. If the server had already
      // closed it (cron, admin, another tab), it's already counted.
      const finishedSeconds = data.alreadyClockedOut ? 0 : elapsedRef.current;
      setWeekSecondsBefore(w => w + finishedSeconds);
      weekBeforeRef.current += finishedSeconds;

      stopTimer();
      setReminderVisible(false);
      lastReminderFiredRef.current = 0;
      setSessionNote('');
      setNoteDraft('');
      setNoteSaved(true);
      setState('out');
      setPendingAction(null);
    } catch {
      setError('Request failed');
    } finally {
      setBusy(false);
    }
  }

  const noteHint = state === 'in' && sessionNote
    ? sessionNote
    : state === 'in' && !noteSaved
    ? 'This session is active, but note saving is not available until the database update is applied.'
    : '';

  // Clocked out and at/over the weekly allowance → Clock In is disabled; the only
  // path forward is to request more overtime from the admin (an approved grant
  // raises the allowance and re-opens clock-in). Applies to every role, admins included.
  const capLocked = state === 'out'
    && isClockInCapLocked({ weekSecondsBefore, allowanceSeconds: weekAllowance });

  const overtimeOverlays = (
    <>
      {limitDialogVisible && (
        <OvertimeGuardrailDialog
          weekSecondsTotal={limitWeekTotal}
          requestState={otRequestState}
          variant={dialogVariant}
          onRequest={requestOvertime}
          onClose={dismissLimitDialog}
        />
      )}
    </>
  );

  if (variant === 'topbar') {
    return (
      <>
        {overtimeOverlays}
        {state === 'loading' ? (
          <div className="flex items-center gap-1.5 text-(--rs-neutral-grey-400) text-xs">
            <Loader2 className="w-3.5 h-3.5 animate-spin" />
          </div>
        ) : state === 'in' ? (
          <div className="flex items-center gap-2">
            <div className="flex items-center gap-1.5 text-xs font-medium border px-2.5 py-1 rounded-full text-green-700 bg-green-50 border-green-200">
              <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-green-500" />
              {formatDuration(elapsed)}
            </div>
            <button
              onClick={openClockOutConfirm}
              disabled={busy}
              className="flex items-center gap-1 text-xs font-medium text-(--rs-neutral-grey-500) hover:text-red-600 border border-(--rs-neutral-grey-200) hover:border-red-300 px-2.5 py-1 rounded-full transition-colors disabled:opacity-50"
              title={noteHint || 'Clock Out'}
            >
              {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <LogOut className="w-3 h-3" />}
              <span className="hidden sm:inline">Clock Out</span>
            </button>
          </div>
        ) : capLocked ? (
          <div className="flex items-center gap-2">
            <span
              className="flex items-center gap-1.5 rounded-full border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-100) px-2.5 py-1 text-xs font-semibold text-(--rs-neutral-grey-400) cursor-not-allowed"
              title="Weekly 15-hour limit reached — request overtime to clock in again"
            >
              <Lock className="w-3 h-3" aria-hidden="true" />
              <span className="hidden sm:inline">Clock In</span>
            </span>
            <button
              onClick={openOvertimeRequest}
              className="flex items-center gap-1 rounded-full border border-amber-300 bg-amber-50 px-2.5 py-1 text-xs font-semibold text-amber-700 transition-colors hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500/60"
              title="Request overtime from your attendance admin"
            >
              <Send className="w-3 h-3" aria-hidden="true" />
              <span className="hidden sm:inline">{weekRequestStatus === 'pending' ? 'OT pending' : 'Request overtime'}</span>
            </button>
          </div>
        ) : (
          <button
            onClick={openClockInConfirm}
            disabled={busy}
            className="flex items-center gap-1.5 rounded-full border border-(--rs-neutral-grey-300) bg-(--rs-neutral-grey-900) px-2.5 py-1 text-xs font-semibold text-white transition-colors hover:bg-(--rs-neutral-grey-800) hover:border-(--rs-neutral-grey-800) disabled:opacity-50"
            title="Clock In"
          >
            {busy ? <Loader2 className="w-3 h-3 animate-spin" /> : <LogIn className="w-3 h-3" />}
            <span className="hidden sm:inline">Clock In</span>
          </button>
        )}
        {state === 'in' && reminderEnabled && reminderVisible && (
          <ClockOutReminderBanner
            elapsedSeconds={elapsed}
            onDismiss={dismissReminder}
            onClockOut={() => { dismissReminder(); openClockOutConfirm(); }}
          />
        )}
        {pendingAction && (
          <ClockConfirmDialog
            action={pendingAction}
            noteDraft={pendingAction === 'clock-in' ? noteDraft : sessionNote}
            onNoteChange={setNoteDraft}
            onCancel={closeConfirm}
            onConfirm={pendingAction === 'clock-in' ? confirmClockIn : confirmClockOut}
            busy={busy}
            elapsed={elapsed}
            error={error}
          />
        )}
      </>
    );
  }

  return (
    <>
      {overtimeOverlays}
      {collapsed ? (
        <button
          onClick={capLocked ? openOvertimeRequest : state === 'out' ? openClockInConfirm : openClockOutConfirm}
          disabled={busy || state === 'loading'}
          className={`w-full flex justify-center py-2 transition-colors ${
            state === 'in'
              ? 'text-green-400 hover:text-green-300'
              : capLocked ? 'text-amber-400 hover:text-amber-300' : 'text-white/40 hover:text-white/80'
          } disabled:opacity-50`}
          title={state === 'in'
            ? `Clocked in · ${formatDuration(elapsed)}`
            : capLocked ? 'Weekly 15-hour limit reached — request overtime' : 'Clock In'}
        >
          {busy || state === 'loading'
            ? <Loader2 className="w-4 h-4 animate-spin" />
            : state === 'in'
            ? <span className="w-2 h-2 rounded-full mt-1 bg-green-400" />
            : capLocked
            ? <Lock className="w-4 h-4" />
            : <LogIn className="w-4 h-4" />}
        </button>
      ) : (
        <div className="space-y-1">
          {state === 'in' ? (
            <>
              <div className="flex items-center gap-2 px-3 py-1 text-xs text-green-400">
                <span className="w-1.5 h-1.5 rounded-full shrink-0 bg-green-400" />
                <span className="font-medium">Clocked in · {formatDuration(elapsed)}</span>
              </div>
              {noteHint && (
                <p className="px-3 text-[10px] text-white/50 line-clamp-2">{noteHint}</p>
              )}
              <button
                onClick={openClockOutConfirm}
                disabled={busy}
                className="w-full flex items-center gap-2 px-3 py-1.5 text-xs rounded-md font-medium text-red-400/80 hover:text-red-300 hover:bg-white/6 transition-colors disabled:opacity-50"
              >
                {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <LogOut className="w-3.5 h-3.5 shrink-0" />}
                Clock Out
              </button>
            </>
          ) : capLocked ? (
            <div className="space-y-1.5">
              <button
                type="button"
                disabled
                aria-disabled="true"
                className="w-full flex items-center gap-2 rounded-xl bg-white/10 px-3 py-2 text-xs font-semibold text-white/40 cursor-not-allowed"
                title="Weekly 15-hour limit reached"
              >
                <Lock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                Clock In
              </button>
              <button
                type="button"
                onClick={openOvertimeRequest}
                className="w-full flex items-center gap-2 rounded-xl border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs font-semibold text-amber-300 transition-colors hover:bg-amber-400/20"
              >
                <Send className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                {weekRequestStatus === 'pending' ? 'Overtime requested' : 'Request overtime'}
              </button>
              <p className="px-1 text-[10px] leading-snug text-white/45">
                {weekRequestStatus === 'pending'
                  ? 'Waiting for your attendance admin to approve.'
                  : 'You’ve hit your 15h weekly limit. Ask your admin for an extension to continue.'}
              </p>
            </div>
          ) : (
            <button
              onClick={openClockInConfirm}
              disabled={busy}
              className="w-full flex items-center gap-2 rounded-xl bg-white px-3 py-2 text-xs font-semibold text-(--rs-neutral-grey-900) shadow-sm transition-colors hover:bg-(--rs-neutral-grey-100) disabled:opacity-50"
            >
              {busy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <LogIn className="w-3.5 h-3.5 shrink-0" />}
              Clock In
            </button>
          )}
          {state !== 'loading' && (
            <WeeklyBudgetBar weekSecondsBefore={weekSecondsBefore} elapsed={state === 'in' ? elapsed : 0} allowanceSeconds={weekAllowance} />
          )}
          {error && <p className="px-3 text-[10px] text-red-400">{error}</p>}
        </div>
      )}

      {pendingAction && (
        <ClockConfirmDialog
          action={pendingAction}
          noteDraft={pendingAction === 'clock-in' ? noteDraft : sessionNote}
          onNoteChange={setNoteDraft}
          onCancel={closeConfirm}
          onConfirm={pendingAction === 'clock-in' ? confirmClockIn : confirmClockOut}
          busy={busy}
          elapsed={elapsed}
          error={error}
        />
      )}
    </>
  );
}
