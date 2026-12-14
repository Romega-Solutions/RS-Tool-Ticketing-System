import { describe, it, expect } from 'vitest';
import { GATEABLE_TOOL_KEYS } from '@/lib/rbac';
import {
  TOOL_ACCESS_CATEGORIES,
  filterToolAccessCategories,
  formatToolAccessSummary,
  getCategoryTriState,
  summarizeToolAccess,
  toggleCategoryTools,
  toggleSingleTool,
} from '@/lib/tool-access-groups';
import { formatPhtRange12h } from '@/lib/schedule';
import {
  PROFILE_COLUMNS,
  WORK_PROFILE_COLUMNS,
  DEFAULT_VISIBLE_COLS,
} from '@/components/user-management-table';

describe('tool-access-groups', () => {
  it('covers every gateable tool key from rbac.ts with no duplicates', () => {
    const keys = TOOL_ACCESS_CATEGORIES.flatMap((c) => c.tools.map((t) => t.key));
    expect(new Set(keys).size).toBe(keys.length);
    expect([...keys].sort()).toEqual([...GATEABLE_TOOL_KEYS].sort());
  });

  it('computes tri-state accurately for unchecked, indeterminate, and checked categories', () => {
    const marketingSales = TOOL_ACCESS_CATEGORIES.find((c) => c.key === 'marketing_sales')!;
    expect(getCategoryTriState(marketingSales, new Set())).toEqual({
      state: 'unchecked',
      selectedCount: 0,
      totalCount: 3,
    });
    expect(getCategoryTriState(marketingSales, new Set(['marketing']))).toEqual({
      state: 'indeterminate',
      selectedCount: 1,
      totalCount: 3,
    });
    expect(getCategoryTriState(marketingSales, new Set(['marketing', 'research', 'sales']))).toEqual({
      state: 'checked',
      selectedCount: 3,
      totalCount: 3,
    });
  });

  it('toggles all tools in a category cleanly from unchecked, indeterminate, and checked states', () => {
    const hr = TOOL_ACCESS_CATEGORIES.find((c) => c.key === 'hr_recruiting')!;
    // Unchecked -> selects all in category
    expect(toggleCategoryTools(hr, ['marketing']).sort()).toEqual(['marketing', 'onboarding', 'recruiting']);
    // Indeterminate -> selects remaining in category
    expect(toggleCategoryTools(hr, ['onboarding']).sort()).toEqual(['onboarding', 'recruiting']);
    // Checked -> deselects all in category while preserving others
    expect(toggleCategoryTools(hr, ['onboarding', 'recruiting', 'sales'])).toEqual(['sales']);
  });

  it('toggles a single tool on and off', () => {
    expect(toggleSingleTool('marketing', [])).toEqual(['marketing']);
    expect(toggleSingleTool('marketing', ['marketing', 'sales'])).toEqual(['sales']);
  });

  it('filters categories and child tools by search query', () => {
    const byTool = filterToolAccessCategories('ats');
    expect(byTool).toHaveLength(1);
    expect(byTool[0].key).toBe('hr_recruiting');
    expect(byTool[0].tools.map((t) => t.key)).toEqual(['recruiting']);

    const byCategory = filterToolAccessCategories('operations');
    expect(byCategory).toHaveLength(1);
    expect(byCategory[0].tools.map((t) => t.key)).toEqual(['ceo', 'pm']);

    expect(filterToolAccessCategories('nonexistent-xyz')).toEqual([]);
  });

  it('formats concise table cell summaries without a "Tools" prefix', () => {
    expect(formatToolAccessSummary([])).toBe('None');
    expect(formatToolAccessSummary(['marketing'])).toBe('Marketing');
    expect(formatToolAccessSummary(['onboarding'])).toBe('Onboarding');
    // Full category selected -> collapses to category name
    expect(formatToolAccessSummary(['onboarding', 'recruiting'])).toBe('HR & Recruiting');
    // Mixed full category + individual tool
    expect(summarizeToolAccess(['onboarding', 'recruiting', 'marketing'])).toEqual([
      'HR & Recruiting',
      'Marketing',
    ]);
    expect(formatToolAccessSummary(['onboarding', 'recruiting', 'marketing'])).toBe('HR & Recruiting, Marketing');
  });
});

describe('formatPhtRange12h', () => {
  it('formats 24h PHT ranges into 12-hour strings with PHT suffix', () => {
    expect(formatPhtRange12h('20:30', '00:30')).toBe('08:30 PM - 12:30 AM PHT');
    expect(formatPhtRange12h('09:00', '18:00')).toBe('09:00 AM - 06:00 PM PHT');
    expect(formatPhtRange12h('12:00', '13:15')).toBe('12:00 PM - 01:15 PM PHT');
    expect(formatPhtRange12h(null, '18:00')).toBe('');
  });
});

describe('UserManagementTable Columns dropdown configuration', () => {
  it('keeps PROFILE and WORK PROFILE groups strictly alphabetical', () => {
    const profileLabels = PROFILE_COLUMNS.map((c) => c.label);
    const workLabels = WORK_PROFILE_COLUMNS.map((c) => c.label);
    expect(profileLabels).toEqual([...profileLabels].sort((a, b) => a.localeCompare(b)));
    expect(workLabels).toEqual([...workLabels].sort((a, b) => a.localeCompare(b)));
    expect(profileLabels).toEqual(['Date of Birth', 'Email', 'File', 'Location', 'Member Code']);
    expect(workLabels).toEqual([
      'AI API',
      'Approved Hours',
      'Department',
      'End Date',
      'Hourly Rate',
      'Reports To',
      'Role',
      'Schedule',
      'Start Date',
      'Status',
      'Tool Access',
    ]);
  });

  it('defaults to the 7 expected WORK PROFILE columns', () => {
    expect([...DEFAULT_VISIBLE_COLS].sort()).toEqual([
      'approvedHoursPerWeek',
      'endDate',
      'isActive',
      'role',
      'schedule',
      'team',
      'toolAccess',
    ]);
  });
});
