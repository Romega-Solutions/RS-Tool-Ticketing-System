import { isValidYmd } from '@/lib/pht';
import type { AppRole } from '@/lib/rbac';

export const ACTIVITY_TYPES = [
  'session',
  'comment',
  'ticket',
  'report',
  'clock',
  'attendance',
  'ping',
  'admin',
] as const;

export type ActivityType = (typeof ACTIVITY_TYPES)[number];

const ACTIVITY_TYPE_SET = new Set<string>(ACTIVITY_TYPES);
const APP_ROLES = new Set<string>(['admin', 'lead', 'ic', 'intern']);

export interface ParsedActivityFilters {
  userId: number | null;
  projectId: number | null;
  from: string | null;
  to: string | null;
  fromIso: string | null;
  toIso: string | null;
  type: ActivityType | null;
  role: AppRole | null;
  team: string | null;
}

// Pure validation for the admin activity feed's optional ?userId= filter.
export function parseActivityUserId(
  raw: string | null,
): { ok: true; userId: number | null } | { ok: false } {
  if (raw == null || raw === '') return { ok: true, userId: null };
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return { ok: false };
  return { ok: true, userId: n };
}

export function parseActivityFilters(
  searchParams: URLSearchParams,
): { ok: true; filters: ParsedActivityFilters } | { ok: false; error: string } {
  const userParsed = parseActivityUserId(searchParams.get('userId'));
  if (!userParsed.ok) return { ok: false, error: 'Invalid userId' };

  const projectParsed = parseActivityUserId(searchParams.get('projectId'));
  if (!projectParsed.ok) return { ok: false, error: 'Invalid projectId' };

  const rawFrom = searchParams.get('from')?.trim() ?? '';
  const rawTo = searchParams.get('to')?.trim() ?? '';
  if (rawFrom && !isValidYmd(rawFrom)) return { ok: false, error: 'Invalid from date' };
  if (rawTo && !isValidYmd(rawTo)) return { ok: false, error: 'Invalid to date' };
  if (rawFrom && rawTo && rawFrom > rawTo) {
    return { ok: false, error: 'from date must be on or before to date' };
  }

  const rawType = searchParams.get('type')?.trim() ?? '';
  let type: ActivityType | null = null;
  if (rawType && rawType !== 'all') {
    if (!ACTIVITY_TYPE_SET.has(rawType)) return { ok: false, error: 'Invalid activity type' };
    type = rawType as ActivityType;
  }

  const rawRole = searchParams.get('role')?.trim().toLowerCase() ?? '';
  let role: AppRole | null = null;
  if (rawRole) {
    if (!APP_ROLES.has(rawRole)) return { ok: false, error: 'Invalid role' };
    role = rawRole as AppRole;
  }

  const rawTeam = searchParams.get('team')?.trim() ?? '';
  const team = rawTeam ? rawTeam.slice(0, 120) : null;

  return {
    ok: true,
    filters: {
      userId: userParsed.userId,
      projectId: projectParsed.userId,
      from: rawFrom || null,
      to: rawTo || null,
      fromIso: rawFrom ? new Date(`${rawFrom}T00:00:00+08:00`).toISOString() : null,
      toIso: rawTo ? new Date(`${rawTo}T23:59:59.999+08:00`).toISOString() : null,
      type,
      role,
      team,
    },
  };
}

export function toCommentExcerpt(
  htmlOrText: string | null | undefined,
  maxLen: number = 160,
): string | null {
  if (!htmlOrText) return null;
  const plain = htmlOrText
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (!plain) return null;
  if (plain.length <= maxLen) return plain;
  return `${plain.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

// PostgREST `or` filter for the per-user audit feed: what the person did
// (actor) AND what was done to them (target). Only built from a validated
// positive integer, so nothing user-supplied reaches the filter string.
export function auditUserFilter(userId: number): string {
  if (!Number.isInteger(userId) || userId <= 0) throw new Error('auditUserFilter: invalid user id');
  return `actor_id.eq.${userId},target_user_id.eq.${userId}`;
}

// One field-level change in an activity entry's details dropdown. Values are
// plain display strings prepared on the server. When `hidden` is set,
// `from`/`to` are always null: 'private' = a private field (rate, birth date,
// email) whose values never leave the server; 'value' = a change we only name
// (a photo, a description). `value` is a single detail with no before/after
// (a link URL, a comment excerpt, who was assigned).
export interface ActivityChange {
  field: string;
  label: string;
  from: string | null;
  to: string | null;
  hidden?: 'private' | 'value';
  value?: string | null;
}

const MINUTE_MS = 60_000;

function plural(n: number, unit: string): string {
  return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
}

// "just now" · "5 minutes ago" · "2 hours ago" · "3 days ago", then the
// Manila calendar date once the entry is 7 or more days old.
export function formatRelativeTime(iso: string, now: Date = new Date()): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const m = Math.floor((now.getTime() - then) / MINUTE_MS);
  if (m < 1) return 'just now';
  if (m < 60) return plural(m, 'minute');
  const h = Math.floor(m / 60);
  if (h < 24) return plural(h, 'hour');
  const d = Math.floor(h / 24);
  if (d < 7) return plural(d, 'day');
  const sameYear = new Date(then).toLocaleDateString('en-US', { year: 'numeric', timeZone: 'Asia/Manila' })
    === now.toLocaleDateString('en-US', { year: 'numeric', timeZone: 'Asia/Manila' });
  return new Date(then).toLocaleDateString('en-US', {
    month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), timeZone: 'Asia/Manila',
  });
}

// Exact timestamp in Manila time, same h:mm:ss AM style as the dashboard
// clock, e.g. "Oct 20, 2026, 12:55:03 AM PHT".
export function formatManilaDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.toLocaleString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', second: '2-digit', hour12: true,
    timeZone: 'Asia/Manila',
  })} PHT`;
}

// Compact Manila timestamp without seconds for collapsed activity rows,
// e.g. "Dec 12, 2026, 11:56 PM PHT".
export function formatManilaShortDateTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.toLocaleString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', hour12: true,
    timeZone: 'Asia/Manila',
  })} PHT`;
}
