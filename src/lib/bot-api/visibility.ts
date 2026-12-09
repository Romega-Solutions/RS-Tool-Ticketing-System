import type { SupabaseClient } from '@supabase/supabase-js';
import {
  GATEABLE_TOOL_KEYS,
  canAccessReports,
  canSeeTimeApprovals,
  isGateableToolKey,
  normalizeRole,
  roleDisplayLabel,
  type GateableToolKey,
} from '@/lib/rbac';
import {
  MAX_REPORTING_DEPTH,
  buildReportingGraph,
  computeVisibleUserIds,
} from '@/lib/reporting-tree';
import { ApiError, unavailable } from './format';

export interface AccountVisibility {
  userId: number;
  name: string;
  username: string;
  rawRole: string;
  role: 'lead' | 'admin';
  roleDisplay: string;
  team: string | null;
  jobTitle: string | null;
  approvedHoursPerWeek: number;
  toolAccess: GateableToolKey[];
  visibleTools: string[];
  isAdmin: boolean;
  canSeeTimeApprovals: boolean;
  canAccessWeeklyReports: boolean;
  visibleProjectIds: 'all' | number[];
  memberProjectIds?: number[];
  visibleAttendanceUserIds: 'all' | number[] | null;
  loadVisibleAttendanceUserIds: () => Promise<'all' | number[]>;
}

export interface VisibilityOptions {
  includeAttendance?: boolean;
  includeMemberProjects?: boolean;
}

type UserVisibilityRow = {
  id: number;
  name: string;
  username: string;
  role: string | null;
  team: string | null;
  job_title: string | null;
  approved_hours_per_week: number | null;
  tool_access: unknown;
  is_active: number | boolean | null;
  api_access_enabled: boolean | null;
};

const VISIBILITY_USER_COLUMNS =
  'id,name,username,role,team,job_title,approved_hours_per_week,tool_access,is_active,api_access_enabled';

const accessDisabled = () => new ApiError(403, 'access_disabled', 'Access disabled');

function checkedResult<T>(res: { data: T; error: unknown; count?: number | null }): { data: T; count: number | null } {
  if (res.error) throw unavailable();
  return { data: res.data, count: res.count ?? null };
}

