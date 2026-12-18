'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, Minus, Search, SlidersHorizontal } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ACTIVITY_ROLES_ORDER, type ActivityType } from '@/lib/activity';
import { roleLabel, type AppRole } from '@/lib/rbac';
import type { DeviceType } from '@/lib/request-telemetry';
import type { TriState } from '@/lib/tool-access-groups';

export interface ActivityProjectOption {
  id: number;
  name: string;
  identifier: string;
  archived: boolean;
}

export const ACTIVITY_TYPE_OPTIONS: ReadonlyArray<{ value: ActivityType; label: string }> = [
  { value: 'comment', label: 'Activity Comments' },
  { value: 'admin', label: 'Admin Actions' },
  { value: 'attendance', label: 'Attendance' },
  { value: 'clock', label: 'Clock In / Out' },
  { value: 'ping', label: 'Live Pings' },
  { value: 'session', label: 'Portal Sign-In / Sign-Out' },
  { value: 'ticket', label: 'Tasks' },
  { value: 'report', label: 'Weekly Reports' },
];

export const ACTIVITY_TYPE_LABELS: Record<ActivityType, string> = {
  comment: 'Activity Comments',
  admin: 'Admin Actions',
  attendance: 'Attendance',
  clock: 'Clock In / Out',
  ping: 'Live Pings',
  session: 'Portal Sign-In / Sign-Out',
  ticket: 'Tasks',
  report: 'Weekly Reports',
};

export const DEVICE_FILTER_OPTIONS: ReadonlyArray<{ value: DeviceType; label: string }> = [
  { value: 'desktop', label: 'Desktop' },
  { value: 'mobile', label: 'Mobile' },
  { value: 'tablet', label: 'Tablet' },
  { value: 'other', label: 'Other' },
];

type FilterTabKey = 'activity' | 'device' | 'projects' | 'roles' | 'teams';

interface ActivityFilterPopoverProps {
  selectedTypes: ActivityType[];
  selectedDevices: DeviceType[];
  selectedProjectIds: number[];
  selectedRoles: AppRole[];
  selectedTeams: string[];
  projects: ActivityProjectOption[];
  roles: AppRole[];
  teams: string[];
  showPeopleFacets: boolean;
  onChangeTypes: (next: ActivityType[]) => void;
  onChangeDevices: (next: DeviceType[]) => void;
  onChangeProjectIds: (next: number[]) => void;
  onChangeRoles: (next: AppRole[]) => void;
  onChangeTeams: (next: string[]) => void;
  onClearAll: () => void;
}

const POPOVER_WIDTH = 396;
const POPOVER_EST_HEIGHT = 460;
const VIEWPORT_MARGIN = 12;

function computeTriState(selectedCount: number, totalCount: number): TriState {
  if (totalCount === 0 || selectedCount === 0) return 'unchecked';
  if (selectedCount >= totalCount) return 'checked';
  return 'indeterminate';
}

function toggleListItem<T>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((item) => item !== value) : [...list, value];
}

function toggleGroupItems<T>(current: readonly T[], groupValues: readonly T[]): T[] {
  if (groupValues.length === 0) return [...current];
  const groupSet = new Set(groupValues);
  const selectedInGroup = groupValues.filter((v) => current.includes(v)).length;
  if (selectedInGroup === groupValues.length) {
    return current.filter((v) => !groupSet.has(v));
  }
  const merged = new Set(current);
  for (const v of groupValues) merged.add(v);
  return [...merged];
}

