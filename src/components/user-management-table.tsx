'use client';

import { useState, useEffect, useRef, useMemo } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronsUpDown,
  Eye,
  FileText,
  Filter,
  Loader2,
  Mail,
  MailCheck,
  Pencil,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Trash2,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { manilaToday, sowBadge, isSowEnding } from '@/lib/sow-alerts';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { SendSetupEmailDialog, type SetupEmailTarget } from '@/components/send-setup-email-dialog';
import { PersonAvatar } from '@/components/person-avatar';
import { ToolAccessPopover } from '@/components/tool-access-popover';
import {
  MODAL_INPUT_CLS,
  UserProfileFormSections,
  type ProfileFormValues,
} from '@/components/user-profile-modal-sections';
import { createClient } from '@/lib/supabase/client';
import {
  defaultToolAccess,
  normalizeRole,
  roleDisplayLabel,
  type GateableToolKey,
} from '@/lib/rbac';
import { formatPhtRange12h, pacificRange } from '@/lib/schedule';
import { usePersistedJson } from '@/lib/use-persisted-json';
import { photoError } from '@/lib/user-photo';
import { directUpload } from '@/lib/direct-upload-client';
import type { DirectUploadReceipt, DirectUploadTicket } from '@/lib/direct-upload';
import { changeView } from '@/app/actions/view-actions';

export type UserDocumentItem = {
  id: number;
  userId: number;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: string;
};

export type UserRow = {
  id: number;
  username: string;
  name: string;
  email: string;
  role: string;
  team: string | null;
  jobTitle: string | null;
  memberCode: string | null;
  hourlyRateUsd: number | null;
  isActive: boolean;
  apiAccessEnabled: boolean;
  toolAccess: string[];
  dateOfBirth: string | null;
  location: string | null;
  startDate: string | null;
  endDate: string | null;
  endDateAutoRenew: boolean;
  driveUrl: string | null;
  documents: UserDocumentItem[];
  approvedHoursPerWeek: number;
  schedulePhtStart: string | null;
  schedulePhtEnd: string | null;
  setupEmailSentAt: string | null;
  // null = reports to the founder (Robbie Galoso) by default.
  reportsToUserId: number | null;
  alsoReportsToUserIds: number[];
  photoUrl: string | null;
  isHidden: boolean; // hidden from the org chart
};

const ROLE_OPTIONS = ['intern', 'ic', 'lead', 'admin', 'founder'];

const ROLE_BADGE: Record<string, string> = {
  admin:   'bg-purple-100 text-purple-700 border-purple-200',
  founder: 'bg-purple-100 text-purple-700 border-purple-200',
  ceo:     'bg-purple-100 text-purple-700 border-purple-200',
  lead:    'bg-blue-100 text-blue-700 border-blue-200',
  tl:      'bg-blue-100 text-blue-700 border-blue-200',
  manager: 'bg-blue-100 text-blue-700 border-blue-200',
  intern:  'bg-amber-100 text-amber-700 border-amber-200',
  ic:      'bg-(--rs-neutral-grey-100) text-(--rs-neutral-grey-600) border-(--rs-neutral-grey-200)',
};

type EditState = ProfileFormValues & {
  isActive: boolean;
  revokeKeysOnDisable: boolean;
};

type NewUserForm = ProfileFormValues & {
  password: string;
  sendSetupEmail: boolean;
  toolAccess: GateableToolKey[];
  toolAccessCustomized: boolean;
};

const EMPTY_FORM: NewUserForm = {
  email: '',
  password: '',
  name: '',
  username: '',
  role: 'ic',
  team: '',
  jobTitle: '',
  memberCode: '',
  hourlyRateUsd: '',
  dateOfBirth: '',
  location: '',
  startDate: '',
  endDate: '',
  endDateAutoRenew: false,
  driveUrl: '',
  approvedHoursPerWeek: '15',
  schedulePhtStart: '',
  schedulePhtEnd: '',
  apiAccessEnabled: true,
  sendSetupEmail: false,
  reportsToUserId: '',
  alsoReportsToUserIds: [],
  isHidden: false,
  toolAccess: [],
  toolAccessCustomized: false,
};

// ── Column sorting ───────────────────────────────────────────────────────────
type SortKey =
  | 'name'
  | 'role'
  | 'team'
  | 'email'
  | 'location'
  | 'dateOfBirth'
  | 'startDate'
  | 'endDate'
  | 'memberCode'
  | 'hourlyRateUsd'
  | 'isActive'
  | 'apiAccessEnabled'
  | 'approvedHoursPerWeek';
type SortDir = 'asc' | 'desc';

function compareUsers(a: UserRow, b: UserRow, key: SortKey): number {
  if (key === 'hourlyRateUsd') return (a.hourlyRateUsd ?? -1) - (b.hourlyRateUsd ?? -1);
  if (key === 'approvedHoursPerWeek') return a.approvedHoursPerWeek - b.approvedHoursPerWeek;
  if (key === 'isActive') return (a.isActive ? 1 : 0) - (b.isActive ? 1 : 0);
  if (key === 'apiAccessEnabled') return (a.apiAccessEnabled ? 1 : 0) - (b.apiAccessEnabled ? 1 : 0);
  if (key === 'endDate') {
    const av = a.endDateAutoRenew ? '9999-12-31' : (a.endDate ?? '');
    const bv = b.endDateAutoRenew ? '9999-12-31' : (b.endDate ?? '');
    if (!av && bv) return 1;
    if (av && !bv) return -1;
    return av.localeCompare(bv);
  }
  const av = (a[key] ?? '') as string;
  const bv = (b[key] ?? '') as string;
  if (!av && bv) return 1;
  if (av && !bv) return -1;
  return av.localeCompare(bv, undefined, { numeric: true, sensitivity: 'base' });
}

// ── Column show/hide (grouped alphabetically into PROFILE & WORK PROFILE) ────
export type ColKey =
  | 'dateOfBirth'
  | 'email'
  | 'file'
  | 'location'
  | 'memberCode'
  | 'apiAccessEnabled'
  | 'approvedHoursPerWeek'
  | 'team'
  | 'endDate'
  | 'hourlyRateUsd'
  | 'reportsTo'
  | 'role'
  | 'schedule'
  | 'startDate'
  | 'isActive'
  | 'toolAccess';

export const PROFILE_COLUMNS: ReadonlyArray<{ key: ColKey; label: string }> = [
  { key: 'dateOfBirth', label: 'Date of Birth' },
  { key: 'email',       label: 'Email' },
  { key: 'file',        label: 'File' },
  { key: 'location',    label: 'Location' },
  { key: 'memberCode',  label: 'Member Code' },
];

export const WORK_PROFILE_COLUMNS: ReadonlyArray<{ key: ColKey; label: string }> = [
  { key: 'apiAccessEnabled',     label: 'AI API' },
  { key: 'approvedHoursPerWeek', label: 'Approved Hours' },
  { key: 'team',                 label: 'Department' },
  { key: 'endDate',              label: 'End Date' },
  { key: 'hourlyRateUsd',        label: 'Hourly Rate' },
  { key: 'reportsTo',            label: 'Reports To' },
  { key: 'role',                 label: 'Role' },
  { key: 'schedule',             label: 'Schedule' },
  { key: 'startDate',            label: 'Start Date' },
  { key: 'isActive',             label: 'Status' },
  { key: 'toolAccess',           label: 'Tool Access' },
];

const ALL_COLUMNS = [...PROFILE_COLUMNS, ...WORK_PROFILE_COLUMNS];

// Default columns checked in the spec & mockups.
export const DEFAULT_VISIBLE_COLS: ColKey[] = [
  'role',
  'team',
  'approvedHoursPerWeek',
  'schedule',
  'endDate',
  'toolAccess',
  'isActive',
];
const COLS_KEY = 'usersTableColumns:v2';

// ── Filters (role / team / active / sowEnding) ───────────────────────────────
type ActiveFilter = 'all' | 'active' | 'inactive';
const NO_TEAM = '__no_team__';
const FILTERS_KEY = 'usersTableFilters:v1';
type PersistedFilters = { roles: string[]; teams: string[]; active: ActiveFilter; sowEnding?: boolean };
const DEFAULT_FILTERS: PersistedFilters = { roles: [], teams: [], active: 'active', sowEnding: false };

const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const parseCols = (stored: unknown): ColKey[] =>
  isStringArray(stored) ? stored.filter((k): k is ColKey => ALL_COLUMNS.some((c) => c.key === k)) : DEFAULT_VISIBLE_COLS;
const parseFilters = (stored: unknown): PersistedFilters => {
  const s = (stored ?? {}) as Partial<Record<keyof PersistedFilters, unknown>>;
  return {
    roles: isStringArray(s.roles) ? s.roles : [],
    teams: isStringArray(s.teams) ? s.teams : [],
    active: s.active === 'all' || s.active === 'active' || s.active === 'inactive' ? s.active : DEFAULT_FILTERS.active,
    sowEnding: s.sowEnding === true,
  };
};