// [SPEC-portal-api-phase2 -> FR-005..FR-008 -> NFR-003] Live per-request visibility resolver with zero positive cache.
export async function resolveAccountVisibility(
  db: SupabaseClient,
  userId: number,
  options: VisibilityOptions = {},
): Promise<AccountVisibility> {
  const userRes = checkedResult(
    await db
      .from('users')
      .select(VISIBILITY_USER_COLUMNS)
      .eq('id', userId)
      .maybeSingle(),
  );

  const user = userRes.data as UserVisibilityRow | null;
  if (!user) throw new ApiError(401, 'unauthorized', 'Invalid credentials');

  const isActive = Boolean(user.is_active);
  if (!isActive || user.api_access_enabled !== true) {
    throw accessDisabled();
  }

  const normalized = normalizeRole(user.role);
  if (normalized !== 'lead' && normalized !== 'admin') {
    throw accessDisabled();
  }

  const role: 'lead' | 'admin' = normalized;
  const rawRole = String(user.role ?? '');
  const roleDisplay = roleDisplayLabel(rawRole);
  const isAdmin = role === 'admin';
  const team = typeof user.team === 'string' && user.team.trim() !== '' ? user.team : null;
  const jobTitle = typeof user.job_title === 'string' && user.job_title.trim() !== '' ? user.job_title : null;
  const approvedHoursPerWeek =
    typeof user.approved_hours_per_week === 'number' && Number.isFinite(user.approved_hours_per_week) && user.approved_hours_per_week > 0
      ? user.approved_hours_per_week
      : 15;
  const toolAccess: GateableToolKey[] = Array.isArray(user.tool_access)
    ? (user.tool_access as unknown[]).filter(isGateableToolKey)
    : [];

  let visibleProjectIds: 'all' | number[] = 'all';
  let memberProjectIds: number[] | undefined;
  let hasDirectReportsFlag = isAdmin;

  if (!isAdmin) {
    const [membersRes, reportingRes] = await Promise.all([
      db.from('project_members').select('project_id').eq('user_id', userId).order('project_id'),
      db.from('user_reporting').select('user_id').eq('reports_to_user_id', userId),
    ]);

    const memberRows = checkedResult(membersRes).data as Array<{ project_id: number }> | null;
    const uniqueProjects = new Set<number>();
    for (const row of memberRows ?? []) {
      if (Number.isSafeInteger(row.project_id) && row.project_id > 0) {
        uniqueProjects.add(row.project_id);
      }
    }
    visibleProjectIds = [...uniqueProjects].sort((a, b) => a - b);
    memberProjectIds = visibleProjectIds;

    const reportingRows = checkedResult(reportingRes).data as Array<{ user_id: number }> | null;
    const directIds = (reportingRows ?? [])
      .map(r => r.user_id)
      .filter((id): id is number => Number.isSafeInteger(id) && id > 0);

    if (directIds.length > 0) {
      const activeDirectRes = checkedResult(
        await db
          .from('users')
          .select('id', { count: 'exact', head: true })
          .in('id', directIds)
          .eq('is_active', 1),
      );
      hasDirectReportsFlag = (activeDirectRes.count ?? 0) > 0;
    } else {
      hasDirectReportsFlag = false;
    }
  } else if (options.includeMemberProjects) {
    const membersRes = checkedResult(
      await db.from('project_members').select('project_id').eq('user_id', userId).order('project_id'),
    );
    const memberRows = membersRes.data as Array<{ project_id: number }> | null;
    const uniqueProjects = new Set<number>();
    for (const row of memberRows ?? []) {
      if (Number.isSafeInteger(row.project_id) && row.project_id > 0) {
        uniqueProjects.add(row.project_id);
      }
    }
    memberProjectIds = [...uniqueProjects].sort((a, b) => a - b);
  }

  const timeApprovalsVisible = canSeeTimeApprovals(role, hasDirectReportsFlag);
  const weeklyReportsVisible = canAccessReports(role);

  const visibleTools: string[] = [
    'dashboard',
    'projects',
    'tasks',
    'attendance',
    ...(timeApprovalsVisible ? ['time_approvals'] : []),
    ...(weeklyReportsVisible ? ['weekly_reports'] : []),
    ...GATEABLE_TOOL_KEYS.filter(key => isAdmin || toolAccess.includes(key)),
    ...(isAdmin ? ['admin_overview'] : []),
  ];

  let attendanceCache: 'all' | number[] | null = isAdmin ? 'all' : null;

  const loadVisibleAttendanceUserIds = async (): Promise<'all' | number[]> => {
    if (attendanceCache !== null) return attendanceCache;

    const [orgUsersRes, repRowsRes, secRowsRes] = await Promise.all([
      db.from('users').select('id, role, is_active').order('id'),
      db.from('user_reporting').select('user_id, reports_to_user_id, is_hidden').order('user_id'),
      db.from('user_secondary_leads').select('user_id, also_reports_to_user_id').order('user_id'),
    ]);

    const orgUsers = checkedResult(orgUsersRes).data as Array<{ id: number; role: string | null; is_active: number | boolean | null }> | null;
    const repRows = checkedResult(repRowsRes).data as Array<{ user_id: number; reports_to_user_id: number | null; is_hidden: boolean | null }> | null;
    const secRows = checkedResult(secRowsRes).data as Array<{ user_id: number; also_reports_to_user_id: number }> | null;

    const graph = buildReportingGraph(
      (orgUsers ?? []).map(u => ({ id: u.id, role: u.role, isActive: Boolean(u.is_active) })),
      (repRows ?? []).map(r => ({ userId: r.user_id, reportsToUserId: r.reports_to_user_id, isHidden: Boolean(r.is_hidden) })),
      (secRows ?? []).map(r => ({ userId: r.user_id, alsoReportsToUserId: r.also_reports_to_user_id })),
    );

    const visibleIds = computeVisibleUserIds(graph, userId, MAX_REPORTING_DEPTH).sort((a, b) => a - b);
    attendanceCache = visibleIds;
    visibility.visibleAttendanceUserIds = visibleIds;
    return visibleIds;
  };

  const visibility: AccountVisibility = {
    userId,
    name: user.name,
    username: user.username,
    rawRole,
    role,
    roleDisplay,
    team,
    jobTitle,
    approvedHoursPerWeek,
    toolAccess,
    visibleTools,
    isAdmin,
    canSeeTimeApprovals: timeApprovalsVisible,
    canAccessWeeklyReports: weeklyReportsVisible,
    visibleProjectIds,
    ...(memberProjectIds !== undefined ? { memberProjectIds } : {}),
    visibleAttendanceUserIds: attendanceCache,
    loadVisibleAttendanceUserIds,
  };

  if (options.includeAttendance && !isAdmin) {
    await loadVisibleAttendanceUserIds();
  }

  return visibility;
}

function normalizePositiveIds(ids: readonly number[]): number[] {
  const unique = new Set<number>();
  for (const id of ids) {
    if (Number.isSafeInteger(id) && id > 0) unique.add(id);
  }
  return [...unique].sort((a, b) => a - b);
}

/**
 * Intersect account-visible projects with optional key-level project_ids pin.
 */
export function applyKeyProjectFilter(
  visibleProjectIds: 'all' | number[],
  keyProjectIds: readonly number[],
): 'all' | number[] {
  const pinned = normalizePositiveIds(keyProjectIds);
  if (pinned.length === 0) return visibleProjectIds;
  if (visibleProjectIds === 'all') return pinned;
  const allowed = new Set(pinned);
  return visibleProjectIds.filter((id) => allowed.has(id));
}

/**
 * Compute hard project write boundary: active project_members intersected with optional key pin.
 */
export function resolveWritableProjectIds(
  memberProjectIds: readonly number[],
  keyProjectIds: readonly number[],
): number[] {
  const members = normalizePositiveIds(memberProjectIds);
  const pinned = normalizePositiveIds(keyProjectIds);
  if (pinned.length === 0) return members;
  const allowed = new Set(pinned);
  return members.filter((id) => allowed.has(id));
}
