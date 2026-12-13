import { z } from 'zod';
import {
  canAccessAdmin,
  canAccessReports,
  hasToolAccess,
  normalizeRole,
  roleDisplayLabel,
  type GateableToolKey,
} from '@/lib/rbac';
import { userInCourseAudience, type LmsCourse } from '@/lib/lms';
import { addDaysYmd, dayOfWeekYmd, isValidYmd, mondayOfYmd, phtToday, phtWeekStartOf } from '@/lib/pht';
import { countApplicantsByPosition, type PositionApplicantCandidate } from '@/lib/recruiting/position-applicants';
import { researchCoverUrl } from '@/lib/research-posts';
import type { ReadContext, Representation } from './auth';
import {
  ApiError,
  cleanJson,
  compact,
  encodeCursor,
  fields,
  invalid,
  parseFlexibleUtcTimestamp,
  project,
  safeParseJsonText,
  safeUrl,
  text,
  unavailable,
} from './format';
import {
  checkedRows,
  common,
  literalSearch,
  nested,
  pageInfo,
  parse,
  positive,
  result,
  type Row,
} from './read';
import type { AccountVisibility } from './visibility';

const qString = z.string().max(200).refine(v => !v.includes('\u0000'));
const boolParam = z.enum(['true', 'false']).transform(v => v === 'true');
const ymdSchema = z.string().refine(isValidYmd);
const mondaySchema = z.string().refine(v => isValidYmd(v) && dayOfWeekYmd(v) === 1);
const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const fullOpt = z.literal('1').optional();

const OPEN_TASK_GROUPS = new Set(['backlog', 'unstarted', 'started', 'in_progress', 'inprogress', 'todo', 'in progress']);
const DAY_KEYS = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'] as const;
const DAY1_CHECKLIST_COLS = [
  'teams_installed_at',
  'gmail_created_at',
  'signature_set_at',
  'wise_setup_at',
  'group_chats_joined_at',
  'orientation_done_at',
] as const;

const toolDenied = () => new ApiError(403, 'tool_denied', 'Tool access denied');

function requirePortal(c: ReadContext): AccountVisibility {
  if (!c.visibility) throw unavailable();
  return c.visibility;
}

function requireTool(c: ReadContext, tool: GateableToolKey): AccountVisibility {
  const vis = requirePortal(c);
  if (!hasToolAccess(tool, vis.role, vis.toolAccess)) throw toolDenied();
  return vis;
}

function requireAdminVis(c: ReadContext): AccountVisibility {
  const vis = requirePortal(c);
  if (!canAccessAdmin(vis.role)) throw toolDenied();
  return vis;
}

function requireTimeApprovalsVis(c: ReadContext): AccountVisibility {
  const vis = requirePortal(c);
  if (!vis.canSeeTimeApprovals) throw toolDenied();
  return vis;
}

function requireWeeklyReportsVis(c: ReadContext): AccountVisibility {
  const vis = requirePortal(c);
  if (!canAccessReports(vis.role)) throw toolDenied();
  return vis;
}

type TruncState = { trunc: boolean };

function cleanOptText(value: unknown, cap: number, state: TruncState): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = text(value, cap);
  if (cleaned.trunc) state.trunc = true;
  return cleaned.value;
}

function cleanReqText(value: unknown, cap: number, state: TruncState): string {
  const cleaned = text(value ?? '', cap);
  if (cleaned.trunc) state.trunc = true;
  return cleaned.value;
}

function cleanJsonField(value: unknown, cap: number, state: TruncState): unknown {
  if (value === null || value === undefined) return null;
  const cleaned = cleanJson(value, cap);
  if (cleaned.trunc) state.trunc = true;
  return cleaned.value;
}

function cleanJsonStringField(value: unknown, cap: number, state: TruncState): unknown {
  if (value === null || value === undefined) return null;
  const cleaned = safeParseJsonText(value, cap);
  if (cleaned.trunc) state.trunc = true;
  return cleaned.value;
}

