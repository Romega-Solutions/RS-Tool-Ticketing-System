import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { route, requireAdmin, badRequest } from '@/lib/api';
import { normalizeRole, type AppRole } from '@/lib/rbac';
import {
  auditUserFilter,
  parseActivityFilters,
  toCommentExcerpt,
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
import { formatGeoLocation, type DeviceType } from '@/lib/request-telemetry';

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
}

const PER_SOURCE = 60;
const TOTAL = 150;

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

function normalizeDeviceType(raw: string | null | undefined): DeviceType {
  if (raw === 'desktop' || raw === 'mobile' || raw === 'tablet') return raw;
  return 'unknown';
}

export const GET = route(async (req: Request) => {
  await requireAdmin();

  const parsed = parseActivityFilters(new URL(req.url).searchParams);
  if (!parsed.ok) throw badRequest(parsed.error);
  const filters = parsed.filters;

  const hasNarrowFilter =
    filters.userId != null ||
    filters.projectId != null ||
    filters.type != null ||
    filters.from != null ||
    filters.to != null ||
    filters.role != null ||
    filters.team != null;

  const perSource = hasNarrowFilter ? 200 : PER_SOURCE;
  const total = hasNarrowFilter ? 300 : TOTAL;

  const sb = createAdminClient();

  const [{ data: usersData }, { data: projectsData }] = await Promise.all([
    sb.from('users').select('id, name, role, team'),
    sb.from('projects').select('id, name, identifier').order('name'),
  ]);

  const userMap = new Map<number, { name: string; role: AppRole; team: string | null }>();
  for (const u of (usersData ?? []) as { id: number; name: string; role: string; team: string | null }[]) {
    userMap.set(u.id, { name: u.name, role: normalizeRole(u.role), team: u.team ?? null });
  }

  const roles = [...new Set([...userMap.values()].map((u) => u.role))];
  const teams = [...new Set([...userMap.values()].map((u) => u.team).filter((t): t is string => !!t))].sort();
  const projects: ProjectOption[] = ((projectsData ?? []) as { id: number; name: string; identifier: string }[]).map((p) => ({
    id: Number(p.id),
    name: String(p.name),
    identifier: String(p.identifier),
  }));

  const matchingActorIds: number[] | null =
    filters.userId == null && (filters.role != null || filters.team != null)
      ? [...userMap.entries()]
          .filter(([, u]) => (!filters.role || u.role === filters.role) && (!filters.team || u.team === filters.team))
          .map(([id]) => id)
      : null;

  if (matchingActorIds && matchingActorIds.length === 0) {
    return NextResponse.json({ activities: [], roles, teams, projects });
  }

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
    if (filters.type && type !== filters.type) return;
    if (filters.projectId != null && extra?.projectId !== filters.projectId) return;

    if (filters.userId != null) {
      const matchesUser = actorId === filters.userId || extra?.targetUserId === filters.userId;
      if (!matchesUser) return;
    } else {
      if (filters.role && u.role !== filters.role) return;
      if (filters.team && u.team !== filters.team) return;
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
  const includeType = (t: ActivityType) => !filters.type || filters.type === t;

  // 1. Work item activity (excluding 'commented', which is served directly from work_item_comments).
  if (includeType('ticket')) {
    const wiEmbed = filters.projectId != null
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
    if (filters.projectId != null) wiaQ = wiaQ.eq('work_items.project_id', filters.projectId);
    if (filters.fromIso) wiaQ = wiaQ.gte('created_at', filters.fromIso);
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
    const wiCommentEmbed = filters.projectId != null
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
    if (filters.projectId != null) wicQ = wicQ.eq('work_items.project_id', filters.projectId);
    if (filters.fromIso) wicQ = wicQ.gte('created_at', filters.fromIso);
    if (filters.toIso) wicQ = wicQ.lte('created_at', filters.toIso);

    let pcQ = sb
      .from('project_comments')
      .select('id, project_id, author_id, body, created_at, projects(id, name, identifier)')
      .order('created_at', { ascending: false })
      .limit(perSource);
    if (filters.userId != null) pcQ = pcQ.eq('author_id', filters.userId);
    else if (matchingActorIds) pcQ = pcQ.in('author_id', matchingActorIds);
    if (filters.projectId != null) pcQ = pcQ.eq('project_id', filters.projectId);
    if (filters.fromIso) pcQ = pcQ.gte('created_at', filters.fromIso);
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
  if (filters.projectId == null) {
    // 3. Login / logout session telemetry (Admin-only endpoint).
    if (includeType('session')) {
      let sessQ = sb
        .from('user_session_events')
        .select('id, user_id, event_type, ip, country, region, city, device_type, browser, os, created_at')
        .order('created_at', { ascending: false })
        .limit(perSource);
      if (filters.userId != null) sessQ = sessQ.eq('user_id', filters.userId);
      else if (matchingActorIds) sessQ = sessQ.in('user_id', matchingActorIds);
      if (filters.fromIso) sessQ = sessQ.gte('created_at', filters.fromIso);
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
          add(s.user_id, `sess-${s.id}`, 'session', isLogin ? 'Signed in' : 'Signed out', s.created_at, {
            sessionEvent,
            ip: s.ip ?? null,
            location: formatGeoLocation({ city: s.city, region: s.region, country: s.country }),
            deviceType: normalizeDeviceType(s.device_type),
            browser: s.browser ?? null,
            os: s.os ?? null,
          });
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
      if (filters.fromIso) wrQ = wrQ.gte('submitted_at', filters.fromIso);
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
        if (filters.fromIso) q = q.or(`clocked_in_at.gte.${filters.fromIso},clocked_out_at.gte.${filters.fromIso}`);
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
          deviceType: t.clock_in_device_type ? normalizeDeviceType(t.clock_in_device_type) : undefined,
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
              deviceType: t.clock_out_device_type ? normalizeDeviceType(t.clock_out_device_type) : undefined,
              browser: t.clock_out_browser ?? null,
              os: t.clock_out_os ?? null,
            });
          }
        }
      }
    }

    // 6. Admin attendance edits
    if (includeType('attendance')) {
      let attQ = sb
        .from('attendance')
        .select('id, edited_by, edited_at, week_start')
        .not('edited_at', 'is', null)
        .order('edited_at', { ascending: false })
        .limit(perSource);
      if (filters.userId != null) attQ = attQ.eq('edited_by', filters.userId);
      else if (matchingActorIds) attQ = attQ.in('edited_by', matchingActorIds);
      if (filters.fromIso) attQ = attQ.gte('edited_at', filters.fromIso);
      if (filters.toIso) attQ = attQ.lte('edited_at', filters.toIso);
      const { data: att } = await attQ;
      for (const a of (att ?? []) as { id: number; edited_by: number | null; edited_at: string | null; week_start: string }[]) {
        add(a.edited_by, `att-${a.id}`, 'attendance', `Edited attendance (week of ${a.week_start})`, a.edited_at);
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
      if (filters.fromIso) ppQ = ppQ.gte('created_at', filters.fromIso);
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
      if (filters.fromIso) auQ = auQ.gte('created_at', filters.fromIso);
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

  return NextResponse.json({
    activities: activities.slice(0, total),
    roles,
    teams,
    projects,
  });
});
