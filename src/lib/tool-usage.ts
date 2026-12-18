import { addDaysYmd, isValidYmd, phtToday } from '@/lib/pht';
import { normalizeRole, type AppRole } from '@/lib/rbac';
import {
  canUserAccessSidebarTool,
  SIDEBAR_TOOLS,
  type SidebarSection,
} from '@/lib/tool-catalog';
type ToolUsageDeviceType = 'desktop' | 'mobile' | 'tablet' | 'unknown';

export type ToolUsageStatus = 'high' | 'healthy' | 'low' | 'unused';

export interface ToolUsageUser {
  id: number;
  role: string;
  team: string | null;
  isActive: number | boolean;
  toolAccess: string[];
}

export interface ToolUsageEventRow {
  user_id: number;
  tool_key: string;
  device_type: string | null;
  created_at: string;
}

export interface ToolUsageRow {
  toolKey: string;
  label: string;
  href: string;
  section: SidebarSection;
  sectionLabel: string;
  visits: number;
  uniqueUsers: number;
  eligibleUsers: number;
  adoptionPct: number;
  lastUsedAt: string | null;
  deviceBreakdown: Record<'desktop' | 'mobile' | 'tablet' | 'unknown', number>;
  status: ToolUsageStatus;
}

export interface ToolUsageSummary {
  totalTools: number;
  activeTools: number;
  lowUsageTools: number;
  unusedTools: number;
  totalVisits: number;
  totalUniqueUsers: number;
}

export type ParsedToolUsageRange =
  | {
      ok: true;
      fromYmd: string;
      toYmd: string;
      fromIso: string;
      toIso: string;
      days: number;
    }
  | { ok: false; error: string };

const ALLOWED_PRESET_DAYS = new Set([7, 14, 30, 90]);
const DAY_MS = 86_400_000;

export function parseToolUsageRange(
  params: URLSearchParams,
  now: Date = new Date(),
): ParsedToolUsageRange {
  const rawFrom = params.get('from')?.trim() ?? '';
  const rawTo = params.get('to')?.trim() ?? '';
  const rawDays = params.get('days')?.trim() ?? '';

  if (rawFrom || rawTo) {
    if (!rawFrom || !rawTo) {
      return { ok: false, error: 'Both from and to dates are required' };
    }
    if (!isValidYmd(rawFrom) || !isValidYmd(rawTo)) {
      return { ok: false, error: 'Invalid date range' };
    }
    if (rawFrom > rawTo) {
      return { ok: false, error: 'from date must be on or before to date' };
    }
    const fromIso = new Date(`${rawFrom}T00:00:00+08:00`).toISOString();
    const toIso = new Date(`${rawTo}T23:59:59.999+08:00`).toISOString();
    const diffDays = Math.round(
      (Date.parse(`${rawTo}T00:00:00Z`) - Date.parse(`${rawFrom}T00:00:00Z`)) / DAY_MS,
    ) + 1;
    return { ok: true, fromYmd: rawFrom, toYmd: rawTo, fromIso, toIso, days: diffDays };
  }

  let days = 30;
  if (rawDays) {
    const parsed = Number(rawDays);
    if (!Number.isInteger(parsed) || !ALLOWED_PRESET_DAYS.has(parsed)) {
      return { ok: false, error: 'Invalid days preset' };
    }
    days = parsed;
  }

  const toYmd = phtToday(now);
  const fromYmd = addDaysYmd(toYmd, -(days - 1));
  return {
    ok: true,
    fromYmd,
    toYmd,
    fromIso: new Date(`${fromYmd}T00:00:00+08:00`).toISOString(),
    toIso: new Date(`${toYmd}T23:59:59.999+08:00`).toISOString(),
    days,
  };
}

export function classifyToolUsageStatus(
  visits: number,
  uniqueUsers: number,
  eligibleUsers: number,
): ToolUsageStatus {
  if (visits === 0) return 'unused';
  if (visits < 5) return 'low';
  const adoption = eligibleUsers > 0 ? uniqueUsers / eligibleUsers : 0;
  if (visits >= 25 || adoption >= 0.5) return 'high';
  return 'healthy';
}

function normalizeDeviceType(raw: string | null | undefined): ToolUsageDeviceType {
  if (raw === 'desktop' || raw === 'mobile' || raw === 'tablet') return raw;
  return 'unknown';
}

