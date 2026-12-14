import { GATEABLE_TOOLS, isGateableToolKey, type GateableToolKey } from '@/lib/rbac';

export interface ToolAccessCategory {
  key: 'hr_recruiting' | 'operations' | 'marketing_sales';
  label: string;
  heading: string;
  tools: ReadonlyArray<{
    key: GateableToolKey;
    label: string;
  }>;
}

const TOOL_LABEL_BY_KEY = new Map<GateableToolKey, string>(
  GATEABLE_TOOLS.map((t) => [t.key, t.label]),
);

function toolItem(key: GateableToolKey): { key: GateableToolKey; label: string } {
  return { key, label: TOOL_LABEL_BY_KEY.get(key) ?? key };
}

// Canonical category tree for the User Management Tool Access popover.
// Uses only the actual gateable Team Tools from rbac.ts (Workspace tools and
// Attendance are open to all; Admin tools stay strictly admin-only).
export const TOOL_ACCESS_CATEGORIES: readonly ToolAccessCategory[] = [
  {
    key: 'hr_recruiting',
    label: 'HR & Recruiting',
    heading: 'HR & RECRUITING',
    tools: [
      toolItem('onboarding'),
      toolItem('recruiting'),
    ],
  },
  {
    key: 'operations',
    label: 'Operations',
    heading: 'OPERATIONS',
    tools: [
      toolItem('ceo'),
      toolItem('pm'),
    ],
  },
  {
    key: 'marketing_sales',
    label: 'Marketing & Sales',
    heading: 'MARKETING & SALES',
    tools: [
      toolItem('marketing'),
      toolItem('research'),
      toolItem('sales'),
    ],
  },
];

export type TriState = 'unchecked' | 'indeterminate' | 'checked';

export function normalizeToolSelection(selected: readonly string[]): GateableToolKey[] {
  const seen = new Set<GateableToolKey>();
  for (const raw of selected) {
    if (isGateableToolKey(raw)) seen.add(raw);
  }
  return [...seen];
}

export function getCategoryTriState(
  category: ToolAccessCategory,
  selected: ReadonlySet<string>,
): { state: TriState; selectedCount: number; totalCount: number } {
  const totalCount = category.tools.length;
  let selectedCount = 0;
  for (const tool of category.tools) {
    if (selected.has(tool.key)) selectedCount += 1;
  }
  const state: TriState =
    selectedCount === 0
      ? 'unchecked'
      : selectedCount === totalCount
        ? 'checked'
        : 'indeterminate';
  return { state, selectedCount, totalCount };
}

export function toggleCategoryTools(
  category: ToolAccessCategory,
  current: readonly string[],
): GateableToolKey[] {
  const next = new Set<GateableToolKey>(normalizeToolSelection(current));
  const { state } = getCategoryTriState(category, next);
  if (state === 'checked') {
    for (const tool of category.tools) next.delete(tool.key);
  } else {
    for (const tool of category.tools) next.add(tool.key);
  }
  return [...next];
}

export function toggleSingleTool(
  toolKey: GateableToolKey,
  current: readonly string[],
): GateableToolKey[] {
  const next = new Set<GateableToolKey>(normalizeToolSelection(current));
  if (next.has(toolKey)) next.delete(toolKey);
  else next.add(toolKey);
  return [...next];
}

export function filterToolAccessCategories(query: string): ToolAccessCategory[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...TOOL_ACCESS_CATEGORIES];

  const out: ToolAccessCategory[] = [];
  for (const cat of TOOL_ACCESS_CATEGORIES) {
    if (cat.label.toLowerCase().includes(q) || cat.heading.toLowerCase().includes(q)) {
      out.push(cat);
      continue;
    }
    const matchingTools = cat.tools.filter(
      (t) => t.label.toLowerCase().includes(q) || t.key.toLowerCase().includes(q),
    );
    if (matchingTools.length > 0) {
      out.push({ ...cat, tools: matchingTools });
    }
  }
  return out;
}

/**
 * Concise table-cell / pill summary without "1 Tool:" prefixes.
 * - All tools in a category selected -> category label (e.g. "HR & Recruiting")
 * - Partial tools in a category selected -> individual tool labels (e.g. "Marketing")
 */
export function summarizeToolAccess(selected: readonly string[]): string[] {
  const set = new Set<string>(normalizeToolSelection(selected));
  if (set.size === 0) return [];

  const tokens: string[] = [];
  const accounted = new Set<string>();

  for (const cat of TOOL_ACCESS_CATEGORIES) {
    const { state } = getCategoryTriState(cat, set);
    if (state === 'checked') {
      tokens.push(cat.label);
      for (const tool of cat.tools) accounted.add(tool.key);
    } else if (state === 'indeterminate') {
      for (const tool of cat.tools) {
        if (set.has(tool.key)) {
          tokens.push(tool.label);
          accounted.add(tool.key);
        }
      }
    }
  }

  // Fallback for any gateable tool not yet placed in a category.
  for (const key of set) {
    if (!accounted.has(key) && isGateableToolKey(key)) {
      tokens.push(TOOL_LABEL_BY_KEY.get(key) ?? key);
    }
  }

  return tokens;
}

export function formatToolAccessSummary(selected: readonly string[]): string {
  const tokens = summarizeToolAccess(selected);
  return tokens.length > 0 ? tokens.join(', ') : 'None';
}

export function getToolDisplayLabel(toolKey: string): string {
  return isGateableToolKey(toolKey) ? (TOOL_LABEL_BY_KEY.get(toolKey) ?? toolKey) : toolKey;
}
