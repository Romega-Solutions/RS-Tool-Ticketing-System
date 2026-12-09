import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { badRequest, requireAdmin, route } from '@/lib/api';
import { isGateableToolKey, normalizeRole, type AppRole } from '@/lib/rbac';
import { aggregateToolUsage, parseToolUsageRange, type ToolUsageEventRow, type ToolUsageUser } from '@/lib/tool-usage';

export const runtime = 'nodejs';

const APP_ROLES = new Set<string>(['admin', 'lead', 'ic', 'intern']);

function isMissingTableError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  if (err.code === '42P01' || err.code === 'PGRST205') return true;
  const msg = (err.message ?? '').toLowerCase();
  return msg.includes('does not exist') || msg.includes('could not find the table');
}

export const GET = route(async (req: Request) => {
  await requireAdmin();

  const params = new URL(req.url).searchParams;
  const range = parseToolUsageRange(params);
  if (!range.ok) throw badRequest(range.error);

  const rawRole = params.get('role')?.trim().toLowerCase() ?? '';
  let roleFilter: AppRole | null = null;
  if (rawRole) {
    if (!APP_ROLES.has(rawRole)) throw badRequest('Invalid role');
    roleFilter = rawRole as AppRole;
  }

  const rawTeam = params.get('team')?.trim() ?? '';
  const teamFilter = rawTeam ? rawTeam.slice(0, 120) : null;

  const sb = createAdminClient();
  const [{ data: usersData }, { data: reportingData }, eventsResult] = await Promise.all([
    sb.from('users').select('id, role, team, is_active, tool_access'),
    sb.from('user_reporting').select('user_id, reports_to_user_id'),
    sb
      .from('tool_usage_events')
      .select('user_id, tool_key, device_type, created_at')
      .gte('created_at', range.fromIso)
      .lte('created_at', range.toIso)
      .order('created_at', { ascending: false })
      .limit(20000),
  ]);

  const users: ToolUsageUser[] = ((usersData ?? []) as Array<{
    id: number;
    role: string;
    team: string | null;
    is_active: number | boolean;
    tool_access: unknown;
  }>).map((u) => ({
    id: Number(u.id),
    role: u.role,
    team: u.team ?? null,
    isActive: Boolean(u.is_active),
    toolAccess: Array.isArray(u.tool_access)
      ? (u.tool_access as unknown[]).filter(isGateableToolKey)
      : [],
  }));

  const activeUserIds = new Set(users.filter((u) => Boolean(u.isActive)).map((u) => u.id));
  const directReportLeadIds = new Set<number>();
  for (const r of (reportingData ?? []) as Array<{ user_id: number; reports_to_user_id: number | null }>) {
    if (r.reports_to_user_id != null && activeUserIds.has(Number(r.user_id))) {
      directReportLeadIds.add(Number(r.reports_to_user_id));
    }
  }

  const migrationRequired = Boolean(eventsResult.error && isMissingTableError(eventsResult.error));
  if (eventsResult.error && !migrationRequired) {
    throw new Error(`tool_usage_events: ${eventsResult.error.message}`);
  }

  const events: ToolUsageEventRow[] = migrationRequired
    ? []
    : ((eventsResult.data ?? []) as ToolUsageEventRow[]);

  const { tools, summary } = aggregateToolUsage({
    users,
    directReportLeadIds,
    events,
    roleFilter,
    teamFilter,
  });

  const roles = [...new Set(users.map((u) => normalizeRole(u.role)))];
  const teams = [...new Set(users.map((u) => u.team).filter((t): t is string => !!t))].sort();

  return NextResponse.json({
    range: {
      from: range.fromYmd,
      to: range.toYmd,
      days: range.days,
    },
    summary,
    tools,
    roles,
    teams,
    migrationRequired,
  });
});