export function aggregateToolUsage(opts: {
  users: ToolUsageUser[];
  directReportLeadIds: Set<number>;
  events: ToolUsageEventRow[];
  roleFilter?: AppRole | null;
  teamFilter?: string | null;
}): { tools: ToolUsageRow[]; summary: ToolUsageSummary } {
  const activeFilteredUsers = opts.users.filter((u) => {
    if (!u.isActive) return false;
    const normRole = normalizeRole(u.role);
    if (opts.roleFilter && normRole !== opts.roleFilter) return false;
    if (opts.teamFilter && (u.team ?? null) !== opts.teamFilter) return false;
    return true;
  });
  const allowedUserIds = new Set(activeFilteredUsers.map((u) => u.id));

  const perToolVisits = new Map<string, number>();
  const perToolUsers = new Map<string, Set<number>>();
  const perToolLastUsed = new Map<string, string>();
  const perToolDevices = new Map<string, Record<ToolUsageDeviceType, number>>();
  const globalUniqueUsers = new Set<number>();

  for (const ev of opts.events) {
    if (!allowedUserIds.has(ev.user_id)) continue;
    globalUniqueUsers.add(ev.user_id);

    perToolVisits.set(ev.tool_key, (perToolVisits.get(ev.tool_key) ?? 0) + 1);

    let uSet = perToolUsers.get(ev.tool_key);
    if (!uSet) {
      uSet = new Set<number>();
      perToolUsers.set(ev.tool_key, uSet);
    }
    uSet.add(ev.user_id);

    const prevLast = perToolLastUsed.get(ev.tool_key);
    if (!prevLast || ev.created_at > prevLast) {
      perToolLastUsed.set(ev.tool_key, ev.created_at);
    }

    let devMap = perToolDevices.get(ev.tool_key);
    if (!devMap) {
      devMap = { desktop: 0, mobile: 0, tablet: 0, unknown: 0 };
      perToolDevices.set(ev.tool_key, devMap);
    }
    const dev = normalizeDeviceType(ev.device_type);
    devMap[dev] += 1;
  }

  const tools: ToolUsageRow[] = SIDEBAR_TOOLS.map((tool) => {
    let eligibleUsers = 0;
    for (const u of activeFilteredUsers) {
      const eligible = canUserAccessSidebarTool(tool, {
        role: normalizeRole(u.role),
        toolAccess: u.toolAccess,
        hasDirectReports: opts.directReportLeadIds.has(u.id),
      });
      if (eligible) eligibleUsers += 1;
    }

    const visits = perToolVisits.get(tool.key) ?? 0;
    const uniqueUsers = perToolUsers.get(tool.key)?.size ?? 0;
    const adoptionPct = eligibleUsers > 0
      ? Math.min(100, Math.round((uniqueUsers / eligibleUsers) * 100))
      : 0;
    const lastUsedAt = perToolLastUsed.get(tool.key) ?? null;
    const deviceBreakdown = perToolDevices.get(tool.key) ?? {
      desktop: 0,
      mobile: 0,
      tablet: 0,
      unknown: 0,
    };
    const status = classifyToolUsageStatus(visits, uniqueUsers, eligibleUsers);

    return {
      toolKey: tool.key,
      label: tool.label,
      href: tool.href,
      section: tool.section,
      sectionLabel: tool.sectionLabel,
      visits,
      uniqueUsers,
      eligibleUsers,
      adoptionPct,
      lastUsedAt,
      deviceBreakdown,
      status,
    };
  });

  tools.sort((a, b) => (b.visits - a.visits) || (b.uniqueUsers - a.uniqueUsers) || a.label.localeCompare(b.label));

  let activeTools = 0;
  let lowUsageTools = 0;
  let unusedTools = 0;
  let totalVisits = 0;

  for (const t of tools) {
    totalVisits += t.visits;
    if (t.status === 'unused') unusedTools += 1;
    else if (t.status === 'low') lowUsageTools += 1;
    else activeTools += 1;
  }

  return {
    tools,
    summary: {
      totalTools: tools.length,
      activeTools,
      lowUsageTools,
      unusedTools,
      totalVisits,
      totalUniqueUsers: globalUniqueUsers.size,
    },
  };
}
