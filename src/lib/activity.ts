import { addDaysYmd, isValidYmd, phtToday } from '@/lib/pht';
import type { AppRole } from '@/lib/rbac';
import { DEVICE_TYPES, type DeviceType } from '@/lib/request-telemetry';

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

export const ACTIVITY_PAGE_SIZES = [25, 50, 100] as const;
export type ActivityPageSize = (typeof ACTIVITY_PAGE_SIZES)[number];
export const ACTIVITY_MAX_RANGE_DAYS = 365;
export const ACTIVITY_ROLES_ORDER: readonly AppRole[] = ['admin', 'lead', 'ic', 'intern'];
export const ACTIVITY_LIMIT_NOTICE =
  'Activity logs are limited to the last 1 year (365 days). For older logs, contact tech@romega-solutions.com.';

const ACTIVITY_TYPE_SET = new Set<string>(ACTIVITY_TYPES);
const DEVICE_TYPE_SET = new Set<string>(DEVICE_TYPES);
const APP_ROLES = new Set<string>(ACTIVITY_ROLES_ORDER);
const PAGE_SIZE_SET = new Set<number>(ACTIVITY_PAGE_SIZES);
const DAY_MS = 86_400_000;

export interface ParsedActivityFilters {
  userId: number | null;
  projectIds: number[];
  projectId: number | null;
  from: string | null;
  to: string | null;
  fromIso: string | null;
  toIso: string | null;
  types: ActivityType[];
  type: ActivityType | null;
  devices: DeviceType[];
  roles: AppRole[];
  role: AppRole | null;
  teams: string[];
  team: string | null;
  page: number;
  pageSize: ActivityPageSize;
}

function collectParamList(searchParams: URLSearchParams, pluralKey: string, singularKey: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const key of [pluralKey, singularKey]) {
    for (const raw of searchParams.getAll(key)) {
      for (const part of raw.split(',')) {
        const trimmed = part.trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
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
  now: Date = new Date(),
): { ok: true; filters: ParsedActivityFilters } | { ok: false; error: string } {
  const userParsed = parseActivityUserId(searchParams.get('userId'));
  if (!userParsed.ok) return { ok: false, error: 'Invalid userId' };

  const projectIds: number[] = [];
  for (const rawProj of collectParamList(searchParams, 'projectIds', 'projectId')) {
    const parsedProj = parseActivityUserId(rawProj);
    if (!parsedProj.ok || parsedProj.userId == null) {
      return { ok: false, error: 'Invalid projectId' };
    }
    if (!projectIds.includes(parsedProj.userId)) projectIds.push(parsedProj.userId);
  }

  const rawFrom = searchParams.get('from')?.trim() ?? '';
  const rawTo = searchParams.get('to')?.trim() ?? '';
  if (rawFrom && !isValidYmd(rawFrom)) return { ok: false, error: 'Invalid from date' };
  if (rawTo && !isValidYmd(rawTo)) return { ok: false, error: 'Invalid to date' };
  if (rawFrom && rawTo && rawFrom > rawTo) {
    return { ok: false, error: 'from date must be on or before to date' };
  }

  const todayYmd = phtToday(now);
  const minAllowedYmd = addDaysYmd(todayYmd, -ACTIVITY_MAX_RANGE_DAYS);
  if ((rawFrom && rawFrom < minAllowedYmd) || (rawTo && rawTo < minAllowedYmd)) {
    return { ok: false, error: ACTIVITY_LIMIT_NOTICE };
  }
  if (rawFrom && rawTo) {
    const spanDays = Math.round(
      (Date.parse(`${rawTo}T00:00:00Z`) - Date.parse(`${rawFrom}T00:00:00Z`)) / DAY_MS,
    );
    if (spanDays > ACTIVITY_MAX_RANGE_DAYS) {
      return { ok: false, error: ACTIVITY_LIMIT_NOTICE };
    }
  }

  const types: ActivityType[] = [];
  for (const rawType of collectParamList(searchParams, 'types', 'type')) {
    if (rawType === 'all') continue;
    if (!ACTIVITY_TYPE_SET.has(rawType)) return { ok: false, error: 'Invalid activity type' };
    const t = rawType as ActivityType;
    if (!types.includes(t)) types.push(t);
  }

  const devices: DeviceType[] = [];
  for (const rawDev of collectParamList(searchParams, 'devices', 'device')) {
    const lowered = rawDev.toLowerCase();
    if (lowered === 'all') continue;
    const mapped = lowered === 'unknown' ? 'other' : lowered;
    if (!DEVICE_TYPE_SET.has(mapped)) return { ok: false, error: 'Invalid device type' };
    const dev = mapped as DeviceType;
    if (!devices.includes(dev)) devices.push(dev);
  }

  const roles: AppRole[] = [];
  for (const rawRole of collectParamList(searchParams, 'roles', 'role')) {
    const lowered = rawRole.toLowerCase();
    if (lowered === 'all') continue;
    if (!APP_ROLES.has(lowered)) return { ok: false, error: 'Invalid role' };
    const r = lowered as AppRole;
    if (!roles.includes(r)) roles.push(r);
  }

  const teams: string[] = [];
  for (const rawTeam of collectParamList(searchParams, 'teams', 'team')) {
    const clean = rawTeam.slice(0, 120);
    if (clean && !teams.includes(clean)) teams.push(clean);
  }

  const rawPage = searchParams.get('page')?.trim() ?? '';
  let page = 1;
  if (rawPage) {
    const parsedPage = Number(rawPage);
    if (!Number.isInteger(parsedPage) || parsedPage < 1) {
      return { ok: false, error: 'Invalid page' };
    }
    page = parsedPage;
  }

  const rawPageSize = searchParams.get('pageSize')?.trim() ?? '';
  let pageSize: ActivityPageSize = 25;
  if (rawPageSize) {
    const parsedPageSize = Number(rawPageSize);
    if (!Number.isInteger(parsedPageSize) || !PAGE_SIZE_SET.has(parsedPageSize)) {
      return { ok: false, error: 'Invalid pageSize' };
    }
    pageSize = parsedPageSize as ActivityPageSize;
  }

  return {
    ok: true,
    filters: {
      userId: userParsed.userId,
      projectIds,
      projectId: projectIds.length === 1 ? projectIds[0] : null,
      from: rawFrom || null,
      to: rawTo || null,
      fromIso: rawFrom ? new Date(`${rawFrom}T00:00:00+08:00`).toISOString() : null,
      toIso: rawTo ? new Date(`${rawTo}T23:59:59.999+08:00`).toISOString() : null,
      types,
      type: types.length === 1 ? types[0] : null,
      devices,
      roles,
      role: roles.length === 1 ? roles[0] : null,
      teams,
      team: teams.length === 1 ? teams[0] : null,
      page,
      pageSize,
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

export function userColumnsOrFilter(columns: readonly string[], userId: number): string {
  if (!Number.isInteger(userId) || userId <= 0 || columns.length === 0) {
    throw new Error('userColumnsOrFilter: invalid arguments');
  }
  return columns.map((col) => `${col}.eq.${userId}`).join(',');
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
