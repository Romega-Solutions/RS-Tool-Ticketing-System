import { canAccessAdmin, canSeeTimeApprovals, hasToolAccess, type AppRole, type GateableToolKey } from '@/lib/rbac';

export type SidebarSection = 'workspace' | 'team_tools' | 'admin';

export interface SidebarToolDefinition {
  key: string;
  label: string;
  href: string;
  section: SidebarSection;
  sectionLabel: string;
  matchPrefixes: readonly string[];
  gateKey?: GateableToolKey;
  requiresDirectReportsOrAdmin?: boolean;
  adminOnly?: boolean;
}

export const SIDEBAR_SECTION_LABELS: Record<SidebarSection, string> = {
  workspace: 'Workspace',
  team_tools: 'Team Tools',
  admin: 'Admin',
};

// Canonical catalog of all 22 links in src/components/app-sidebar.tsx.
export const SIDEBAR_TOOLS: readonly SidebarToolDefinition[] = [
  // Workspace (7)
  {
    key: 'dashboard',
    label: 'Dashboard',
    href: '/dashboard',
    section: 'workspace',
    sectionLabel: 'Workspace',
    matchPrefixes: ['/dashboard'],
  },
  {
    key: 'learning',
    label: 'Learning',
    href: '/learning',
    section: 'workspace',
    sectionLabel: 'Workspace',
    matchPrefixes: ['/learning'],
  },
  {
    key: 'my-tasks',
    label: 'My Tasks',
    href: '/my-tasks',
    section: 'workspace',
    sectionLabel: 'Workspace',
    matchPrefixes: ['/my-tasks'],
  },
  {
    key: 'my-time',
    label: 'My Time',
    href: '/my-time',
    section: 'workspace',
    sectionLabel: 'Workspace',
    matchPrefixes: ['/my-time'],
  },
  {
    key: 'projects',
    label: 'Projects',
    href: '/projects',
    section: 'workspace',
    sectionLabel: 'Workspace',
    matchPrefixes: ['/projects'],
  },
  {
    key: 'tools',
    label: 'Tools',
    href: '/tools',
    section: 'workspace',
    sectionLabel: 'Workspace',
    matchPrefixes: ['/tools'],
  },
  {
    key: 'weekly-reports',
    label: 'Weekly Reports',
    href: '/weekly-report',
    section: 'workspace',
    sectionLabel: 'Workspace',
    matchPrefixes: ['/weekly-report'],
  },

  // Team Tools (9)
  {
    key: 'attendance',
    label: 'Attendance',
    href: '/attendance',
    section: 'team_tools',
    sectionLabel: 'Team Tools',
    matchPrefixes: ['/attendance'],
  },
  {
    key: 'briefing',
    label: 'Briefing',
    href: '/ceo/briefing',
    section: 'team_tools',
    sectionLabel: 'Team Tools',
    matchPrefixes: ['/ceo'],
    gateKey: 'ceo',
  },
  {
    key: 'marketing',
    label: 'Marketing',
    href: '/marketing/content',
    section: 'team_tools',
    sectionLabel: 'Team Tools',
    matchPrefixes: ['/marketing'],
    gateKey: 'marketing',
  },
  {
    key: 'onboarding',
    label: 'Onboarding',
    href: '/onboarders',
    section: 'team_tools',
    sectionLabel: 'Team Tools',
    matchPrefixes: ['/onboarders'],
    gateKey: 'onboarding',
  },
  {
    key: 'pm',
    label: 'PM',
    href: '/pm/status-drafter',
    section: 'team_tools',
    sectionLabel: 'Team Tools',
    matchPrefixes: ['/pm'],
    gateKey: 'pm',
  },
  {
    key: 'recruiting',
    label: 'Recruiting',
    href: '/recruiting/candidates',
    section: 'team_tools',
    sectionLabel: 'Team Tools',
    matchPrefixes: ['/recruiting'],
    gateKey: 'recruiting',
  },
  {
    key: 'research',
    label: 'Research',
    href: '/research',
    section: 'team_tools',
    sectionLabel: 'Team Tools',
    matchPrefixes: ['/research'],
    gateKey: 'research',
  },
  {
    key: 'sales',
    label: 'Sales',
    href: '/sales/leads',
    section: 'team_tools',
    sectionLabel: 'Team Tools',
    matchPrefixes: ['/sales'],
    gateKey: 'sales',
  },
  {
    key: 'time-approvals',
    label: 'Time Approvals',
    href: '/attendance/requests',
    section: 'team_tools',
    sectionLabel: 'Team Tools',
    matchPrefixes: ['/attendance/requests'],
    requiresDirectReportsOrAdmin: true,
  },

  // Admin (6)
  {
    key: 'admin-broadcasts',
    label: 'Broadcasts',
    href: '/admin/broadcasts',
    section: 'admin',
    sectionLabel: 'Admin',
    matchPrefixes: ['/admin/broadcasts'],
    adminOnly: true,
  },
  {
    key: 'admin-learning',
    label: 'Manage Learning',
    href: '/admin/learning',
    section: 'admin',
    sectionLabel: 'Admin',
    matchPrefixes: ['/admin/learning'],
    adminOnly: true,
  },
  {
    key: 'admin-overtime',
    label: 'Overtime',
    href: '/admin/overtime',
    section: 'admin',
    sectionLabel: 'Admin',
    matchPrefixes: ['/admin/overtime'],
    adminOnly: true,
  },
  {
    key: 'admin-presence-pings',
    label: 'Ping Records',
    href: '/admin/presence-pings',
    section: 'admin',
    sectionLabel: 'Admin',
    matchPrefixes: ['/admin/presence-pings'],
    adminOnly: true,
  },
  {
    key: 'admin-rates',
    label: 'Rates',
    href: '/rates',
    section: 'admin',
    sectionLabel: 'Admin',
    matchPrefixes: ['/rates'],
    adminOnly: true,
  },
  {
    key: 'admin-users',
    label: 'Users',
    href: '/admin/users',
    section: 'admin',
    sectionLabel: 'Admin',
    matchPrefixes: ['/admin/users'],
    adminOnly: true,
  },
];

