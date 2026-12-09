'use client';

import { useEffect, useMemo, useState } from 'react';
import { BarChart3, Download, Info, Loader2 } from 'lucide-react';
import { roleLabel, type AppRole } from '@/lib/rbac';
import { formatManilaDateTime, formatRelativeTime } from '@/lib/activity';
import { downloadTextFile, exportDateSuffix, rowsToCsv } from '@/lib/export-utils';
import { SIDEBAR_SECTION_LABELS, type SidebarSection } from '@/lib/tool-catalog';
import type { ToolUsageRow, ToolUsageStatus, ToolUsageSummary } from '@/lib/tool-usage';

type DaysPreset = '7' | '14' | '30' | '90' | 'custom';

interface ToolUsageApiResponse {
  range?: { from: string; to: string; days: number };
  summary?: ToolUsageSummary;
  tools?: ToolUsageRow[];
  roles?: AppRole[];
  teams?: string[];
  migrationRequired?: boolean;
  error?: string;
}

const STATUS_BADGES: Record<ToolUsageStatus, { label: string; cls: string }> = {
  high:    { label: 'High',    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  healthy: { label: 'Healthy', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  low:     { label: 'Low',     cls: 'bg-amber-50 text-amber-700 border-amber-200' },
  unused:  { label: 'Unused',  cls: 'bg-(--rs-neutral-grey-100) text-(--rs-neutral-grey-600) border-(--rs-neutral-grey-200)' },
};

function formatDevices(b: ToolUsageRow['deviceBreakdown']): string {
  const parts: string[] = [];
  if (b.desktop > 0) parts.push(`Desktop: ${b.desktop}`);
  if (b.mobile > 0) parts.push(`Mobile: ${b.mobile}`);
  if (b.tablet > 0) parts.push(`Tablet: ${b.tablet}`);
  if (b.unknown > 0) parts.push(`Other: ${b.unknown}`);
  return parts.length > 0 ? parts.join(' · ') : '—';
}

export function ToolUtilizationPanel() {
  const [daysPreset, setDaysPreset] = useState<DaysPreset>('30');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [sectionFilter, setSectionFilter] = useState<'' | SidebarSection>('');
  const [roleFilter, setRoleFilter] = useState('');
  const [teamFilter, setTeamFilter] = useState('');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [data, setData] = useState<ToolUsageApiResponse | null>(null);

  const customIncomplete = daysPreset === 'custom' && (!fromDate || !toDate);
  const customInvalid = daysPreset === 'custom' && Boolean(fromDate && toDate && fromDate > toDate);

  useEffect(() => {
    if (customIncomplete || customInvalid) return;

    let cancelled = false;
    const params = new URLSearchParams();
    if (daysPreset === 'custom') {
      params.set('from', fromDate);
      params.set('to', toDate);
    } else {
      params.set('days', daysPreset);
    }
    if (roleFilter) params.set('role', roleFilter);
    if (teamFilter) params.set('team', teamFilter);

    const load = async () => {
      setLoading(true);
      setError('');
      try {
        const res = await fetch(`/api/admin/tool-usage?${params.toString()}`);
        const json = (await res.json()) as ToolUsageApiResponse;
        if (cancelled) return;
        if (!res.ok || json.error) {
          setError(json.error ?? 'Failed to load tool utilization.');
          setData(null);
          return;
        }
        setData(json);
      } catch {
        if (!cancelled) setError('Failed to load tool utilization.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };

    void load();
    return () => { cancelled = true; };
  }, [daysPreset, fromDate, toDate, roleFilter, teamFilter, customIncomplete, customInvalid]);

  const isLoading = !customIncomplete && !customInvalid && loading;
  const displayError = customInvalid ? 'Start date must be on or before end date.' : error;

  const visibleTools = useMemo(() => {
    if (customInvalid) return [];
    const list = data?.tools ?? [];
    if (!sectionFilter) return list;
    return list.filter((t) => t.section === sectionFilter);
  }, [data?.tools, sectionFilter, customInvalid]);

  const summary = data?.summary ?? {
    totalTools: 22,
    activeTools: 0,
    lowUsageTools: 0,
    unusedTools: 0,
    totalVisits: 0,
    totalUniqueUsers: 0,
  };
  const roles = data?.roles ?? [];
  const teams = data?.teams ?? [];

  const hasFilters = Boolean(
    daysPreset !== '30' || sectionFilter || roleFilter || teamFilter,
  );

  const clearFilters = () => {
    setDaysPreset('30');
    setFromDate('');
    setToDate('');
    setSectionFilter('');
    setRoleFilter('');
    setTeamFilter('');
  };

  const handleExportCsv = () => {
    if (visibleTools.length === 0) return;
    const rows = visibleTools.map((t) => ({
      section: t.sectionLabel,
      tool: t.label,
      path: t.href,
      visits: t.visits,
      unique_users: t.uniqueUsers,
      eligible_users: t.eligibleUsers,
      adoption_pct: `${t.adoptionPct}%`,
      desktop_visits: t.deviceBreakdown.desktop,
      mobile_visits: t.deviceBreakdown.mobile,
      tablet_visits: t.deviceBreakdown.tablet,
      last_used_pht: t.lastUsedAt ? formatManilaDateTime(t.lastUsedAt) : 'Never',
      status: STATUS_BADGES[t.status].label,
    }));
    downloadTextFile(
      rowsToCsv(rows),
      `rs-portal-tool-usage-${exportDateSuffix()}.csv`,
      'text/csv',
    );
  };

  const selectCls = 'rounded-md border border-(--rs-neutral-grey-200) bg-white px-2.5 py-1.5 text-sm text-(--rs-neutral-grey-700) focus:outline-none focus:border-(--rs-primary-500) focus:ring-2 focus:ring-(--rs-primary-100)';

  return (
    <div className="space-y-4">
      {/* Filter bar */}
      <div className="flex flex-wrap items-center gap-2 rounded-xl border border-(--rs-neutral-grey-200) bg-white p-3">
        <select
          aria-label="Date range"
          value={daysPreset}
          onChange={(e) => setDaysPreset(e.target.value as DaysPreset)}
          className={selectCls}
        >
          <option value="7">Last 7 days</option>
          <option value="14">Last 14 days</option>
          <option value="30">Last 30 days</option>
          <option value="90">Last 90 days</option>
          <option value="custom">Custom range</option>
        </select>

        {daysPreset === 'custom' && (
          <div className="flex flex-wrap items-center gap-1.5">
            <input
              type="date"
              aria-label="From date"
              value={fromDate}
              onChange={(e) => setFromDate(e.target.value)}
              className={selectCls}
            />
            <span className="text-xs text-(--rs-neutral-grey-400)">to</span>
            <input
              type="date"
              aria-label="To date"
              value={toDate}
              onChange={(e) => setToDate(e.target.value)}
              className={selectCls}
            />
          </div>
        )}

        <select
          aria-label="Filter by sidebar section"
          value={sectionFilter}
          onChange={(e) => setSectionFilter(e.target.value as '' | SidebarSection)}
          className={selectCls}
        >
          <option value="">All sections</option>
          {(Object.entries(SIDEBAR_SECTION_LABELS) as Array<[SidebarSection, string]>).map(([k, lbl]) => (
            <option key={k} value={k}>{lbl}</option>
          ))}
        </select>

        <select
          aria-label="Filter by role"
          value={roleFilter}
          onChange={(e) => setRoleFilter(e.target.value)}
          className={selectCls}
        >
          <option value="">All roles</option>
          {roles.map((r) => (
            <option key={r} value={r}>{roleLabel(r)}</option>
          ))}
        </select>

        <select
          aria-label="Filter by team"
          value={teamFilter}
          onChange={(e) => setTeamFilter(e.target.value)}
          className={selectCls}
        >
          <option value="">All teams</option>
          {teams.map((t) => (
            <option key={t} value={t}>{t}</option>
          ))}
        </select>

        {hasFilters && (
          <button
            type="button"
            onClick={clearFilters}
            className="text-xs font-medium text-(--rs-primary-600) hover:underline px-1.5 py-1"
          >
            Clear
          </button>
        )}

        <div className="ml-auto flex items-center gap-2">
          {data?.range && (
            <span className="hidden sm:inline text-xs text-(--rs-neutral-grey-400)">
              {data.range.from} to {data.range.to} ({summary.totalVisits} visits)
            </span>
          )}
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={isLoading || visibleTools.length === 0}
            className="inline-flex items-center gap-1.5 rounded-md border border-(--rs-neutral-grey-200) bg-white px-2.5 py-1.5 text-xs font-medium text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50) disabled:opacity-50 disabled:cursor-not-allowed"
          >
            <Download className="h-3.5 w-3.5" aria-hidden />
            Export CSV
          </button>
        </div>
      </div>

      {/* Summary cards */}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <div className="rounded-xl border border-(--rs-neutral-grey-200) bg-white p-4">
          <p className="text-xs font-medium text-(--rs-neutral-grey-500)">Total Tools</p>
          <p className="mt-1 text-2xl font-bold text-(--rs-neutral-grey-900) tabular-nums">{summary.totalTools}</p>
        </div>
        <div className="rounded-xl border border-(--rs-neutral-grey-200) bg-white p-4">
          <p className="text-xs font-medium text-(--rs-neutral-grey-500)">Active (5+ visits)</p>
          <p className="mt-1 text-2xl font-bold text-emerald-700 tabular-nums">{summary.activeTools}</p>
        </div>
        <div className="rounded-xl border border-(--rs-neutral-grey-200) bg-white p-4">
          <p className="text-xs font-medium text-(--rs-neutral-grey-500)">Low Usage (&lt;5 visits)</p>
          <p className="mt-1 text-2xl font-bold text-amber-700 tabular-nums">{summary.lowUsageTools}</p>
        </div>
        <div className="rounded-xl border border-(--rs-neutral-grey-200) bg-white p-4">
          <p className="text-xs font-medium text-(--rs-neutral-grey-500)">Unused (0 visits)</p>
          <p className="mt-1 text-2xl font-bold text-(--rs-neutral-grey-700) tabular-nums">{summary.unusedTools}</p>
        </div>
      </div>

      {data?.migrationRequired && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800">
          <Info className="h-4 w-4 shrink-0 mt-0.5" aria-hidden />
          <div>
            <p className="font-medium">Telemetry migration pending</p>
            <p className="text-xs text-amber-700 mt-0.5">
              Apply <code className="font-mono">drizzle/0024_activity_and_tool_analytics.sql</code> to start recording per-tool visits. Counts display as 0 until then.
            </p>
          </div>
        </div>
      )}

      {isLoading ? (
        <div className="flex items-center gap-2 py-8 text-(--rs-neutral-grey-500)">
          <Loader2 className="h-4 w-4 animate-spin" />
          <span className="text-sm">Loading tool utilization…</span>
        </div>
      ) : displayError ? (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{displayError}</div>
      ) : visibleTools.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-(--rs-neutral-grey-200) py-12 text-(--rs-neutral-grey-400)">
          <BarChart3 className="h-6 w-6" />
          <p className="text-sm">No tools match this filter.</p>
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-(--rs-neutral-grey-200) bg-white">
          <table className="min-w-full divide-y divide-(--rs-neutral-grey-200) text-sm">
            <thead className="bg-(--rs-neutral-grey-50) text-left text-xs font-semibold uppercase tracking-wider text-(--rs-neutral-grey-500)">
              <tr>
                <th className="px-4 py-3">Section</th>
                <th className="px-4 py-3">Tool</th>
                <th className="px-4 py-3 text-right">Visits</th>
                <th className="px-4 py-3 text-right">Unique Users</th>
                <th className="px-4 py-3">Devices</th>
                <th className="px-4 py-3">Last Used</th>
                <th className="px-4 py-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-(--rs-neutral-grey-100)">
              {visibleTools.map((tool) => {
                const badge = STATUS_BADGES[tool.status];
                return (
                  <tr key={tool.toolKey} className="hover:bg-(--rs-neutral-grey-50)">
                    <td className="px-4 py-3 text-xs font-medium text-(--rs-neutral-grey-500) whitespace-nowrap">
                      {tool.sectionLabel}
                    </td>
                    <td className="px-4 py-3">
                      <div className="font-medium text-(--rs-neutral-grey-900)">{tool.label}</div>
                      <div className="text-[11px] font-mono text-(--rs-neutral-grey-400)">{tool.href}</div>
                    </td>
                    <td className="px-4 py-3 text-right font-semibold tabular-nums text-(--rs-neutral-grey-900)">
                      {tool.visits}
                    </td>
                    <td className="px-4 py-3 text-right tabular-nums text-(--rs-neutral-grey-700) whitespace-nowrap">
                      {tool.uniqueUsers} / {tool.eligibleUsers}
                      <span className="ml-1.5 text-xs text-(--rs-neutral-grey-400)">({tool.adoptionPct}%)</span>
                    </td>
                    <td className="px-4 py-3 text-xs text-(--rs-neutral-grey-600) whitespace-nowrap">
                      {formatDevices(tool.deviceBreakdown)}
                    </td>
                    <td
                      className="px-4 py-3 text-xs text-(--rs-neutral-grey-500) whitespace-nowrap"
                      title={tool.lastUsedAt ? formatManilaDateTime(tool.lastUsedAt) : undefined}
                    >
                      {tool.lastUsedAt ? formatRelativeTime(tool.lastUsedAt) : 'Never'}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${badge.cls}`}>
                        {badge.label}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
