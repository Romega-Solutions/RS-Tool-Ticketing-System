import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { route, requireAdmin, badRequest } from '@/lib/api';
import { normalizeRole, type AppRole } from '@/lib/rbac';
import {
  ACTIVITY_ROLES_ORDER,
  auditUserFilter,
  parseActivityFilters,
  toCommentExcerpt,
  userColumnsOrFilter,
  type ActivityChange,
  type ActivityType,
} from '@/lib/activity';
import { describeAudit, presentAuditChanges } from '@/lib/audit';
import {
  collectActivityRefs,
  describeWorkItemActivity,
  type ActivityWorkItem,
  type WorkItemActivityRow,
} from '@/lib/activity-describe';
import { addDaysYmd, phtToday } from '@/lib/pht';
import { formatGeoLocation, normalizeDeviceType, type DeviceType } from '@/lib/request-telemetry';

export const runtime = 'nodejs';

// Aggregated, read-only activity feed for the admin Users → Activity tab.
// Merges work item activity, task & project comments, login/logout session
// telemetry, weekly reports, timesheets, attendance edits, presence pings, and
// admin audit log entries into one feed with server-side filters.

interface Activity {
  id: string;
  userId: number;
  userName: string;
  role: AppRole;
  team: string | null;
  type: ActivityType;
  description: string;
  at: string; // ISO timestamp
  // Admin (audit) entries only: who the action was done to, and the
  // field-by-field changes. Private values are already stripped here.
  targetUserId?: number | null;
  targetUserName?: string | null;
  changes?: ActivityChange[];
  // Work item / comment entries: plain-text names + project id (never links).
  workItem?: string | null;
  project?: string | null;
  projectId?: number | null;
  commentExcerpt?: string | null;
  // Session & clock entries: IP/geo/device metadata (Admin-only endpoint).
  sessionEvent?: 'login' | 'logout';
  clockEvent?: 'in' | 'out';
  clockSource?: 'user' | 'auto' | 'admin' | null;
  clockActorName?: string | null;
  ip?: string | null;
  location?: string | null;
  deviceType?: DeviceType;
  browser?: string | null;
  os?: string | null;
}

interface ProjectOption {
  id: number;
  name: string;
  identifier: string;
  archived: boolean;
}

const PER_SOURCE = 300;
const NARROW_PER_SOURCE = 500;
const MAX_TOTAL = 1000;

function isDeviceActivityType(t: ActivityType): boolean {
  return t === 'session' || t === 'clock';
}

function formatHoursFromSeconds(seconds: number | null | undefined): string | null {
  if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return null;
  const hours = seconds / 3600;
  return Number.isInteger(hours) ? `+${hours}h` : `+${hours.toFixed(1)}h`;
}

type Nested = Record<string, unknown>;

// PostgREST returns a to-one embed as an object (or a one-element array).
function firstNested(v: unknown): Nested | null {
  if (Array.isArray(v)) return (v[0] as Nested | undefined) ?? null;
  return v && typeof v === 'object' ? (v as Nested) : null;
}

function toActivityWorkItem(raw: unknown): (ActivityWorkItem & { projectId: number | null }) | null {
  const w = firstNested(raw);
  if (!w) return null;
  const p = firstNested(w.projects);
  const projectIdRaw = w.project_id ?? p?.id;
  return {
    id: Number(w.id),
    sequenceId: w.sequence_id == null ? null : Number(w.sequence_id),
    name: String(w.name ?? ''),
    projectName: p?.name == null ? null : String(p.name),
    projectIdentifier: p?.identifier == null ? null : String(p.identifier),
    projectId: projectIdRaw == null ? null : Number(projectIdRaw),
  };
}

// id → name for a small set of ids, in one query; empty set = no query.
async function namesById(
  sb: ReturnType<typeof createAdminClient>,
  table: string,
  ids: number[],
): Promise<Map<number, string>> {
  if (ids.length === 0) return new Map();
  const { data } = await sb.from(table).select('id, name').in('id', ids);
  return new Map(((data ?? []) as { id: number; name: string }[]).map((r) => [Number(r.id), String(r.name)]));
}

