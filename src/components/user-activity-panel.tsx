'use client';

import { useEffect, useMemo, useState } from 'react';
import {
  Loader2, CheckSquare, FileText, Clock, CalendarCheck, BellRing, ShieldCheck,
  Activity as ActivityIcon, Search, Users as UsersIcon, ChevronDown, ChevronLeft, ChevronRight,
  LogIn, LogOut, MessageSquare, Download, MapPin, Monitor, Smartphone, Tablet, Globe, Cpu, X,
} from 'lucide-react';
import { roleLabel, type AppRole } from '@/lib/rbac';
import {
  ACTIVITY_LIMIT_NOTICE,
  ACTIVITY_MAX_RANGE_DAYS,
  ACTIVITY_PAGE_SIZES,
  formatRelativeTime,
  formatManilaDateTime,
  formatManilaShortDateTime,
  type ActivityChange,
  type ActivityPageSize,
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
import {
  ActivityFilterPopover,
  ACTIVITY_TYPE_LABELS,
  type ActivityProjectOption,
} from '@/components/activity-filter-popover';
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

type DatePreset = 'all' | 'today' | '7d' | '30d' | 'month' | '1y' | 'custom';

const DATE_PRESETS: ReadonlyArray<{ value: DatePreset; label: string }> = [
  { value: 'all', label: 'All Recent' },
  { value: 'today', label: 'Today' },
  { value: '7d', label: 'Last 7 Days' },
  { value: '30d', label: 'Last 30 Days' },
  { value: 'month', label: 'This Month' },
  { value: '1y', label: 'Last 1 Year' },
  { value: 'custom', label: 'Custom Dates' },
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

const DAY_MS = 86_400_000;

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
    case '1y':
      return { from: addDaysYmd(today, -364), to: today };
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

function DeviceIcon({ deviceType }: { deviceType?: DeviceType | string }) {
  if (deviceType === 'mobile') return <Smartphone className="h-3 w-3" aria-hidden />;
  if (deviceType === 'tablet') return <Tablet className="h-3 w-3" aria-hidden />;
  if (deviceType === 'other' || deviceType === 'unknown') return <Cpu className="h-3 w-3" aria-hidden />;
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
        onClick={() => setOpen((o) => !o)}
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
                <dd>{item.sessionEvent === 'logout' ? 'Portal Sign-Out' : 'Portal Sign-In'}</dd>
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
                <dt className="text-(--rs-neutral-grey-500)">Target User</dt>
                <dd>{item.targetUserName ?? `User #${item.targetUserId}`}</dd>
              </>
            )}
            {item.workItem && (
              <>
                <dt className="text-(--rs-neutral-grey-500)">Work Item</dt>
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
              <p className="mb-1 font-semibold text-(--rs-neutral-grey-500)">What Changed</p>
              <ul className="space-y-1">
                {changes.map((c) => (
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
  const [error, setError] = useState('');
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [roles, setRoles] = useState<AppRole[]>([]);
  const [teams, setTeams] = useState<string[]>([]);
  const [projects, setProjects] = useState<ActivityProjectOption[]>([]);

  const [datePreset, setDatePreset] = useState<DatePreset>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [selectedTypes, setSelectedTypes] = useState<ActivityType[]>([]);
  const [selectedDevices, setSelectedDevices] = useState<DeviceType[]>([]);
  const [selectedProjectIds, setSelectedProjectIds] = useState<number[]>([]);
  const [selectedRoles, setSelectedRoles] = useState<AppRole[]>([]);
  const [selectedTeams, setSelectedTeams] = useState<string[]>([]);

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<ActivityPageSize>(25);
  const [totalCount, setTotalCount] = useState(0);
  const [totalPages, setTotalPages] = useState(1);

  const todayYmd = phtToday();
  const minAllowedYmd = addDaysYmd(todayYmd, -ACTIVITY_MAX_RANGE_DAYS);

  const selectUser = (id: number | null) => {
    setSelectedUserId(id);
    setPage(1);
  };

  const handlePresetChange = (next: DatePreset) => {
    setDatePreset(next);
    setPage(1);
    if (next === 'all') {
      setFromDate('');
      setToDate('');
    } else if (next !== 'custom') {
      const range = presetRange(next);
      setFromDate(range.from);
      setToDate(range.to);
    }
  };

  const handleFromDateChange = (next: string) => {
    setDatePreset('custom');
    setFromDate(next);
    setPage(1);
  };

  const handleToDateChange = (next: string) => {
    setDatePreset('custom');
    setToDate(next);
    setPage(1);
  };

  const updateTypes = (next: ActivityType[]) => {
    setSelectedTypes(next);
    setPage(1);
  };

  const updateDevices = (next: DeviceType[]) => {
    setSelectedDevices(next);
    setPage(1);
  };

  const updateProjectIds = (next: number[]) => {
    setSelectedProjectIds(next);
    setPage(1);
  };

  const updateRoles = (next: AppRole[]) => {
    setSelectedRoles(next);
    setPage(1);
  };

  const updateTeams = (next: string[]) => {
    setSelectedTeams(next);
    setPage(1);
  };

  const handlePageSizeChange = (nextSize: ActivityPageSize) => {
    setPageSize(nextSize);
    setPage(1);
  };

  const invalidDateRange = Boolean(fromDate && toDate && fromDate > toDate);
  const exceedsRetentionCap = Boolean(
    (fromDate && fromDate < minAllowedYmd) ||
    (toDate && toDate < minAllowedYmd) ||
    (fromDate && toDate && Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / DAY_MS) > ACTIVITY_MAX_RANGE_DAYS),
  );
  const hasDateValidationError = invalidDateRange || exceedsRetentionCap;
  const isLoading = !hasDateValidationError && loading;
  const displayError = invalidDateRange
    ? 'Start date must be on or before end date.'
    : exceedsRetentionCap
      ? ACTIVITY_LIMIT_NOTICE
      : error;
  const displayItems = hasDateValidationError ? [] : items;

  const typesKey = selectedTypes.join(',');
  const devicesKey = selectedDevices.join(',');
  const projectsKey = selectedProjectIds.join(',');
  const rolesKey = selectedRoles.join(',');
  const teamsKey = selectedTeams.join('\u0000');

  useEffect(() => {
    if (hasDateValidationError) return;

    let cancelled = false;
    const params = new URLSearchParams();
    if (selectedUserId != null) params.set('userId', String(selectedUserId));
    if (fromDate) params.set('from', fromDate);
    if (toDate) params.set('to', toDate);
    if (typesKey) params.set('types', typesKey);
    if (devicesKey) params.set('devices', devicesKey);
    if (projectsKey) params.set('projectIds', projectsKey);
    if (selectedUserId == null && rolesKey) params.set('roles', rolesKey);
    if (selectedUserId == null && teamsKey) {
      for (const team of teamsKey.split('\u0000')) {
        if (team) params.append('teams', team);
      }
    }
    params.set('page', String(page));
    params.set('pageSize', String(pageSize));

    const qs = params.toString();
    const url = qs ? `/api/admin/activity?${qs}` : '/api/admin/activity';

    const load = async () => {
      setLoading(true);
      setError('');
      try {
        const r = await fetch(url);
        const d = (await r.json()) as {
          activities?: ActivityItem[];
          totalCount?: number;
          page?: number;
          pageSize?: ActivityPageSize;
          totalPages?: number;
          roles?: AppRole[];
          teams?: string[];
          projects?: ActivityProjectOption[];
          error?: string;
        };
        if (cancelled) return;
        if (!r.ok || d.error) {
          setError(d.error ?? 'Failed to load activity.');
          setItems([]);
          setTotalCount(0);
          setTotalPages(1);
          return;
        }
        const loaded = d.activities ?? [];
        setItems(loaded);
        setTotalCount(d.totalCount ?? loaded.length);
        setTotalPages(d.totalPages ?? 1);
        if (d.page && d.page !== page) setPage(d.page);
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
  }, [
    selectedUserId,
    fromDate,
    toDate,
    typesKey,
    devicesKey,
    projectsKey,
    rolesKey,
    teamsKey,
    page,
    pageSize,
    hasDateValidationError,
  ]);

  const roster = useMemo(() => {
    const q = query.trim().toLowerCase();
    return [...users]
      .filter((u) => {
        if (!q) return Boolean(u.isActive) || u.id === selectedUserId;
        return u.name.toLowerCase().includes(q) || (u.team ?? '').toLowerCase().includes(q);
      })
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [users, query, selectedUserId]);

  const mobileRoster = useMemo(
    () =>
      [...users]
        .filter((u) => Boolean(u.isActive) || u.id === selectedUserId)
        .sort((a, b) => a.name.localeCompare(b.name)),
    [users, selectedUserId],
  );

  const selectedUser = selectedUserId == null ? null : users.find((u) => u.id === selectedUserId) ?? null;
  const projectMap = useMemo(() => new Map(projects.map((p) => [p.id, p])), [projects]);

  const activeFacetCount =
    selectedTypes.length +
    selectedDevices.length +
    selectedProjectIds.length +
    (selectedUserId == null ? selectedRoles.length + selectedTeams.length : 0);

  const hasFilters = Boolean(datePreset !== 'all' || fromDate || toDate || activeFacetCount > 0);

  const clearFacetFilters = () => {
    setSelectedTypes([]);
    setSelectedDevices([]);
    setSelectedProjectIds([]);
    setSelectedRoles([]);
    setSelectedTeams([]);
    setPage(1);
  };

  const clearFilters = () => {
    setDatePreset('all');
    setFromDate('');
    setToDate('');
    clearFacetFilters();
  };

  const handleExportCsv = () => {
    if (displayItems.length === 0) return;
    const rows = displayItems.map((a) => ({
      when_pht: formatManilaDateTime(a.at),
      actor: a.userName,
      role: roleLabel(a.role),
      team: a.team ?? '',
      category: ACTIVITY_TYPE_LABELS[a.type] ?? a.type,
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

  const filterChips = useMemo(() => {
    const chips: Array<{ key: string; label: string; onRemove: () => void }> = [];
    for (const t of selectedTypes) {
      chips.push({
        key: `type-${t}`,
        label: `Activity: ${ACTIVITY_TYPE_LABELS[t]}`,
        onRemove: () => updateTypes(selectedTypes.filter((v) => v !== t)),
      });
    }
    for (const d of selectedDevices) {
      chips.push({
        key: `device-${d}`,
        label: `Device: ${formatDeviceLabel(d)}`,
        onRemove: () => updateDevices(selectedDevices.filter((v) => v !== d)),
      });
    }
    for (const pid of selectedProjectIds) {
      const p = projectMap.get(pid);
      const projectText = p ? (p.identifier ? `${p.identifier} · ${p.name}` : p.name) : `Project #${pid}`;
      chips.push({
        key: `project-${pid}`,
        label: `Project: ${projectText}`,
        onRemove: () => updateProjectIds(selectedProjectIds.filter((v) => v !== pid)),
      });
    }
    if (selectedUserId == null) {
      for (const r of selectedRoles) {
        chips.push({
          key: `role-${r}`,
          label: `Role: ${roleLabel(r)}`,
          onRemove: () => updateRoles(selectedRoles.filter((v) => v !== r)),
        });
      }
      for (const team of selectedTeams) {
        chips.push({
          key: `team-${team}`,
          label: `Team: ${team}`,
          onRemove: () => updateTeams(selectedTeams.filter((v) => v !== team)),
        });
      }
    }
    return chips;
  }, [selectedTypes, selectedDevices, selectedProjectIds, selectedRoles, selectedTeams, selectedUserId, projectMap]);

  const startEvent = totalCount === 0 ? 0 : (page - 1) * pageSize + 1;
  const endEvent = totalCount === 0 ? 0 : Math.min((page - 1) * pageSize + displayItems.length, totalCount);

  function rosterButton(id: number | null, label: string, sub?: string) {
    const active = selectedUserId === id;
    return (
      <button
        key={id ?? 'everyone'}
        onClick={() => selectUser(id)}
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
    <div className="grid gap-4 md:grid-cols-[16rem_1fr] md:items-start">
      {/* Roster (desktop, ~10 visible rows, active-only by default; inactive shown when searched) */}
      <aside className="hidden md:flex md:flex-col rounded-xl border border-(--rs-neutral-grey-200) bg-white">
        <div className="p-2 border-b border-(--rs-neutral-grey-100)">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 w-3.5 h-3.5 text-(--rs-neutral-grey-400)" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search people (includes inactive)..."
              aria-label="Search people"
              className="w-full rounded-md border border-(--rs-neutral-grey-200) bg-white pl-8 pr-2 py-1.5 text-sm focus:outline-none focus:border-(--rs-primary-500) focus:ring-2 focus:ring-(--rs-primary-100)"
            />
          </div>
        </div>
        <div className="p-1.5 overflow-y-auto max-h-[30.5rem] space-y-0.5">
          {rosterButton(null, 'Everyone', 'All Recent Activity')}
          {roster.map((u) =>
            rosterButton(
              u.id,
              u.isActive ? u.name : `${u.name} (Inactive)`,
              [roleLabel(u.role as AppRole), u.team].filter(Boolean).join(' · '),
            ),
          )}
          {roster.length === 0 && query.trim() && (
            <p className="px-3 py-4 text-center text-xs italic text-(--rs-neutral-grey-400)">
              No matching people.
            </p>
          )}
        </div>
      </aside>

      {/* Roster (mobile) */}
      <div className="md:hidden">
        <label htmlFor="activity-person" className="sr-only">Select person</label>
        <select
          id="activity-person"
          value={selectedUserId ?? ''}
          onChange={(e) => selectUser(e.target.value === '' ? null : Number(e.target.value))}
          className={`${selectCls} w-full`}
        >
          <option value="">Everyone</option>
          {mobileRoster.map((u) => (
            <option key={u.id} value={u.id}>{u.isActive ? u.name : `${u.name} (Inactive)`}</option>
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
              <p className="text-sm font-semibold text-(--rs-neutral-grey-900) truncate">
                {selectedUser.isActive ? selectedUser.name : `${selectedUser.name} (Inactive)`}
              </p>
              <p className="text-[11px] text-(--rs-neutral-grey-400) truncate">
                {[roleLabel(selectedUser.role as AppRole), selectedUser.team].filter(Boolean).join(' · ')}
              </p>
            </div>
          </div>
        )}

        {/* Compressed persistent filter bar */}
        <div className="rounded-xl border border-(--rs-neutral-grey-200) bg-white p-3 space-y-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Filter by date preset"
              value={datePreset}
              onChange={(e) => handlePresetChange(e.target.value as DatePreset)}
              className={selectCls}
            >
              {DATE_PRESETS.map((p) => (
                <option key={p.value} value={p.value}>{p.label}</option>
              ))}
            </select>

            {(datePreset === 'custom' || fromDate || toDate) && (
              <div className="flex flex-wrap items-center gap-1.5">
                <input
                  type="date"
                  aria-label="From date"
                  value={fromDate}
                  min={minAllowedYmd}
                  max={todayYmd}
                  onChange={(e) => handleFromDateChange(e.target.value)}
                  className={selectCls}
                />
                <span className="text-xs text-(--rs-neutral-grey-400)">to</span>
                <input
                  type="date"
                  aria-label="To date"
                  value={toDate}
                  min={minAllowedYmd}
                  max={todayYmd}
                  onChange={(e) => handleToDateChange(e.target.value)}
                  className={selectCls}
                />
              </div>
            )}

            <ActivityFilterPopover
              selectedTypes={selectedTypes}
              selectedDevices={selectedDevices}
              selectedProjectIds={selectedProjectIds}
              selectedRoles={selectedRoles}
              selectedTeams={selectedTeams}
              projects={projects}
              roles={roles}
              teams={teams}
              showPeopleFacets={selectedUserId == null}
              onChangeTypes={updateTypes}
              onChangeDevices={updateDevices}
              onChangeProjectIds={updateProjectIds}
              onChangeRoles={updateRoles}
              onChangeTeams={updateTeams}
              onClearAll={clearFacetFilters}
            />

            {hasFilters && (
              <button
                type="button"
                onClick={clearFilters}
                className="text-xs font-medium text-(--rs-primary-600) hover:underline px-1.5 py-1 cursor-pointer"
              >
                Clear All
              </button>
            )}
          </div>

          {filterChips.length > 0 && (
            <div className="flex flex-wrap items-center gap-1.5">
              {filterChips.map((chip) => (
                <span
                  key={chip.key}
                  className="inline-flex items-center gap-1 rounded-full bg-(--rs-primary-50) px-2.5 py-0.5 text-[11px] font-medium text-(--rs-primary-700) ring-1 ring-(--rs-primary-200)"
                >
                  <span>{chip.label}</span>
                  <button
                    type="button"
                    onClick={chip.onRemove}
                    aria-label={`Remove ${chip.label}`}
                    className="rounded-full p-0.5 hover:bg-(--rs-primary-100) cursor-pointer"
                  >
                    <X className="h-3 w-3" aria-hidden />
                  </button>
                </span>
              ))}
            </div>
          )}

          {(datePreset === '1y' || datePreset === 'custom') && !hasDateValidationError && (
            <p className="text-[11px] text-(--rs-neutral-grey-400)">
              Activity history is available for up to 1 year. For older logs, contact{' '}
              <span className="font-medium text-(--rs-neutral-grey-600)">tech@romega-solutions.com</span>.
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-(--rs-neutral-grey-100) pt-2">
            <span className="text-xs text-(--rs-neutral-grey-500)">
              {isLoading
                ? 'Loading events...'
                : displayError
                  ? '—'
                  : totalCount === 0
                    ? 'Showing 0 events'
                    : `Showing ${startEvent} to ${endEvent} of ${totalCount} event${totalCount === 1 ? '' : 's'}`}
              {!isLoading && !displayError && totalCount > 0 && fromDate && toDate ? ` (${fromDate} to ${toDate})` : ''}
            </span>
            <button
              type="button"
              onClick={handleExportCsv}
              disabled={isLoading || displayItems.length === 0}
              className="inline-flex items-center gap-1.5 rounded-md border border-(--rs-neutral-grey-200) bg-white px-2.5 py-1 text-xs font-medium text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50) disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
            >
              <Download className="h-3.5 w-3.5" aria-hidden />
              Export CSV
            </button>
          </div>
        </div>

        {isLoading ? (
          <div className="flex items-center gap-2 py-8 text-(--rs-neutral-grey-500)">
            <Loader2 className="w-4 h-4 animate-spin" /><span className="text-sm">Loading activity...</span>
          </div>
        ) : displayError ? (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{displayError}</div>
        ) : displayItems.length === 0 ? (
          <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-(--rs-neutral-grey-200) py-12 text-(--rs-neutral-grey-400)">
            <ActivityIcon className="w-6 h-6" />
            <p className="text-sm">{hasFilters ? 'No activity matches these filters.' : 'No recent activity.'}</p>
          </div>
        ) : (
          <>
            <ul className="rounded-xl border border-(--rs-neutral-grey-200) bg-white divide-y divide-(--rs-neutral-grey-100)">
              {displayItems.map((a) => <ActivityRow key={a.id} item={a} selectedUserId={selectedUserId} />)}
            </ul>

            {/* Bottom pagination bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--rs-neutral-grey-200) bg-white px-4 py-2.5 text-xs text-(--rs-neutral-grey-600)">
              <div className="flex items-center gap-2">
                <label htmlFor="activity-rows-per-page" className="text-(--rs-neutral-grey-500)">
                  Rows per page
                </label>
                <select
                  id="activity-rows-per-page"
                  value={pageSize}
                  onChange={(e) => handlePageSizeChange(Number(e.target.value) as ActivityPageSize)}
                  className="rounded-md border border-(--rs-neutral-grey-200) bg-white px-2 py-1 text-xs font-medium text-(--rs-neutral-grey-700) focus:outline-none focus:border-(--rs-primary-500)"
                >
                  {ACTIVITY_PAGE_SIZES.map((sz) => (
                    <option key={sz} value={sz}>{sz}</option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-2">
                <span className="tabular-nums text-(--rs-neutral-grey-500)">
                  Page {page} of {totalPages}
                </span>
                <button
                  type="button"
                  disabled={page <= 1}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="inline-flex items-center gap-1 rounded-md border border-(--rs-neutral-grey-200) bg-white px-2.5 py-1 font-medium text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50) disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  <ChevronLeft className="h-3.5 w-3.5" aria-hidden />
                  Previous
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="inline-flex items-center gap-1 rounded-md border border-(--rs-neutral-grey-200) bg-white px-2.5 py-1 font-medium text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50) disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
                >
                  Next
                  <ChevronRight className="h-3.5 w-3.5" aria-hidden />
                </button>
              </div>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