function applyImatch<T extends { filter: (c: string, op: string, v: string) => T; or: (f: string) => T }>(
  query: T,
  columns: string[],
  raw: string,
): T {
  const pattern = literalSearch(raw);
  if (columns.length === 1) {
    return query.filter(columns[0], 'imatch', pattern);
  }
  const quoted = `"${pattern.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  return query.or(columns.map(col => `${col}.imatch.${quoted}`).join(','));
}

function quotePostgrestVal(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

async function lookupUserNames(c: ReadContext, rawIds: unknown[]): Promise<Map<number, string>> {
  const ids = [...new Set(
    rawIds.filter((v): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0),
  )];
  const map = new Map<number, string>();
  if (ids.length === 0) return map;
  const rows = checkedRows(await c.db.from('users').select('id,name').in('id', ids));
  for (const row of rows) {
    if (typeof row.id === 'number' && typeof row.name === 'string') {
      map.set(row.id, row.name);
    }
  }
  return map;
}

async function runPagedList<T extends Record<string, unknown>>(opts: {
  c: ReadContext;
  resource: string;
  q: T;
  allCols: readonly string[];
  untrustedCols: readonly string[];
  context?: unknown;
  fetchRows: (info: ReturnType<typeof pageInfo>) => Promise<Row[]>;
  getRowId: (row: Row) => number;
  mapRows: (visibleRows: Row[]) => Promise<Row[]> | Row[];
}): Promise<Representation> {
  const cols = fields(opts.q.fields as string | undefined, opts.allCols);
  const info = pageInfo(opts.resource, opts.q, cols, 'id', opts.context ?? null);
  const rawRows = await opts.fetchRows(info);
  const visible = rawRows.slice(0, info.limit);
  const next = rawRows.length > info.limit
    ? encodeCursor(opts.resource, info.signature, [opts.getRowId(visible.at(-1)!)])
    : null;
  const mapped = await opts.mapRows(visible);
  return result(compact(mapped, cols, next), cols.filter(col => opts.untrustedCols.includes(col)));
}

function weeklyReportUserFilter(vis: AccountVisibility): { mode: 'all' } | { mode: 'or'; expr: string } | { mode: 'self'; id: number } {
  if (vis.role === 'admin') return { mode: 'all' };
  if (vis.team && vis.team.trim() !== '') {
    return { mode: 'or', expr: `team.eq.${quotePostgrestVal(vis.team)},id.eq.${vis.userId}` };
  }
  return { mode: 'self', id: vis.userId };
}

// ─── 1. GET /api/bot/v1/dashboard ───────────────────────────────────────────

const dashboardCols = [
  'date_pht',
  'is_friday_report_due',
  'my_hours',
  'attendance_today',
  'reports_summary',
  'workspace_priorities',
  'my_tasks',
  'upcoming_deadlines',
  'blockers',
  'project_health',
  'recent_activity',
  'trunc',
] as const;

const dashboardUntrusted = [
  'my_tasks',
  'upcoming_deadlines',
  'blockers',
  'project_health',
  'recent_activity',
] as const;

// [SPEC-portal-api-phase2 -> FR-009 -> NFR-002]
export async function dashboard(c: ReadContext): Promise<Representation> {
  const vis = requirePortal(c);
  const q = parse(c.req, z.object({ fields: z.string().optional() }).strict());
  const cols = fields(q.fields, dashboardCols);

  const today = phtToday();
  const weekStart = phtWeekStartOf(new Date());
  const isFridayDue = dayOfWeekYmd(today) === 5;
  const dayNames = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;
  const dayCol = `${dayNames[dayOfWeekYmd(today)]}_status`;
  const monthAgo = addDaysYmd(today, -28);
  const in14Days = addDaysYmd(today, 14);
  const weekEnd = addDaysYmd(weekStart, 6);
  const fourWeekStart = addDaysYmd(weekStart, -21);

  const attendanceUserIds = await vis.loadVisibleAttendanceUserIds();

  let attUsersQ = c.db.from('users').select('id').eq('is_active', 1);
  let attRowsQ = c.db.from('attendance').select(`user_id,${dayCol}`).eq('week_start', weekStart);
  if (attendanceUserIds !== 'all') {
    attUsersQ = attUsersQ.in('id', attendanceUserIds);
    attRowsQ = attRowsQ.in('user_id', attendanceUserIds);
  }

  const reportScope = weeklyReportUserFilter(vis);
  let reportUsersQ = c.db.from('users').select('id').eq('is_active', 1);
  if (reportScope.mode === 'or') reportUsersQ = reportUsersQ.or(reportScope.expr);
  else if (reportScope.mode === 'self') reportUsersQ = reportUsersQ.eq('id', reportScope.id);
  const myTimesheetsQ = c.db
    .from('timesheets')
    .select('date,duration_seconds')
    .eq('user_id', vis.userId)
    .gte('date', monthAgo)
    .lte('date', today)
    .not('duration_seconds', 'is', null);

  let projectsQ = c.db.from('projects').select('id,identifier,name').eq('archived', 0).order('id', { ascending: true });
  if (vis.visibleProjectIds !== 'all') {
    projectsQ = projectsQ.in('id', vis.visibleProjectIds);
  }

  const [attUsersRes, attRowsRes, reportUsersRes, myTsRes, projectsRes] = await Promise.all([
    attUsersQ,
    attRowsQ,
    reportUsersQ,
    myTimesheetsQ,
    vis.visibleProjectIds !== 'all' && vis.visibleProjectIds.length === 0
      ? Promise.resolve({ data: [] as Row[], error: null })
      : projectsQ,
  ]);

  const attUsers = checkedRows(attUsersRes);
  const attRows = checkedRows(attRowsRes);
  const reportUsers = checkedRows(reportUsersRes);
  const myTsRows = checkedRows(myTsRes);
  const projectRows = checkedRows(projectsRes);

  const reportUserIds = reportUsers.map(u => Number(u.id)).filter(n => Number.isSafeInteger(n) && n > 0);
  const reportsRows = reportUserIds.length > 0
    ? checkedRows(
        await c.db
          .from('weekly_reports')
          .select('user_id,submitted_at')
          .eq('week_start', weekStart)
          .in('user_id', reportUserIds),
      )
    : [];

  const activeAttUserIds = new Set(attUsers.map(u => Number(u.id)));
  const presentCount = attRows.filter(
    r => activeAttUserIds.has(Number(r.user_id)) && (r[dayCol] === 'present' || r[dayCol] === 'wfh'),
  ).length;
  const submittedReportsCount = reportsRows.filter(r => Boolean(r.submitted_at)).length;

  let weekSeconds = 0;
  let fourWeekSeconds = 0;
  for (const ts of myTsRows) {
    const secs = typeof ts.duration_seconds === 'number' ? ts.duration_seconds : 0;
    const d = String(ts.date ?? '');
    if (d >= weekStart && d <= weekEnd) weekSeconds += secs;
    if (d >= fourWeekStart && d <= today) fourWeekSeconds += secs;
  }

  const state: TruncState = { trunc: false };
  const projectMap = new Map<number, { id: number; identifier: string; name: string }>();
  const projectIds: number[] = [];
  for (const p of projectRows) {
    const pid = Number(p.id);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    projectIds.push(pid);
    projectMap.set(pid, {
      id: pid,
      identifier: cleanReqText(p.identifier, 1500, state),
      name: cleanReqText(p.name, 1500, state),
    });
  }

  let workItems: Row[] = [];
  let statesRows: Row[] = [];
  let activityRows: Row[] = [];

  if (projectIds.length > 0) {
    const [wiRes, stRes, actRes] = await Promise.all([
      c.db
        .from('work_items')
        .select('id,project_id,sequence_id,name,priority,state_id,target_date,updated_at')
        .in('project_id', projectIds)
        .eq('archived', 0)
        .order('sequence_id', { ascending: false })
        .order('id', { ascending: false }),
      c.db
        .from('project_states')
        .select('id,project_id,name,group')
        .in('project_id', projectIds),
      c.db
        .from('work_item_activity')
        .select('id,work_item_id,actor_id,action,created_at,users(name),work_items!inner(project_id,name,archived)')
        .in('work_items.project_id', projectIds)
        .eq('work_items.archived', 0)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(6),
    ]);
    workItems = checkedRows(wiRes);
    statesRows = checkedRows(stRes);
    activityRows = checkedRows(actRes);
  }

  const itemIds = workItems.map(i => Number(i.id)).filter(n => Number.isSafeInteger(n) && n > 0);
  const [assigneesRows, labelRows] = itemIds.length > 0
    ? await Promise.all([
        c.db.from('work_item_assignees').select('work_item_id,user_id').in('work_item_id', itemIds).then(checkedRows),
        c.db.from('work_item_labels').select('work_item_id,labels(id,name)').in('work_item_id', itemIds).then(checkedRows),
      ])
    : [[], []];

  const stateById = new Map<number, { projectId: number; name: string; group: string }>();
  for (const s of statesRows) {
    stateById.set(Number(s.id), {
      projectId: Number(s.project_id),
      name: cleanReqText(s.name, 1500, state),
      group: String(s.group ?? '').toLowerCase(),
    });
  }

  const assigneesByItem = new Map<number, Set<number>>();
  for (const a of assigneesRows) {
    const wid = Number(a.work_item_id), uid = Number(a.user_id);
    let set = assigneesByItem.get(wid);
    if (!set) { set = new Set(); assigneesByItem.set(wid, set); }
    set.add(uid);
  }

  const blockerItemIds = new Set<number>();
  for (const l of labelRows) {
    const lbl = nested(l.labels);
    if (String(lbl.name ?? '').toLowerCase().includes('blocker')) {
      blockerItemIds.add(Number(l.work_item_id));
    }
  }

  const projectStats = new Map<number, { total: number; open: number; done: number; blocked: number }>();
  for (const pid of projectIds) {
    projectStats.set(pid, { total: 0, open: 0, done: 0, blocked: 0 });
  }

  const myTasks: Row[] = [];
  const upcomingDeadlines: Row[] = [];
  const blockers: Row[] = [];

  for (const wi of workItems) {
    const wid = Number(wi.id);
    const pid = Number(wi.project_id);
    const st = wi.state_id != null ? stateById.get(Number(wi.state_id)) : undefined;
    const validState = st && st.projectId === pid ? st : undefined;
    const group = validState?.group ?? '';
    const isOpen = OPEN_TASK_GROUPS.has(group);
    const isBlocker = blockerItemIds.has(wid);

    const pStat = projectStats.get(pid);
    if (pStat) {
      pStat.total += 1;
      if (isOpen) pStat.open += 1;
      if (group === 'completed') pStat.done += 1;
      if (isBlocker) pStat.blocked += 1;
    }

    const itemName = cleanReqText(wi.name, 1500, state);
    const proj = projectMap.get(pid);

    if (isOpen && assigneesByItem.get(wid)?.has(vis.userId) && myTasks.length < 10) {
      myTasks.push({
        id: wid,
        project_id: pid,
        sequence: wi.sequence_id,
        name: itemName,
        priority: wi.priority ?? null,
        state: validState?.name ?? null,
        target_date: wi.target_date ?? null,
      });
    }

    if (typeof wi.target_date === 'string' && wi.target_date >= today && wi.target_date <= in14Days) {
      upcomingDeadlines.push({
        id: wid,
        project_id: pid,
        project_identifier: proj?.identifier ?? null,
        name: itemName,
        target_date: wi.target_date,
        priority: wi.priority ?? null,
      });
    }

    if (isOpen && isBlocker && blockers.length < 10) {
      blockers.push({
        id: wid,
        project_id: pid,
        project_identifier: proj?.identifier ?? null,
        name: itemName,
        priority: wi.priority ?? null,
      });
    }
  }

  upcomingDeadlines.sort((a, b) => String(a.target_date).localeCompare(String(b.target_date)) || Number(a.id) - Number(b.id));
  const boundedDeadlines = upcomingDeadlines.slice(0, 10);

  const projectHealth = projectIds.map(pid => {
    const p = projectMap.get(pid)!;
    const st = projectStats.get(pid)!;
    return {
      id: p.id,
      identifier: p.identifier,
      name: p.name,
      total: st.total,
      open: st.open,
      done: st.done,
      blocked: st.blocked,
    };
  });

  const totalOpen = projectHealth.reduce((sum, p) => sum + p.open, 0);
  const totalBlocked = projectHealth.reduce((sum, p) => sum + p.blocked, 0);
  const activeProjects = projectHealth.filter(p => p.open > 0).length;

  const recentActivity = activityRows.map(a => {
    const actor = nested(a.users);
    const wi = nested(a.work_items);
    return {
      id: a.id,
      work_item_id: a.work_item_id,
      work_item_name: cleanOptText(wi.name, 1500, state),
      project_id: wi.project_id ?? null,
      actor_id: a.actor_id,
      actor_name: cleanOptText(actor.name, 1500, state),
      action: a.action,
      created_at: parseFlexibleUtcTimestamp(a.created_at),
    };
  });

  const fullPayload = {
    date_pht: today,
    is_friday_report_due: isFridayDue,
    my_hours: {
      week_hours: Math.round((weekSeconds / 3600) * 10) / 10,
      month_hours: Math.round((fourWeekSeconds / 3600) * 10) / 10,
      approved_hours_per_week: vis.approvedHoursPerWeek,
    },
    attendance_today: {
      present: presentCount,
      total: attUsers.length,
    },
    reports_summary: {
      submitted: submittedReportsCount,
      total: reportUsers.length,
    },
    workspace_priorities: {
      open_tasks: totalOpen,
      active_blockers: totalBlocked,
      due_in_14_days: boundedDeadlines.length,
      active_projects: activeProjects,
    },
    my_tasks: myTasks,
    upcoming_deadlines: boundedDeadlines,
    blockers,
    project_health: projectHealth,
    recent_activity: recentActivity,
    trunc: state.trunc,
  };

  return result(
    project(fullPayload, cols),
    cols.filter(col => (dashboardUntrusted as readonly string[]).includes(col)),
  );
}

// ─── 2. GET /api/bot/v1/attendance ──────────────────────────────────────────

const attendanceWeekCols = [
  'user_id', 'name', 'team', 'role', 'member_code', 'week_start',
  'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday',
  'notes', 'submitted_at', 'edited_at', 'edited_by_name',
  'timesheet_seconds_total', 'allowance_seconds', 'open_clocked_in_at', 'trunc',
] as const;

const attendanceMonthCols = [
  'user_id', 'name', 'team', 'role', 'month',
  'present', 'wfh', 'leave', 'absent', 'weekend_work', 'workdays', 'total_seconds', 'trunc',
] as const;

// [SPEC-portal-api-phase2 -> FR-010 -> NFR-002]
export async function attendance(c: ReadContext): Promise<Representation> {
  const vis = requirePortal(c);
  const q = parse(
    c.req,
    z.object({
      ...common,
      week: mondaySchema.optional(),
      month: monthSchema.optional(),
    }).strict(),
  );

  if (q.week && q.month) throw invalid();
  const mode = q.month ? 'month' : 'week';
  const weekStart = q.month ? undefined : (q.week ?? phtWeekStartOf(new Date()));

  const visibleUserIds = await vis.loadVisibleAttendanceUserIds();
  const allCols = mode === 'month' ? attendanceMonthCols : attendanceWeekCols;
  const untrustedCols = mode === 'month'
    ? ['name', 'team']
    : ['name', 'team', 'notes', 'edited_by_name'];

  return runPagedList({
    c,
    resource: 'attendance',
    q: { ...q, ...(weekStart ? { week: weekStart } : {}) },
    allCols,
    untrustedCols,
    context: { mode, visibleUserIds },
    fetchRows: async info => {
      if (visibleUserIds !== 'all' && visibleUserIds.length === 0) return [];
      let query = c.db
        .from('users')
        .select('id,name,team,role,member_code,approved_hours_per_week')
        .eq('is_active', 1);
      if (visibleUserIds !== 'all') query = query.in('id', visibleUserIds);
      if (info.after) query = query.gt('id', info.after[0]);
      return checkedRows(await query.order('id').limit(info.limit + 1));
    },
    getRowId: r => Number(r.id),
    mapRows: async users => {
      if (users.length === 0) return [];
      const userIds = users.map(u => Number(u.id));

      if (mode === 'month') {
        const month = q.month!;
        const [year, mon] = month.split('-').map(Number);
        const lastDay = new Date(Date.UTC(year, mon, 0)).getUTCDate();
        const monthStart = `${month}-01`;
        const monthEnd = `${month}-${String(lastDay).padStart(2, '0')}`;
        const mondaySet = new Set<string>();
        let workdays = 0;
        for (let day = 1; day <= lastDay; day++) {
          const ymd = `${month}-${String(day).padStart(2, '0')}`;
          mondaySet.add(mondayOfYmd(ymd));
          const dow = dayOfWeekYmd(ymd);
          if (dow !== 0 && dow !== 6) workdays += 1;
        }
        const mondays = [...mondaySet];

        const tsPageSize = 1000;
        const fetchMonthTimesheets = async (): Promise<Row[]> => {
          const all: Row[] = [];
          for (let from = 0; ; from += tsPageSize) {
            const pageRows = checkedRows(
              await c.db
                .from('timesheets')
                .select('user_id,duration_seconds')
                .in('user_id', userIds)
                .gte('date', monthStart)
                .lte('date', monthEnd)
                .not('duration_seconds', 'is', null)
                .order('id')
                .range(from, from + tsPageSize - 1),
            );
            all.push(...pageRows);
            if (pageRows.length < tsPageSize) break;
          }
          return all;
        };

        const [attRes, tsRows] = await Promise.all([
          c.db
            .from('attendance')
            .select('user_id,week_start,monday_status,tuesday_status,wednesday_status,thursday_status,friday_status,saturday_status,sunday_status')
            .in('user_id', userIds)
            .in('week_start', mondays),
          fetchMonthTimesheets(),
        ]);

        const attRows = checkedRows(attRes);

        const recByUserWeek = new Map<string, Row>();
        for (const r of attRows) {
          recByUserWeek.set(`${r.user_id}:${r.week_start}`, r);
        }

        const totalSecsByUser = new Map<number, number>();
        for (const ts of tsRows) {
          const uid = Number(ts.user_id);
          totalSecsByUser.set(uid, (totalSecsByUser.get(uid) ?? 0) + Number(ts.duration_seconds ?? 0));
        }

        return users.map(u => {
          const uid = Number(u.id);
          let present = 0, wfh = 0, leave = 0, absent = 0, weekendWork = 0;
          for (let day = 1; day <= lastDay; day++) {
            const ymd = `${month}-${String(day).padStart(2, '0')}`;
            const dow = dayOfWeekYmd(ymd);
            const rec = recByUserWeek.get(`${uid}:${mondayOfYmd(ymd)}`);
            if (!rec) continue;
            if (dow === 0 || dow === 6) {
              const col = dow === 6 ? 'saturday_status' : 'sunday_status';
              if (rec[col] === 'present' || rec[col] === 'wfh') weekendWork += 1;
            } else {
              const col = `${DAY_KEYS[dow - 1]}_status`;
              const val = rec[col];
              if (val === 'present') present += 1;
              else if (val === 'wfh') wfh += 1;
              else if (val === 'leave') leave += 1;
              else if (val === 'absent') absent += 1;
            }
          }
          const state: TruncState = { trunc: false };
          return {
            user_id: uid,
            name: cleanReqText(u.name, 1500, state),
            team: cleanOptText(u.team, 1500, state),
            role: normalizeRole(u.role),
            month,
            present,
            wfh,
            leave,
            absent,
            weekend_work: weekendWork,
            workdays,
            total_seconds: totalSecsByUser.get(uid) ?? 0,
            trunc: state.trunc,
          };
        });
      }

      const ws = weekStart!;
      const weekDates = Array.from({ length: 7 }, (_, i) => addDaysYmd(ws, i));

      const [attRes, tsRes, openRes, otRes] = await Promise.all([
        c.db
          .from('attendance')
          .select('id,user_id,week_start,monday_status,tuesday_status,wednesday_status,thursday_status,friday_status,saturday_status,sunday_status,notes,submitted_at,edited_by,edited_at')
          .in('user_id', userIds)
          .eq('week_start', ws),
        c.db
          .from('timesheets')
          .select('user_id,date,duration_seconds')
          .in('user_id', userIds)
          .in('date', weekDates)
          .not('duration_seconds', 'is', null),
        c.db
          .from('timesheets')
          .select('user_id,clocked_in_at')
          .in('user_id', userIds)
          .in('date', weekDates)
          .is('clocked_out_at', null),
        c.db
          .from('overtime_requests')
          .select('user_id,granted_seconds')
          .in('user_id', userIds)
          .eq('week_start', ws)
          .eq('status', 'approved'),
      ]);

      const attRows = checkedRows(attRes);
      const tsRows = checkedRows(tsRes);
      const openRows = checkedRows(openRes);
      const otRows = checkedRows(otRes);

      const editorNames = await lookupUserNames(c, attRows.map(r => r.edited_by));

      const attByUser = new Map<number, Row>();
      for (const r of attRows) attByUser.set(Number(r.user_id), r);

      const tsTotalByUser = new Map<number, number>();
      for (const ts of tsRows) {
        const uid = Number(ts.user_id);
        tsTotalByUser.set(uid, (tsTotalByUser.get(uid) ?? 0) + Number(ts.duration_seconds ?? 0));
      }

      const openByUser = new Map<number, string>();
      for (const o of openRows) {
        const ts = parseFlexibleUtcTimestamp(o.clocked_in_at);
        if (ts) openByUser.set(Number(o.user_id), ts);
      }

      const grantByUser = new Map<number, number>();
      for (const g of otRows) {
        const uid = Number(g.user_id);
        grantByUser.set(uid, (grantByUser.get(uid) ?? 0) + Number(g.granted_seconds ?? 0));
      }

      return users.map(u => {
        const uid = Number(u.id);
        const rec = attByUser.get(uid);
        const state: TruncState = { trunc: false };
        const baseHours = typeof u.approved_hours_per_week === 'number' && u.approved_hours_per_week > 0
          ? u.approved_hours_per_week
          : 15;
        const editedByName = rec?.edited_by != null
          ? cleanOptText(editorNames.get(Number(rec.edited_by)) ?? null, 1500, state)
          : null;

        return {
          user_id: uid,
          name: cleanReqText(u.name, 1500, state),
          team: cleanOptText(u.team, 1500, state),
          role: normalizeRole(u.role),
          member_code: u.member_code ?? null,
          week_start: ws,
          monday: rec?.monday_status ?? null,
          tuesday: rec?.tuesday_status ?? null,
          wednesday: rec?.wednesday_status ?? null,
          thursday: rec?.thursday_status ?? null,
          friday: rec?.friday_status ?? null,
          saturday: rec?.saturday_status ?? null,
          sunday: rec?.sunday_status ?? null,
          notes: cleanOptText(rec?.notes, 1500, state),
          submitted_at: parseFlexibleUtcTimestamp(rec?.submitted_at),
          edited_at: parseFlexibleUtcTimestamp(rec?.edited_at),
          edited_by_name: editedByName,
          timesheet_seconds_total: tsTotalByUser.get(uid) ?? 0,
          allowance_seconds: baseHours * 3600 + (grantByUser.get(uid) ?? 0),
          open_clocked_in_at: openByUser.get(uid) ?? null,
          trunc: state.trunc,
        };
      });
    },
  });
}

// ─── 3. GET /api/bot/v1/time-approvals ──────────────────────────────────────

const timeApprovalsCols = [
  'id', 'user_id', 'requester_name', 'timesheet_id', 'date',
  'current_clock_in', 'current_clock_out', 'requested_clock_in', 'requested_clock_out',
  'reason', 'document_name', 'has_document', 'status', 'stage', 'requested_at',
  'supervisor_id', 'supervisor_name', 'supervisor_decision', 'supervisor_note', 'supervisor_decided_at',
  'decided_by', 'decided_by_name', 'decided_at', 'decision_comment', 'trunc',
] as const;

// [SPEC-portal-api-phase2 -> FR-011 -> NFR-002]
export async function timeApprovals(c: ReadContext): Promise<Representation> {
  const vis = requireTimeApprovalsVis(c);
  const q = parse(
    c.req,
    z.object({
      ...common,
      status: z.enum(['pending', 'approved', 'denied', 'cancelled']).optional(),
      stage: z.enum(['supervisor', 'admin', 'done']).optional(),
      user_id: positive.optional(),
    }).strict(),
  );

  return runPagedList({
    c,
    resource: 'time-approvals',
    q,
    allCols: timeApprovalsCols,
    untrustedCols: ['requester_name', 'reason', 'document_name', 'supervisor_name', 'supervisor_note', 'decided_by_name', 'decision_comment'],
    context: vis.role === 'admin' ? 'all' : vis.userId,
    fetchRows: async info => {
      let query = c.db
        .from('timesheet_edit_requests')
        .select('id,user_id,timesheet_id,date,current_clock_in,current_clock_out,requested_clock_in,requested_clock_out,reason,document_name,status,stage,requested_at,supervisor_id,supervisor_decision,supervisor_note,supervisor_decided_at,decided_by,decided_at,decision_comment');
      if (vis.role !== 'admin') {
        query = query.or(`supervisor_id.eq.${vis.userId},user_id.eq.${vis.userId}`);
      }
      if (q.status) query = query.eq('status', q.status);
      if (q.stage) query = query.eq('stage', q.stage);
      if (q.user_id) query = query.eq('user_id', q.user_id);
      if (info.after) query = query.lt('id', info.after[0]);
      return checkedRows(await query.order('id', { ascending: false }).limit(info.limit + 1));
    },
    getRowId: r => Number(r.id),
    mapRows: async rows => {
      const userNames = await lookupUserNames(
        c,
        rows.flatMap(r => [r.user_id, r.supervisor_id, r.decided_by]),
      );
      return rows.map(r => {
        const state: TruncState = { trunc: false };
        return {
          id: r.id,
          user_id: r.user_id,
          requester_name: cleanOptText(userNames.get(Number(r.user_id)) ?? null, 1500, state),
          timesheet_id: r.timesheet_id ?? null,
          date: r.date,
          current_clock_in: parseFlexibleUtcTimestamp(r.current_clock_in),
          current_clock_out: parseFlexibleUtcTimestamp(r.current_clock_out),
          requested_clock_in: parseFlexibleUtcTimestamp(r.requested_clock_in),
          requested_clock_out: parseFlexibleUtcTimestamp(r.requested_clock_out),
          reason: cleanReqText(r.reason, 1500, state),
          document_name: cleanOptText(r.document_name, 1500, state),
          has_document: Boolean(r.document_name),
          status: r.status,
          stage: r.stage ?? null,
          requested_at: parseFlexibleUtcTimestamp(r.requested_at),
          supervisor_id: r.supervisor_id ?? null,
          supervisor_name: r.supervisor_id != null ? cleanOptText(userNames.get(Number(r.supervisor_id)) ?? null, 1500, state) : null,
          supervisor_decision: r.supervisor_decision ?? null,
          supervisor_note: cleanOptText(r.supervisor_note, 1500, state),
          supervisor_decided_at: parseFlexibleUtcTimestamp(r.supervisor_decided_at),
          decided_by: r.decided_by ?? null,
          decided_by_name: r.decided_by != null ? cleanOptText(userNames.get(Number(r.decided_by)) ?? null, 1500, state) : null,
          decided_at: parseFlexibleUtcTimestamp(r.decided_at),
          decision_comment: cleanOptText(r.decision_comment, 1500, state),
          trunc: state.trunc,
        };
      });
    },
  });
}

// ─── 4. GET /api/bot/v1/weekly-reports ──────────────────────────────────────

const weeklyReportsCols = [
  'user_id', 'name', 'role', 'team', 'job_title',
  'report_id', 'week_start', 'submitted_at', 'updated_at',
  'client_engagements', 'risks', 'meetings', 'ideas', 'trunc',
] as const;

// [SPEC-portal-api-phase2 -> FR-012 -> NFR-002]
export async function weeklyReports(c: ReadContext): Promise<Representation> {
  const vis = requireWeeklyReportsVis(c);
  const q = parse(
    c.req,
    z.object({
      ...common,
      week: mondaySchema.optional(),
      user_id: positive.optional(),
      submitted: boolParam.optional(),
    }).strict(),
  );
  const weekStart = q.week ?? phtWeekStartOf(new Date());

  return runPagedList({
    c,
    resource: 'weekly-reports',
    q: { ...q, week: weekStart },
    allCols: weeklyReportsCols,
    untrustedCols: ['name', 'team', 'job_title', 'client_engagements', 'risks', 'meetings', 'ideas'],
    context: { role: vis.role, team: vis.team, userId: vis.userId },
    fetchRows: async info => {
      let submittedUserIds: number[] | null = null;
      if (q.submitted !== undefined) {
        const subRows = checkedRows(
          await c.db
            .from('weekly_reports')
            .select('user_id')
            .eq('week_start', weekStart)
            .not('submitted_at', 'is', null),
        );
        submittedUserIds = [...new Set(
          subRows.map(r => Number(r.user_id)).filter(id => Number.isSafeInteger(id) && id > 0),
        )];
        if (q.submitted && submittedUserIds.length === 0) return [];
      }

      const reportScope = weeklyReportUserFilter(vis);
      let usersQ = c.db.from('users').select('id,name,role,team,job_title').eq('is_active', 1);
      if (reportScope.mode === 'or') usersQ = usersQ.or(reportScope.expr);
      else if (reportScope.mode === 'self') usersQ = usersQ.eq('id', reportScope.id);
      if (q.user_id) usersQ = usersQ.eq('id', q.user_id);
      if (q.submitted === true && submittedUserIds) {
        usersQ = usersQ.in('id', submittedUserIds);
      } else if (q.submitted === false && submittedUserIds && submittedUserIds.length > 0) {
        usersQ = usersQ.not('id', 'in', `(${submittedUserIds.join(',')})`);
      }
      if (info.after) usersQ = usersQ.gt('id', info.after[0]);
      return checkedRows(await usersQ.order('id').limit(info.limit + 1));
    },
    getRowId: r => Number(r.id),
    mapRows: async users => {
      if (users.length === 0) return [];
      const userIds = users.map(u => Number(u.id));
      const reportRows = checkedRows(
        await c.db
          .from('weekly_reports')
          .select('id,user_id,week_start,client_engagements,risks,ideas,meetings,submitted_at,updated_at')
          .eq('week_start', weekStart)
          .in('user_id', userIds),
      );
      const reportByUser = new Map<number, Row>();
      for (const r of reportRows) reportByUser.set(Number(r.user_id), r);

      return users.map(u => {
        const uid = Number(u.id);
        const r = reportByUser.get(uid);
        const state: TruncState = { trunc: false };
        return {
          user_id: uid,
          name: cleanReqText(u.name, 1500, state),
          role: normalizeRole(u.role),
          team: cleanOptText(u.team, 1500, state),
          job_title: cleanOptText(u.job_title, 1500, state),
          report_id: r?.id ?? null,
          week_start: weekStart,
          submitted_at: parseFlexibleUtcTimestamp(r?.submitted_at),
          updated_at: parseFlexibleUtcTimestamp(r?.updated_at),
          client_engagements: cleanJsonStringField(r?.client_engagements, 1500, state),
          risks: cleanJsonStringField(r?.risks, 1500, state),
          meetings: cleanJsonStringField(r?.meetings, 1500, state),
          ideas: cleanOptText(r?.ideas, 1500, state),
          trunc: state.trunc,
        };
      });
    },
  });
}

// ─── 5. GET /api/bot/v1/recruiting/candidates ───────────────────────────────

const candidateCols = [
  'id', 'application_code', 'full_name', 'email', 'phone', 'position', 'position_id',
  'source', 'status', 'rating', 'notes', 'linkedin_url', 'location', 'website', 'summary',
  'skills', 'experience', 'education', 'certifications', 'languages', 'parsed_at',
  'assigned_to', 'created_by', 'is_public_talent', 'consent_status', 'created_at', 'updated_at', 'trunc',
] as const;

// [SPEC-portal-api-phase2 -> FR-013 -> NFR-002]
export async function recruitingCandidates(c: ReadContext): Promise<Representation> {
  requireTool(c, 'recruiting');
  const q = parse(
    c.req,
    z.object({
      ...common,
      status: z.string().min(1).max(64).optional(),
      source: z.string().min(1).max(64).optional(),
      position_id: positive.optional(),
      q: qString.optional(),
      full: fullOpt,
    }).strict(),
  );
  const cap = q.full === '1' ? 16000 : 1500;

  return runPagedList({
    c,
    resource: 'recruiting/candidates',
    q,
    allCols: candidateCols,
    untrustedCols: [
      'full_name', 'email', 'phone', 'position', 'notes', 'linkedin_url',
      'location', 'website', 'summary', 'skills', 'experience', 'education', 'certifications', 'languages',
    ],
    fetchRows: async info => {
      let query = c.db
        .from('candidates')
        .select('id,full_name,email,phone,position,position_id,source,status,rating,notes,linkedin_url,location,website,summary,skills,experience,education,certifications,languages,parsed_at,assigned_to,created_by,application_code,is_public_talent,consent_status,created_at,updated_at');
      if (q.status) query = query.eq('status', q.status);
      if (q.source) query = query.eq('source', q.source);
      if (q.position_id) query = query.eq('position_id', q.position_id);
      if (q.q !== undefined) query = applyImatch(query, ['full_name', 'position', 'email'], q.q);
      if (info.after) query = query.lt('id', info.after[0]);
      return checkedRows(await query.order('id', { ascending: false }).limit(info.limit + 1));
    },
    getRowId: r => Number(r.id),
    mapRows: rows =>
      rows.map(r => {
        const state: TruncState = { trunc: false };
        return {
          id: r.id,
          application_code: r.application_code ?? null,
          full_name: cleanReqText(r.full_name, cap, state),
          email: cleanOptText(r.email, cap, state),
          phone: cleanOptText(r.phone, cap, state),
          position: cleanOptText(r.position, cap, state),
          position_id: r.position_id ?? null,
          source: r.source ?? null,
          status: r.status,
          rating: r.rating ?? null,
          notes: cleanOptText(r.notes, cap, state),
          linkedin_url: r.linkedin_url != null ? safeUrl(r.linkedin_url) : null,
          location: cleanOptText(r.location, cap, state),
          website: r.website != null ? safeUrl(r.website) : null,
          summary: cleanOptText(r.summary, cap, state),
          skills: cleanJsonField(r.skills, cap, state),
          experience: cleanJsonField(r.experience, cap, state),
          education: cleanJsonField(r.education, cap, state),
          certifications: cleanJsonField(r.certifications, cap, state),
          languages: cleanJsonField(r.languages, cap, state),
          parsed_at: parseFlexibleUtcTimestamp(r.parsed_at),
          assigned_to: r.assigned_to ?? null,
          created_by: r.created_by ?? null,
          is_public_talent: Boolean(r.is_public_talent),
          consent_status: r.consent_status ?? null,
          created_at: parseFlexibleUtcTimestamp(r.created_at),
          updated_at: parseFlexibleUtcTimestamp(r.updated_at),
          trunc: state.trunc,
        };
      }),
  });
}

// ─── 6. GET /api/bot/v1/recruiting/positions ────────────────────────────────

const positionCols = [
  'id', 'job_title', 'slug', 'location', 'job_description', 'is_open',
  'placement_type', 'compensation', 'employment_type', 'openings',
  'applicant_count', 'created_by', 'created_by_name', 'created_at', 'updated_at', 'trunc',
] as const;

// [SPEC-portal-api-phase2 -> FR-013]
export async function recruitingPositions(c: ReadContext): Promise<Representation> {
  requireTool(c, 'recruiting');
  const q = parse(
    c.req,
    z.object({
      ...common,
      is_open: boolParam.optional(),
      placement_type: z.string().min(1).max(64).optional(),
      employment_type: z.enum(['full_time', 'part_time', 'contractual', 'internship']).optional(),
      q: qString.optional(),
    }).strict(),
  );

  return runPagedList({
    c,
    resource: 'recruiting/positions',
    q,
    allCols: positionCols,
    untrustedCols: ['job_title', 'location', 'job_description', 'compensation', 'created_by_name'],
    fetchRows: async info => {
      let query = c.db
        .from('positions')
        .select('id,job_title,slug,location,job_description,is_open,placement_type,compensation,employment_type,openings,created_by,created_at,updated_at');
      if (q.is_open !== undefined) query = query.eq('is_open', q.is_open);
      if (q.placement_type) query = query.eq('placement_type', q.placement_type);
      if (q.employment_type) query = query.eq('employment_type', q.employment_type);
      if (q.q !== undefined) query = applyImatch(query, ['job_title', 'location', 'job_description'], q.q);
      if (info.after) query = query.lt('id', info.after[0]);
      return checkedRows(await query.order('id', { ascending: false }).limit(info.limit + 1));
    },
    getRowId: r => Number(r.id),
    mapRows: async rows => {
      if (rows.length === 0) return [];
      const [creatorNames, candidateRefs] = await Promise.all([
        lookupUserNames(c, rows.map(r => r.created_by)),
        c.db.from('candidates').select('id,position,position_id').then(checkedRows),
      ]);
      const applicantCounts = countApplicantsByPosition(
        rows.map(r => ({ id: Number(r.id), job_title: String(r.job_title ?? '') })),
        candidateRefs as unknown as PositionApplicantCandidate[],
      );
      return rows.map(r => {
        const state: TruncState = { trunc: false };
        const id = Number(r.id);
        return {
          id,
          job_title: cleanReqText(r.job_title, 1500, state),
          slug: r.slug ?? null,
          location: cleanOptText(r.location, 1500, state),
          job_description: cleanOptText(r.job_description, 1500, state),
          is_open: Boolean(r.is_open),
          placement_type: r.placement_type ?? null,
          compensation: cleanOptText(r.compensation, 1500, state),
          employment_type: r.employment_type ?? null,
          openings: r.openings ?? null,
          applicant_count: applicantCounts.get(id) ?? 0,
          created_by: r.created_by ?? null,
          created_by_name: r.created_by != null ? cleanOptText(creatorNames.get(Number(r.created_by)) ?? null, 1500, state) : null,
          created_at: parseFlexibleUtcTimestamp(r.created_at),
          updated_at: parseFlexibleUtcTimestamp(r.updated_at),
          trunc: state.trunc,
        };
      });
    },
  });
}

// ─── 7. GET /api/bot/v1/onboarding/onboarders ───────────────────────────────

const onboarderCols = [
  'id', 'candidate_id', 'user_id', 'full_name', 'personal_email', 'romega_email', 'phone',
  'onboarder_type', 'role_title', 'team', 'direct_supervisor', 'direct_supervisor_id',
  'onboarding_lead', 'onboarding_lead_id', 'status', 'start_date', 'sow_sent_at', 'sow_signed_at',
  'onboarding_form_submitted_at', 'meeting_availability', 'session_date', 'session_status',
  'day1_completed_count', 'day1_total_count', 'notes', 'created_at', 'updated_at', 'trunc',
] as const;

// [SPEC-portal-api-phase2 -> FR-013 -> NFR-002]
export async function onboardingOnboarders(c: ReadContext): Promise<Representation> {
  requireTool(c, 'onboarding');
  const q = parse(
    c.req,
    z.object({
      ...common,
      status: z.enum([
        'pre_onboarding', 'day_one', 'thirty_day', 'ninety_day',
        'regularized', 'failed_probation', 'withdrew',
      ]).optional(),
      type: z.enum(['contractor', 'intern']).optional(),
      q: qString.optional(),
    }).strict(),
  );

  return runPagedList({
    c,
    resource: 'onboarding/onboarders',
    q,
    allCols: onboarderCols,
    untrustedCols: [
      'full_name', 'personal_email', 'romega_email', 'phone',
      'role_title', 'team', 'direct_supervisor', 'onboarding_lead', 'notes',
    ],
    fetchRows: async info => {
      let query = c.db
        .from('onboarders')
        .select('id,candidate_id,user_id,full_name,personal_email,romega_email,phone,onboarder_type,role_title,team,direct_supervisor,direct_supervisor_id,onboarding_lead,onboarding_lead_id,onboarding_session_id,meeting_availability,onboarding_form_submitted_at,status,sow_sent_at,sow_signed_at,teams_installed_at,gmail_created_at,signature_set_at,wise_setup_at,group_chats_joined_at,orientation_done_at,start_date,notes,created_at,updated_at');
      if (q.status) query = query.eq('status', q.status);
      if (q.type) query = query.eq('onboarder_type', q.type);
      if (q.q !== undefined) query = applyImatch(query, ['full_name', 'personal_email', 'role_title', 'team'], q.q);
      if (info.after) query = query.lt('id', info.after[0]);
      return checkedRows(await query.order('id', { ascending: false }).limit(info.limit + 1));
    },
    getRowId: r => Number(r.id),
    mapRows: async rows => {
      const sessionIds = [...new Set(
        rows.map(r => r.onboarding_session_id).filter((id): id is number => typeof id === 'number' && id > 0),
      )];
      const sessionsById = new Map<number, { session_date: string | null; status: string | null }>();
      if (sessionIds.length > 0) {
        const sRows = checkedRows(
          await c.db
            .from('onboarding_sessions')
            .select('id,session_date,status')
            .in('id', sessionIds),
        );
        for (const s of sRows) {
          sessionsById.set(Number(s.id), {
            session_date: typeof s.session_date === 'string' ? s.session_date : null,
            status: typeof s.status === 'string' ? s.status : null,
          });
        }
      }

      return rows.map(r => {
        const state: TruncState = { trunc: false };
        const sess = typeof r.onboarding_session_id === 'number' ? sessionsById.get(r.onboarding_session_id) : undefined;
        const completedCount = DAY1_CHECKLIST_COLS.filter(col => Boolean(r[col])).length;

        return {
          id: r.id,
          candidate_id: r.candidate_id ?? null,
          user_id: r.user_id ?? null,
          full_name: cleanReqText(r.full_name, 1500, state),
          personal_email: cleanOptText(r.personal_email, 1500, state),
          romega_email: cleanOptText(r.romega_email, 1500, state),
          phone: cleanOptText(r.phone, 1500, state),
          onboarder_type: r.onboarder_type,
          role_title: cleanOptText(r.role_title, 1500, state),
          team: cleanOptText(r.team, 1500, state),
          direct_supervisor: cleanOptText(r.direct_supervisor, 1500, state),
          direct_supervisor_id: r.direct_supervisor_id ?? null,
          onboarding_lead: cleanOptText(r.onboarding_lead, 1500, state),
          onboarding_lead_id: r.onboarding_lead_id ?? null,
          status: r.status,
          start_date: r.start_date ?? null,
          sow_sent_at: parseFlexibleUtcTimestamp(r.sow_sent_at),
          sow_signed_at: parseFlexibleUtcTimestamp(r.sow_signed_at),
          onboarding_form_submitted_at: parseFlexibleUtcTimestamp(r.onboarding_form_submitted_at),
          meeting_availability: r.meeting_availability ?? null,
          session_date: sess?.session_date ?? null,
          session_status: sess?.status ?? null,
          day1_completed_count: completedCount,
          day1_total_count: DAY1_CHECKLIST_COLS.length,
          notes: cleanOptText(r.notes, 1500, state),
          created_at: parseFlexibleUtcTimestamp(r.created_at),
          updated_at: parseFlexibleUtcTimestamp(r.updated_at),
          trunc: state.trunc,
        };
      });
    },
  });
}

// ─── 8. GET /api/bot/v1/sales/leads ─────────────────────────────────────────

const leadCols = [
  'id', 'name', 'email', 'company', 'stage', 'value', 'notes',
  'assigned_to', 'assigned_to_name', 'created_at', 'updated_at', 'trunc',
] as const;

// [SPEC-portal-api-phase2 -> FR-014 -> NFR-002]
export async function salesLeads(c: ReadContext): Promise<Representation> {
  requireTool(c, 'sales');
  const q = parse(
    c.req,
    z.object({
      ...common,
      stage: z.enum(['new', 'contacted', 'qualified', 'proposal', 'won', 'lost']).optional(),
      assigned_to: positive.optional(),
      q: qString.optional(),
    }).strict(),
  );

  return runPagedList({
    c,
    resource: 'sales/leads',
    q,
    allCols: leadCols,
    untrustedCols: ['name', 'email', 'company', 'notes', 'assigned_to_name'],
    fetchRows: async info => {
      let query = c.db
        .from('leads')
        .select('id,name,email,company,stage,value,notes,assigned_to,created_at,updated_at');
      if (q.stage) query = query.eq('stage', q.stage);
      if (q.assigned_to) query = query.eq('assigned_to', q.assigned_to);
      if (q.q !== undefined) query = applyImatch(query, ['name', 'email', 'company', 'notes'], q.q);
      if (info.after) query = query.lt('id', info.after[0]);
      return checkedRows(await query.order('id', { ascending: false }).limit(info.limit + 1));
    },
    getRowId: r => Number(r.id),
    mapRows: async rows => {
      const names = await lookupUserNames(c, rows.map(r => r.assigned_to));
      return rows.map(r => {
        const state: TruncState = { trunc: false };
        return {
          id: r.id,
          name: cleanReqText(r.name, 1500, state),
          email: cleanOptText(r.email, 1500, state),
          company: cleanOptText(r.company, 1500, state),
          stage: r.stage,
          value: r.value ?? 0,
          notes: cleanOptText(r.notes, 1500, state),
          assigned_to: r.assigned_to ?? null,
          assigned_to_name: r.assigned_to != null ? cleanOptText(names.get(Number(r.assigned_to)) ?? null, 1500, state) : null,
          created_at: parseFlexibleUtcTimestamp(r.created_at),
          updated_at: parseFlexibleUtcTimestamp(r.updated_at),
          trunc: state.trunc,
        };
      });
    },
  });
}

// ─── 9. GET /api/bot/v1/pm/status-drafts ────────────────────────────────────

const statusDraftCols = [
  'id', 'week_start', 'stats', 'draft', 'model', 'tokens_in', 'tokens_out', 'generated_at', 'generated_by', 'trunc',
] as const;

// [SPEC-portal-api-phase2 -> FR-014 -> NFR-004]
export async function pmStatusDrafts(c: ReadContext): Promise<Representation> {
  requireTool(c, 'pm');
  const q = parse(
    c.req,
    z.object({
      ...common,
      week_start: mondaySchema.optional(),
      full: fullOpt,
    }).strict(),
  );
  const cap = q.full === '1' ? 16000 : 1500;

  return runPagedList({
    c,
    resource: 'pm/status-drafts',
    q,
    allCols: statusDraftCols,
    untrustedCols: ['stats', 'draft'],
    fetchRows: async info => {
      let query = c.db
        .from('status_drafts')
        .select('id,week_start,stats,draft,model,tokens_in,tokens_out,generated_at,generated_by');
      if (q.week_start) query = query.eq('week_start', q.week_start);
      if (info.after) query = query.lt('id', info.after[0]);
      return checkedRows(await query.order('id', { ascending: false }).limit(info.limit + 1));
    },
    getRowId: r => Number(r.id),
    mapRows: rows =>
      rows.map(r => {
        const state: TruncState = { trunc: false };
        return {
          id: r.id,
          week_start: r.week_start,
          stats: cleanJsonField(r.stats, cap, state),
          draft: cleanOptText(r.draft, cap, state),
          model: r.model ?? null,
          tokens_in: r.tokens_in ?? null,
          tokens_out: r.tokens_out ?? null,
          generated_at: parseFlexibleUtcTimestamp(r.generated_at),
          generated_by: r.generated_by ?? null,
          trunc: state.trunc,
        };
      }),
  });
}

// ─── 10. GET /api/bot/v1/ceo/briefings ──────────────────────────────────────

const briefingCols = [
  'id', 'date', 'stats', 'narrative', 'model', 'tokens_in', 'tokens_out', 'generated_at', 'generated_by', 'trunc',
] as const;

// [SPEC-portal-api-phase2 -> FR-014 -> NFR-004]
export async function ceoBriefings(c: ReadContext): Promise<Representation> {
  requireTool(c, 'ceo');
  const q = parse(
    c.req,
    z.object({
      ...common,
      date: ymdSchema.optional(),
      full: fullOpt,
    }).strict(),
  );
  const cap = q.full === '1' ? 16000 : 1500;

  return runPagedList({
    c,
    resource: 'ceo/briefings',
    q,
    allCols: briefingCols,
    untrustedCols: ['stats', 'narrative'],
    fetchRows: async info => {
      let query = c.db
        .from('briefings')
        .select('id,date,stats,narrative,model,tokens_in,tokens_out,generated_at,generated_by');
      if (q.date) query = query.eq('date', q.date);
      if (info.after) query = query.lt('id', info.after[0]);
      return checkedRows(await query.order('id', { ascending: false }).limit(info.limit + 1));
    },
    getRowId: r => Number(r.id),
    mapRows: rows =>
      rows.map(r => {
        const state: TruncState = { trunc: false };
        return {
          id: r.id,
          date: r.date,
          stats: cleanJsonField(r.stats, cap, state),
          narrative: cleanOptText(r.narrative, cap, state),
          model: r.model ?? null,
          tokens_in: r.tokens_in ?? null,
          tokens_out: r.tokens_out ?? null,
          generated_at: parseFlexibleUtcTimestamp(r.generated_at),
          generated_by: r.generated_by ?? null,
          trunc: state.trunc,
        };
      }),
  });
}

// ─── 11. GET /api/bot/v1/marketing/content-drafts ───────────────────────────

const contentDraftCols = [
  'id', 'source_title', 'source_type', 'source_content', 'outputs',
  'model', 'tokens_in', 'tokens_out', 'created_at', 'created_by', 'trunc',
] as const;

// [SPEC-portal-api-phase2 -> FR-014 -> NFR-004]
export async function marketingContentDrafts(c: ReadContext): Promise<Representation> {
  requireTool(c, 'marketing');
  const q = parse(
    c.req,
    z.object({
      ...common,
      source_type: z.string().min(1).max(64).optional(),
      q: qString.optional(),
      full: fullOpt,
    }).strict(),
  );
  const cap = q.full === '1' ? 16000 : 1500;

  return runPagedList({
    c,
    resource: 'marketing/content-drafts',
    q,
    allCols: contentDraftCols,
    untrustedCols: ['source_title', 'source_content', 'outputs'],
    fetchRows: async info => {
      let query = c.db
        .from('content_drafts')
        .select('id,source_title,source_type,source_content,outputs,model,tokens_in,tokens_out,created_at,created_by');
      if (q.source_type) query = query.eq('source_type', q.source_type);
      if (q.q !== undefined) query = applyImatch(query, ['source_title', 'source_content'], q.q);
      if (info.after) query = query.lt('id', info.after[0]);
      return checkedRows(await query.order('id', { ascending: false }).limit(info.limit + 1));
    },
    getRowId: r => Number(r.id),
    mapRows: rows =>
      rows.map(r => {
        const state: TruncState = { trunc: false };
        return {
          id: r.id,
          source_title: cleanReqText(r.source_title, cap, state),
          source_type: r.source_type,
          source_content: cleanReqText(r.source_content, cap, state),
          outputs: cleanJsonField(r.outputs, cap, state),
          model: r.model ?? null,
          tokens_in: r.tokens_in ?? null,
          tokens_out: r.tokens_out ?? null,
          created_at: parseFlexibleUtcTimestamp(r.created_at),
          created_by: r.created_by ?? null,
          trunc: state.trunc,
        };
      }),
  });
}

// ─── 12. GET /api/bot/v1/research/posts ─────────────────────────────────────

const researchPostCols = [
  'id', 'title', 'slug', 'summary', 'cover_url', 'body', 'published',
  'published_at', 'author_id', 'author_name', 'created_at', 'updated_at', 'trunc',
] as const;

// [SPEC-portal-api-phase2 -> FR-014 -> NFR-004]
export async function researchPosts(c: ReadContext): Promise<Representation> {
  requireTool(c, 'research');
  const q = parse(
    c.req,
    z.object({
      ...common,
      published: boolParam.optional(),
      q: qString.optional(),
      full: fullOpt,
    }).strict(),
  );
  const cap = q.full === '1' ? 16000 : 1500;

  return runPagedList({
    c,
    resource: 'research/posts',
    q,
    allCols: researchPostCols,
    untrustedCols: ['title', 'summary', 'body', 'author_name'],
    fetchRows: async info => {
      let query = c.db
        .from('research_posts')
        .select('id,title,slug,summary,cover_image_path,body_html,published,published_at,author_id,author_name,created_at,updated_at');
      if (q.published !== undefined) query = query.eq('published', q.published);
      if (q.q !== undefined) query = applyImatch(query, ['title', 'summary'], q.q);
      if (info.after) query = query.lt('id', info.after[0]);
      return checkedRows(await query.order('id', { ascending: false }).limit(info.limit + 1));
    },
    getRowId: r => Number(r.id),
    mapRows: rows =>
      rows.map(r => {
        const state: TruncState = { trunc: false };
        const cover = typeof r.cover_image_path === 'string'
          ? safeUrl(researchCoverUrl(r.cover_image_path))
          : null;
        return {
          id: r.id,
          title: cleanReqText(r.title, cap, state),
          slug: r.slug,
          summary: cleanOptText(r.summary, cap, state),
          cover_url: cover,
          body: cleanReqText(r.body_html, cap, state),
          published: Boolean(r.published),
          published_at: parseFlexibleUtcTimestamp(r.published_at),
          author_id: r.author_id ?? null,
          author_name: cleanOptText(r.author_name, cap, state),
          created_at: parseFlexibleUtcTimestamp(r.created_at),
          updated_at: parseFlexibleUtcTimestamp(r.updated_at),
          trunc: state.trunc,
        };
      }),
  });
}

// ─── 13. GET /api/bot/v1/admin/overview ─────────────────────────────────────

const adminOverviewCols = [
  'overtime_requests',
  'overtime_trunc',
  'presence_pings',
  'presence_pings_trunc',
  'lms_summary',
  'staff_directory',
  'staff_trunc',
  'trunc',
] as const;

const adminOverviewUntrusted = [
  'overtime_requests',
  'presence_pings',
  'lms_summary',
  'staff_directory',
] as const;

// [SPEC-portal-api-phase2 -> FR-015 -> NFR-002]
export async function adminOverview(c: ReadContext): Promise<Representation> {
  requireAdminVis(c);
  const q = parse(c.req, z.object({ fields: z.string().optional() }).strict());
  const cols = fields(q.fields, adminOverviewCols);

  const [
    otRes,
    pingRes,
    coursesRes,
    lessonsRes,
    assignRes,
    compRes,
    activeUsersRes,
    directoryRes,
  ] = await Promise.all([
    c.db
      .from('overtime_requests')
      .select('id,user_id,week_start,status,reason,requested_at,decided_by,decided_at,approved_until,granted_seconds')
      .order('id', { ascending: false })
      .limit(51),
    c.db
      .from('presence_pings')
      .select('id,from_user_id,from_name,to_user_id,status,message,response_message,created_at,deadline_at,acknowledged_at,missed_at')
      .order('created_at', { ascending: false })
      .order('id', { ascending: false })
      .limit(51),
    c.db
      .from('lms_courses')
      .select('id,title,scope,department,is_published')
      .order('sort_order', { ascending: true })
      .order('id', { ascending: true }),
    c.db.from('lms_lessons').select('id,course_id'),
    c.db.from('lms_course_assignments').select('course_id,user_id'),
    c.db.from('lms_lesson_completions').select('user_id,lesson_id'),
    c.db.from('users').select('id,role,team').eq('is_active', 1),
    c.db
      .from('users')
      .select('id,name,username,email,role,team,job_title,is_active,api_access_enabled,approved_hours_per_week,member_code')
      .order('is_active', { ascending: false })
      .order('id', { ascending: true })
      .limit(101),
  ]);

  const otRaw = checkedRows(otRes);
  const pingRaw = checkedRows(pingRes);
  const courses = checkedRows(coursesRes);
  const lessons = checkedRows(lessonsRes);
  const assignments = checkedRows(assignRes);
  const completions = checkedRows(compRes);
  const activeUsers = checkedRows(activeUsersRes);
  const directoryRaw = checkedRows(directoryRes);

  const overtimeTrunc = otRaw.length > 50;
  const presencePingsTrunc = pingRaw.length > 50;
  const staffTrunc = directoryRaw.length > 100;

  const otSlice = otRaw.slice(0, 50);
  const pingSlice = pingRaw.slice(0, 50);
  const directorySlice = directoryRaw.slice(0, 100);

  const nameById = new Map<number, string>();
  for (const u of directorySlice) {
    if (typeof u.id === 'number' && typeof u.name === 'string') {
      nameById.set(u.id, u.name);
    }
  }
  const missingUserIds = [
    ...otSlice.map(r => r.user_id),
    ...pingSlice.map(p => p.to_user_id),
  ].filter((id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0 && !nameById.has(id));
  if (missingUserIds.length > 0) {
    const extraNames = await lookupUserNames(c, missingUserIds);
    for (const [id, name] of extraNames) nameById.set(id, name);
  }

  const state: TruncState = { trunc: false };

  const overtimeRequests = otSlice.map(r => ({
    id: r.id,
    user_id: r.user_id,
    requester_name: cleanOptText(nameById.get(Number(r.user_id)) ?? null, 1500, state),
    week_start: r.week_start,
    status: r.status,
    reason: cleanOptText(r.reason, 1500, state),
    requested_at: parseFlexibleUtcTimestamp(r.requested_at),
    decided_by: r.decided_by ?? null,
    decided_at: parseFlexibleUtcTimestamp(r.decided_at),
    approved_until: parseFlexibleUtcTimestamp(r.approved_until),
    granted_seconds: r.granted_seconds ?? null,
  }));

  const presencePings = pingSlice.map(p => ({
    id: p.id,
    from_user_id: p.from_user_id,
    from_name: cleanReqText(p.from_name, 1500, state),
    to_user_id: p.to_user_id,
    to_user_name: cleanOptText(nameById.get(Number(p.to_user_id)) ?? null, 1500, state),
    status: p.status,
    message: cleanReqText(p.message, 1500, state),
    response_message: cleanOptText(p.response_message, 1500, state),
    created_at: parseFlexibleUtcTimestamp(p.created_at),
    deadline_at: parseFlexibleUtcTimestamp(p.deadline_at),
    acknowledged_at: parseFlexibleUtcTimestamp(p.acknowledged_at),
    missed_at: parseFlexibleUtcTimestamp(p.missed_at),
  }));

  const lessonIdsByCourse = new Map<number, number[]>();
  for (const l of lessons) {
    const cid = Number(l.course_id), lid = Number(l.id);
    const list = lessonIdsByCourse.get(cid) ?? [];
    list.push(lid);
    lessonIdsByCourse.set(cid, list);
  }

  const assignedByCourse = new Map<number, Set<number>>();
  for (const a of assignments) {
    const cid = Number(a.course_id), uid = Number(a.user_id);
    const set = assignedByCourse.get(cid) ?? new Set<number>();
    set.add(uid);
    assignedByCourse.set(cid, set);
  }

  const completedByUser = new Map<number, Set<number>>();
  for (const comp of completions) {
    const uid = Number(comp.user_id), lid = Number(comp.lesson_id);
    const set = completedByUser.get(uid) ?? new Set<number>();
    set.add(lid);
    completedByUser.set(uid, set);
  }

  const lmsSummary = courses.map(course => {
    const cid = Number(course.id);
    const courseLessons = lessonIdsByCourse.get(cid) ?? [];
    const assignedSet = assignedByCourse.get(cid) ?? new Set<number>();
    const courseObj = { ...course } as unknown as LmsCourse;
    const audience = activeUsers.filter(u =>
      userInCourseAudience(courseObj, {
        userId: Number(u.id),
        role: normalizeRole(u.role),
        team: typeof u.team === 'string' ? u.team : null,
      }) || assignedSet.has(Number(u.id)),
    );
    let completedCount = 0;
    if (courseLessons.length > 0) {
      for (const u of audience) {
        const done = completedByUser.get(Number(u.id));
        if (done && courseLessons.every(lid => done.has(lid))) {
          completedCount += 1;
        }
      }
    }
    return {
      course_id: cid,
      title: cleanReqText(course.title, 1500, state),
      assigned_count: audience.length,
      completed_count: completedCount,
      lesson_count: courseLessons.length,
    };
  });

  const staffDirectory = directorySlice.map(u => ({
    id: u.id,
    name: cleanReqText(u.name, 1500, state),
    username: cleanReqText(u.username, 1500, state),
    email: cleanOptText(u.email, 1500, state),
    role: normalizeRole(u.role),
    role_display: cleanReqText(roleDisplayLabel(String(u.role ?? '')), 1500, state),
    team: cleanOptText(u.team, 1500, state),
    job_title: cleanOptText(u.job_title, 1500, state),
    is_active: Boolean(u.is_active),
    api_access_enabled: Boolean(u.api_access_enabled ?? true),
    approved_hours_per_week: typeof u.approved_hours_per_week === 'number' ? u.approved_hours_per_week : 15,
    member_code: u.member_code ?? null,
  }));

  const fullPayload = {
    overtime_requests: overtimeRequests,
    overtime_trunc: overtimeTrunc,
    presence_pings: presencePings,
    presence_pings_trunc: presencePingsTrunc,
    lms_summary: lmsSummary,
    staff_directory: staffDirectory,
    staff_trunc: staffTrunc,
    trunc: state.trunc || overtimeTrunc || presencePingsTrunc || staffTrunc,
  };

  return result(
    project(fullPayload, cols),
    cols.filter(col => (adminOverviewUntrusted as readonly string[]).includes(col)),
  );
}

// ─── 14. GET /api/bot/v1/timesheets & 15. GET /api/bot/v1/kpi/snapshot ──────

const MAX_KPI_WINDOW_DAYS = 62;
const DAY_MS = 86_400_000;
const idCsvSchema = z.string().regex(/^[1-9]\d*(,[1-9]\d*)*$/).max(200);

function parseValidatedDateRange(start: string, end: string, maxDays = MAX_KPI_WINDOW_DAYS): { start: string; end: string } {
  const startMs = Date.parse(`${start}T00:00:00Z`);
  const endMs = Date.parse(`${end}T00:00:00Z`);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) throw invalid();
  const inclusiveDays = Math.floor((endMs - startMs) / DAY_MS) + 1;
  if (inclusiveDays > maxDays) throw invalid();
  return { start, end };
}

function parseCsvIds(raw: string | undefined, maxCount: number): number[] | null {
  if (raw === undefined) return null;
  const parsed = new Set<number>();
  for (const part of raw.split(',')) {
    const n = Number(part);
    if (!Number.isSafeInteger(n) || n <= 0 || n > 2147483647) throw invalid();
    parsed.add(n);
  }
  if (parsed.size > maxCount) throw invalid();
  return [...parsed].sort((a, b) => a - b);
}

function listMondaysInRange(start: string, end: string): string[] {
  const endMonday = mondayOfYmd(end);
  const mondays: string[] = [];
  for (let cur = mondayOfYmd(start); cur <= endMonday; cur = addDaysYmd(cur, 7)) {
    mondays.push(cur);
  }
  return mondays;
}

const timesheetCols = [
  'id', 'user_id', 'name', 'team', 'role', 'date',
  'clocked_in_at', 'clocked_out_at', 'duration_seconds', 'overtime_seconds',
  'edited_by_name', 'edited_at',
  'schedule_pht_start', 'schedule_pht_end', 'approved_hours_per_week', 'start_date', 'trunc',
] as const;

const timesheetUntrusted = ['name', 'team', 'edited_by_name'] as const;

export async function timesheets(c: ReadContext): Promise<Representation> {
  const vis = requirePortal(c);
  const q = parse(
    c.req,
    z.object({
      ...common,
      start: ymdSchema,
      end: ymdSchema,
      user_id: positive.optional(),
    }).strict(),
  );

  parseValidatedDateRange(q.start, q.end);
  const visibleUserIds = await vis.loadVisibleAttendanceUserIds();
  const userById = new Map<number, Row>();

  return runPagedList({
    c,
    resource: 'timesheets',
    q,
    allCols: timesheetCols,
    untrustedCols: timesheetUntrusted,
    context: { start: q.start, end: q.end, user_id: q.user_id ?? null, visibleUserIds },
    fetchRows: async info => {
      if (visibleUserIds !== 'all' && visibleUserIds.length === 0) return [];
      if (q.user_id != null && visibleUserIds !== 'all' && !visibleUserIds.includes(q.user_id)) return [];

      let userQuery = c.db
        .from('users')
        .select('id,name,team,role,approved_hours_per_week,schedule_pht_start,schedule_pht_end,start_date')
        .eq('is_active', 1);
      if (q.user_id != null) userQuery = userQuery.eq('id', q.user_id);
      else if (visibleUserIds !== 'all') userQuery = userQuery.in('id', visibleUserIds);

      const activeUsers = checkedRows(await userQuery.order('id'));
      for (const u of activeUsers) userById.set(Number(u.id), u);
      if (userById.size === 0) return [];

      let tsQuery = c.db
        .from('timesheets')
        .select('id,user_id,date,clocked_in_at,clocked_out_at,duration_seconds,overtime_seconds,edited_by,edited_at')
        .in('user_id', [...userById.keys()])
        .gte('date', q.start)
        .lte('date', q.end);
      if (info.after) tsQuery = tsQuery.gt('id', info.after[0]);

      return checkedRows(await tsQuery.order('id').limit(info.limit + 1));
    },
    getRowId: r => Number(r.id),
    mapRows: async rows => {
      if (rows.length === 0) return [];
      const editorNames = await lookupUserNames(c, rows.map(r => r.edited_by));

      return rows.map(r => {
        const uid = Number(r.user_id);
        const u = userById.get(uid) ?? {};
        const state: TruncState = { trunc: false };
        const editedByName = r.edited_by != null
          ? cleanOptText(editorNames.get(Number(r.edited_by)) ?? null, 1500, state)
          : null;

        return {
          id: Number(r.id),
          user_id: uid,
          name: cleanReqText(u.name, 1500, state),
          team: cleanOptText(u.team, 1500, state),
          role: normalizeRole(u.role),
          date: r.date ?? null,
          clocked_in_at: parseFlexibleUtcTimestamp(r.clocked_in_at),
          clocked_out_at: parseFlexibleUtcTimestamp(r.clocked_out_at),
          duration_seconds: r.duration_seconds ?? null,
          overtime_seconds: r.overtime_seconds ?? null,
          edited_by_name: editedByName,
          edited_at: parseFlexibleUtcTimestamp(r.edited_at),
          schedule_pht_start: typeof u.schedule_pht_start === 'string' ? u.schedule_pht_start : null,
          schedule_pht_end: typeof u.schedule_pht_end === 'string' ? u.schedule_pht_end : null,
          approved_hours_per_week:
            typeof u.approved_hours_per_week === 'number' && u.approved_hours_per_week > 0
              ? u.approved_hours_per_week
              : 15,
          start_date: typeof u.start_date === 'string' ? u.start_date : null,
          trunc: state.trunc,
        };
      });
    },
  });
}

const kpiSnapshotCols = [
  'window',
  'members',
  'attendance_weeks',
  'timesheets',
  'projects',
  'tasks',
  'trunc',
] as const;

const kpiSnapshotUntrusted = [
  'members',
  'attendance_weeks',
  'timesheets',
  'projects',
  'tasks',
] as const;

function intersectProjectScope(baseScope: 'all' | number[], requested: number[] | null): 'all' | number[] {
  if (requested === null) return baseScope;
  if (baseScope === 'all') return requested;
  const allowed = new Set(baseScope);
  return requested.filter(id => allowed.has(id));
}

function extractTargetDateFromActivity(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^target_date:(\d{4}-\d{2}-\d{2})$/.exec(value);
  return match && isValidYmd(match[1]) ? match[1] : null;
}

function deriveOriginalDueDate(activityRows: Row[], currentDue: string | null): string | null {
  for (const row of activityRows) {
    if (row.action !== 'edited') continue;
    const fromDate = extractTargetDateFromActivity(row.from_value);
    if (fromDate) return fromDate;
  }
  return currentDue;
}

function isWithinTimestampWindow(raw: unknown, utcStartIso: string, utcEndIso: string): boolean {
  const ts = parseFlexibleUtcTimestamp(raw);
  return ts !== null && ts >= utcStartIso && ts <= utcEndIso;
}

export async function kpiSnapshot(c: ReadContext): Promise<Representation> {
  const vis = requirePortal(c);
  const q = parse(
    c.req,
    z.object({
      start: ymdSchema,
      end: ymdSchema,
      projects: idCsvSchema.optional(),
      user_ids: idCsvSchema.optional(),
      fields: z.string().optional(),
    }).strict(),
  );

  parseValidatedDateRange(q.start, q.end);
  const cols = fields(q.fields, kpiSnapshotCols);
  const requestedProjects = parseCsvIds(q.projects, 50);
  const requestedUsers = parseCsvIds(q.user_ids, 100);
  const projectScope = intersectProjectScope(vis.visibleProjectIds, requestedProjects);

  const needsAttendanceOrMembers =
    cols.includes('members') || cols.includes('attendance_weeks') || cols.includes('timesheets');
  const needsProjectsOrTasks = cols.includes('projects') || cols.includes('tasks');

  const state: TruncState = { trunc: false };
  let membersOut: Row[] = [];
  let memberIds: number[] = [];
  let membersTrunc = false;

  if (needsAttendanceOrMembers) {
    const visibleAttendance = await vis.loadVisibleAttendanceUserIds();
    const userScope = intersectProjectScope(visibleAttendance, requestedUsers);
    if (userScope === 'all' || userScope.length > 0) {
      let memberQuery = c.db
        .from('users')
        .select('id,name,team,role,job_title,start_date,approved_hours_per_week,schedule_pht_start,schedule_pht_end')
        .eq('is_active', 1);
      if (userScope !== 'all') memberQuery = memberQuery.in('id', userScope);
      const rawMembers = checkedRows(await memberQuery.order('id').limit(201));
      membersTrunc = rawMembers.length > 200;
      const memberSlice = rawMembers.slice(0, 200);
      memberIds = memberSlice.map(u => Number(u.id)).filter(n => Number.isSafeInteger(n) && n > 0);
      membersOut = memberSlice.map(u => ({
        id: Number(u.id),
        name: cleanReqText(u.name, 1500, state),
        team: cleanOptText(u.team, 1500, state),
        role: normalizeRole(u.role),
        job_title: cleanOptText(u.job_title, 1500, state),
        start_date: typeof u.start_date === 'string' ? u.start_date : null,
        approved_hours_per_week:
          typeof u.approved_hours_per_week === 'number' && u.approved_hours_per_week > 0
            ? u.approved_hours_per_week
            : 15,
        schedule_pht_start: typeof u.schedule_pht_start === 'string' ? u.schedule_pht_start : null,
        schedule_pht_end: typeof u.schedule_pht_end === 'string' ? u.schedule_pht_end : null,
      }));
    }
  }

  const mondays = listMondaysInRange(q.start, q.end);

  const fetchTimesheetsInRange = async (): Promise<{ rows: Row[]; trunc: boolean }> => {
    if (!cols.includes('timesheets') || memberIds.length === 0) return { rows: [], trunc: false };
    const collected: Row[] = [];
    for (let from = 0; collected.length < 2001; from += 1000) {
      const pageRows = checkedRows(
        await c.db
          .from('timesheets')
          .select('id,user_id,date,clocked_in_at,clocked_out_at,duration_seconds,overtime_seconds,edited_by,edited_at')
          .in('user_id', memberIds)
          .gte('date', q.start)
          .lte('date', q.end)
          .order('date')
          .order('clocked_in_at')
          .order('id')
          .range(from, Math.min(from + 999, 2000)),
      );
      collected.push(...pageRows);
      if (pageRows.length < 1000 || collected.length >= 2001) break;
    }
    return { rows: collected.slice(0, 2000), trunc: collected.length > 2000 };
  };

  const fetchProjectsAndStates = async (): Promise<{ projects: Row[]; states: Row[]; trunc: boolean }> => {
    if (!needsProjectsOrTasks || (projectScope !== 'all' && projectScope.length === 0)) {
      return { projects: [], states: [], trunc: false };
    }
    let projQuery = c.db.from('projects').select('id,identifier,slug,name').eq('archived', 0);
    if (projectScope !== 'all') projQuery = projQuery.in('id', projectScope);
    const rawProjects = checkedRows(await projQuery.order('id').limit(201));
    const trunc = rawProjects.length > 200;
    const activeProjs = rawProjects.slice(0, 200);
    const pids = activeProjs.map(p => Number(p.id)).filter(n => Number.isSafeInteger(n) && n > 0);
    if (pids.length === 0) return { projects: [], states: [], trunc };
    const stateRows = checkedRows(
      await c.db
        .from('project_states')
        .select('id,project_id,name,group,sequence')
        .in('project_id', pids)
        .order('sequence')
        .order('id'),
    );
    return { projects: activeProjs, states: stateRows, trunc };
  };

  const [attRows, otRows, tsResult, projResult] = await Promise.all([
    cols.includes('attendance_weeks') && memberIds.length > 0 && mondays.length > 0
      ? c.db
          .from('attendance')
          .select('id,user_id,week_start,monday_status,tuesday_status,wednesday_status,thursday_status,friday_status,saturday_status,sunday_status,notes,submitted_at,edited_by,edited_at')
          .in('user_id', memberIds)
          .in('week_start', mondays)
          .order('user_id')
          .order('week_start')
          .then(checkedRows)
      : Promise.resolve([] as Row[]),
    cols.includes('attendance_weeks') && memberIds.length > 0 && mondays.length > 0
      ? c.db
          .from('overtime_requests')
          .select('user_id,week_start,granted_seconds')
          .in('user_id', memberIds)
          .in('week_start', mondays)
          .eq('status', 'approved')
          .then(checkedRows)
      : Promise.resolve([] as Row[]),
    fetchTimesheetsInRange(),
    fetchProjectsAndStates(),
  ]);

  const editorNameIds: unknown[] = [
    ...attRows.map(r => r.edited_by),
    ...tsResult.rows.map(r => r.edited_by),
  ];

  const statesByProject = new Map<number, Row[]>();
  const stateById = new Map<number, { projectId: number; name: string; group: string | null }>();
  for (const st of projResult.states) {
    const pid = Number(st.project_id);
    const sid = Number(st.id);
    const list = statesByProject.get(pid) ?? [];
    list.push({
      id: sid,
      name: cleanReqText(st.name, 200, state),
      group: typeof st.group === 'string' ? st.group : null,
      order: st.sequence ?? 0,
    });
    statesByProject.set(pid, list);
    stateById.set(sid, { projectId: pid, name: String(st.name ?? ''), group: typeof st.group === 'string' ? st.group : null });
  }

  const projectsOut = cols.includes('projects')
    ? projResult.projects.map(p => {
        const pid = Number(p.id);
        return {
          id: pid,
          identifier: cleanOptText(p.identifier, 64, state),
          slug: typeof p.slug === 'string' ? cleanOptText(p.slug, 128, state) : null,
          name: cleanReqText(p.name, 1500, state),
          states: statesByProject.get(pid) ?? [],
        };
      })
    : [];

  let tasksTrunc = false;
  let matchedTaskRows: Row[] = [];
  let assigneeRows: Row[] = [];
  let linkRows: Row[] = [];
  let activityRows: Row[] = [];
  let commentRows: Row[] = [];

  const activeProjectIds = projResult.projects.map(p => Number(p.id)).filter(n => Number.isSafeInteger(n) && n > 0);
  if (cols.includes('tasks') && activeProjectIds.length > 0) {
    const rawTasks = checkedRows(
      await c.db
        .from('bot_api_work_items')
        .select('id,project_id,sequence_id,name,priority,state_id,target_date,created_at,updated_at_ts,completed_at,parent_id')
        .in('project_id', activeProjectIds)
        .eq('archived', 0)
        .order('updated_at_ts', { ascending: false })
        .order('id', { ascending: false })
        .limit(501),
    );
    if (rawTasks.length > 500) tasksTrunc = true;

    const utcStartMargin = `${addDaysYmd(q.start, -1)}T00:00:00.000000Z`;
    const utcEndMargin = `${addDaysYmd(q.end, 1)}T23:59:59.999999Z`;
    const filtered = rawTasks.slice(0, 500).filter(row => {
      const st = row.state_id != null ? stateById.get(Number(row.state_id)) : undefined;
      const group = (st && st.projectId === Number(row.project_id) ? st.group ?? '' : '').toLowerCase();
      const isOpen = group !== 'completed' && group !== 'cancelled';
      if (isOpen) return true;
      return (
        isWithinTimestampWindow(row.completed_at, utcStartMargin, utcEndMargin) ||
        isWithinTimestampWindow(row.updated_at_ts, utcStartMargin, utcEndMargin) ||
        isWithinTimestampWindow(row.created_at, utcStartMargin, utcEndMargin)
      );
    });
    if (filtered.length > 300) tasksTrunc = true;
    matchedTaskRows = filtered.slice(0, 300);

    const taskIds = matchedTaskRows.map(r => Number(r.id)).filter(n => Number.isSafeInteger(n) && n > 0);
    if (taskIds.length > 0) {
      [assigneeRows, linkRows, activityRows, commentRows] = await Promise.all([
        c.db
          .from('work_item_assignees')
          .select('work_item_id,user_id,users(id,name)')
          .in('work_item_id', taskIds)
          .order('id')
          .then(checkedRows),
        c.db
          .from('work_item_links')
          .select('work_item_id,title,url')
          .in('work_item_id', taskIds)
          .order('id')
          .then(checkedRows),
        c.db
          .from('work_item_activity')
          .select('work_item_id,actor_id,action,from_value,to_value,created_at')
          .in('work_item_id', taskIds)
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .limit(3000)
          .then(checkedRows),
        c.db
          .from('work_item_comments')
          .select('id,work_item_id,author_id,body,created_at,deleted_at')
          .in('work_item_id', taskIds)
          .is('deleted_at', null)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .limit(1500)
          .then(checkedRows),
      ]);

      for (const act of activityRows) editorNameIds.push(act.actor_id);
      for (const cmt of commentRows) editorNameIds.push(cmt.author_id);
    }
  }

  const userNameMap = await lookupUserNames(c, editorNameIds);

  const attendanceOut = cols.includes('attendance_weeks')
    ? {
        records: attRows.map(r => ({
          id: Number(r.id),
          user_id: Number(r.user_id),
          week_start: r.week_start ?? null,
          monday: r.monday_status ?? null,
          tuesday: r.tuesday_status ?? null,
          wednesday: r.wednesday_status ?? null,
          thursday: r.thursday_status ?? null,
          friday: r.friday_status ?? null,
          saturday: r.saturday_status ?? null,
          sunday: r.sunday_status ?? null,
          notes: cleanOptText(r.notes, 1500, state),
          submitted_at: parseFlexibleUtcTimestamp(r.submitted_at),
          edited_at: parseFlexibleUtcTimestamp(r.edited_at),
          edited_by_name: r.edited_by != null
            ? cleanOptText(userNameMap.get(Number(r.edited_by)) ?? null, 1500, state)
            : null,
        })),
        overtime_grants: otRows.map(g => ({
          user_id: Number(g.user_id),
          week_start: g.week_start ?? null,
          granted_seconds: Number(g.granted_seconds ?? 0),
        })),
      }
    : { records: [], overtime_grants: [] };

  const timesheetsOut = cols.includes('timesheets')
    ? tsResult.rows.map(r => ({
        id: Number(r.id),
        user_id: Number(r.user_id),
        date: r.date ?? null,
        clocked_in_at: parseFlexibleUtcTimestamp(r.clocked_in_at),
        clocked_out_at: parseFlexibleUtcTimestamp(r.clocked_out_at),
        duration_seconds: r.duration_seconds ?? null,
        overtime_seconds: r.overtime_seconds ?? null,
        edited_by_name: r.edited_by != null
          ? cleanOptText(userNameMap.get(Number(r.edited_by)) ?? null, 1500, state)
          : null,
        edited_at: parseFlexibleUtcTimestamp(r.edited_at),
      }))
    : [];

  const assigneesByTask = new Map<number, Array<{ id: number; name: string }>>();
  for (const row of assigneeRows) {
    const wid = Number(row.work_item_id);
    const list = assigneesByTask.get(wid) ?? [];
    list.push({
      id: Number(row.user_id),
      name: cleanReqText(nested(row.users).name, 200, state),
    });
    assigneesByTask.set(wid, list);
  }

  const linksByTask = new Map<number, Array<[string, string]>>();
  for (const link of linkRows) {
    const url = safeUrl(link.url);
    if (!url) continue;
    const wid = Number(link.work_item_id);
    const list = linksByTask.get(wid) ?? [];
    if (list.length < 50) {
      list.push([cleanReqText(link.title, 300, state), url]);
      linksByTask.set(wid, list);
    }
  }

  const activityByTask = new Map<number, Row[]>();
  for (const act of activityRows) {
    const wid = Number(act.work_item_id);
    const list = activityByTask.get(wid) ?? [];
    list.push(act);
    activityByTask.set(wid, list);
  }
  for (const list of activityByTask.values()) {
    list.sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')));
  }

  const commentsByTask = new Map<number, Row[]>();
  for (const cmt of commentRows) {
    if (cmt.deleted_at) continue;
    const wid = Number(cmt.work_item_id);
    const list = commentsByTask.get(wid) ?? [];
    list.push(cmt);
    commentsByTask.set(wid, list);
  }
  for (const list of commentsByTask.values()) {
    list.sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')) || Number(b.id) - Number(a.id));
  }

  const tasksOut = matchedTaskRows.map(row => {
    const tid = Number(row.id);
    const pid = Number(row.project_id);
    const st = row.state_id != null ? stateById.get(Number(row.state_id)) : undefined;
    const sameProjectState = st && st.projectId === pid ? st : undefined;
    const due = typeof row.target_date === 'string' && isValidYmd(row.target_date) ? row.target_date : null;
    const taskAssignees = assigneesByTask.get(tid) ?? [];
    const assigneeIdSet = new Set(taskAssignees.map(a => a.id));
    const taskActs = activityByTask.get(tid) ?? [];
    const sendBacks: Array<{ at: string | null; actor_id: number | null; actor_name: string | null }> = [];
    for (const act of taskActs) {
      if (act.action !== 'state_changed') continue;
      const fromSt = stateById.get(Number(act.from_value));
      const toSt = stateById.get(Number(act.to_value));
      const actorId = act.actor_id != null ? Number(act.actor_id) : null;
      if (
        fromSt?.projectId === pid &&
        toSt?.projectId === pid &&
        fromSt.name.trim().toLowerCase() === 'in review' &&
        toSt.name.trim().toLowerCase() === 'in progress' &&
        (actorId === null || !assigneeIdSet.has(actorId))
      ) {
        sendBacks.push({
          at: parseFlexibleUtcTimestamp(act.created_at),
          actor_id: actorId,
          actor_name: actorId != null ? cleanOptText(userNameMap.get(actorId) ?? null, 200, state) : null,
        });
      }
    }
    const latestComments = (commentsByTask.get(tid) ?? []).slice(0, 5).map(cmt => {
      const authorId = cmt.author_id != null ? Number(cmt.author_id) : null;
      return {
        id: Number(cmt.id),
        author_id: authorId,
        author_name: authorId != null ? cleanOptText(userNameMap.get(authorId) ?? null, 200, state) : null,
        created_at: parseFlexibleUtcTimestamp(cmt.created_at),
        body: cleanReqText(cmt.body, 600, state),
      };
    });

    return {
      id: tid,
      project_id: pid,
      sequence: Number(row.sequence_id),
      name: cleanReqText(row.name, 500, state),
      state_id: row.state_id != null ? Number(row.state_id) : null,
      state: cleanReqText(sameProjectState?.name ?? '', 200, state),
      state_group: sameProjectState?.group ?? null,
      pri: typeof row.priority === 'string' ? row.priority : null,
      due,
      original_due: deriveOriginalDueDate(taskActs, due),
      created_at: parseFlexibleUtcTimestamp(row.created_at),
      updated_at: parseFlexibleUtcTimestamp(row.updated_at_ts),
      completed_at: parseFlexibleUtcTimestamp(row.completed_at),
      parent_id: typeof row.parent_id === 'number' && Number.isSafeInteger(row.parent_id) ? row.parent_id : null,
      assignees: taskAssignees,
      links: linksByTask.get(tid) ?? [],
      send_backs: sendBacks,
      latest_comments: latestComments,
    };
  });

  const fullPayload = {
    window: { start: q.start, end: q.end },
    members: membersOut,
    attendance_weeks: attendanceOut,
    timesheets: timesheetsOut,
    projects: projectsOut,
    tasks: tasksOut,
    trunc: state.trunc || membersTrunc || tsResult.trunc || projResult.trunc || tasksTrunc,
  };

  return result(
    project(fullPayload, cols),
    cols.filter(col => (kpiSnapshotUntrusted as readonly string[]).includes(col)),
  );
}
