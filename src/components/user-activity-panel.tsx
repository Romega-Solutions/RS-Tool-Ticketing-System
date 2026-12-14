'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  Loader2, CheckSquare, FileText, Clock, CalendarCheck, BellRing, ShieldCheck,
  Activity as ActivityIcon, Search, Users as UsersIcon, ChevronDown,
  LogIn, LogOut, MessageSquare, Download, MapPin, Monitor, Smartphone, Tablet, Globe,
} from 'lucide-react';
import { roleLabel, type AppRole } from '@/lib/rbac';
import {
  formatRelativeTime,
  formatManilaDateTime,
  formatManilaShortDateTime,
  type ActivityChange,
  type ActivityType,
} from '@/lib/activity';
import { addDaysYmd, phtToday } from '@/lib/pht';
import { downloadTextFile, exportDateSuffix, rowsToCsv } from '@/lib/export-utils';
import {
  formatBrowserOs,
  formatDeviceLabel,
  formatDeviceSummary,
  type DeviceType,
} from '@/lib/request-telemetry';
import type { UserRow } from '@/components/user-management-table';

interface ActivityItem {
  id: string;
  userId: number;
  userName: string;
  role: AppRole;
  team: string | null;
  type: ActivityType;
  description: string;
  at: string;
  targetUserId?: number | null;
  targetUserName?: string | null;
  changes?: ActivityChange[];
  workItem?: string | null;
  project?: string | null;
  projectId?: number | null;
  commentExcerpt?: string | null;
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

type DatePreset = 'all' | 'today' | '7d' | '30d' | 'month' | 'custom';

const DATE_PRESETS: ReadonlyArray<{ value: DatePreset; label: string }> = [
  { value: 'all', label: 'All recent' },
  { value: 'today', label: 'Today' },
  { value: '7d', label: 'Last 7 days' },
  { value: '30d', label: 'Last 30 days' },
  { value: 'month', label: 'This month' },
  { value: 'custom', label: 'Custom dates' },
];

const TYPE_OPTIONS: ReadonlyArray<{ value: '' | ActivityType; label: string }> = [
  { value: '', label: 'All activity' },
  { value: 'session', label: 'Sign in / out' },
  { value: 'comment', label: 'Comments' },
  { value: 'ticket', label: 'Tasks' },
  { value: 'report', label: 'Weekly reports' },
  { value: 'clock', label: 'Clock in / out' },
  { value: 'attendance', label: 'Attendance' },
  { value: 'ping', label: 'Live pings' },
  { value: 'admin', label: 'Admin actions' },
];

const TYPE_META: Record<ActivityType, { icon: typeof Clock; tint: string }> = {
  session:    { icon: LogIn,         tint: 'bg-sky-50 text-sky-600' },
  comment:    { icon: MessageSquare, tint: 'bg-indigo-50 text-indigo-600' },
  ticket:     { icon: CheckSquare,   tint: 'bg-(--rs-primary-50) text-(--rs-primary-600)' },
  report:     { icon: FileText,      tint: 'bg-amber-50 text-amber-600' },
  clock:      { icon: Clock,         tint: 'bg-emerald-50 text-emerald-600' },
  attendance: { icon: CalendarCheck, tint: 'bg-violet-50 text-violet-600' },
  ping:       { icon: BellRing,      tint: 'bg-rose-50 text-rose-600' },
  admin:      { icon: ShieldCheck,   tint: 'bg-(--rs-neutral-grey-100) text-(--rs-neutral-grey-700)' },
};

function presetRange(preset: Exclude<DatePreset, 'all' | 'custom'>): { from: string; to: string } {
  const today = phtToday();
  switch (preset) {
    case 'today':
      return { from: today, to: today };
    case '7d':
      return { from: addDaysYmd(today, -6), to: today };
    case '30d':
      return { from: addDaysYmd(today, -29), to: today };
    case 'month':
      return { from: `${today.slice(0, 8)}01`, to: today };
  }
}

// "Duane Vargas changed a user's role (Admin → Intern)": the description
// reads as a sentence after the actor's name.
function afterName(description: string): string {
  return description.charAt(0).toLowerCase() + description.slice(1);
}

function ChangeValue({ value }: { value: string | null }) {
  return value == null
    ? <span className="text-(--rs-neutral-grey-400)">—</span>
    : <span className="break-words [overflow-wrap:anywhere]">{value}</span>;
}

function DeviceIcon({ deviceType }: { deviceType?: DeviceType }) {
  if (deviceType === 'mobile') return <Smartphone className="h-3 w-3" aria-hidden />;
  if (deviceType === 'tablet') return <Tablet className="h-3 w-3" aria-hidden />;
  return <Monitor className="h-3 w-3" aria-hidden />;
}

function ActivityRow({ item, selectedUserId }: { item: ActivityItem; selectedUserId: number | null }) {
  const [open, setOpen] = useState(false);
  const isLogout = item.type === 'session' && item.sessionEvent === 'logout';
  const meta = isLogout
    ? { icon: LogOut, tint: 'bg-slate-100 text-slate-600' }
    : TYPE_META[item.type];
  const Icon = meta.icon;
  const detailsId = `activity-details-${item.id}`;
  // In one person's view, hide their own name on their own actions but name
  // whoever acted on them.
  const showActor = selectedUserId == null || item.userId !== selectedUserId;
  const changes = item.type === 'comment' && item.commentExcerpt
    ? (item.changes ?? []).filter((c) => c.field !== 'comment')
    : (item.changes ?? []);
  const hasTelemetry = item.type === 'session' || item.type === 'clock';
  const deviceSummary = hasTelemetry
    ? formatDeviceSummary({ deviceType: item.deviceType, browser: item.browser, os: item.os })
    : null;
  const browserOs = hasTelemetry
    ? formatBrowserOs({ browser: item.browser, os: item.os })
    : null;
  const clockSourceBadge = item.type === 'clock' && item.clockSource === 'auto'
    ? 'Auto clock-out'
    : item.type === 'clock' && item.clockSource === 'admin'
      ? (item.clockActorName ? `Forced by ${item.clockActorName}` : 'Forced by Admin')
      : null;

  return (
    <li>
      <button
        type="button"
        onClick={() => setOpen(o => !o)}
        aria-expanded={open}
        aria-controls={detailsId}
        className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-(--rs-neutral-grey-50) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--rs-primary-300)"
      >
        <span className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${meta.tint}`}>
          <Icon className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm text-(--rs-neutral-grey-800)">
            {showActor
              ? <><span className="font-semibold text-(--rs-neutral-grey-900)">{item.userName}</span> {afterName(item.description)}</>
              : item.description}
          </p>
          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-(--rs-neutral-grey-400)">
            {selectedUserId == null && (
              <>
                <span className="rounded bg-(--rs-neutral-grey-100) px-1.5 py-0.5 font-medium text-(--rs-neutral-grey-600)">
                  {roleLabel(item.role)}
                </span>
                {item.team && (
                  <span className="rounded bg-(--rs-neutral-grey-100) px-1.5 py-0.5 font-medium text-(--rs-neutral-grey-600)">
                    {item.team}
                  </span>
                )}
              </>
            )}
            {hasTelemetry && item.location && (
              <span className="inline-flex items-center gap-1 rounded bg-sky-50 px-1.5 py-0.5 font-medium text-sky-700">
                <MapPin className="h-3 w-3" aria-hidden />
                {item.location}
              </span>
            )}
            {hasTelemetry && deviceSummary && (
              <span className="inline-flex items-center gap-1 rounded bg-(--rs-neutral-grey-100) px-1.5 py-0.5 font-medium text-(--rs-neutral-grey-600)">
                <DeviceIcon deviceType={item.deviceType} />
                {deviceSummary}
              </span>
            )}
            {hasTelemetry && item.ip && (
              <span className="inline-flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 font-mono font-medium text-slate-700">
                <Globe className="h-3 w-3" aria-hidden />
                {item.ip}
              </span>
            )}
            {clockSourceBadge && (
              <span className="rounded bg-amber-50 px-1.5 py-0.5 font-medium text-amber-700">
                {clockSourceBadge}
              </span>
            )}
            {item.type === 'comment' && item.project && (
              <span className="rounded bg-indigo-50 px-1.5 py-0.5 font-medium text-indigo-700">
                {item.project}
              </span>
            )}
          </div>
        </div>
        <div className="shrink-0 text-right tabular-nums" title={formatManilaDateTime(item.at)}>
          <span className="block text-xs font-medium text-(--rs-neutral-grey-700)">
            {formatManilaShortDateTime(item.at)}
          </span>
          <span className="block text-[11px] text-(--rs-neutral-grey-400)">
            {formatRelativeTime(item.at)}
          </span>
        </div>
        <ChevronDown className={`h-4 w-4 shrink-0 text-(--rs-neutral-grey-400) transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>
      {open && (
        <div id={detailsId} className="border-t border-(--rs-neutral-grey-100) bg-(--rs-neutral-grey-50) px-4 py-3 pl-16 text-xs text-(--rs-neutral-grey-700)">
          <dl className="grid grid-cols-[7rem_1fr] gap-x-3 gap-y-1">
            <dt className="text-(--rs-neutral-grey-500)">Actor</dt>
            <dd>{item.userName}</dd>
            {item.type === 'session' && (
              <>
                <dt className="text-(--rs-neutral-grey-500)">Event</dt>
                <dd>{item.sessionEvent === 'logout' ? 'Signed out' : 'Signed in'}</dd>
              </>
            )}
            {item.type === 'clock' && (
              <>
                <dt className="text-(--rs-neutral-grey-500)">{clockSourceBadge ? 'Source' : 'Event'}</dt>
                <dd>{clockSourceBadge ?? (item.clockEvent === 'out' ? 'Clocked out' : 'Clocked in')}</dd>
              </>
            )}
            {hasTelemetry && (
              <>
                {item.ip && (
                  <>
                    <dt className="text-(--rs-neutral-grey-500)">IP</dt>
                    <dd className="font-mono">{item.ip}</dd>
                  </>
                )}
                {item.location && (
                  <>
                    <dt className="text-(--rs-neutral-grey-500)">Location</dt>
                    <dd>{item.location}</dd>
                  </>
                )}
                {item.deviceType && (
                  <>
                    <dt className="text-(--rs-neutral-grey-500)">Device</dt>
                    <dd>{[formatDeviceLabel(item.deviceType), item.os].filter(Boolean).join(' · ')}</dd>
                  </>
                )}
                {item.browser && (
                  <>
                    <dt className="text-(--rs-neutral-grey-500)">Browser</dt>
                    <dd>{browserOs ?? item.browser}</dd>
                  </>
                )}
              </>
            )}
            {item.targetUserId != null && (
              <>
                <dt className="text-(--rs-neutral-grey-500)">Target user</dt>
                <dd>{item.targetUserName ?? `User #${item.targetUserId}`}</dd>
              </>
            )}
            {item.workItem && (
              <>
                <dt className="text-(--rs-neutral-grey-500)">Work item</dt>
                <dd className="break-words">{item.workItem}</dd>
              </>
            )}
            {item.project && (
              <>
                <dt className="text-(--rs-neutral-grey-500)">Project</dt>
                <dd className="break-words">{item.project}</dd>
              </>
            )}
            {item.type === 'comment' && item.commentExcerpt && (
              <>
                <dt className="text-(--rs-neutral-grey-500)">Comment</dt>
                <dd className="break-words [overflow-wrap:anywhere]">{item.commentExcerpt}</dd>
              </>
            )}
            <dt className="text-(--rs-neutral-grey-500)">When</dt>
            <dd className="tabular-nums">{formatManilaDateTime(item.at)}</dd>
          </dl>
          {changes.length > 0 && (
            <div className="mt-3">
              <p className="mb-1 font-semibold text-(--rs-neutral-grey-500)">What changed</p>
              <ul className="space-y-1">
                {changes.map(c => (
                  <li key={c.field} className="grid grid-cols-[7rem_1fr] gap-x-3">
                    <span className="text-(--rs-neutral-grey-500)">{c.label}</span>
                    {c.hidden
                      ? <span className="italic text-(--rs-neutral-grey-500)">{c.hidden === 'private' ? 'changed (private)' : 'changed'}</span>
                      : c.value !== undefined
                      ? <ChangeValue value={c.value} />
                      : <span><ChangeValue value={c.from} /> <span aria-hidden>→</span><span className="sr-only">to</span> <ChangeValue value={c.to} /></span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function summarizeChangesForCsv(item: ActivityItem): string {
  if (item.type === 'comment' && item.commentExcerpt) return item.commentExcerpt;
  const changes = item.changes ?? [];
  if (changes.length === 0) return '';
  return changes
    .map((c) => {
      if (c.hidden) return `${c.label}: ${c.hidden === 'private' ? 'changed (private)' : 'changed'}`;
      if (c.value !== undefined) return `${c.label}: ${c.value ?? ''}`;
      return `${c.label}: ${c.from ?? '—'} -> ${c.to ?? '—'}`;
    })
    .join('; ');
}

export function UserActivityPanel({ users }: { users: UserRow[] }) {
  const [selectedUserId, setSelectedUserId] = useState<number | null>(null); // null = Everyone
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState('');
  const [items, setItems]     = useState<ActivityItem[]>([]);
  const [roles, setRoles]     = useState<AppRole[]>([]);
  const [teams, setTeams]     = useState<string[]>([]);
  const [projects, setProjects] = useState<ProjectOption[]>([]);

  const [datePreset, setDatePreset] = useState<DatePreset>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [typeFilter, setTypeFilter] = useState<'' | ActivityType>('');
  const [projectFilter, setProjectFilter] = useState('');
  const [roleFilter, setRoleFilter] = useState('');
  const [teamFilter, setTeamFilter] = useState('');

  const handlePresetChange = (next: DatePreset) => {
    setDatePreset(next);
    if (next === 'all') {
      setFromDate('');
      setToDate('');
    } else if (next !== 'custom') {
      const range = presetRange(next);
      setFromDate(range.from);
      setToDate(range.to);
    }
  };

  const invalidDateRange = Boolean(fromDate && toDate && fromDate > toDate);
  const isLoading = !invalidDateRange && loading;
  const displayError = invalidDateRange ? 'Start date must be on or before end date.' : error;
  const displayItems = invalidDateRange ? [] : items;

  useEffect(() => {
    if (invalidDateRange) return;

    let cancelled = false;
    const params = new URLSearchParams();
    if (selectedUserId != null) params.set('userId', String(selectedUserId));
    if (fromDate) params.set('from', fromDate);
    if (toDate) params.set('to', toDate);
    if (typeFilter) params.set('type', typeFilter);
    if (projectFilter) params.set('projectId', projectFilter);
    if (selectedUserId == null && roleFilter) params.set('role', roleFilter);
    if (selectedUserId == null && teamFilter) params.set('team', teamFilter);

    const qs = params.toString();
    const url = qs ? `/api/admin/activity?${qs}` : '/api/admin/activity';

    const load = async () => {
      setLoading(true);
      setError('');
      try {
        const r = await fetch(url);
        const d = (await r.json()) as {
          activities?: ActivityItem[];
          roles?: AppRole[];
          teams?: string[];
          projects?: ProjectOption[];
          error?: string;
        };
        if (cancelled) return;
        if (!r.ok || d.error) {
          setError(d.error ?? 'Failed to load activity.');
          setItems([]);
          return;
        }
        setItems(d.activities ?? []);
        setRoles((d.roles ?? []) as AppRole[]);
        setTeams((d.teams ?? []) as string[]);
        setProjects(d.projects ?? []);
      } catch {
        if (!cancelled) setError('Failed to load activity.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void load();
    return () => { cancelled = true; };
  }, [selectedUserId, fromDate, toDate, typeFilter, projectFilter, roleFilter, teamFilter, invalidDateRange]);

  const roster = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...users]
      .filter(u => !q || u.name.toLowerCase().includes(q) || (u.team ?? '').toLowerCase().includes(q))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [users, query]);

  const selectedUser = selectedUserId == null ? null : users.find(u => u.id === selectedUserId) ?? null;
  const hasFilters = Boolean(
    datePreset !== 'all' ||
    fromDate ||
    toDate ||
    typeFilter ||
    projectFilter ||
    (selectedUserId == null && (roleFilter || teamFilter)),
  );

  const clearFilters = () => {
    setDatePreset('all');
    setFromDate('');
    setToDate('');
    setTypeFilter('');
    setProjectFilter('');
    setRoleFilter('');
    setTeamFilter('');
  };

  const handleExportCsv = () => {
    if (displayItems.length === 0) return;
    const rows = displayItems.map((a) => ({
      when_pht: formatManilaDateTime(a.at),
      actor: a.userName,
      role: roleLabel(a.role),
      team: a.team ?? '',
      category: a.type,
      description: a.description,
      project: a.project ?? '',
      work_item: a.workItem ?? '',
      location: a.location ?? '',
      device: (a.type === 'session' || a.type === 'clock') && a.deviceType ? formatDeviceLabel(a.deviceType) : '',
      browser: a.browser ?? '',
      os: a.os ?? '',
      target_user: a.targetUserName ?? '',
      details: summarizeChangesForCsv(a),
    }));
    const csv = rowsToCsv(rows);
    downloadTextFile(csv, `rs-portal-activity-${exportDateSuffix()}.csv`, 'text/csv');
  };

  const selectCls = 'rounded-md border border-(--rs-neutral-grey-200) bg-white px-2.5 py-1.5 text-sm text-(--rs-neutral-grey-700) focus:outline-none focus:border-(--rs-primary-500) focus:ring-2 focus:ring-(--rs-primary-100)';

  function rosterButton(id: number | null, label: string, sub?: string) {
    const active = selectedUserId === id;
    return (
      <button
        key={id ?? 'everyone'}
        onClick={() => setSelectedUserId(id)}
        className={`w-full text-left px-3 py-2 rounded-lg text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--rs-primary-300) ${
          active
            ? 'bg-(--rs-primary-50) text-(--rs-primary-700) font-semibold'
            : 'text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50)'
        }`}
      >
        <span className="block truncate">{label}</span>
        {sub && <span className="block truncate text-[11px] text-(--rs-neutral-grey-400)">{sub}</span>}
      </button>
    );
  }

  return (
    <div className="grid gap-4 md:grid-cols-[16rem_1fr]">
      {/* Roster (desktop) */}
      <aside className="hidden md:flex md:flex-col rounded-xl border border-(--rs-neutral-grey-200) bg-white">
        <div className="p-2 border-b border-(--rs-neutral-grey-100)">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-(--rs-neutral-grey-400)" />
            <input
              value={query}
              onChange={e => setQuery(e.target.value)}
              placeholder="Search people…"
              aria-label="Search people"
              className="w-full rounded-md border border-(--rs-neutral-grey-200) bg-white pl-8 pr-2 py-1.5 text-sm focus:outline-none focus:border-(--rs-primary-500) focus:ring-2 focus:ring-(--rs-primary-100)"
            />
          </div>
        </div>
        <div className="p-1.5 overflow-y-auto max-h-[28rem] space-y-0.5">
          {rosterButton(null, 'Everyone', 'All recent activity')}
          {roster.map(u =>
            rosterButton(u.id, u.isActive ? u.name : `${u.name} (inactive)`,
              [roleLabel(u.role as AppRole), u.team].filter(Boolean).join(' · ')))}
        </div>
      </aside>

      {/* Roster (mobile) */}
      <div className="md:hidden">
        <label htmlFor="activity-person" className="sr-only">Select person</label>
        <select
          id="activity-person"
          value={selectedUserId ?? ''}
          onChange={e => setSelectedUserId(e.target.value === '' ? null : Number(e.target.value))}
          className={`${selectCls} w-full`}
        >
          <option value="">Everyone</option>
          {roster.map(u => (
            <option key={u.id} value={u.id}>{u.isActive ? u.name : `${u.name} (inactive)`}</option>
          ))}
        </select>
      </div>

      {/* Timeline */}
      <section className="space-y-4 min-w-0">
        {selectedUser && (
          <div className="flex items-center gap-2">
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-(--rs-primary-50) text-(--rs-primary-600)">
              <UsersIcon className="h-4 w-4" />
            </span>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-(--rs-neutral-grey-900) truncate">{selectedUser.name}</p>
              <p className="text-[11px] text-(--rs-neutral-grey-400) truncate">
                {[roleLabel(selectedUser.role as AppRole), selectedUser.team].filter(Boolean).join(' · ')}
              </p>
            </div>
          </div>
        )}

        {/* Persistent filter bar across Everyone and individual user views */}
        <div className="rounded-xl border border-(--rs-neutral-grey-200) bg-white p-3 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter by date preset"
              value={datePreset}
              onChange={e => handlePresetChange(e.target.value as DatePreset)}
              className={selectCls}
            >
              {DATE_PRESETS.map(p => (
                <option key={p.value} value={p.value}>{p.label}</option>
              ))}
            </select>

            {(datePreset === 'custom' || fromDate || toDate) && (
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="date"
                  aria-label="From date"
                  value={fromDate}
                  onChange={e => { setDatePreset('custom'); setFromDate(e.target.value); }}
                  className={selectCls}
                />
                <span className="text-xs text-(--rs-neutral-grey-400)">to</span>
                <input
                  type="date"
                  aria-label="To date"
                  value={toDate}
                  onChange={e => { setDatePreset('custom'); setToDate(e.target.value); }}
                  className={selectCls}
                />
              </div>
            )}

            <select
              aria-label="Filter by category"
              value={typeFilter}
              onChange={e => setTypeFilter(e.target.value as '' | ActivityType)}
              className={selectCls}
            >
              {TYPE_OPTIONS.map(t => (
                <option key={t.value || 'all'} value={t.value}>{t.label}</option>
              ))}
            </select>

            <select
              aria-label="Filter by project"
              value={projectFilter}
              onChange={e => setProjectFilter(e.target.value)}
              className={selectCls}
            >
              <option value="">All projects</option>
              {projects.map(p => (
                <option key={p.id} value={String(p.id)}>
                  {p.identifier ? `${p.identifier} · ${p.name}` : p.name}
                </option>
              ))}
            </select>

            {selectedUserId == null && (
              <>
                <select
                  aria-label="Filter by role"
                  value={roleFilter}
                  onChange={e => setRoleFilter(e.target.value)}
                  className={selectCls}
                >
                  <option value="">All roles</option>
                  {roles.map(r => <option key={r} value={r}>{roleLabel(r)}</option>)}
                </select>
                <select
                  aria-label="Filter by team"
                  value={teamFilter}
                  onChange={e => setTeamFilter(e.target.value)}
                  className={selectCls}
                >
                  <option value="">All teams</option>
                  {teams.map(t => <option key={t} value={t}>{t}</option>)}
                </select>
              </>
            )}

            {hasFilters && (
              <button
                type="button"
                onClick={clearFilters}
                className="text-xs font-medium text-(--rs-primary-600) hover:underline px-1.5 py-1"
              >
                Clear
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-(--rs-neutral-grey-100) pt-2">
            <span className="text-xs text-(--rs-neutral-grey-500)">
              {isLoading ? 'Loading events…' : displayError ? '—' : `Showing ${displayItems.length} event${displayItems.length === 1 ? '' : 's'}`}
              {!isLoading && !displayError && fromDate && toDate ? ` (${fromDate} to ${toDate})` : ''}
            </span>
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={isLoading || displayItems.length === 0}
              className="inline-flex items-center gap-1.5 rounded-md border border-(--rs-neutral-grey-200) bg-white px-2.5 py-1 text-xs font-medium text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50) disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <Download className="h-3.5 w-3.5" aria-hidden />
              Export CSV
            </button>
          </div>
        </div>

        {isLoading ? (
          <div className="flex items-center gap-2 py-8 text-(--rs-neutral-grey-500)">
            <Loader2 className="w-4 h-4 animate-spin" /><span className="text-sm">Loading activity…</span>
          </div>
        ) : displayError ? (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{displayError}</div>
        ) : displayItems.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-(--rs-neutral-grey-200) py-12 text-(--rs-neutral-grey-400)">
            <ActivityIcon className="w-6 h-6" />
            <p className="text-sm">{hasFilters ? 'No activity matches these filters.' : 'No recent activity.'}</p>
          </div>
        ) : (
          <ul className="rounded-xl border border-(--rs-neutral-grey-200) bg-white divide-y divide-(--rs-neutral-grey-100)">
            {displayItems.map(a => <ActivityRow key={a.id} item={a} selectedUserId={selectedUserId} />)}
          </ul>
        )}
      </section>
    </div>
  );
}