// Sort match rules longest prefix first so /attendance/requests resolves to
// time-approvals before /attendance resolves to attendance.
const MATCH_RULES: Array<{ prefix: string; tool: SidebarToolDefinition }> = SIDEBAR_TOOLS
  .flatMap((tool) => tool.matchPrefixes.map((prefix) => ({ prefix, tool })))
  .sort((a, b) => b.prefix.length - a.prefix.length);

export function normalizeSidebarPath(rawPath: string): string {
  const withoutHash = rawPath.split('#')[0] ?? '';
  const withoutQuery = withoutHash.split('?')[0] ?? '';
  const trimmed = withoutQuery.trim();
  if (!trimmed.startsWith('/')) return '';
  if (trimmed.length > 1 && trimmed.endsWith('/')) return trimmed.slice(0, -1);
  return trimmed;
}

export function resolveSidebarToolFromPath(pathname: string): SidebarToolDefinition | null {
  const normalized = normalizeSidebarPath(pathname);
  if (!normalized) return null;
  for (const rule of MATCH_RULES) {
    if (normalized === rule.prefix || normalized.startsWith(`${rule.prefix}/`)) {
      return rule.tool;
    }
  }
  return null;
}

export function canUserAccessSidebarTool(
  tool: SidebarToolDefinition,
  user: { role: AppRole; toolAccess: string[]; hasDirectReports: boolean },
): boolean {
  if (tool.adminOnly) return canAccessAdmin(user.role);
  if (tool.requiresDirectReportsOrAdmin) return canSeeTimeApprovals(user.role, user.hasDirectReports);
  if (tool.gateKey) return hasToolAccess(tool.gateKey, user.role, user.toolAccess);
  return true;
}

const FIFTEEN_MINUTES_MS = 15 * 60 * 1000;

export function toolUsageWindowBucket(now: Date = new Date()): string {
  const flooredMs = Math.floor(now.getTime() / FIFTEEN_MINUTES_MS) * FIFTEEN_MINUTES_MS;
  return new Date(flooredMs).toISOString();
}