function SowEndBadge({ endDate, today }: { endDate: string | null; today: string }) {
  const badge = sowBadge(endDate, today);
  if (!badge) return null;
  const tone = badge.kind === 'ended'
    ? 'bg-(--rs-neutral-grey-100) text-(--rs-neutral-grey-600)'
    : badge.urgent
      ? 'bg-red-50 text-red-700 border border-red-200'
      : 'bg-amber-50 text-amber-800 border border-amber-200';
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${tone}`}>
      {badge.label}
    </span>
  );
}

function formatUsd(value: number | null): string {
  if (value == null) return '';
  return value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function fmtDate(value: string | null): string {
  if (!value) return '';
  const d = new Date(value + 'T00:00:00');
  if (isNaN(d.getTime())) return value;
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

function fmtSent(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'Asia/Manila' });
}

function pstLabel(start: string | null, end: string | null): { range: string; zone: string } | null {
  return pacificRange(start, end);
}

function validateEditForm(f: EditState): string | null {
  if (!f.name.trim()) return 'Full name is required';
  if (!/^[a-z0-9_.-]{2,64}$/.test(f.username.trim().toLowerCase())) {
    return 'Username must be 2–64 chars: letters, numbers, _ . -';
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(f.email.trim())) return 'Enter a valid email address';
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const dateChecks: [string, string][] = [
    ['Date of birth', f.dateOfBirth],
    ['Start date', f.startDate],
    ...(f.endDateAutoRenew ? [] : ([['End date', f.endDate]] as [string, string][])),
  ];
  for (const [label, value] of dateChecks) {
    if (value.trim() && !dateRe.test(value.trim())) return `${label} must be YYYY-MM-DD`;
  }
  if (f.driveUrl.trim()) {
    try {
      const u = new URL(f.driveUrl.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'Drive link must be an http(s) URL';
    } catch {
      return 'Drive link must be a valid URL';
    }
  }
  if (f.hourlyRateUsd.trim()) {
    const n = Number(f.hourlyRateUsd.trim());
    if (!Number.isFinite(n)) return 'Hourly rate must be a number';
    if (n < 0) return 'Hourly rate cannot be negative';
  }
  const ah = Number((f.approvedHoursPerWeek || '15').trim());
  if (!Number.isInteger(ah) || ah < 1 || ah > 60) return 'Approved hours must be between 1 and 60';
  return null;
}

function normalizeRealtimeUserPatch(raw: Record<string, unknown>): Partial<UserRow> {
  const patch: Partial<UserRow> = {};
  if ('id' in raw && typeof raw.id === 'number') patch.id = raw.id;
  if ('username' in raw && typeof raw.username === 'string') patch.username = raw.username;
  if ('name' in raw && typeof raw.name === 'string') patch.name = raw.name;
  if ('email' in raw && typeof raw.email === 'string') patch.email = raw.email;
  if ('role' in raw && typeof raw.role === 'string') patch.role = raw.role;
  if ('team' in raw) patch.team = (raw.team as string | null) ?? null;
  if ('job_title' in raw) patch.jobTitle = (raw.job_title as string | null) ?? null;
  if ('member_code' in raw) patch.memberCode = (raw.member_code as string | null) ?? null;
  if ('hourly_rate_usd' in raw) {
    patch.hourlyRateUsd = raw.hourly_rate_usd == null ? null : Number(raw.hourly_rate_usd);
  }
  if ('is_active' in raw) patch.isActive = Boolean(raw.is_active);
  if ('api_access_enabled' in raw) patch.apiAccessEnabled = Boolean(raw.api_access_enabled ?? true);
  if ('apiAccessEnabled' in raw && typeof raw.apiAccessEnabled === 'boolean') {
    patch.apiAccessEnabled = raw.apiAccessEnabled;
  }
  if ('tool_access' in raw && Array.isArray(raw.tool_access)) {
    patch.toolAccess = raw.tool_access.filter((v): v is string => typeof v === 'string');
  }
  if ('date_of_birth' in raw) patch.dateOfBirth = (raw.date_of_birth as string | null) ?? null;
  if ('location' in raw) patch.location = (raw.location as string | null) ?? null;
  if ('start_date' in raw) patch.startDate = (raw.start_date as string | null) ?? null;
  if ('end_date' in raw) patch.endDate = (raw.end_date as string | null) ?? null;
  if ('end_date_auto_renew' in raw) patch.endDateAutoRenew = Boolean(raw.end_date_auto_renew ?? false);
  if ('drive_url' in raw) patch.driveUrl = (raw.drive_url as string | null) ?? null;
  if ('approved_hours_per_week' in raw) {
    patch.approvedHoursPerWeek = raw.approved_hours_per_week == null ? 15 : Number(raw.approved_hours_per_week);
  }
  if ('schedule_pht_start' in raw) patch.schedulePhtStart = (raw.schedule_pht_start as string | null) ?? null;
  if ('schedule_pht_end' in raw) patch.schedulePhtEnd = (raw.schedule_pht_end as string | null) ?? null;
  if ('setup_email_sent_at' in raw) patch.setupEmailSentAt = (raw.setup_email_sent_at as string | null) ?? null;
  return patch;
}

function normalizeRealtimeUserInsert(raw: Record<string, unknown>): UserRow {
  const patch = normalizeRealtimeUserPatch(raw);
  return {
    id: patch.id ?? Number(raw.id),
    username: patch.username ?? '',
    name: patch.name ?? '',
    email: patch.email ?? '',
    role: patch.role ?? 'ic',
    team: patch.team ?? null,
    jobTitle: patch.jobTitle ?? null,
    memberCode: patch.memberCode ?? null,
    hourlyRateUsd: patch.hourlyRateUsd ?? null,
    isActive: patch.isActive ?? true,
    apiAccessEnabled: patch.apiAccessEnabled ?? true,
    toolAccess: patch.toolAccess ?? [],
    dateOfBirth: patch.dateOfBirth ?? null,
    location: patch.location ?? null,
    startDate: patch.startDate ?? null,
    endDate: patch.endDate ?? null,
    endDateAutoRenew: patch.endDateAutoRenew ?? false,
    driveUrl: patch.driveUrl ?? null,
    documents: [],
    approvedHoursPerWeek: patch.approvedHoursPerWeek ?? 15,
    schedulePhtStart: patch.schedulePhtStart ?? null,
    schedulePhtEnd: patch.schedulePhtEnd ?? null,
    setupEmailSentAt: patch.setupEmailSentAt ?? null,
    reportsToUserId: null,
    alsoReportsToUserIds: [],
    photoUrl: null,
    isHidden: false,
  };
}

export function UserManagementTable({
  initialUsers,
  currentUserId,
  onUsersChange,
}: {
  initialUsers: UserRow[];
  currentUserId?: number;
  onUsersChange?: (nextUsers: UserRow[]) => void;
}) {
  const [userList, setUserList] = useState<UserRow[]>(initialUsers);
  const onUsersChangeRef = useRef(onUsersChange);
  useEffect(() => { onUsersChangeRef.current = onUsersChange; }, [onUsersChange]);
  const isFirstUsersRender = useRef(true);
  useEffect(() => {
    if (isFirstUsersRender.current) {
      isFirstUsersRender.current = false;
      return;
    }
    onUsersChangeRef.current?.(userList);
  }, [userList]);
  const [liveAlert, setLiveAlert] = useState<string | null>(null);
  const alertTimer = useRef<ReturnType<typeof setTimeout>>(null);

  // Soft remove (deactivate) / restore
  const [pendingRemove, setPendingRemove] = useState<UserRow | null>(null);
  const [togglingActive, setTogglingActive] = useState(false);

  // Profile modal (clicking a name or Edit pencil)
  const [profileUser, setProfileUser] = useState<UserRow | null>(null);

  // Account-setup email dialog
  const [setupEmailUser, setSetupEmailUser] = useState<SetupEmailTarget | null>(null);
  const markSetupSent = (userId: number, sentAt: string) =>
    setUserList((prev) => prev.map((u) => (u.id === userId ? { ...u, setupEmailSentAt: sentAt } : u)));

  // Search box
  const [searchQuery, setSearchQuery] = useState('');

  // Column show/hide, persisted in localStorage.
  const [storedCols, setStoredCols] = usePersistedJson(COLS_KEY, DEFAULT_VISIBLE_COLS, parseCols);
  const visibleCols = useMemo(() => new Set(storedCols), [storedCols]);
  const [colsMenuOpen, setColsMenuOpen] = useState(false);
  const toggleCol = (key: ColKey) => {
    const next = new Set(visibleCols);
    if (next.has(key)) next.delete(key); else next.add(key);
    setStoredCols([...next]);
  };
  const show = (key: ColKey) => visibleCols.has(key);

  // Filters (role / team / active / sowEnding)
  const [storedFilters, setStoredFilters] = usePersistedJson(FILTERS_KEY, DEFAULT_FILTERS, parseFilters);
  const filterRoles = useMemo(() => new Set(storedFilters.roles), [storedFilters]);
  const filterTeams = useMemo(() => new Set(storedFilters.teams), [storedFilters]);
  const filterActive = storedFilters.active;
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const filterSowEnding = storedFilters.sowEnding === true;
  const persistFilters = (roles: Set<string>, teams: Set<string>, active: ActiveFilter, sowEnding = filterSowEnding) =>
    setStoredFilters({ roles: [...roles], teams: [...teams], active, sowEnding });
  const toggleFilterSowEnding = () => persistFilters(filterRoles, filterTeams, filterActive, !filterSowEnding);
  const sowToday = useMemo(() => manilaToday(), []);
  const toggleFilterRole = (role: string) => {
    const next = new Set(filterRoles);
    if (next.has(role)) next.delete(role); else next.add(role);
    persistFilters(next, filterTeams, filterActive);
  };
  const toggleFilterTeam = (team: string) => {
    const next = new Set(filterTeams);
    if (next.has(team)) next.delete(team); else next.add(team);
    persistFilters(filterRoles, next, filterActive);
  };
  const setFilterActivePersisted = (active: ActiveFilter) => persistFilters(filterRoles, filterTeams, active);
  const clearFilters = () => persistFilters(new Set(), new Set(), 'all', false);

  const availableRoles = useMemo(
    () => Array.from(new Set(userList.map((u) => u.role))).sort((a, b) => roleDisplayLabel(a).localeCompare(roleDisplayLabel(b))),
    [userList],
  );
  const availableTeams = useMemo(
    () =>
      Array.from(new Set(userList.map((u) => u.team || NO_TEAM))).sort((a, b) => {
        if (a === NO_TEAM) return 1;
        if (b === NO_TEAM) return -1;
        return a.localeCompare(b);
      }),
    [userList],
  );
  const activeFilterCount =
    filterRoles.size + filterTeams.size + (filterActive !== 'all' ? 1 : 0) + (filterSowEnding ? 1 : 0);

  const userNameById = useMemo(() => {
    const map = new Map<number, string>();
    for (const u of userList) map.set(u.id, u.name);
    return map;
  }, [userList]);

  useEffect(() => {
    const supabase = createClient();
    const channel = supabase
      .channel('users-realtime')
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'users' },
        (payload) => {
          if (payload.eventType === 'INSERT') {
            const newUser = normalizeRealtimeUserInsert((payload.new ?? {}) as Record<string, unknown>);
            setUserList((prev) => {
              if (prev.some((u) => u.id === newUser.id)) return prev;
              return [...prev, newUser].sort((a, b) => a.name.localeCompare(b.name));
            });
            setLiveAlert(`${newUser.name || 'Someone'} just joined!`);
            if (alertTimer.current) clearTimeout(alertTimer.current);
            alertTimer.current = setTimeout(() => setLiveAlert(null), 6000);
          } else if (payload.eventType === 'UPDATE') {
            const raw = (payload.new ?? {}) as Record<string, unknown>;
            const updatedPatch = normalizeRealtimeUserPatch(raw);
            const targetId = updatedPatch.id;
            if (targetId != null) {
              setUserList((prev) => prev.map((u) => (u.id === targetId ? { ...u, ...updatedPatch } : u)));
            }
          }
        },
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
      if (alertTimer.current) clearTimeout(alertTimer.current);
    };
  }, []);

  // Edit existing user state
  const [editForm, setEditForm] = useState<EditState>({
    name: '',
    username: '',
    email: '',
    jobTitle: '',
    role: 'ic',
    isActive: true,
    apiAccessEnabled: true,
    revokeKeysOnDisable: false,
    team: '',
    memberCode: '',
    hourlyRateUsd: '',
    dateOfBirth: '',
    location: '',
    startDate: '',
    endDate: '',
    endDateAutoRenew: false,
    driveUrl: '',
    approvedHoursPerWeek: '15',
    schedulePhtStart: '',
    schedulePhtEnd: '',
    reportsToUserId: '',
    alsoReportsToUserIds: [],
    isHidden: false,
  });
  const [pendingPhoto, setPendingPhoto] = useState<File | null>(null);
  const pendingPhotoPreview = useMemo(() => (pendingPhoto ? URL.createObjectURL(pendingPhoto) : null), [pendingPhoto]);
  useEffect(() => () => { if (pendingPhotoPreview) URL.revokeObjectURL(pendingPhotoPreview); }, [pendingPhotoPreview]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Document upload / remove state (edit mode + create mode)
  const [uploadingDocs, setUploadingDocs] = useState(false);
  const [removingDocId, setRemovingDocId] = useState<number | null>(null);
  const [docError, setDocError] = useState('');
  const [pendingCreateFiles, setPendingCreateFiles] = useState<File[]>([]);

  // Column sorting
  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: 'name', dir: 'asc' });
  const toggleSort = (key: SortKey) =>
    setSort((s) => (s.key === key ? { key, dir: s.dir === 'asc' ? 'desc' : 'asc' } : { key, dir: 'asc' }));

  const filteredUsers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return userList.filter((u) => {
      if (filterActive === 'active' && !u.isActive) return false;
      if (filterActive === 'inactive' && u.isActive) return false;
      if (filterRoles.size > 0 && !filterRoles.has(u.role)) return false;
      if (filterTeams.size > 0 && !filterTeams.has(u.team || NO_TEAM)) return false;
      if (filterSowEnding && (u.endDateAutoRenew || !isSowEnding(u.endDate, sowToday))) return false;
      if (q) {
        const haystack = [
          u.name,
          u.username,
          u.email,
          u.team ?? '',
          roleDisplayLabel(u.role),
          u.location ?? '',
          u.memberCode ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });
  }, [userList, filterActive, filterRoles, filterTeams, filterSowEnding, sowToday, searchQuery]);

  const sortedUsers = useMemo(() => {
    const dirMul = sort.dir === 'asc' ? 1 : -1;
    return [...filteredUsers].sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return compareUsers(a, b, sort.key) * dirMul;
    });
  }, [filteredUsers, sort]);

  // Create new user modal state
  const [showCreate, setShowCreate] = useState(false);
  const [newForm, setNewForm] = useState<NewUserForm>(EMPTY_FORM);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');

  // Auto-save Tool Access (shared by table cell popover and Edit modal popover)
  const updateUserToolAccess = async (user: UserRow, nextTools: GateableToolKey[]): Promise<void> => {
    const prevTools = user.toolAccess;
    setUserList((list) => list.map((u) => (u.id === user.id ? { ...u, toolAccess: nextTools } : u)));
    setProfileUser((p) => (p && p.id === user.id ? { ...p, toolAccess: nextTools } : p));

    try {
      const res = await fetch('/api/admin/users', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: user.id, toolAccess: nextTools }),
      });
      const data = (await res.json().catch(() => ({}))) as { user?: Partial<UserRow>; error?: string };
      if (!res.ok || !data.user) {
        setUserList((list) => list.map((u) => (u.id === user.id ? { ...u, toolAccess: prevTools } : u)));
        setProfileUser((p) => (p && p.id === user.id ? { ...p, toolAccess: prevTools } : p));
        throw new Error(data.error ?? `Failed to update ${user.name}'s tool access`);
      }
      const authoritative = data.user.toolAccess ?? nextTools;
      setUserList((list) => list.map((u) => (u.id === user.id ? { ...u, toolAccess: authoritative } : u)));
      setProfileUser((p) => (p && p.id === user.id ? { ...p, toolAccess: authoritative } : p));
    } catch (err) {
      setUserList((list) => list.map((u) => (u.id === user.id ? { ...u, toolAccess: prevTools } : u)));
      setProfileUser((p) => (p && p.id === user.id ? { ...p, toolAccess: prevTools } : p));
      throw err instanceof Error ? err : new Error('Request failed');
    }
  };

  // Document upload via direct signed URLs
  const uploadUserDocuments = async (userId: number, files: File[]): Promise<UserDocumentItem[]> => {
    const added: UserDocumentItem[] = [];
    for (const file of files) {
      let recordedDoc: UserDocumentItem | null = null;
      await directUpload({
        file,
        policy: 'user_document',
        prepare: async (meta) => {
          const res = await fetch(`/api/admin/users/${userId}/documents`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'prepare',
              fileName: meta.name,
              size: meta.size,
              type: meta.type,
            }),
          });
          const data = (await res.json().catch(() => ({}))) as { ticket?: DirectUploadTicket; error?: string };
          if (!res.ok || !data.ticket) return { ok: false, error: data.error ?? 'Could not start upload' };
          return { ok: true, data: data.ticket };
        },
        record: async (receipt: DirectUploadReceipt) => {
          const res = await fetch(`/api/admin/users/${userId}/documents`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'record', ...receipt }),
          });
          const data = (await res.json().catch(() => ({}))) as { document?: UserDocumentItem; error?: string };
          if (!res.ok || !data.document) return { ok: false, error: data.error ?? 'Could not save document' };
          recordedDoc = data.document;
          return { ok: true };
        },
      });
      if (recordedDoc) added.push(recordedDoc);
    }
    return added;
  };

  const handleEditAddFiles = async (files: File[]) => {
    if (!profileUser) return;
    const userId = profileUser.id;
    setUploadingDocs(true);
    setDocError('');
    try {
      const added = await uploadUserDocuments(userId, files);
      if (added.length) {
        setUserList((prev) =>
          prev.map((u) => (u.id === userId ? { ...u, documents: [...added, ...u.documents] } : u)),
        );
        setProfileUser((p) => (p && p.id === userId ? { ...p, documents: [...added, ...p.documents] } : p));
      }
    } catch (err) {
      setDocError(err instanceof Error ? err.message : 'Document upload failed');
    } finally {
      setUploadingDocs(false);
    }
  };

  const handleRemoveDocument = async (doc: UserDocumentItem) => {
    if (!profileUser) return;
    const userId = profileUser.id;
    setRemovingDocId(doc.id);
    setDocError('');
    try {
      const res = await fetch(`/api/admin/users/${userId}/documents/${doc.id}`, { method: 'DELETE' });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        setDocError(data.error ?? 'Failed to remove document');
        return;
      }
      setUserList((prev) =>
        prev.map((u) => (u.id === userId ? { ...u, documents: u.documents.filter((d) => d.id !== doc.id) } : u)),
      );
      setProfileUser((p) =>
        p && p.id === userId ? { ...p, documents: p.documents.filter((d) => d.id !== doc.id) } : p,
      );
    } catch {
      setDocError('Failed to remove document');
    } finally {
      setRemovingDocId(null);
    }
  };

  const handleOpenDocument = async (doc: UserDocumentItem) => {
    setDocError('');
    try {
      const res = await fetch(`/api/admin/users/${doc.userId}/documents/${doc.id}`);
      const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
      if (!res.ok || !data.url) {
        setDocError(data.error ?? 'Could not open document');
        return;
      }
      window.open(data.url, '_blank', 'noopener,noreferrer');
    } catch {
      setDocError('Could not open document');
    }
  };

  // Open Edit User Profile modal
  const openProfile = (user: UserRow) => {
    setProfileUser(user);
    setPendingPhoto(null);
    setError('');
    setDocError('');
    setEditForm({
      name: user.name,
      username: user.username,
      email: user.email,
      jobTitle: user.jobTitle ?? '',
      role: user.role,
      isActive: user.isActive,
      apiAccessEnabled: Boolean(user.apiAccessEnabled ?? true),
      revokeKeysOnDisable: false,
      team: user.team ?? '',
      memberCode: user.memberCode ?? '',
      hourlyRateUsd: user.hourlyRateUsd != null ? String(user.hourlyRateUsd) : '',
      dateOfBirth: user.dateOfBirth ?? '',
      location: user.location ?? '',
      startDate: user.startDate ?? '',
      endDate: user.endDate ?? '',
      endDateAutoRenew: Boolean(user.endDateAutoRenew),
      driveUrl: user.driveUrl ?? '',
      approvedHoursPerWeek: String(user.approvedHoursPerWeek ?? 15),
      schedulePhtStart: user.schedulePhtStart ?? '',
      schedulePhtEnd: user.schedulePhtEnd ?? '',
      reportsToUserId: user.reportsToUserId != null ? String(user.reportsToUserId) : '',
      alsoReportsToUserIds: user.alsoReportsToUserIds,
      isHidden: user.isHidden,
    });
  };
  const closeProfile = () => {
    setProfileUser(null);
    setError('');
    setDocError('');
  };

  const saveProfile = async () => {
    if (!profileUser) return;
    const invalid = validateEditForm(editForm);
    if (invalid) { setError(invalid); return; }
    const userId = profileUser.id;
    setSaving(true);
    setError('');
    try {
      const res = await fetch('/api/admin/users', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id:                   userId,
          name:                 editForm.name.trim(),
          username:             editForm.username.trim().toLowerCase(),
          email:                editForm.email.trim().toLowerCase(),
          jobTitle:             editForm.jobTitle.trim() || null,
          role:                 editForm.role,
          isActive:             editForm.isActive ? 1 : 0,
          team:                 editForm.team.trim() || null,
          location:             editForm.location.trim() || null,
          memberCode:           editForm.memberCode.trim() || null,
          hourlyRateUsd:        editForm.hourlyRateUsd.trim() === '' ? null : editForm.hourlyRateUsd.trim(),
          dateOfBirth:          editForm.dateOfBirth.trim() || null,
          startDate:            editForm.startDate.trim() || null,
          endDate:              editForm.endDateAutoRenew ? null : (editForm.endDate.trim() || null),
          endDateAutoRenew:     editForm.endDateAutoRenew,
          driveUrl:             editForm.driveUrl.trim() || null,
          approvedHoursPerWeek: Number(editForm.approvedHoursPerWeek) || 15,
          schedulePhtStart:     editForm.schedulePhtStart.trim() || null,
          schedulePhtEnd:       editForm.schedulePhtEnd.trim() || null,
        }),
      });
      const data = (await res.json()) as { user?: Partial<UserRow>; error?: string };
      if (!res.ok) { setError(data.error ?? 'Failed to save'); return; }

      const afterStep1: UserRow = { ...profileUser, ...data.user };
      setUserList((prev) => prev.map((u) => (u.id === userId ? afterStep1 : u)));
      setProfileUser(afterStep1);

      const res2 = await fetch(`/api/admin/users/${userId}/reporting`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reportsToUserId: editForm.reportsToUserId ? Number(editForm.reportsToUserId) : null,
          alsoReportsToUserIds: editForm.alsoReportsToUserIds,
          isHidden: editForm.isHidden,
        }),
      });
      const reporting = (await res2.json()) as {
        reportsToUserId?: number | null;
        alsoReportsToUserIds?: number[];
        isHidden?: boolean;
        error?: string;
      };
      if (!res2.ok) {
        setError(reporting.error ?? 'Saved, but reporting lines failed to save');
        return;
      }

      const afterStep2: UserRow = { ...afterStep1, ...reporting };
      setUserList((prev) => prev.map((u) => (u.id === userId ? afterStep2 : u)));
      setProfileUser(afterStep2);

      if (editForm.apiAccessEnabled !== afterStep2.apiAccessEnabled) {
        const res3 = await fetch(`/api/admin/users/${userId}/api-access`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            enabled: editForm.apiAccessEnabled,
            revokeExistingKeys: !editForm.apiAccessEnabled && editForm.revokeKeysOnDisable,
          }),
        });
        const accessData = (await res3.json().catch(() => ({}))) as { apiAccessEnabled?: boolean; error?: string };
        if (!res3.ok) {
          setError(accessData.error ?? 'Saved profile, but failed to update AI API access');
          return;
        }
        const afterStep3: UserRow = {
          ...afterStep2,
          apiAccessEnabled: Boolean(accessData.apiAccessEnabled ?? editForm.apiAccessEnabled),
        };
        setUserList((prev) => prev.map((u) => (u.id === userId ? afterStep3 : u)));
        setProfileUser(afterStep3);
      }

      if (pendingPhoto) {
        if (!(await uploadPhoto(userId, pendingPhoto))) return;
        setPendingPhoto(null);
      }
      setProfileUser(null);
    } catch {
      setError('Request failed');
    } finally {
      setSaving(false);
    }
  };

  const uploadPhoto = async (userId: number, file: File): Promise<boolean> => {
    try {
      const fd = new FormData();
      fd.append('photo', file);
      const res = await fetch(`/api/admin/users/${userId}/reporting`, { method: 'POST', body: fd });
      const data = (await res.json()) as { photoUrl?: string; error?: string };
      if (!res.ok || !data.photoUrl) { setError(data.error ?? 'Photo upload failed'); return false; }
      setUserList((prev) => prev.map((u) => (u.id === userId ? { ...u, photoUrl: data.photoUrl! } : u)));
      setProfileUser((p) => (p && p.id === userId ? { ...p, photoUrl: data.photoUrl! } : p));
      return true;
    } catch {
      setError('Photo upload failed');
      return false;
    }
  };

  const saveOwnRole = async () => {
    if (!profileUser) return;
    const userId = profileUser.id;
    setSaving(true);
    setError('');
    try {
      const res = await fetch('/api/admin/users', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: userId, role: editForm.role }),
      });
      const data = (await res.json()) as { user?: Partial<UserRow>; error?: string };
      if (!res.ok) { setError(data.error ?? 'Failed to save'); return; }
      if (data.user) setUserList((prev) => prev.map((u) => (u.id === userId ? { ...u, ...data.user } : u)));
      if (pendingPhoto && !(await uploadPhoto(userId, pendingPhoto))) return;
      setProfileUser(null);
    } catch {
      setError('Request failed');
    } finally {
      setSaving(false);
    }
  };

  const setActive = async (user: UserRow, active: boolean) => {
    setTogglingActive(true);
    setError('');
    try {
      const res = await fetch('/api/admin/users', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: user.id, isActive: active ? 1 : 0 }),
      });
      const data = (await res.json()) as { user?: Partial<UserRow>; error?: string };
      if (!res.ok) { setError(data.error ?? 'Failed to update'); return; }
      if (data.user) setUserList((prev) => prev.map((u) => (u.id === user.id ? { ...u, ...data.user } : u)));
      setPendingRemove(null);
    } catch {
      setError('Request failed');
    } finally {
      setTogglingActive(false);
    }
  };

  const openCreate = () => {
    setNewForm(EMPTY_FORM);
    setPendingPhoto(null);
    setPendingCreateFiles([]);
    setCreateError('');
    setDocError('');
    setShowCreate(true);
  };
  const closeCreate = () => {
    setShowCreate(false);
    setCreateError('');
    setDocError('');
    setPendingCreateFiles([]);
  };

  const updateCreateField = <K extends keyof ProfileFormValues>(key: K, value: ProfileFormValues[K]) => {
    setNewForm((prev) => {
      const next: NewUserForm = { ...prev, [key]: value };
      // Re-seed default tools when role or department changes until admin explicitly customizes them.
      if ((key === 'role' || key === 'team') && !prev.toolAccessCustomized) {
        next.toolAccess = defaultToolAccess(normalizeRole(next.role), next.team || null);
      }
      return next;
    });
  };

  const submitCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreating(true);
    setCreateError('');
    try {
      const {
        sendSetupEmail,
        reportsToUserId,
        alsoReportsToUserIds,
        isHidden,
        toolAccess,
        toolAccessCustomized,
        ...payload
      } = newForm;
      const bodyPayload = {
        ...payload,
        endDate: payload.endDateAutoRenew ? null : (payload.endDate || null),
        ...(toolAccessCustomized ? { toolAccess } : {}),
      };
      const res = await fetch('/api/admin/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
      });
      const data = (await res.json()) as { user?: Omit<UserRow, 'documents' | 'reportsToUserId' | 'alsoReportsToUserIds' | 'photoUrl' | 'isHidden'>; error?: string };
      if (!res.ok) { setCreateError(data.error ?? 'Failed to create user'); return; }
      const created: UserRow | undefined = data.user
        ? {
            ...data.user,
            documents: [],
            reportsToUserId: null,
            alsoReportsToUserIds: [],
            photoUrl: null,
            isHidden: false,
          }
        : undefined;
      const filesToUpload = [...pendingCreateFiles];
      const photoToUpload = pendingPhoto;
      if (created) setUserList((prev) => [...prev, created].sort((a, b) => a.name.localeCompare(b.name)));
      closeCreate();

      if (created && photoToUpload) void uploadPhoto(created.id, photoToUpload);

      if (created && filesToUpload.length > 0) {
        try {
          const uploadedDocs = await uploadUserDocuments(created.id, filesToUpload);
          if (uploadedDocs.length) {
            setUserList((prev) =>
              prev.map((u) => (u.id === created.id ? { ...u, documents: [...uploadedDocs, ...u.documents] } : u)),
            );
          }
        } catch (err) {
          setError(
            `${created.name} was created, but some documents failed to upload: ${err instanceof Error ? err.message : 'upload error'}`,
          );
        }
      }

      if (created && (reportsToUserId || alsoReportsToUserIds.length || isHidden)) {
        const reporting = {
          reportsToUserId: reportsToUserId ? Number(reportsToUserId) : null,
          alsoReportsToUserIds,
          isHidden,
        };
        const r = await fetch(`/api/admin/users/${created.id}/reporting`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reporting),
        });
        if (r.ok) setUserList((prev) => prev.map((u) => (u.id === created.id ? { ...u, ...reporting } : u)));
        else setError(`${created.name} was created, but their reporting lines could not be saved.`);
      }

      if (sendSetupEmail && created) {
        try {
          const r2 = await fetch(`/api/admin/users/${created.id}/send-setup-email`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          });
          const d2 = (await r2.json()) as { ok?: boolean; sentAt?: string; error?: string };
          if (r2.ok && d2.ok && d2.sentAt) {
            markSetupSent(created.id, d2.sentAt);
          } else {
            setError(`${created.name} was created, but the setup email could not be sent: ${d2.error ?? 'unknown error'}`);
          }
        } catch {
          setError(`${created.name} was created, but the setup email request failed.`);
        }
      }
    } catch {
      setCreateError('Request failed');
    } finally {
      setCreating(false);
    }
  };

  const handleImpersonate = async (user: UserRow) => {
    await changeView(user.id);
  };

  const totalColSpan = visibleCols.size + 2;

  return (
    <TooltipProvider delay={150}>
      <div className="space-y-3">
        {liveAlert && (
          <div className="flex items-center gap-2.5 rounded-lg border border-green-200 bg-green-50 px-4 py-2.5 text-sm text-green-700">
            <span className="relative flex h-2.5 w-2.5 shrink-0">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-green-500" />
            </span>
            <Users className="h-4 w-4 shrink-0" />
            {liveAlert}
          </div>
        )}

        {error && !profileUser && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
        )}

        {/* Toolbar: Search + Filter + Columns + Add User */}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <div className="relative w-full sm:w-56">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-(--rs-neutral-grey-400)" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search"
              aria-label="Search users"
              className="h-9 w-full rounded-lg border border-(--rs-neutral-grey-200) bg-white pr-8 pl-9 text-sm text-(--rs-neutral-grey-800) placeholder:text-(--rs-neutral-grey-400) outline-none focus:border-(--rs-primary-400) focus:ring-2 focus:ring-(--rs-primary-100)"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-(--rs-neutral-grey-400) hover:text-(--rs-neutral-grey-600)"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          {/* Filter menu */}
          <div className="relative">
            <Button variant="outline" onClick={() => setFilterMenuOpen((o) => !o)} className="gap-2">
              <Filter className="h-4 w-4" />
              Filter
              {activeFilterCount > 0 && (
                <span className="inline-flex h-5 min-w-[1.25rem] items-center justify-center rounded-full bg-(--rs-primary-500) px-1 text-[11px] font-semibold leading-none text-white">
                  {activeFilterCount}
                </span>
              )}
            </Button>
            {filterMenuOpen && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setFilterMenuOpen(false)} />
                <div className="absolute right-0 z-20 mt-1 w-64 rounded-xl border border-(--rs-neutral-grey-200) bg-white p-1.5 shadow-lg">
                  <div className="flex items-center justify-between px-2 py-1.5">
                    <p className="text-[11px] font-bold uppercase tracking-wider text-(--rs-neutral-grey-400)">Status</p>
                    {activeFilterCount > 0 && (
                      <button
                        type="button"
                        onClick={clearFilters}
                        className="text-[11px] font-medium text-(--rs-primary-600) hover:text-(--rs-primary-700)"
                      >
                        Clear all
                      </button>
                    )}
                  </div>
                  <div className="flex gap-1 px-2 pb-2">
                    {(['active', 'inactive', 'all'] as ActiveFilter[]).map((opt) => (
                      <button
                        key={opt}
                        type="button"
                        onClick={() => setFilterActivePersisted(opt)}
                        className={`flex-1 rounded-lg border px-2 py-1 text-xs font-medium capitalize transition-colors ${
                          filterActive === opt
                            ? 'border-(--rs-primary-300) bg-(--rs-primary-50) text-(--rs-primary-700)'
                            : 'border-(--rs-neutral-grey-200) text-(--rs-neutral-grey-600) hover:bg-(--rs-neutral-grey-50)'
                        }`}
                      >
                        {opt}
                      </button>
                    ))}
                  </div>

                  <label className="flex cursor-pointer items-center gap-2.5 border-t border-(--rs-neutral-grey-100) px-2 py-1.5 text-sm text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50)">
                    <input
                      type="checkbox"
                      checked={filterSowEnding}
                      onChange={toggleFilterSowEnding}
                      className="h-4 w-4 rounded accent-(--rs-primary-500)"
                    />
                    SOW ending (75 days or less)
                  </label>

                  <p className="border-t border-(--rs-neutral-grey-100) px-2 py-1.5 text-[11px] font-bold uppercase tracking-wider text-(--rs-neutral-grey-400)">
                    Role
                  </p>
                  <div className="max-h-40 overflow-y-auto">
                    {availableRoles.map((role) => (
                      <label
                        key={role}
                        className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50)"
                      >
                        <input
                          type="checkbox"
                          checked={filterRoles.has(role)}
                          onChange={() => toggleFilterRole(role)}
                          className="h-4 w-4 rounded accent-(--rs-primary-500)"
                        />
                        {roleDisplayLabel(role)}
                      </label>
                    ))}
                  </div>

                  <p className="border-t border-(--rs-neutral-grey-100) px-2 py-1.5 text-[11px] font-bold uppercase tracking-wider text-(--rs-neutral-grey-400)">
                    Department
                  </p>
                  <div className="max-h-40 overflow-y-auto">
                    {availableTeams.map((team) => (
                      <label
                        key={team}
                        className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50)"
                      >
                        <input
                          type="checkbox"
                          checked={filterTeams.has(team)}
                          onChange={() => toggleFilterTeam(team)}
                          className="h-4 w-4 rounded accent-(--rs-primary-500)"
                        />
                        {team === NO_TEAM ? 'No department' : team}
                      </label>
                    ))}
                  </div>
                </div>
              </>
            )}
          </div>

          {/* Columns show/hide menu — grouped into PROFILE & WORK PROFILE alphabetically */}
          <div className="relative">
            <Button
              variant="outline"
              onClick={() => setColsMenuOpen((o) => !o)}
              className={`gap-2 ${colsMenuOpen ? 'border-(--rs-primary-400) bg-(--rs-primary-50)/50 text-(--rs-primary-700)' : ''}`}
            >
              <SlidersHorizontal className="h-4 w-4" />
              Columns
            </Button>
            {colsMenuOpen && (
              <>
                <div className="fixed inset-0 z-10" onClick={() => setColsMenuOpen(false)} />
                <div className="absolute right-0 z-20 mt-1 max-h-[75vh] w-56 overflow-y-auto rounded-xl border border-(--rs-neutral-grey-200) bg-white p-1.5 shadow-lg">
                  <p className="px-2 py-1.5 text-[11px] font-bold uppercase tracking-wider text-(--rs-neutral-grey-400)">
                    PROFILE
                  </p>
                  {PROFILE_COLUMNS.map((c) => (
                    <label
                      key={c.key}
                      className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50)"
                    >
                      <input
                        type="checkbox"
                        checked={show(c.key)}
                        onChange={() => toggleCol(c.key)}
                        className="h-4 w-4 rounded accent-(--rs-primary-500)"
                      />
                      {c.label}
                    </label>
                  ))}

                  <p className="mt-1 border-t border-(--rs-neutral-grey-100) px-2 pt-2 pb-1.5 text-[11px] font-bold uppercase tracking-wider text-(--rs-neutral-grey-400)">
                    WORK PROFILE
                  </p>
                  {WORK_PROFILE_COLUMNS.map((c) => (
                    <label
                      key={c.key}
                      className="flex cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50)"
                    >
                      <input
                        type="checkbox"
                        checked={show(c.key)}
                        onChange={() => toggleCol(c.key)}
                        className="h-4 w-4 rounded accent-(--rs-primary-500)"
                      />
                      {c.label}
                    </label>
                  ))}
                </div>
              </>
            )}
          </div>

          <Button onClick={openCreate} className="gap-2">
            <UserPlus className="h-4 w-4" />
            Add User
          </Button>
        </div>

        {/* Users Table */}
        <div className="overflow-hidden rounded-xl border border-(--rs-neutral-grey-200) bg-white">
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50)">
                  <SortableTh label="Name" k="name" sort={sort} onSort={toggleSort} width="min-w-56" />
                  {show('role') && <SortableTh label="Role" k="role" sort={sort} onSort={toggleSort} width="w-24" />}
                  {show('team') && <SortableTh label="Department" k="team" sort={sort} onSort={toggleSort} width="w-36" />}
                  {show('approvedHoursPerWeek') && (
                    <SortableTh label="Approved Hours" k="approvedHoursPerWeek" sort={sort} onSort={toggleSort} width="w-32" align="left" />
                  )}
                  {show('schedule') && (
                    <th className="px-4 py-3 text-left font-semibold text-(--rs-neutral-grey-600) whitespace-nowrap">
                      Schedule
                    </th>
                  )}
                  {show('endDate') && <SortableTh label="End Date" k="endDate" sort={sort} onSort={toggleSort} width="w-32" />}
                  {show('toolAccess') && (
                    <th className="px-4 py-3 text-left font-semibold text-(--rs-neutral-grey-600) whitespace-nowrap">
                      Tool Access
                    </th>
                  )}
                  {show('isActive') && (
                    <SortableTh label="Status" k="isActive" sort={sort} onSort={toggleSort} width="w-20" align="center" />
                  )}
                  {show('email') && <SortableTh label="Email" k="email" sort={sort} onSort={toggleSort} />}
                  {show('dateOfBirth') && <SortableTh label="Date of Birth" k="dateOfBirth" sort={sort} onSort={toggleSort} width="w-32" />}
                  {show('location') && <SortableTh label="Location" k="location" sort={sort} onSort={toggleSort} width="w-36" />}
                  {show('memberCode') && <SortableTh label="Member Code" k="memberCode" sort={sort} onSort={toggleSort} width="w-32" />}
                  {show('file') && (
                    <th className="w-20 px-4 py-3 text-center font-semibold text-(--rs-neutral-grey-600)">File</th>
                  )}
                  {show('reportsTo') && (
                    <th className="px-4 py-3 text-left font-semibold text-(--rs-neutral-grey-600) whitespace-nowrap">
                      Reports To
                    </th>
                  )}
                  {show('startDate') && <SortableTh label="Start Date" k="startDate" sort={sort} onSort={toggleSort} width="w-32" />}
                  {show('hourlyRateUsd') && (
                    <SortableTh label="Hourly Rate" k="hourlyRateUsd" sort={sort} onSort={toggleSort} width="w-28" align="left" />
                  )}
                  {show('apiAccessEnabled') && (
                    <SortableTh label="AI API" k="apiAccessEnabled" sort={sort} onSort={toggleSort} width="w-24" align="center" />
                  )}
                  <th className="w-28 px-4 py-3 text-right font-semibold text-(--rs-neutral-grey-600)">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-(--rs-neutral-grey-100)">
                {sortedUsers.map((user) => {
                  const badge = ROLE_BADGE[user.role.toLowerCase()] ?? ROLE_BADGE.ic;
                  const isAdmin = normalizeRole(user.role) === 'admin';
                  const isSelf = currentUserId === user.id;
                  const scheduleDisplay = formatPhtRange12h(user.schedulePhtStart, user.schedulePhtEnd);
                  const reportsToName = user.reportsToUserId != null
                    ? (userNameById.get(user.reportsToUserId) ?? 'Unknown')
                    : 'Robbie Galoso';
                  const docCount = user.documents.length;

                  return (
                    <tr
                      key={user.id}
                      className={`transition-colors hover:bg-(--rs-neutral-grey-50) ${!user.isActive ? 'opacity-55' : ''}`}
                    >
                      {/* Name (locked) */}
                      <td className="px-4 py-3">
                        <div className="flex items-start gap-2.5">
                          <PersonAvatar name={user.name} photoUrl={user.photoUrl} size={32} className="mt-0.5" />
                          <div className="min-w-0">
                            <button
                              type="button"
                              onClick={() => openProfile(user)}
                              className="cursor-pointer text-left font-medium text-(--rs-neutral-grey-900) hover:underline"
                            >
                              {user.name}
                            </button>
                            <div className="truncate text-xs text-(--rs-neutral-grey-400)">
                              {user.username} · {user.email}
                            </div>
                            {user.setupEmailSentAt && (
                              <div className="mt-0.5 inline-flex items-center gap-1 text-[10px] text-(--rs-neutral-grey-400)">
                                <MailCheck className="h-3 w-3 text-(--rs-primary-500)" />
                                Setup email sent · {fmtSent(user.setupEmailSentAt)}
                              </div>
                            )}
                          </div>
                        </div>
                      </td>

                      {/* Role */}
                      {show('role') && (
                        <td className="px-4 py-3">
                          <span className={`inline-block rounded border px-2 py-0.5 text-xs font-medium ${badge}`}>
                            {roleDisplayLabel(user.role)}
                          </span>
                        </td>
                      )}

                      {/* Department */}
                      {show('team') && (
                        <td className="px-4 py-3">
                          {user.team ? (
                            <span className="text-xs text-(--rs-neutral-grey-700)">{user.team}</span>
                          ) : (
                            <span className="text-xs italic text-(--rs-neutral-grey-300)">—</span>
                          )}
                        </td>
                      )}

                      {/* Approved Hours (left-aligned) */}
                      {show('approvedHoursPerWeek') && (
                        <td className="px-4 py-3 text-left">
                          <span className="text-sm tabular-nums text-(--rs-neutral-grey-700) whitespace-nowrap">
                            {user.approvedHoursPerWeek} hrs
                          </span>
                        </td>
                      )}

                      {/* Schedule */}
                      {show('schedule') && (
                        <td className="px-4 py-3 text-left">
                          {scheduleDisplay ? (
                            <span className="text-xs tabular-nums text-(--rs-neutral-grey-700) whitespace-nowrap">
                              {scheduleDisplay}
                            </span>
                          ) : (
                            <span className="text-xs text-(--rs-neutral-grey-300)">—</span>
                          )}
                        </td>
                      )}

                      {/* End Date */}
                      {show('endDate') && (
                        <td className="px-4 py-3 text-left">
                          {user.endDateAutoRenew ? (
                            <span className="inline-flex items-center rounded-md border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) px-2 py-0.5 text-xs font-medium text-(--rs-neutral-grey-700) whitespace-nowrap">
                              Auto-renew
                            </span>
                          ) : user.endDate ? (
                            <div className="flex flex-col items-start gap-1">
                              <span className="text-xs text-(--rs-neutral-grey-700) whitespace-nowrap">
                                {fmtDate(user.endDate)}
                              </span>
                              <SowEndBadge endDate={user.endDate} today={sowToday} />
                            </div>
                          ) : (
                            <span className="text-xs text-(--rs-neutral-grey-300)">—</span>
                          )}
                        </td>
                      )}

                      {/* Tool Access */}
                      {show('toolAccess') && (
                        <td className="px-4 py-3 text-left">
                          <ToolAccessPopover
                            userName={user.name}
                            isAdmin={isAdmin}
                            disabled={isSelf}
                            selectedTools={user.toolAccess}
                            onChange={(nextTools) => updateUserToolAccess(user, nextTools)}
                            variant="cell"
                            saveMode="auto"
                          />
                        </td>
                      )}

                      {/* Status (centered dot) */}
                      {show('isActive') && (
                        <td className="px-4 py-3 text-center">
                          <span
                            className={`inline-block h-2.5 w-2.5 rounded-full ${
                              user.isActive ? 'bg-green-500' : 'bg-(--rs-neutral-grey-300)'
                            }`}
                            title={user.isActive ? 'Active' : 'Inactive'}
                          />
                        </td>
                      )}

                      {/* Optional: Email */}
                      {show('email') && (
                        <td className="px-4 py-3 text-left">
                          <span className="text-xs text-(--rs-neutral-grey-700)">{user.email}</span>
                        </td>
                      )}

                      {/* Optional: Date of Birth */}
                      {show('dateOfBirth') && (
                        <td className="px-4 py-3 text-left">
                          {user.dateOfBirth ? (
                            <span className="text-xs text-(--rs-neutral-grey-700) whitespace-nowrap">
                              {fmtDate(user.dateOfBirth)}
                            </span>
                          ) : (
                            <span className="text-xs text-(--rs-neutral-grey-300)">—</span>
                          )}
                        </td>
                      )}

                      {/* Optional: Location */}
                      {show('location') && (
                        <td className="px-4 py-3 text-left">
                          {user.location ? (
                            <span className="text-xs text-(--rs-neutral-grey-700)">{user.location}</span>
                          ) : (
                            <span className="text-xs text-(--rs-neutral-grey-300)">—</span>
                          )}
                        </td>
                      )}

                      {/* Optional: Member Code */}
                      {show('memberCode') && (
                        <td className="px-4 py-3 text-left">
                          {user.memberCode ? (
                            <code className="font-mono text-[11px] text-(--rs-neutral-grey-600)">{user.memberCode}</code>
                          ) : (
                            <span className="text-xs text-(--rs-neutral-grey-300)">—</span>
                          )}
                        </td>
                      )}

                      {/* Optional: File */}
                      {show('file') && (
                        <td className="px-4 py-3 text-center">
                          {docCount > 0 ? (
                            <button
                              type="button"
                              onClick={() => openProfile(user)}
                              title={`${docCount} uploaded file${docCount === 1 ? '' : 's'}`}
                              className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-medium text-(--rs-primary-600) hover:bg-(--rs-primary-50) cursor-pointer"
                            >
                              <FileText className="h-4 w-4" />
                              <span>{docCount}</span>
                            </button>
                          ) : user.driveUrl ? (
                            <a
                              href={user.driveUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="Open Google Drive file"
                              className="inline-flex text-(--rs-primary-600) hover:text-(--rs-primary-700)"
                            >
                              <FileText className="h-4 w-4" />
                            </a>
                          ) : (
                            <FileText className="mx-auto h-4 w-4 text-(--rs-neutral-grey-200)" />
                          )}
                        </td>
                      )}

                      {/* Optional: Reports To */}
                      {show('reportsTo') && (
                        <td className="px-4 py-3 text-left">
                          <span className="text-xs text-(--rs-neutral-grey-700) whitespace-nowrap">{reportsToName}</span>
                        </td>
                      )}

                      {/* Optional: Start Date */}
                      {show('startDate') && (
                        <td className="px-4 py-3 text-left">
                          {user.startDate ? (
                            <span className="text-xs text-(--rs-neutral-grey-700) whitespace-nowrap">
                              {fmtDate(user.startDate)}
                            </span>
                          ) : (
                            <span className="text-xs text-(--rs-neutral-grey-300)">—</span>
                          )}
                        </td>
                      )}

                      {/* Optional: Hourly Rate */}
                      {show('hourlyRateUsd') && (
                        <td className="px-4 py-3 text-left">
                          {user.hourlyRateUsd != null ? (
                            <span className="text-sm font-medium tabular-nums text-(--rs-neutral-grey-800) whitespace-nowrap">
                              $ {formatUsd(user.hourlyRateUsd)}
                            </span>
                          ) : (
                            <span className="text-xs text-(--rs-neutral-grey-300)">—</span>
                          )}
                        </td>
                      )}

                      {/* Optional: AI API */}
                      {show('apiAccessEnabled') && (
                        <td className="px-4 py-3 text-center">
                          <span
                            className={`inline-block rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                              user.apiAccessEnabled
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                : 'border-red-200 bg-red-50 text-red-700'
                            }`}
                          >
                            {user.apiAccessEnabled ? 'Allowed' : 'Blocked'}
                          </span>
                        </td>
                      )}

                      {/* Actions (icon-only with hover tooltips, no View eye icon) */}
                      <td className="px-4 py-3 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  size="icon"
                                  variant="ghost"
                                  aria-label={`Edit ${user.name}`}
                                  className="h-7 w-7 text-(--rs-neutral-grey-500) hover:bg-(--rs-neutral-grey-100) hover:text-(--rs-neutral-grey-900)"
                                  onClick={() => openProfile(user)}
                                />
                              }
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </TooltipTrigger>
                            <TooltipContent>Edit user profile</TooltipContent>
                          </Tooltip>

                          {user.isActive && (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    size="icon"
                                    variant="ghost"
                                    aria-label={
                                      user.setupEmailSentAt
                                        ? `Resend account setup email to ${user.name}`
                                        : `Send account setup email to ${user.name}`
                                    }
                                    className="h-7 w-7 text-(--rs-neutral-grey-500) hover:bg-(--rs-primary-50) hover:text-(--rs-primary-700)"
                                    onClick={() =>
                                      setSetupEmailUser({
                                        id: user.id,
                                        name: user.name,
                                        email: user.email,
                                        role: user.role,
                                        team: user.team,
                                      })
                                    }
                                  />
                                }
                              >
                                {user.setupEmailSentAt ? (
                                  <MailCheck className="h-3.5 w-3.5" />
                                ) : (
                                  <Mail className="h-3.5 w-3.5" />
                                )}
                              </TooltipTrigger>
                              <TooltipContent>
                                {user.setupEmailSentAt ? 'Resend account setup email' : 'Send account setup email'}
                              </TooltipContent>
                            </Tooltip>
                          )}

                          {!isSelf &&
                            (user.isActive ? (
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <Button
                                      size="icon"
                                      variant="ghost"
                                      aria-label={`Remove ${user.name}`}
                                      className="h-7 w-7 text-red-500 hover:bg-red-50 hover:text-red-700"
                                      onClick={() => setPendingRemove(user)}
                                    />
                                  }
                                >
                                  <Trash2 className="h-3.5 w-3.5" />
                                </TooltipTrigger>
                                <TooltipContent>Remove user</TooltipContent>
                              </Tooltip>
                            ) : (
                              <Tooltip>
                                <TooltipTrigger
                                  render={
                                    <Button
                                      size="icon"
                                      variant="ghost"
                                      aria-label={`Restore ${user.name}`}
                                      disabled={togglingActive}
                                      className="h-7 w-7 text-emerald-600 hover:bg-emerald-50 hover:text-emerald-700"
                                      onClick={() => setActive(user, true)}
                                    />
                                  }
                                >
                                  <RotateCcw className="h-3.5 w-3.5" />
                                </TooltipTrigger>
                                <TooltipContent>Restore user</TooltipContent>
                              </Tooltip>
                            ))}
                        </div>
                      </td>
                    </tr>
                  );
                })}

                {sortedUsers.length === 0 && (
                  <tr>
                    <td colSpan={totalColSpan} className="px-4 py-10 text-center text-sm italic text-(--rs-neutral-grey-400)">
                      {userList.length === 0 ? 'No users found.' : 'No users match the current search or filters.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* ── Add New User Modal (4-section card layout) ──────────────────── */}
        <Dialog open={showCreate} onOpenChange={(o) => { if (!o) closeCreate(); }}>
          <DialogContent className="max-w-2xl max-h-[90vh] overflow-hidden p-0 gap-0 rounded-2xl">
            <div className="flex items-center justify-between border-b border-(--rs-neutral-grey-100) px-6 py-4 pr-12">
              <DialogTitle className="text-lg">Add New User</DialogTitle>
            </div>

            <form onSubmit={submitCreate} className="flex flex-col overflow-hidden">
              <div className="overflow-y-auto px-6 py-5 space-y-4">
                {createError && (
                  <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
                    {createError}
                  </div>
                )}

                {/* Profile photo banner */}
                <div className="flex items-center gap-4">
                  <label
                    title="Add photo"
                    className="group relative h-14 w-14 shrink-0 cursor-pointer overflow-hidden rounded-full bg-(--rs-neutral-grey-100)"
                  >
                    {pendingPhotoPreview ? (
                      // eslint-disable-next-line @next/next/no-img-element
                      <img src={pendingPhotoPreview} alt="" className="h-full w-full object-cover" />
                    ) : (
                      <PersonAvatar name={newForm.name || 'New User'} size={56} />
                    )}
                    <span
                      className={`absolute inset-0 flex items-center justify-center bg-black/50 text-center text-[10px] font-medium leading-tight text-white transition-opacity ${
                        pendingPhotoPreview ? 'opacity-0 group-hover:opacity-100' : 'opacity-0 group-hover:opacity-100'
                      }`}
                    >
                      {pendingPhotoPreview ? 'Change' : 'Add photo'}
                    </span>
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      className="sr-only"
                      onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = '';
                        if (!file) return;
                        const invalid = photoError(file);
                        setCreateError(invalid ?? '');
                        if (!invalid) setPendingPhoto(file);
                      }}
                    />
                  </label>
                  <div className="min-w-0">
                    <p className="text-sm font-semibold text-(--rs-neutral-grey-900) truncate">
                      {newForm.name.trim() || 'New Team Member'}
                    </p>
                    <p className="text-xs text-(--rs-neutral-grey-500)">
                      Photo (optional) — click avatar to upload JPG, PNG, or WebP up to 4 MB.
                    </p>
                  </div>
                </div>

                <UserProfileFormSections
                  mode="create"
                  values={newForm}
                  onChange={updateCreateField}
                  leadOptions={userList.filter((u) => u.isActive)}
                  documents={[]}
                  pendingFiles={pendingCreateFiles}
                  onAddFiles={(files) => setPendingCreateFiles((prev) => [...prev, ...files])}
                  onRemovePendingFile={(idx) =>
                    setPendingCreateFiles((prev) => prev.filter((_, i) => i !== idx))
                  }
                  docError={docError}
                  toolAccess={newForm.toolAccess}
                  onToolAccessChange={(nextTools) =>
                    setNewForm((f) => ({ ...f, toolAccess: nextTools, toolAccessCustomized: true }))
                  }
                  toolAccessSaveMode="draft"
                  sendSetupEmail={newForm.sendSetupEmail}
                  onSendSetupEmailChange={(checked) => setNewForm((f) => ({ ...f, sendSetupEmail: checked }))}
                />
              </div>

              <DialogFooter className="mt-0 border-t border-(--rs-neutral-grey-100) bg-white px-6 py-3.5">
                <Button type="button" variant="outline" onClick={closeCreate} disabled={creating}>
                  Cancel
                </Button>
                <Button type="submit" disabled={creating} className="gap-2">
                  {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <UserPlus className="h-4 w-4" />}
                  {creating ? 'Creating…' : 'Create User'}
                </Button>
              </DialogFooter>
            </form>
          </DialogContent>
        </Dialog>

        {/* ── Edit User Profile Modal (4-section card layout) ─────────────── */}
        <Dialog open={profileUser !== null} onOpenChange={(o) => { if (!o) closeProfile(); }}>
          <DialogContent className="max-w-2xl max-h-[90vh] overflow-hidden p-0 gap-0 rounded-2xl">
            {profileUser && (() => {
              const isSelf = currentUserId === profileUser.id;
              const leadOptions = userList.filter((u) => u.isActive && u.id !== profileUser.id);
              const roleBadgeCls = ROLE_BADGE[(isSelf ? profileUser.role : editForm.role).toLowerCase()] ?? ROLE_BADGE.ic;
              const pst = pstLabel(
                isSelf ? profileUser.schedulePhtStart : (editForm.schedulePhtStart || null),
                isSelf ? profileUser.schedulePhtEnd : (editForm.schedulePhtEnd || null),
              );
              return (
                <>
                  <DialogHeader className="border-b border-(--rs-neutral-grey-100) px-6 py-4 pr-12">
                    <DialogTitle className="text-lg">Edit User Profile — {profileUser.name}</DialogTitle>
                  </DialogHeader>

                  <div className="overflow-y-auto px-6 py-5 space-y-4">
                    {/* Profile Header Banner */}
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex items-center gap-3.5 min-w-0">
                        <label
                          title="Change photo"
                          className="group relative h-14 w-14 shrink-0 cursor-pointer overflow-hidden rounded-full bg-(--rs-neutral-grey-100)"
                        >
                          {pendingPhotoPreview ? (
                            // eslint-disable-next-line @next/next/no-img-element
                            <img src={pendingPhotoPreview} alt="" className="h-full w-full object-cover" />
                          ) : (
                            <PersonAvatar name={profileUser.name} photoUrl={profileUser.photoUrl} size={56} />
                          )}
                          <span className="absolute inset-0 flex items-center justify-center bg-black/50 text-center text-[10px] font-medium leading-tight text-white opacity-0 transition-opacity group-hover:opacity-100">
                            Change photo
                          </span>
                          <input
                            type="file"
                            accept="image/jpeg,image/png,image/webp"
                            className="sr-only"
                            onChange={(e) => {
                              const file = e.target.files?.[0];
                              e.target.value = '';
                              if (!file) return;
                              const invalid = photoError(file);
                              setError(invalid ?? '');
                              if (!invalid) setPendingPhoto(file);
                            }}
                          />
                        </label>
                        <div className="min-w-0">
                          <p className="font-serif text-base font-bold text-(--rs-neutral-grey-900) truncate">
                            {profileUser.name}
                          </p>
                          <p className="text-xs text-(--rs-neutral-grey-500) truncate">
                            {profileUser.username} · {profileUser.email}
                          </p>
                          {(isSelf ? profileUser.jobTitle : editForm.jobTitle) && (
                            <p className="text-xs text-(--rs-neutral-grey-400) truncate">
                              {isSelf ? profileUser.jobTitle : editForm.jobTitle}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0">
                        {!isSelf && profileUser.isActive && normalizeRole(profileUser.role) !== 'admin' && (
                          <Tooltip>
                            <TooltipTrigger
                              render={
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="h-7 gap-1.5 px-2.5 text-xs"
                                  onClick={() => handleImpersonate(profileUser)}
                                />
                              }
                            >
                              <Eye className="h-3.5 w-3.5" />
                              View as
                            </TooltipTrigger>
                            <TooltipContent>Preview portal as {profileUser.name}</TooltipContent>
                          </Tooltip>
                        )}
                        {isSelf ? (
                          <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-xs font-medium text-emerald-700">
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                            {profileUser.isActive ? 'Active' : 'Inactive'}
                          </span>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setEditForm((f) => ({ ...f, isActive: !f.isActive }))}
                            title="Click to toggle active status"
                            className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium transition-colors ${
                              editForm.isActive
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                                : 'border-(--rs-neutral-grey-300) bg-(--rs-neutral-grey-100) text-(--rs-neutral-grey-600) hover:bg-(--rs-neutral-grey-200)'
                            }`}
                          >
                            <span
                              className={`h-1.5 w-1.5 rounded-full ${
                                editForm.isActive ? 'bg-emerald-500' : 'bg-(--rs-neutral-grey-400)'
                              }`}
                            />
                            {editForm.isActive ? 'Active' : 'Inactive'}
                          </button>
                        )}
                        <span className={`inline-block rounded-full border px-2.5 py-0.5 text-xs font-medium ${roleBadgeCls}`}>
                          {roleDisplayLabel(isSelf ? profileUser.role : editForm.role)}
                        </span>
                      </div>
                    </div>

                    {error && (
                      <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-sm text-red-700">
                        {error}
                      </div>
                    )}

                    {isSelf ? (
                      <div className="space-y-4">
                        <div className="rounded-xl border border-(--rs-neutral-grey-200) bg-white p-4 grid grid-cols-2 gap-x-6 gap-y-3 text-sm">
                          <div>
                            <p className="mb-1 text-[11px] font-semibold uppercase tracking-wider text-(--rs-neutral-grey-400)">
                              Role
                            </p>
                            <select
                              value={editForm.role}
                              onChange={(e) => setEditForm((f) => ({ ...f, role: e.target.value }))}
                              aria-label="Your role"
                              className={MODAL_INPUT_CLS}
                            >
                              {ROLE_OPTIONS.map((r) => (
                                <option key={r} value={r}>
                                  {roleDisplayLabel(r)}
                                </option>
                              ))}
                            </select>
                          </div>
                          <ProfileField label="Department" value={profileUser.team ?? '—'} />
                          <ProfileField label="Location" value={profileUser.location ?? '—'} />
                          <ProfileField label="Member Code" value={profileUser.memberCode ?? '—'} />
                          <ProfileField label="Approved Hours per Week" value={`${profileUser.approvedHoursPerWeek} hrs`} />
                          <ProfileField label="Status" value={profileUser.isActive ? 'Active' : 'Inactive'} />
                          <ProfileField
                            label="Schedule (PHT)"
                            value={
                              formatPhtRange12h(profileUser.schedulePhtStart, profileUser.schedulePhtEnd) || '—'
                            }
                          />
                          <ProfileField label="Schedule (PST)" value={pst ? `${pst.range} ${pst.zone}` : '—'} />
                          <ProfileField
                            label="Date of Birth"
                            value={profileUser.dateOfBirth ? fmtDate(profileUser.dateOfBirth) : '—'}
                          />
                          <ProfileField
                            label="Start Date"
                            value={profileUser.startDate ? fmtDate(profileUser.startDate) : '—'}
                          />
                          <ProfileField
                            label="End Date"
                            value={
                              profileUser.endDateAutoRenew
                                ? 'Auto-renews monthly'
                                : profileUser.endDate
                                  ? fmtDate(profileUser.endDate)
                                  : '—'
                            }
                          />
                          <ProfileField
                            label="Hourly Rate (USD)"
                            value={profileUser.hourlyRateUsd != null ? `$ ${formatUsd(profileUser.hourlyRateUsd)}` : '—'}
                          />
                        </div>
                        <p className="text-xs text-(--rs-neutral-grey-500)">
                          Only your role and photo are editable here — use My Profile for everything else.
                        </p>
                      </div>
                    ) : (
                      <UserProfileFormSections
                        mode="edit"
                        values={editForm}
                        onChange={(key, value) => setEditForm((f) => ({ ...f, [key]: value }))}
                        leadOptions={leadOptions}
                        documents={profileUser.documents}
                        onAddFiles={handleEditAddFiles}
                        onRemoveDocument={handleRemoveDocument}
                        onOpenDocument={handleOpenDocument}
                        onRemoveLegacyDriveUrl={() => setEditForm((f) => ({ ...f, driveUrl: '' }))}
                        uploadingDocs={uploadingDocs}
                        removingDocId={removingDocId}
                        docError={docError}
                        originalEmail={profileUser.email}
                        originalApiAccessEnabled={profileUser.apiAccessEnabled}
                        toolAccess={profileUser.toolAccess}
                        onToolAccessChange={(nextTools) => updateUserToolAccess(profileUser, nextTools)}
                        toolAccessSaveMode="auto"
                      />
                    )}
                  </div>

                  <DialogFooter className="mt-0 border-t border-(--rs-neutral-grey-100) bg-white px-6 py-3.5">
                    <Button variant="outline" onClick={closeProfile} disabled={saving}>
                      Cancel
                    </Button>
                    {isSelf ? (
                      <Button
                        onClick={saveOwnRole}
                        disabled={saving || (editForm.role === profileUser.role && !pendingPhoto)}
                        className="gap-2"
                      >
                        {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                        {saving ? 'Saving…' : 'Save Changes'}
                      </Button>
                    ) : (
                      <Button onClick={saveProfile} disabled={saving} className="gap-2">
                        {saving && <Loader2 className="h-4 w-4 animate-spin" />}
                        {saving ? 'Saving…' : 'Save Changes'}
                      </Button>
                    )}
                  </DialogFooter>
                </>
              );
            })()}
          </DialogContent>
        </Dialog>

        <SendSetupEmailDialog
          user={setupEmailUser}
          open={setupEmailUser !== null}
          onOpenChange={(o) => { if (!o) setSetupEmailUser(null); }}
          onSent={markSetupSent}
        />

        <ConfirmDialog
          open={pendingRemove !== null}
          onOpenChange={(o) => { if (!o) setPendingRemove(null); }}
          destructive
          loading={togglingActive}
          title="Remove this user?"
          description={
            pendingRemove
              ? `${pendingRemove.name} will be deactivated — they won't be able to sign in, and they'll be removed from every project they're a member of or assigned work in. Their other data is preserved, and you can restore them anytime.`
              : ''
          }
          confirmLabel="Remove user"
          onConfirm={() => { if (pendingRemove) void setActive(pendingRemove, false); }}
        />
      </div>
    </TooltipProvider>
  );
}

function ProfileField({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-[11px] font-semibold uppercase tracking-wider text-(--rs-neutral-grey-400)">{label}</p>
      <p className="text-sm text-(--rs-neutral-grey-800)">{value}</p>
    </div>
  );
}

function SortableTh({
  label,
  k,
  sort,
  onSort,
  width,
  align = 'left',
}: {
  label: string;
  k: SortKey;
  sort: { key: SortKey; dir: SortDir };
  onSort: (key: SortKey) => void;
  width?: string;
  align?: 'left' | 'right' | 'center';
}) {
  const active = sort.key === k;
  const Icon = !active ? ChevronsUpDown : sort.dir === 'asc' ? ArrowUp : ArrowDown;
  const alignTh = align === 'right' ? 'text-right' : align === 'center' ? 'text-center' : 'text-left';
  return (
    <th className={`${alignTh} px-4 py-3 ${width ?? ''}`}>
      <button
        type="button"
        onClick={() => onSort(k)}
        className="inline-flex cursor-pointer items-center gap-1 whitespace-nowrap font-semibold text-(--rs-neutral-grey-600) transition-colors hover:text-(--rs-neutral-grey-900)"
        title={`Sort by ${label} (${active && sort.dir === 'asc' ? 'descending' : 'ascending'})`}
        aria-label={`Sort by ${label}`}
      >
        <span>{label}</span>
        <Icon className={`h-3.5 w-3.5 ${active ? 'text-(--rs-primary-500)' : 'text-(--rs-neutral-grey-300)'}`} />
      </button>
    </th>
  );
}