function TriStateCheckbox({
  state,
  ariaLabel,
  onClick,
}: {
  state: TriState;
  ariaLabel: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={state === 'indeterminate' ? 'mixed' : state === 'checked'}
      aria-label={ariaLabel}
      onClick={onClick}
      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--rs-primary-300) ${
        state === 'checked'
          ? 'border-(--rs-primary-500) bg-(--rs-primary-500) text-white'
          : state === 'indeterminate'
            ? 'border-(--rs-neutral-grey-400) bg-(--rs-neutral-grey-400) text-white'
            : 'border-(--rs-neutral-grey-300) bg-white hover:border-(--rs-neutral-grey-400)'
      }`}
    >
      {state === 'checked' && <Check className="h-3 w-3 stroke-[3]" />}
      {state === 'indeterminate' && <Minus className="h-3 w-3 stroke-[3]" />}
    </button>
  );
}

function FilterOptionRow({
  label,
  checked,
  onToggle,
}: {
  label: string;
  checked: boolean;
  onToggle: () => void;
}) {
  return (
    <label
      className={`flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-xs transition-colors cursor-pointer ${
        checked
          ? 'bg-(--rs-primary-50) text-(--rs-neutral-grey-900) font-medium'
          : 'text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50)'
      }`}
    >
      <span className="flex items-center gap-2.5 min-w-0">
        <input
          type="checkbox"
          checked={checked}
          onChange={onToggle}
          className="h-3.5 w-3.5 shrink-0 rounded accent-(--rs-primary-500) cursor-pointer"
        />
        <span className="truncate">{label}</span>
      </span>
      {checked && (
        <span className="shrink-0 rounded-full bg-(--rs-primary-100) px-2 py-0.5 text-[10px] font-semibold text-(--rs-primary-700)">
          Active
        </span>
      )}
    </label>
  );
}

function SectionParentRow({
  heading,
  selectedCount,
  totalCount,
  ariaLabel,
  onToggle,
}: {
  heading: string;
  selectedCount: number;
  totalCount: number;
  ariaLabel: string;
  onToggle: () => void;
}) {
  const state = computeTriState(selectedCount, totalCount);
  return (
    <div className="flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-(--rs-neutral-grey-50)">
      <TriStateCheckbox state={state} ariaLabel={ariaLabel} onClick={onToggle} />
      <button
        type="button"
        onClick={onToggle}
        className="flex flex-1 items-center gap-1.5 text-left text-[11px] font-bold uppercase tracking-wider text-(--rs-neutral-grey-600) cursor-pointer"
      >
        <span>{heading}</span>
        {selectedCount > 0 && (
          <span className="font-semibold text-(--rs-neutral-grey-400) normal-case tracking-normal">
            ({selectedCount} of {totalCount})
          </span>
        )}
      </button>
    </div>
  );
}

export function ActivityFilterPopover({
  selectedTypes,
  selectedDevices,
  selectedProjectIds,
  selectedRoles,
  selectedTeams,
  projects,
  roles,
  teams,
  showPeopleFacets,
  onChangeTypes,
  onChangeDevices,
  onChangeProjectIds,
  onChangeRoles,
  onChangeTeams,
  onClearAll,
}: ActivityFilterPopoverProps) {
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<FilterTabKey>('activity');
  const [query, setQuery] = useState('');
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [coords, setCoords] = useState<{ top: number; left: number; width: number; placement: 'bottom' | 'top' }>({
    top: 0,
    left: 0,
    width: POPOVER_WIDTH,
    placement: 'bottom',
  });

  const resolvedTab: FilterTabKey =
    !showPeopleFacets && (activeTab === 'roles' || activeTab === 'teams') ? 'activity' : activeTab;

  const totalActiveCount =
    selectedTypes.length +
    selectedDevices.length +
    selectedProjectIds.length +
    (showPeopleFacets ? selectedRoles.length + selectedTeams.length : 0);

  const tabs = useMemo(() => {
    const base: Array<{ key: FilterTabKey; label: string; count: number }> = [
      { key: 'activity', label: 'Activity', count: selectedTypes.length },
      { key: 'device', label: 'Device', count: selectedDevices.length },
      { key: 'projects', label: 'Projects', count: selectedProjectIds.length },
    ];
    if (showPeopleFacets) {
      base.push(
        { key: 'roles', label: 'Roles', count: selectedRoles.length },
        { key: 'teams', label: 'Teams', count: selectedTeams.length },
      );
    }
    return base;
  }, [
    selectedTypes.length,
    selectedDevices.length,
    selectedProjectIds.length,
    selectedRoles.length,
    selectedTeams.length,
    showPeopleFacets,
  ]);

  const orderedRoles = useMemo(() => {
    const source = roles.length > 0 ? roles : ACTIVITY_ROLES_ORDER;
    return ACTIVITY_ROLES_ORDER.filter((r) => source.includes(r));
  }, [roles]);

  const sortedTeams = useMemo(
    () => [...teams].sort((a, b) => a.localeCompare(b)),
    [teams],
  );

  const { activeProjects, inactiveProjects } = useMemo(() => {
    const projectSort = (a: ActivityProjectOption, b: ActivityProjectOption) => {
      const aKey = a.identifier ? `${a.identifier} · ${a.name}` : a.name;
      const bKey = b.identifier ? `${b.identifier} · ${b.name}` : b.name;
      return aKey.localeCompare(bKey);
    };
    const active: ActivityProjectOption[] = [];
    const inactive: ActivityProjectOption[] = [];
    for (const p of projects) {
      if (p.archived) inactive.push(p);
      else active.push(p);
    }
    active.sort(projectSort);
    inactive.sort(projectSort);
    return { activeProjects: active, inactiveProjects: inactive };
  }, [projects]);

  const q = query.trim().toLowerCase();

  const filteredActivity = useMemo(
    () => ACTIVITY_TYPE_OPTIONS.filter((o) => !q || o.label.toLowerCase().includes(q)),
    [q],
  );
  const filteredDevices = useMemo(
    () => DEVICE_FILTER_OPTIONS.filter((o) => !q || o.label.toLowerCase().includes(q)),
    [q],
  );
  const filteredActiveProjects = useMemo(
    () =>
      activeProjects.filter(
        (p) => !q || p.name.toLowerCase().includes(q) || p.identifier.toLowerCase().includes(q),
      ),
    [activeProjects, q],
  );
  const filteredInactiveProjects = useMemo(
    () =>
      inactiveProjects.filter(
        (p) => !q || p.name.toLowerCase().includes(q) || p.identifier.toLowerCase().includes(q),
      ),
    [inactiveProjects, q],
  );
  const filteredRoles = useMemo(
    () => orderedRoles.filter((r) => !q || roleLabel(r).toLowerCase().includes(q)),
    [orderedRoles, q],
  );
  const filteredTeams = useMemo(
    () => sortedTeams.filter((t) => !q || t.toLowerCase().includes(q)),
    [sortedTeams, q],
  );

  const updatePosition = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const width = Math.min(POPOVER_WIDTH, Math.max(280, window.innerWidth - VIEWPORT_MARGIN * 2));
    const popHeight = popoverRef.current?.offsetHeight || POPOVER_EST_HEIGHT;
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - VIEWPORT_MARGIN;
    const placement: 'bottom' | 'top' = spaceBelow < popHeight && spaceAbove > spaceBelow ? 'top' : 'bottom';
    const rawTop = placement === 'bottom' ? rect.bottom + 6 : rect.top - popHeight - 6;
    const top = Math.max(VIEWPORT_MARGIN, Math.min(rawTop, window.innerHeight - popHeight - VIEWPORT_MARGIN));
    const maxLeft = Math.max(VIEWPORT_MARGIN, window.innerWidth - width - VIEWPORT_MARGIN);
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, maxLeft));
    setCoords({ top, left, width, placement });
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePosition();
  }, [open, updatePosition, resolvedTab, query]);

  useEffect(() => {
    if (!open) return;
    const onResizeOrScroll = () => updatePosition();
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        setOpen(false);
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) return;
      setOpen(false);
    };
    window.addEventListener('resize', onResizeOrScroll);
    window.addEventListener('scroll', onResizeOrScroll, true);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('mousedown', onPointerDown, true);
    const focusTimer = setTimeout(() => searchInputRef.current?.focus(), 0);
    return () => {
      clearTimeout(focusTimer);
      window.removeEventListener('resize', onResizeOrScroll);
      window.removeEventListener('scroll', onResizeOrScroll, true);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('mousedown', onPointerDown, true);
    };
  }, [open, updatePosition]);

  const handleToggleOpen = () => {
    setQuery('');
    setOpen((prev) => !prev);
  };

  const handleTabSwitch = (nextTab: FilterTabKey) => {
    setActiveTab(nextTab);
    setQuery('');
    setTimeout(() => searchInputRef.current?.focus(), 0);
  };

  const searchPlaceholder: Record<FilterTabKey, string> = {
    activity: 'Search activity types...',
    device: 'Search device types...',
    projects: 'Search projects...',
    roles: 'Search roles...',
    teams: 'Search teams...',
  };

  const activeSummaryLabel =
    totalActiveCount === 0
      ? 'No filters selected'
      : `${totalActiveCount} ${totalActiveCount === 1 ? 'filter' : 'filters'} active`;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={handleToggleOpen}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-sm font-medium transition-colors cursor-pointer ${
          open || totalActiveCount > 0
            ? 'border-(--rs-primary-500) bg-(--rs-primary-50) text-(--rs-primary-700) ring-2 ring-(--rs-primary-100)'
            : 'border-(--rs-neutral-grey-200) bg-white text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50)'
        }`}
      >
        <SlidersHorizontal className="h-3.5 w-3.5 shrink-0" aria-hidden />
        <span>Filters</span>
        {totalActiveCount > 0 && (
          <span className="inline-flex min-w-[1.25rem] items-center justify-center rounded-full bg-(--rs-primary-500) px-1.5 py-0.5 text-[10px] font-semibold leading-none text-white">
            {totalActiveCount}
          </span>
        )}
        <ChevronDown className={`h-3.5 w-3.5 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} aria-hidden />
      </button>

      {open && typeof document !== 'undefined' && createPortal(
        <div
          ref={popoverRef}
          role="dialog"
          aria-label="Activity Filters"
          style={{ top: coords.top, left: coords.left, width: coords.width }}
          data-placement={coords.placement}
          className="fixed z-[70] flex flex-col rounded-xl border border-(--rs-neutral-grey-200) bg-white shadow-xl"
        >
          {/* Header */}
          <div className="border-b border-(--rs-neutral-grey-100) px-4 pt-3.5 pb-2.5">
            <h3 className="text-sm font-semibold text-(--rs-neutral-grey-900)">
              Activity Filters
            </h3>
            <p className="mt-0.5 text-xs text-(--rs-neutral-grey-500)">
              Filter feed by activity type, device, projects{showPeopleFacets ? ', roles, and teams' : ''}
            </p>

            {/* Category Tabs */}
            <div className="mt-2.5 flex flex-wrap gap-1" role="tablist" aria-label="Filter categories">
              {tabs.map((tab) => {
                const isSelected = resolvedTab === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    role="tab"
                    aria-selected={isSelected}
                    onClick={() => handleTabSwitch(tab.key)}
                    className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-medium transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-(--rs-primary-50) text-(--rs-primary-700) ring-1 ring-(--rs-primary-200)'
                        : 'text-(--rs-neutral-grey-600) hover:bg-(--rs-neutral-grey-100)'
                    }`}
                  >
                    <span>{tab.label}</span>
                    {tab.count > 0 && (
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold leading-none ${
                          isSelected
                            ? 'bg-(--rs-primary-500) text-white'
                            : 'bg-(--rs-neutral-grey-200) text-(--rs-neutral-grey-700)'
                        }`}
                      >
                        {tab.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Inline Search */}
          <div className="px-3.5 pt-3 pb-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-(--rs-neutral-grey-400)" />
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={searchPlaceholder[resolvedTab]}
                aria-label={searchPlaceholder[resolvedTab]}
                className="w-full rounded-lg border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50)/60 py-1.5 pr-3 pl-8 text-xs text-(--rs-neutral-grey-800) placeholder:text-(--rs-neutral-grey-400) outline-none focus:border-(--rs-primary-400) focus:bg-white focus:ring-2 focus:ring-(--rs-primary-100)"
              />
            </div>
          </div>

          {/* Tab Body */}
          <div className="max-h-72 overflow-y-auto px-3 pb-2 space-y-2" role="tabpanel">
            {resolvedTab === 'activity' && (
              <div className="space-y-0.5">
                {filteredActivity.length > 0 && (
                  <SectionParentRow
                    heading="All Activity"
                    selectedCount={filteredActivity.filter((o) => selectedTypes.includes(o.value)).length}
                    totalCount={filteredActivity.length}
                    ariaLabel="Toggle all activity types"
                    onToggle={() =>
                      onChangeTypes(
                        toggleGroupItems(
                          selectedTypes,
                          filteredActivity.map((o) => o.value),
                        ),
                      )
                    }
                  />
                )}
                <div className="space-y-0.5 pl-6">
                  {filteredActivity.map((opt) => (
                    <FilterOptionRow
                      key={opt.value}
                      label={opt.label}
                      checked={selectedTypes.includes(opt.value)}
                      onToggle={() => onChangeTypes(toggleListItem(selectedTypes, opt.value))}
                    />
                  ))}
                </div>
                {filteredActivity.length === 0 && (
                  <p className="py-6 text-center text-xs italic text-(--rs-neutral-grey-400)">
                    No activity types match &ldquo;{query.trim()}&rdquo;
                  </p>
                )}
              </div>
            )}

            {resolvedTab === 'device' && (
              <div className="space-y-2">
                <p className="rounded-md bg-(--rs-neutral-grey-50) px-2.5 py-1.5 text-[11px] text-(--rs-neutral-grey-500)">
                  Applies to Clock In / Out and Portal Sign-In / Sign-Out events.
                </p>
                {filteredDevices.length > 0 ? (
                  <div className="space-y-0.5">
                    <SectionParentRow
                      heading="All Devices"
                      selectedCount={filteredDevices.filter((o) => selectedDevices.includes(o.value)).length}
                      totalCount={filteredDevices.length}
                      ariaLabel="Toggle all device types"
                      onToggle={() =>
                        onChangeDevices(
                          toggleGroupItems(
                            selectedDevices,
                            filteredDevices.map((o) => o.value),
                          ),
                        )
                      }
                    />
                    <div className="space-y-0.5 pl-6">
                      {filteredDevices.map((opt) => (
                        <FilterOptionRow
                          key={opt.value}
                          label={opt.label}
                          checked={selectedDevices.includes(opt.value)}
                          onToggle={() => onChangeDevices(toggleListItem(selectedDevices, opt.value))}
                        />
                      ))}
                    </div>
                  </div>
                ) : (
                  <p className="py-4 text-center text-xs italic text-(--rs-neutral-grey-400)">
                    No device types match &ldquo;{query.trim()}&rdquo;
                  </p>
                )}
              </div>
            )}

            {resolvedTab === 'projects' && (
              <div className="space-y-2">
                {filteredActiveProjects.length > 0 && (
                  <div className="space-y-0.5">
                    <SectionParentRow
                      heading="Active"
                      selectedCount={filteredActiveProjects.filter((p) => selectedProjectIds.includes(p.id)).length}
                      totalCount={filteredActiveProjects.length}
                      ariaLabel="Toggle all active projects"
                      onToggle={() =>
                        onChangeProjectIds(
                          toggleGroupItems(
                            selectedProjectIds,
                            filteredActiveProjects.map((p) => p.id),
                          ),
                        )
                      }
                    />
                    <div className="space-y-0.5 pl-6">
                      {filteredActiveProjects.map((p) => (
                        <FilterOptionRow
                          key={p.id}
                          label={p.identifier ? `${p.identifier} · ${p.name}` : p.name}
                          checked={selectedProjectIds.includes(p.id)}
                          onToggle={() => onChangeProjectIds(toggleListItem(selectedProjectIds, p.id))}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {filteredInactiveProjects.length > 0 && (
                  <div className="space-y-0.5">
                    <SectionParentRow
                      heading="Inactive"
                      selectedCount={filteredInactiveProjects.filter((p) => selectedProjectIds.includes(p.id)).length}
                      totalCount={filteredInactiveProjects.length}
                      ariaLabel="Toggle all inactive projects"
                      onToggle={() =>
                        onChangeProjectIds(
                          toggleGroupItems(
                            selectedProjectIds,
                            filteredInactiveProjects.map((p) => p.id),
                          ),
                        )
                      }
                    />
                    <div className="space-y-0.5 pl-6">
                      {filteredInactiveProjects.map((p) => (
                        <FilterOptionRow
                          key={p.id}
                          label={p.identifier ? `${p.identifier} · ${p.name}` : p.name}
                          checked={selectedProjectIds.includes(p.id)}
                          onToggle={() => onChangeProjectIds(toggleListItem(selectedProjectIds, p.id))}
                        />
                      ))}
                    </div>
                  </div>
                )}

                {filteredActiveProjects.length === 0 && filteredInactiveProjects.length === 0 && (
                  <p className="py-6 text-center text-xs italic text-(--rs-neutral-grey-400)">
                    {query.trim() ? `No projects match "${query.trim()}"` : 'No projects available.'}
                  </p>
                )}
              </div>
            )}

            {resolvedTab === 'roles' && showPeopleFacets && (
              <div className="space-y-0.5">
                {filteredRoles.length > 0 ? (
                  <>
                    <SectionParentRow
                      heading="All Roles"
                      selectedCount={filteredRoles.filter((r) => selectedRoles.includes(r)).length}
                      totalCount={filteredRoles.length}
                      ariaLabel="Toggle all roles"
                      onToggle={() => onChangeRoles(toggleGroupItems(selectedRoles, filteredRoles))}
                    />
                    <div className="space-y-0.5 pl-6">
                      {filteredRoles.map((r) => (
                        <FilterOptionRow
                          key={r}
                          label={roleLabel(r)}
                          checked={selectedRoles.includes(r)}
                          onToggle={() => onChangeRoles(toggleListItem(selectedRoles, r))}
                        />
                      ))}
                    </div>
                  </>
                ) : (
                  <p className="py-6 text-center text-xs italic text-(--rs-neutral-grey-400)">
                    No roles match &ldquo;{query.trim()}&rdquo;
                  </p>
                )}
              </div>
            )}

            {resolvedTab === 'teams' && showPeopleFacets && (
              <div className="space-y-0.5">
                {filteredTeams.length > 0 ? (
                  <>
                    <SectionParentRow
                      heading="All Teams"
                      selectedCount={filteredTeams.filter((t) => selectedTeams.includes(t)).length}
                      totalCount={filteredTeams.length}
                      ariaLabel="Toggle all teams"
                      onToggle={() => onChangeTeams(toggleGroupItems(selectedTeams, filteredTeams))}
                    />
                    <div className="space-y-0.5 pl-6">
                      {filteredTeams.map((t) => (
                        <FilterOptionRow
                          key={t}
                          label={t}
                          checked={selectedTeams.includes(t)}
                          onToggle={() => onChangeTeams(toggleListItem(selectedTeams, t))}
                        />
                      ))}
                    </div>
                  </>
                ) : (
                  <p className="py-6 text-center text-xs italic text-(--rs-neutral-grey-400)">
                    {query.trim() ? `No teams match "${query.trim()}"` : 'No teams available.'}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* Footer */}
          <div className="flex items-center justify-between gap-2 border-t border-(--rs-neutral-grey-100) bg-(--rs-neutral-grey-50)/50 px-3.5 py-2.5 rounded-b-xl">
            <div className="flex items-center gap-2 min-w-0">
              <span className="truncate text-[11px] text-(--rs-neutral-grey-500)">
                {activeSummaryLabel}
              </span>
              {totalActiveCount > 0 && (
                <button
                  type="button"
                  onClick={onClearAll}
                  className="shrink-0 text-[11px] font-medium text-(--rs-primary-600) hover:underline cursor-pointer"
                >
                  Clear Filters
                </button>
              )}
            </div>
            <Button
              type="button"
              size="sm"
              className="h-7 px-3 text-xs shrink-0"
              onClick={() => setOpen(false)}
            >
              Done
            </Button>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