function normalizeOptionalDeviceType(raw: string | null | undefined): DeviceType | undefined {
  if (!raw) return undefined;
  return normalizeDeviceType(raw);
}

export const GET = route(async (req: Request) => {
  await requireAdmin();

  const parsed = parseActivityFilters(new URL(req.url).searchParams);
  if (!parsed.ok) throw badRequest(parsed.error);
  const filters = parsed.filters;

  const hasProjectFilter = filters.projectIds.length > 0;
  const hasDeviceFilter = filters.devices.length > 0;
  const hasNarrowFilter =
    filters.userId != null ||
    hasProjectFilter ||
    hasDeviceFilter ||
    filters.types.length > 0 ||
    filters.from != null ||
    filters.to != null ||
    filters.roles.length > 0 ||
    filters.teams.length > 0;

  const perSource = hasNarrowFilter ? NARROW_PER_SOURCE : PER_SOURCE;

  const sb = createAdminClient();

  const [{ data: usersData }, { data: projectsData }] = await Promise.all([
    sb.from('users').select('id, name, role, team'),
    sb.from('projects').select('id, name, identifier, archived').order('name'),
  ]);

  const userMap = new Map<number, { name: string; role: AppRole; team: string | null }>();
  for (const u of (usersData ?? []) as { id: number; name: string; role: string; team: string | null }[]) {
    userMap.set(u.id, { name: u.name, role: normalizeRole(u.role), team: u.team ?? null });
  }

  const roleSet = new Set([...userMap.values()].map((u) => u.role));
  const roles = ACTIVITY_ROLES_ORDER.filter((r) => roleSet.has(r));
  const teams = [...new Set([...userMap.values()].map((u) => u.team).filter((t): t is string => !!t))]
    .sort((a, b) => a.localeCompare(b));
  const projects: ProjectOption[] = ((projectsData ?? []) as {
    id: number;
    name: string;
    identifier: string;
    archived?: number | boolean | null;
  }[])
    .map((p) => ({
      id: Number(p.id),
      name: String(p.name),
      identifier: String(p.identifier),
      archived: Boolean(p.archived),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const matchingActorIds: number[] | null =
    filters.userId == null && (filters.roles.length > 0 || filters.teams.length > 0)
      ? [...userMap.entries()]
          .filter(
            ([, u]) =>
              (filters.roles.length === 0 || filters.roles.includes(u.role)) &&
              (filters.teams.length === 0 || (u.team != null && filters.teams.includes(u.team))),
          )
          .map(([id]) => id)
      : null;

  if (matchingActorIds && matchingActorIds.length === 0) {
    return NextResponse.json({
      activities: [],
      totalCount: 0,
      page: 1,
      pageSize: filters.pageSize,
      totalPages: 1,
      roles,
      teams,
      projects,
    });
  }

  const effectiveFromIso =
    filters.fromIso ?? new Date(`${addDaysYmd(phtToday(), -365)}T00:00:00+08:00`).toISOString();
  const fromMs = filters.fromIso ? Date.parse(filters.fromIso) : null;
  const toMs = filters.toIso ? Date.parse(filters.toIso) : null;

  const activities: Activity[] = [];
  const add = (
    actorId: number | null | undefined,
    id: string,
    type: ActivityType,
    description: string,
    at: string | null,
    extra?: Omit<Activity, 'id' | 'userId' | 'userName' | 'role' | 'team' | 'type' | 'description' | 'at'>,
  ) => {
    if (actorId == null || !at) return;
    const u = userMap.get(actorId);
    if (!u) return; // actor no longer exists — skip
    if (filters.types.length > 0 && !filters.types.includes(type)) return;
    if (hasProjectFilter && (extra?.projectId == null || !filters.projectIds.includes(extra.projectId))) return;
    if (hasDeviceFilter) {
      if (!isDeviceActivityType(type) || !extra?.deviceType) return;
      if (!filters.devices.includes(normalizeDeviceType(extra.deviceType))) return;
    }

    if (filters.userId != null) {
      const matchesUser = actorId === filters.userId || extra?.targetUserId === filters.userId;
      if (!matchesUser) return;
    } else {
      if (filters.roles.length > 0 && !filters.roles.includes(u.role)) return;
      if (filters.teams.length > 0 && (!u.team || !filters.teams.includes(u.team))) return;
    }

    const tsMs = Date.parse(at);
    if (Number.isNaN(tsMs)) return;
    if (fromMs != null && tsMs < fromMs) return;
    if (toMs != null && tsMs > toMs) return;

    activities.push({
      id,
      userId: actorId,
      userName: u.name,
      role: u.role,
      team: u.team,
      type,
      description,
      at,
      ...extra,
    });
  };
  const nameOf = (id: number) => userMap.get(id)?.name ?? null;
  const includeType = (t: ActivityType) =>
    (filters.types.length === 0 || filters.types.includes(t)) &&
    (!hasDeviceFilter || isDeviceActivityType(t));

  // 1. Work item activity (excluding 'commented', which is served directly from work_item_comments).
  if (includeType('ticket')) {
    const wiEmbed = hasProjectFilter
      ? 'work_items!inner(id, project_id, sequence_id, name, projects(id, name, identifier))'
      : 'work_items(id, project_id, sequence_id, name, projects(id, name, identifier))';
    let wiaQ = sb
      .from('work_item_activity')
      .select(`id, actor_id, action, work_item_id, from_value, to_value, created_at, ${wiEmbed}`)
      .neq('action', 'commented')
      .order('created_at', { ascending: false })
      .limit(perSource);
    if (filters.userId != null) wiaQ = wiaQ.eq('actor_id', filters.userId);
    else if (matchingActorIds) wiaQ = wiaQ.in('actor_id', matchingActorIds);
    if (filters.projectIds.length === 1) wiaQ = wiaQ.eq('work_items.project_id', filters.projectIds[0]);
    else if (filters.projectIds.length > 1) wiaQ = wiaQ.in('work_items.project_id', filters.projectIds);
    wiaQ = wiaQ.gte('created_at', effectiveFromIso);
    if (filters.toIso) wiaQ = wiaQ.lte('created_at', filters.toIso);

    const { data: wia } = await wiaQ;
    type WiaRow = WorkItemActivityRow & { id: number; actor_id: number; created_at: string | null; work_items: unknown };
    const wiaRows = (wia ?? []) as WiaRow[];
    const refs = collectActivityRefs(wiaRows);
    const [stateNames, cycleNames, parentNames] = await Promise.all([
      namesById(sb, 'project_states', refs.stateIds),
      namesById(sb, 'cycles', refs.cycleIds),
      namesById(sb, 'work_items', refs.itemIds),
    ]);
    for (const a of wiaRows) {
      const wi = toActivityWorkItem(a.work_items);
      const d = describeWorkItemActivity(a, {
        item: wi,
        stateName: (id) => stateNames.get(id) ?? null,
        userName: nameOf,
        cycleName: (id) => cycleNames.get(id) ?? null,
        itemName: (id) => parentNames.get(id) ?? null,
      });
      add(a.actor_id, `wia-${a.id}`, 'ticket', d.description, a.created_at, {
        workItem: d.workItem,
        project: d.project,
        projectId: wi?.projectId ?? null,
        changes: d.changes,
      });
    }
  }

  // 2. Task & project comments (excluding soft-deleted work_item_comments).
  if (includeType('comment')) {
    const wiCommentEmbed = hasProjectFilter
      ? 'work_items!inner(id, project_id, sequence_id, name, projects(id, name, identifier))'
      : 'work_items(id, project_id, sequence_id, name, projects(id, name, identifier))';
    let wicQ = sb
      .from('work_item_comments')
      .select(`id, author_id, body, created_at, ${wiCommentEmbed}`)
      .is('deleted_at', null)
      .order('created_at', { ascending: false })
      .limit(perSource);
    if (filters.userId != null) wicQ = wicQ.eq('author_id', filters.userId);
    else if (matchingActorIds) wicQ = wicQ.in('author_id', matchingActorIds);
    if (filters.projectIds.length === 1) wicQ = wicQ.eq('work_items.project_id', filters.projectIds[0]);
    else if (filters.projectIds.length > 1) wicQ = wicQ.in('work_items.project_id', filters.projectIds);
    wicQ = wicQ.gte('created_at', effectiveFromIso);
    if (filters.toIso) wicQ = wicQ.lte('created_at', filters.toIso);

    let pcQ = sb
      .from('project_comments')
      .select('id, project_id, author_id, body, created_at, projects(id, name, identifier)')
      .order('created_at', { ascending: false })
      .limit(perSource);
    if (filters.userId != null) pcQ = pcQ.eq('author_id', filters.userId);
    else if (matchingActorIds) pcQ = pcQ.in('author_id', matchingActorIds);
    if (filters.projectIds.length === 1) pcQ = pcQ.eq('project_id', filters.projectIds[0]);
    else if (filters.projectIds.length > 1) pcQ = pcQ.in('project_id', filters.projectIds);
    pcQ = pcQ.gte('created_at', effectiveFromIso);
    if (filters.toIso) pcQ = pcQ.lte('created_at', filters.toIso);

    const [{ data: wic }, { data: pc }] = await Promise.all([wicQ, pcQ]);

    type WicRow = { id: number; author_id: number; body: string | null; created_at: string | null; work_items: unknown };
    for (const c of (wic ?? []) as WicRow[]) {
      const wi = toActivityWorkItem(c.work_items);
      const itemCode = wi?.projectIdentifier && wi.sequenceId ? `${wi.projectIdentifier}-${wi.sequenceId}` : null;
      const targetLabel = wi
        ? itemCode
          ? `${itemCode} ("${wi.name}")`
          : `"${wi.name}"`
        : 'a task';
      const inProject = wi?.projectName ? ` in ${wi.projectName}` : '';
      const excerpt = toCommentExcerpt(c.body, 160);
      add(c.author_id, `wic-${c.id}`, 'comment', `Commented on ${targetLabel}${inProject}`, c.created_at, {
        workItem: wi ? `${itemCode ? `${itemCode} ` : ''}${wi.name}` : null,
        project: wi?.projectName ?? null,
        projectId: wi?.projectId ?? null,
        commentExcerpt: excerpt,
        changes: excerpt ? [{ field: 'comment', label: 'Comment', from: null, to: null, value: excerpt }] : [],
      });
    }

    type PcRow = { id: number; project_id: number; author_id: number; body: string | null; created_at: string | null; projects: unknown };
    for (const c of (pc ?? []) as PcRow[]) {
      const proj = firstNested(c.projects);
      const projectName = proj?.name == null ? null : String(proj.name);
      const excerpt = toCommentExcerpt(c.body, 160);
      add(
        c.author_id,
        `pc-${c.id}`,
        'comment',
        projectName ? `Commented on project ${projectName}` : 'Commented on a project',
        c.created_at,
        {
          project: projectName,
          projectId: Number(c.project_id),
          commentExcerpt: excerpt,
          changes: excerpt ? [{ field: 'comment', label: 'Comment', from: null, to: null, value: excerpt }] : [],
        },
      );
    }
  }

  // Remaining sources are non-project-scoped; skip them when a project filter is active.
  if (!hasProjectFilter) {
    // 3. Login / logout session telemetry (Admin-only endpoint).
    if (includeType('session')) {
      let sessQ = sb
        .from('user_session_events')
        .select('id, user_id, event_type, ip, country, region, city, device_type, browser, os, created_at')
        .order('created_at', { ascending: false })
        .limit(perSource);
      if (filters.userId != null) sessQ = sessQ.eq('user_id', filters.userId);
      else if (matchingActorIds) sessQ = sessQ.in('user_id', matchingActorIds);
      sessQ = sessQ.gte('created_at', effectiveFromIso);
      if (filters.toIso) sessQ = sessQ.lte('created_at', filters.toIso);

      const { data: sess, error: sessErr } = await sessQ;
      if (sessErr) {
        console.error('[activity] user_session_events query skipped:', sessErr.message);
      } else {
        type SessRow = {
          id: number;
          user_id: number;
          event_type: string;
          ip?: string | null;
          country: string | null;
          region: string | null;
          city: string | null;
          device_type: string | null;
          browser: string | null;
          os: string | null;
          created_at: string | null;
        };
        for (const s of (sess ?? []) as SessRow[]) {
          const isLogin = s.event_type === 'login';
          const sessionEvent: 'login' | 'logout' = isLogin ? 'login' : 'logout';
          add(
            s.user_id,
            `sess-${s.id}`,
            'session',
            isLogin ? 'Signed in to Portal' : 'Signed out of Portal',
            s.created_at,
            {
              sessionEvent,
              ip: s.ip ?? null,
              location: formatGeoLocation({ city: s.city, region: s.region, country: s.country }),
              deviceType: normalizeDeviceType(s.device_type),
              browser: s.browser ?? null,
              os: s.os ?? null,
            },
          );
        }
      }
    }

    // 4. Weekly reports submitted
    if (includeType('report')) {
      let wrQ = sb
        .from('weekly_reports')
        .select('id, user_id, submitted_at')
        .not('submitted_at', 'is', null)
        .order('submitted_at', { ascending: false })
        .limit(perSource);
      if (filters.userId != null) wrQ = wrQ.eq('user_id', filters.userId);
      else if (matchingActorIds) wrQ = wrQ.in('user_id', matchingActorIds);
      wrQ = wrQ.gte('submitted_at', effectiveFromIso);
      if (filters.toIso) wrQ = wrQ.lte('submitted_at', filters.toIso);
      const { data: wr } = await wrQ;
      for (const r of (wr ?? []) as { id: number; user_id: number; submitted_at: string | null }[]) {
        add(r.user_id, `wr-${r.id}`, 'report', 'Submitted a weekly report', r.submitted_at);
      }
    }

    // 5. Clock in / clock out (with optional IP/geo/device telemetry when 0027 columns exist)
    if (includeType('clock')) {
      const buildTsQuery = (cols: string) => {
        let q = sb
          .from('timesheets')
          .select(cols)
          .order('clocked_in_at', { ascending: false })
          .limit(perSource);
        if (filters.userId != null) q = q.eq('user_id', filters.userId);
        else if (matchingActorIds) q = q.in('user_id', matchingActorIds);
        q = q.or(`clocked_in_at.gte.${effectiveFromIso},clocked_out_at.gte.${effectiveFromIso}`);
        if (filters.toIso) q = q.lte('clocked_in_at', filters.toIso);
        return q;
      };

      const fullTsCols = 'id, user_id, clocked_in_at, clocked_out_at, clock_in_ip, clock_in_country, clock_in_region, clock_in_city, clock_in_device_type, clock_in_browser, clock_in_os, clock_out_ip, clock_out_country, clock_out_region, clock_out_city, clock_out_device_type, clock_out_browser, clock_out_os, clock_out_source, clock_out_actor_id';
      const baseTsCols = 'id, user_id, clocked_in_at, clocked_out_at';

      let { data: ts, error: tsErr } = await buildTsQuery(fullTsCols);
      if (tsErr) {
        ({ data: ts, error: tsErr } = await buildTsQuery(baseTsCols));
      }

      type TsRow = {
        id: number;
        user_id: number;
        clocked_in_at: string | null;
        clocked_out_at: string | null;
        clock_in_ip?: string | null;
        clock_in_country?: string | null;
        clock_in_region?: string | null;
        clock_in_city?: string | null;
        clock_in_device_type?: string | null;
        clock_in_browser?: string | null;
        clock_in_os?: string | null;
        clock_out_ip?: string | null;
        clock_out_country?: string | null;
        clock_out_region?: string | null;
        clock_out_city?: string | null;
        clock_out_device_type?: string | null;
        clock_out_browser?: string | null;
        clock_out_os?: string | null;
        clock_out_source?: string | null;
        clock_out_actor_id?: number | null;
      };

      for (const t of (ts ?? []) as unknown as TsRow[]) {
        add(t.user_id, `ts-in-${t.id}`, 'clock', 'Clocked in', t.clocked_in_at, {
          clockEvent: 'in',
          ip: t.clock_in_ip ?? null,
          location: formatGeoLocation({ city: t.clock_in_city, region: t.clock_in_region, country: t.clock_in_country }),
          deviceType: normalizeOptionalDeviceType(t.clock_in_device_type),
          browser: t.clock_in_browser ?? null,
          os: t.clock_in_os ?? null,
        });

        if (t.clocked_out_at) {
          const src = t.clock_out_source === 'auto' || t.clock_out_source === 'admin' || t.clock_out_source === 'user'
            ? t.clock_out_source
            : null;
          if (src === 'auto') {
            add(t.user_id, `ts-out-${t.id}`, 'clock', 'Auto clocked out', t.clocked_out_at, {
              clockEvent: 'out',
              clockSource: 'auto',
            });
          } else if (src === 'admin') {
            add(t.user_id, `ts-out-${t.id}`, 'clock', 'Clocked out by admin', t.clocked_out_at, {
              clockEvent: 'out',
              clockSource: 'admin',
              clockActorName: t.clock_out_actor_id ? nameOf(t.clock_out_actor_id) : null,
            });
          } else {
            add(t.user_id, `ts-out-${t.id}`, 'clock', 'Clocked out', t.clocked_out_at, {
              clockEvent: 'out',
              clockSource: src,
              ip: t.clock_out_ip ?? null,
              location: formatGeoLocation({ city: t.clock_out_city, region: t.clock_out_region, country: t.clock_out_country }),
              deviceType: normalizeOptionalDeviceType(t.clock_out_device_type),
              browser: t.clock_out_browser ?? null,
              os: t.clock_out_os ?? null,
            });
          }
        }
      }
    }

    // 6. Attendance edits, time correction requests, and overtime requests
    if (includeType('attendance')) {
      let attQ = sb
        .from('attendance')
        .select('id, edited_by, edited_at, week_start')
        .not('edited_at', 'is', null)
        .order('edited_at', { ascending: false })
        .limit(perSource);
      if (filters.userId != null) attQ = attQ.eq('edited_by', filters.userId);
      else if (matchingActorIds) attQ = attQ.in('edited_by', matchingActorIds);
      attQ = attQ.gte('edited_at', effectiveFromIso);
      if (filters.toIso) attQ = attQ.lte('edited_at', filters.toIso);

      let terQ = sb
        .from('timesheet_edit_requests')
        .select('id, user_id, date, reason, status, requested_at, decided_by, decided_at, decision_comment, supervisor_id, supervisor_decision, supervisor_note, supervisor_decided_at')
        .order('requested_at', { ascending: false })
        .limit(perSource);
      if (filters.userId != null) {
        terQ = terQ.or(userColumnsOrFilter(['user_id', 'supervisor_id', 'decided_by'], filters.userId));
      }

      let otQ = sb
        .from('overtime_requests')
        .select('id, user_id, week_start, status, reason, requested_at, decided_by, decided_at, granted_seconds')
        .order('requested_at', { ascending: false })
        .limit(perSource);
      if (filters.userId != null) {
        otQ = otQ.or(userColumnsOrFilter(['user_id', 'decided_by'], filters.userId));
      }

      const [
        { data: att },
        { data: terRows, error: terErr },
        { data: otRows, error: otErr },
      ] = await Promise.all([attQ, terQ, otQ]);

      for (const a of (att ?? []) as { id: number; edited_by: number | null; edited_at: string | null; week_start: string }[]) {
        add(a.edited_by, `att-${a.id}`, 'attendance', `Edited attendance (week of ${a.week_start})`, a.edited_at);
      }

      if (terErr) {
        console.error('[activity] timesheet_edit_requests query skipped:', terErr.message);
      } else {
        type TerRow = {
          id: number;
          user_id: number;
          date: string;
          reason: string | null;
          status: string;
          requested_at: string | null;
          decided_by: number | null;
          decided_at: string | null;
          decision_comment: string | null;
          supervisor_id: number | null;
          supervisor_decision: string | null;
          supervisor_note: string | null;
          supervisor_decided_at: string | null;
        };
        for (const r of (terRows ?? []) as TerRow[]) {
          const targetName = nameOf(r.user_id) ?? `User #${r.user_id}`;
          const reqChanges: ActivityChange[] = [
            { field: 'date', label: 'Date', from: null, to: null, value: r.date },
            { field: 'status', label: 'Status', from: null, to: null, value: r.status },
          ];
          const reasonExcerpt = toCommentExcerpt(r.reason, 160);
          if (reasonExcerpt) {
            reqChanges.push({ field: 'reason', label: 'Reason', from: null, to: null, value: reasonExcerpt });
          }

          add(r.user_id, `ter-req-${r.id}`, 'attendance', `Submitted a time correction request (${r.date})`, r.requested_at, {
            changes: reqChanges,
          });

          if (r.supervisor_decided_at && r.supervisor_id && (r.supervisor_decision === 'approved' || r.supervisor_decision === 'denied')) {
            const approved = r.supervisor_decision === 'approved';
            const supChanges: ActivityChange[] = [
              { field: 'date', label: 'Date', from: null, to: null, value: r.date },
              { field: 'decision', label: 'Decision', from: null, to: null, value: approved ? 'Approved (Supervisor)' : 'Declined (Supervisor)' },
            ];
            const noteExcerpt = toCommentExcerpt(r.supervisor_note, 160);
            if (noteExcerpt) {
              supChanges.push({ field: 'note', label: 'Note', from: null, to: null, value: noteExcerpt });
            }
            add(
              r.supervisor_id,
              `ter-sup-${r.id}`,
              'attendance',
              approved
                ? `Approved time correction request (supervisor) for ${targetName} (${r.date})`
                : `Declined time correction request for ${targetName} (${r.date})`,
              r.supervisor_decided_at,
              {
                targetUserId: r.user_id,
                targetUserName: targetName,
                changes: supChanges,
              },
            );
          }

          if (r.decided_at) {
            const isDuplicateSupervisorDenial =
              r.supervisor_decision === 'denied' && r.decided_by != null && r.decided_by === r.supervisor_id;
            if ((r.status === 'approved' || r.status === 'denied') && r.decided_by && !isDuplicateSupervisorDenial) {
              const approved = r.status === 'approved';
              const decChanges: ActivityChange[] = [
                { field: 'date', label: 'Date', from: null, to: null, value: r.date },
                { field: 'decision', label: 'Decision', from: null, to: null, value: approved ? 'Approved' : 'Declined' },
              ];
              const noteExcerpt = toCommentExcerpt(r.decision_comment, 160);
              if (noteExcerpt) {
                decChanges.push({ field: 'note', label: 'Note', from: null, to: null, value: noteExcerpt });
              }
              add(
                r.decided_by,
                `ter-dec-${r.id}`,
                'attendance',
                approved
                  ? `Approved time correction request for ${targetName} (${r.date})`
                  : `Declined time correction request for ${targetName} (${r.date})`,
                r.decided_at,
                {
                  targetUserId: r.user_id,
                  targetUserName: targetName,
                  changes: decChanges,
                },
              );
            } else if (r.status === 'cancelled') {
              const actorId = r.decided_by ?? r.user_id;
              add(actorId, `ter-dec-${r.id}`, 'attendance', `Cancelled time correction request (${r.date})`, r.decided_at, {
                ...(actorId !== r.user_id ? { targetUserId: r.user_id, targetUserName: targetName } : {}),
                changes: [
                  { field: 'date', label: 'Date', from: null, to: null, value: r.date },
                  { field: 'status', label: 'Status', from: null, to: null, value: 'Cancelled' },
                ],
              });
            }
          }
        }
      }

      if (otErr) {
        console.error('[activity] overtime_requests query skipped:', otErr.message);
      } else {
        type OtRow = {
          id: number;
          user_id: number;
          week_start: string;
          status: string;
          reason: string | null;
          requested_at: string | null;
          decided_by: number | null;
          decided_at: string | null;
          granted_seconds: number | null;
        };
        for (const r of (otRows ?? []) as OtRow[]) {
          const targetName = nameOf(r.user_id) ?? `User #${r.user_id}`;
          const reqChanges: ActivityChange[] = [
            { field: 'weekStart', label: 'Week', from: null, to: null, value: `Week of ${r.week_start}` },
            { field: 'status', label: 'Status', from: null, to: null, value: r.status },
          ];
          const reasonExcerpt = toCommentExcerpt(r.reason, 160);
          if (reasonExcerpt) {
            reqChanges.push({ field: 'reason', label: 'Reason', from: null, to: null, value: reasonExcerpt });
          }

          add(
            r.user_id,
            `ot-req-${r.id}`,
            'attendance',
            `Submitted an overtime request (week of ${r.week_start})`,
            r.requested_at,
            { changes: reqChanges },
          );

          if (r.decided_at && r.decided_by && (r.status === 'approved' || r.status === 'denied')) {
            const approved = r.status === 'approved';
            const decChanges: ActivityChange[] = [
              { field: 'weekStart', label: 'Week', from: null, to: null, value: `Week of ${r.week_start}` },
              { field: 'decision', label: 'Decision', from: null, to: null, value: approved ? 'Approved' : 'Declined' },
            ];
            const grantedLabel = approved ? formatHoursFromSeconds(r.granted_seconds) : null;
            if (grantedLabel) {
              decChanges.push({ field: 'grantedHours', label: 'Granted', from: null, to: null, value: grantedLabel });
            }
            add(
              r.decided_by,
              `ot-dec-${r.id}`,
              'attendance',
              approved
                ? `Approved overtime request for ${targetName} (week of ${r.week_start})`
                : `Declined overtime request for ${targetName} (week of ${r.week_start})`,
              r.decided_at,
              {
                targetUserId: r.user_id,
                targetUserName: targetName,
                changes: decChanges,
              },
            );
          }
        }
      }
    }

    // 7. Live presence pings sent
    if (includeType('ping')) {
      let ppQ = sb
        .from('presence_pings')
        .select('id, from_user_id, created_at')
        .order('created_at', { ascending: false })
        .limit(perSource);
      if (filters.userId != null) ppQ = ppQ.eq('from_user_id', filters.userId);
      else if (matchingActorIds) ppQ = ppQ.in('from_user_id', matchingActorIds);
      ppQ = ppQ.gte('created_at', effectiveFromIso);
      if (filters.toIso) ppQ = ppQ.lte('created_at', filters.toIso);
      const { data: pp } = await ppQ;
      for (const p of (pp ?? []) as { id: string; from_user_id: number; created_at: string | null }[]) {
        add(p.from_user_id, `pp-${p.id}`, 'ping', 'Sent a live ping', p.created_at);
      }
    }

    // 8. Admin actions (audit log). Private values never leave the server.
    if (includeType('admin')) {
      let auQ = sb
        .from('audit_log')
        .select('id, actor_id, action, target_user_id, details, created_at')
        .order('created_at', { ascending: false })
        .limit(perSource);
      if (filters.userId != null) auQ = auQ.or(auditUserFilter(filters.userId));
      else if (matchingActorIds) auQ = auQ.in('actor_id', matchingActorIds);
      auQ = auQ.gte('created_at', effectiveFromIso);
      if (filters.toIso) auQ = auQ.lte('created_at', filters.toIso);
      const { data: au } = await auQ;
      for (const a of (au ?? []) as { id: number; actor_id: number; action: string; target_user_id: number | null; details: Record<string, unknown> | null; created_at: string | null }[]) {
        add(a.actor_id, `audit-${a.id}`, 'admin', describeAudit(a.action, a.details), a.created_at, {
          targetUserId: a.target_user_id ?? null,
          targetUserName: a.target_user_id == null ? null : nameOf(a.target_user_id),
          changes: presentAuditChanges(a.action, a.details, nameOf),
        });
      }
    }
  }

  activities.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

  const capped = activities.slice(0, MAX_TOTAL);
  const totalCount = capped.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / filters.pageSize));
  const safePage = Math.min(filters.page, totalPages);
  const start = (safePage - 1) * filters.pageSize;

  return NextResponse.json({
    activities: capped.slice(start, start + filters.pageSize),
    totalCount,
    page: safePage,
    pageSize: filters.pageSize,
    totalPages,
    roles,
    teams,
    projects,
  });
});
