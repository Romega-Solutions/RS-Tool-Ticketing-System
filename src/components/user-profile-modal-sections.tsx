'use client';

import { useRef, useState } from 'react';
import {
  Briefcase,
  CalendarClock,
  ChevronDown,
  ExternalLink,
  Eye,
  EyeOff,
  FileText,
  Info,
  KeyRound,
  Loader2,
  Plus,
  User,
  X,
} from 'lucide-react';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { ToolAccessPopover } from '@/components/tool-access-popover';
import { DEPARTMENTS } from '@/lib/departments';
import { normalizeRole, roleDisplayLabel, type GateableToolKey } from '@/lib/rbac';
import { pacificRange } from '@/lib/schedule';
import { getToolDisplayLabel, normalizeToolSelection } from '@/lib/tool-access-groups';
import { acceptAttribute, checkUploadFile } from '@/lib/direct-upload';
import type { UserDocumentItem, UserRow } from '@/components/user-management-table';

export const MODAL_INPUT_CLS =
  'w-full rounded-lg border border-(--rs-neutral-grey-300) bg-white px-3 py-2 text-sm text-(--rs-neutral-grey-900) placeholder:text-(--rs-neutral-grey-400) outline-none focus:border-(--rs-primary-400) focus:ring-2 focus:ring-(--rs-primary-100) disabled:bg-(--rs-neutral-grey-100) disabled:text-(--rs-neutral-grey-400) disabled:cursor-not-allowed';

const ROLE_OPTIONS = ['intern', 'ic', 'lead', 'admin', 'founder'];

export function FieldWithTooltip({
  label,
  tooltip,
  required,
  children,
}: {
  label: string;
  tooltip?: string;
  required?: boolean;
  children: React.ReactNode;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        <label className="block text-xs font-medium text-(--rs-neutral-grey-700)">
          {label}
          {required && <span className="ml-0.5 text-red-500">*</span>}
        </label>
        {tooltip && (
          <Tooltip>
            <TooltipTrigger
              render={
                <button
                  type="button"
                  aria-label={`${label}: ${tooltip}`}
                  className="inline-flex h-4 w-4 items-center justify-center rounded-full text-(--rs-neutral-grey-400) hover:text-(--rs-neutral-grey-700) focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-(--rs-primary-300)"
                />
              }
            >
              <Info className="h-3.5 w-3.5" />
            </TooltipTrigger>
            <TooltipContent side="top">{tooltip}</TooltipContent>
          </Tooltip>
        )}
      </div>
      {children}
    </div>
  );
}

function SectionCard({
  icon,
  title,
  children,
}: {
  icon: React.ReactNode;
  title: string;
  children: React.ReactNode;
}) {
  return (
    <section className="rounded-xl border border-(--rs-neutral-grey-200) bg-white p-4 space-y-3.5">
      <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-wider text-(--rs-neutral-grey-600)">
        <span className="text-(--rs-neutral-grey-400)">{icon}</span>
        <span>{title}</span>
      </div>
      {children}
    </section>
  );
}

export type ProfileFormValues = {
  name: string;
  dateOfBirth: string;
  location: string;
  username: string;
  email: string;
  memberCode: string;
  password?: string;
  jobTitle: string;
  role: string;
  team: string;
  reportsToUserId: string;
  alsoReportsToUserIds: number[];
  isHidden: boolean;
  approvedHoursPerWeek: string;
  hourlyRateUsd: string;
  schedulePhtStart: string;
  schedulePhtEnd: string;
  startDate: string;
  endDate: string;
  endDateAutoRenew: boolean;
  apiAccessEnabled: boolean;
  revokeKeysOnDisable?: boolean;
  driveUrl: string;
};

interface UserProfileFormSectionsProps {
  mode: 'create' | 'edit';
  values: ProfileFormValues;
  onChange: <K extends keyof ProfileFormValues>(key: K, value: ProfileFormValues[K]) => void;
  leadOptions: UserRow[];
  /** Existing uploaded docs (edit mode). */
  documents: UserDocumentItem[];
  /** Pending local files queued before create (create mode). */
  pendingFiles?: File[];
  onAddFiles: (files: File[]) => void | Promise<void>;
  onRemoveDocument?: (doc: UserDocumentItem) => void | Promise<void>;
  onOpenDocument?: (doc: UserDocumentItem) => void | Promise<void>;
  onRemovePendingFile?: (index: number) => void;
  onRemoveLegacyDriveUrl?: () => void;
  uploadingDocs?: boolean;
  removingDocId?: number | null;
  docError?: string;
  /** Original email/apiAccessEnabled (edit mode warnings). */
  originalEmail?: string;
  originalApiAccessEnabled?: boolean;
  /** Section 4: Tool Access */
  toolAccess: string[];
  onToolAccessChange: (next: GateableToolKey[]) => void | Promise<void>;
  toolAccessSaveMode: 'auto' | 'draft';
  /** Create-only setup email option */
  sendSetupEmail?: boolean;
  onSendSetupEmailChange?: (checked: boolean) => void;
}

export function UserProfileFormSections({
  mode,
  values,
  onChange,
  leadOptions,
  documents,
  pendingFiles = [],
  onAddFiles,
  onRemoveDocument,
  onOpenDocument,
  onRemovePendingFile,
  onRemoveLegacyDriveUrl,
  uploadingDocs = false,
  removingDocId = null,
  docError = '',
  originalEmail,
  originalApiAccessEnabled,
  toolAccess,
  onToolAccessChange,
  toolAccessSaveMode,
  sendSetupEmail,
  onSendSetupEmailChange,
}: UserProfileFormSectionsProps) {
  const [alsoOpen, setAlsoOpen] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [localFileError, setLocalFileError] = useState('');
  const fileInputRef = useRef<HTMLInputElement>(null);

  const isCreate = mode === 'create';
  const isAdminRole = normalizeRole(values.role) === 'admin';
  const normalizedTools = normalizeToolSelection(toolAccess);
  const pst = pacificRange(values.schedulePhtStart || null, values.schedulePhtEnd || null);
  const departmentOptions = Array.from(new Set([values.team, ...DEPARTMENTS].filter(Boolean)));
  const combinedDocError = docError || localFileError;

  const handleFilePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const picked = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (!picked.length) return;
    setLocalFileError('');
    for (const file of picked) {
      const check = checkUploadFile({ name: file.name, size: file.size, type: file.type }, 'user_document');
      if (!check.ok) {
        setLocalFileError(check.error);
        return;
      }
    }
    void onAddFiles(picked);
  };

  return (
    <div className="space-y-4">
      {/* ── Section 1: Personal Profile ──────────────────────────────── */}
      <SectionCard icon={<User className="h-3.5 w-3.5" />} title="Personal Profile">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3.5">
          <FieldWithTooltip
            label="Full Name"
            tooltip="First Name Last Name (e.g., Angela Medez)"
            required={isCreate}
          >
            <input
              autoFocus={isCreate}
              required={isCreate}
              aria-label="Full Name"
              value={values.name}
              onChange={(e) => onChange('name', e.target.value)}
              placeholder="e.g. Angela Medez"
              className={MODAL_INPUT_CLS}
            />
          </FieldWithTooltip>

          <FieldWithTooltip
            label="Date of Birth"
            tooltip="MM/DD/YYYY (e.g., 09/12/1995)"
          >
            <input
              type="date"
              aria-label="Date of Birth"
              value={values.dateOfBirth}
              onChange={(e) => onChange('dateOfBirth', e.target.value)}
              className={MODAL_INPUT_CLS}
            />
          </FieldWithTooltip>

          <FieldWithTooltip
            label="Location"
            tooltip="Current City, Country (e.g., Manila, Philippines)"
          >
            <input
              aria-label="Location"
              value={values.location}
              onChange={(e) => onChange('location', e.target.value)}
              placeholder="e.g. Manila, Philippines"
              className={MODAL_INPUT_CLS}
            />
          </FieldWithTooltip>

          <FieldWithTooltip label="Username" required={isCreate}>
            <input
              required={isCreate}
              aria-label="Username"
              autoCapitalize="none"
              spellCheck={false}
              value={values.username}
              onChange={(e) => onChange('username', e.target.value)}
              placeholder="e.g. angela2"
              className={`${MODAL_INPUT_CLS} font-mono`}
            />
          </FieldWithTooltip>

          <div>
            <FieldWithTooltip label="Email" required={isCreate}>
              <input
                required={isCreate}
                type="email"
                aria-label="Email"
                value={values.email}
                onChange={(e) => onChange('email', e.target.value)}
                placeholder="name@romega-solutions.com"
                className={MODAL_INPUT_CLS}
              />
            </FieldWithTooltip>
            {!isCreate &&
              originalEmail &&
              values.email.trim().toLowerCase() !== originalEmail.toLowerCase() && (
                <p className="mt-1.5 text-xs text-amber-700">
                  This also changes their login email — they&apos;ll sign in with the new address. Attendance, tasks, and other history stay attached.
                </p>
              )}
          </div>

          <FieldWithTooltip label="Member Code">
            <input
              aria-label="Member Code"
              value={values.memberCode}
              onChange={(e) => onChange('memberCode', e.target.value)}
              placeholder="e.g. ACNG-1"
              className={`${MODAL_INPUT_CLS} font-mono`}
            />
          </FieldWithTooltip>

          {isCreate && (
            <div className="sm:col-span-2">
              <FieldWithTooltip label="Temporary Password" required>
                <div className="relative">
                  <input
                    required
                    type={showPassword ? 'text' : 'password'}
                    minLength={8}
                    aria-label="Temporary Password"
                    value={values.password ?? ''}
                    onChange={(e) => onChange('password', e.target.value)}
                    placeholder="Min 8 characters"
                    className={`${MODAL_INPUT_CLS} pr-10`}
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-(--rs-neutral-grey-400) hover:text-(--rs-neutral-grey-600)"
                  >
                    {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </FieldWithTooltip>
            </div>
          )}

          {/* Uploaded Document / File */}
          <div className="sm:col-span-2 space-y-1.5">
            <label className="block text-xs font-medium text-(--rs-neutral-grey-700)">
              Uploaded Document / File
            </label>
            <div className="flex flex-wrap items-center gap-2">
              {documents.map((doc) => (
                <span
                  key={doc.id}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) px-2.5 py-1 text-xs text-(--rs-neutral-grey-700)"
                >
                  <FileText className="h-3.5 w-3.5 shrink-0 text-(--rs-neutral-grey-400)" />
                  <button
                    type="button"
                    onClick={() => void onOpenDocument?.(doc)}
                    className="max-w-[200px] truncate font-medium hover:text-(--rs-primary-600) hover:underline cursor-pointer"
                    title={`Open ${doc.fileName}`}
                  >
                    {doc.fileName}
                  </button>
                  <button
                    type="button"
                    disabled={removingDocId === doc.id}
                    onClick={() => void onRemoveDocument?.(doc)}
                    aria-label={`Remove ${doc.fileName}`}
                    className="ml-0.5 rounded p-0.5 text-(--rs-neutral-grey-400) hover:bg-(--rs-neutral-grey-200)/60 hover:text-red-600 disabled:opacity-40 cursor-pointer"
                  >
                    {removingDocId === doc.id ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <X className="h-3 w-3" />
                    )}
                  </button>
                </span>
              ))}

              {pendingFiles.map((file, idx) => (
                <span
                  key={`${file.name}-${idx}`}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-(--rs-primary-200) bg-(--rs-primary-50)/60 px-2.5 py-1 text-xs text-(--rs-primary-800)"
                >
                  <FileText className="h-3.5 w-3.5 shrink-0 text-(--rs-primary-500)" />
                  <span className="max-w-[200px] truncate font-medium">{file.name}</span>
                  <button
                    type="button"
                    onClick={() => onRemovePendingFile?.(idx)}
                    aria-label={`Remove ${file.name}`}
                    className="ml-0.5 rounded p-0.5 text-(--rs-primary-500) hover:bg-(--rs-primary-100) hover:text-red-600 cursor-pointer"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}

              {values.driveUrl && (
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) px-2.5 py-1 text-xs text-(--rs-neutral-grey-700)">
                  <ExternalLink className="h-3.5 w-3.5 shrink-0 text-(--rs-neutral-grey-400)" />
                  <a
                    href={values.driveUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="max-w-[180px] truncate font-medium hover:text-(--rs-primary-600) hover:underline"
                    title={values.driveUrl}
                  >
                    Google Drive Folder
                  </a>
                  {onRemoveLegacyDriveUrl && (
                    <button
                      type="button"
                      onClick={onRemoveLegacyDriveUrl}
                      aria-label="Remove Google Drive link"
                      className="ml-0.5 rounded p-0.5 text-(--rs-neutral-grey-400) hover:bg-(--rs-neutral-grey-200)/60 hover:text-red-600 cursor-pointer"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </span>
              )}

              <button
                type="button"
                disabled={uploadingDocs}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 rounded-lg border border-dashed border-(--rs-neutral-grey-300) bg-white px-2.5 py-1 text-xs font-medium text-(--rs-neutral-grey-700) hover:border-(--rs-primary-400) hover:bg-(--rs-primary-50)/40 hover:text-(--rs-primary-700) transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-50"
              >
                {uploadingDocs ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Plus className="h-3.5 w-3.5" />
                )}
                {uploadingDocs ? 'Uploading…' : 'Add File'}
              </button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept={acceptAttribute('user_document')}
                onChange={handleFilePick}
                className="sr-only"
              />
            </div>
            {combinedDocError && (
              <p className="text-xs text-red-600">{combinedDocError}</p>
            )}
          </div>
        </div>
      </SectionCard>

      {/* ── Section 2: Work Profile ──────────────────────────────────── */}
      <SectionCard icon={<Briefcase className="h-3.5 w-3.5" />} title="Work Profile">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3.5">
          <FieldWithTooltip
            label="Job Title"
            tooltip="According to SOW"
            required={isCreate}
          >
            <input
              required={isCreate}
              aria-label="Job Title"
              value={values.jobTitle}
              onChange={(e) => onChange('jobTitle', e.target.value)}
              placeholder="e.g. Market Analyst"
              className={MODAL_INPUT_CLS}
            />
          </FieldWithTooltip>

          <FieldWithTooltip label="Role">
            <select
              aria-label="Role"
              value={values.role}
              onChange={(e) => onChange('role', e.target.value)}
              className={MODAL_INPUT_CLS}
            >
              {ROLE_OPTIONS.map((r) => (
                <option key={r} value={r}>
                  {roleDisplayLabel(r)}
                </option>
              ))}
            </select>
          </FieldWithTooltip>

          <FieldWithTooltip
            label="Department"
            tooltip="Assigned team per SOW"
            required={isCreate}
          >
            <select
              required={isCreate}
              aria-label="Department"
              value={values.team}
              onChange={(e) => onChange('team', e.target.value)}
              className={MODAL_INPUT_CLS}
            >
              <option value="">{isCreate ? '— Select —' : '— No department —'}</option>
              {departmentOptions.map((d) => (
                <option key={d} value={d}>
                  {d}
                </option>
              ))}
            </select>
          </FieldWithTooltip>

          <FieldWithTooltip label="Reports To" tooltip="Primary manager per SOW">
            <select
              aria-label="Reports To"
              value={values.reportsToUserId}
              onChange={(e) => onChange('reportsToUserId', e.target.value)}
              className={MODAL_INPUT_CLS}
            >
              <option value="">Robbie Galoso (default)</option>
              {leadOptions.map((u) => (
                <option key={u.id} value={u.id}>
                  {u.name}
                </option>
              ))}
            </select>
          </FieldWithTooltip>

          <FieldWithTooltip label="Also Reports To">
            <div className="relative">
              <button
                type="button"
                onClick={() => setAlsoOpen((o) => !o)}
                aria-label="Also Reports To"
                className={`${MODAL_INPUT_CLS} flex items-center justify-between gap-2 text-left cursor-pointer`}
              >
                <span className="truncate">
                  {leadOptions
                    .filter((u) => values.alsoReportsToUserIds.includes(u.id))
                    .map((u) => u.name)
                    .join(', ') || 'None'}
                </span>
                <ChevronDown className="h-4 w-4 shrink-0 text-(--rs-neutral-grey-500)" />
              </button>
              {alsoOpen && (
                <>
                  <div className="fixed inset-0 z-10" onClick={() => setAlsoOpen(false)} />
                  <div className="absolute z-20 mt-1 max-h-48 w-full overflow-y-auto rounded-xl border border-(--rs-neutral-grey-200) bg-white p-1 shadow-lg">
                    {leadOptions.map((u) => (
                      <label
                        key={u.id}
                        className="flex cursor-pointer items-center gap-2.5 rounded px-2 py-1 text-sm text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50)"
                      >
                        <input
                          type="checkbox"
                          checked={values.alsoReportsToUserIds.includes(u.id)}
                          onChange={(e) =>
                            onChange(
                              'alsoReportsToUserIds',
                              e.target.checked
                                ? [...values.alsoReportsToUserIds, u.id]
                                : values.alsoReportsToUserIds.filter((id) => id !== u.id),
                            )
                          }
                          className="h-4 w-4 rounded accent-(--rs-primary-500)"
                        />
                        {u.name}
                      </label>
                    ))}
                  </div>
                </>
              )}
            </div>
          </FieldWithTooltip>

          <FieldWithTooltip label="Organization Visibility">
            <label className="flex h-[38px] cursor-pointer items-center gap-2 text-sm text-(--rs-neutral-grey-700)">
              <input
                type="checkbox"
                checked={values.isHidden}
                onChange={(e) => onChange('isHidden', e.target.checked)}
                className="h-4 w-4 rounded accent-(--rs-primary-500)"
              />
              Hide from org chart
            </label>
          </FieldWithTooltip>
        </div>
      </SectionCard>

      {/* ── Section 3: Hours & Schedule ──────────────────────────────── */}
      <SectionCard icon={<CalendarClock className="h-3.5 w-3.5" />} title="Hours & Schedule">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-3.5">
          <FieldWithTooltip label="Approved Hours per Week" required={isCreate}>
            <input
              required={isCreate}
              type="number"
              min={1}
              max={60}
              inputMode="numeric"
              aria-label="Approved Hours per Week"
              value={values.approvedHoursPerWeek}
              onChange={(e) => onChange('approvedHoursPerWeek', e.target.value)}
              placeholder="15"
              className={`${MODAL_INPUT_CLS} tabular-nums`}
            />
          </FieldWithTooltip>

          <FieldWithTooltip label="Hourly Rate (USD)">
            <div className="relative">
              <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-(--rs-neutral-grey-400)">
                $
              </span>
              <input
                type="number"
                min="0"
                step="0.01"
                inputMode="decimal"
                aria-label="Hourly Rate (USD)"
                value={values.hourlyRateUsd}
                onChange={(e) => onChange('hourlyRateUsd', e.target.value)}
                placeholder="0.00"
                className={`${MODAL_INPUT_CLS} pl-7 tabular-nums`}
              />
            </div>
          </FieldWithTooltip>

          <FieldWithTooltip label="Schedule start (PHT)" required={isCreate}>
            <input
              required={isCreate}
              type="time"
              aria-label="Schedule start (PHT)"
              value={values.schedulePhtStart}
              onChange={(e) => onChange('schedulePhtStart', e.target.value)}
              className={MODAL_INPUT_CLS}
            />
          </FieldWithTooltip>

          <FieldWithTooltip label="Schedule end (PHT)" required={isCreate}>
            <input
              required={isCreate}
              type="time"
              aria-label="Schedule end (PHT)"
              value={values.schedulePhtEnd}
              onChange={(e) => onChange('schedulePhtEnd', e.target.value)}
              className={MODAL_INPUT_CLS}
            />
          </FieldWithTooltip>

          {pst && (
            <p className="sm:col-span-2 -mt-1.5 text-xs text-(--rs-neutral-grey-500)">
              Pacific time: <span className="font-medium tabular-nums">{pst.range} {pst.zone}</span>
            </p>
          )}

          <FieldWithTooltip label="Start Date">
            <input
              type="date"
              aria-label="Start Date"
              value={values.startDate}
              onChange={(e) => onChange('startDate', e.target.value)}
              className={MODAL_INPUT_CLS}
            />
          </FieldWithTooltip>

          <div className="space-y-1.5">
            <FieldWithTooltip label="End Date">
              {values.endDateAutoRenew ? (
                <div
                  aria-label="End Date (Auto-renews monthly)"
                  className="flex h-[38px] w-full items-center justify-between rounded-lg border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-100) px-3 text-sm text-(--rs-neutral-grey-500) select-none"
                >
                  <span>Auto-renews monthly</span>
                  <span className="rounded-full border border-(--rs-primary-200) bg-(--rs-primary-50) px-2 py-0.5 text-[10px] font-semibold text-(--rs-primary-700)">
                    Auto-renew
                  </span>
                </div>
              ) : (
                <input
                  type="date"
                  aria-label="End Date"
                  value={values.endDate}
                  onChange={(e) => onChange('endDate', e.target.value)}
                  className={MODAL_INPUT_CLS}
                />
              )}
            </FieldWithTooltip>
            <label className="flex cursor-pointer items-center gap-2 text-xs text-(--rs-neutral-grey-600)">
              <input
                type="checkbox"
                checked={values.endDateAutoRenew}
                onChange={(e) => {
                  const checked = e.target.checked;
                  onChange('endDateAutoRenew', checked);
                  if (checked) onChange('endDate', '');
                }}
                className="h-3.5 w-3.5 rounded accent-(--rs-primary-500)"
              />
              Indefinite (Auto-renews monthly)
            </label>
          </div>

          <div className="sm:col-span-2">
            <FieldWithTooltip label="AI API Access">
              <div className="flex flex-wrap items-center gap-x-6 gap-y-1.5 pt-0.5">
                <label className="flex cursor-pointer items-center gap-2 text-sm text-(--rs-neutral-grey-700)">
                  <input
                    type="checkbox"
                    checked={values.apiAccessEnabled}
                    onChange={(e) => {
                      onChange('apiAccessEnabled', e.target.checked);
                      if (e.target.checked && values.revokeKeysOnDisable) {
                        onChange('revokeKeysOnDisable', false);
                      }
                    }}
                    className="h-4 w-4 rounded accent-(--rs-primary-500)"
                  />
                  Allowed
                </label>
                {!isCreate && !values.apiAccessEnabled && originalApiAccessEnabled && (
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-red-700">
                    <input
                      type="checkbox"
                      checked={Boolean(values.revokeKeysOnDisable)}
                      onChange={(e) => onChange('revokeKeysOnDisable', e.target.checked)}
                      className="h-3.5 w-3.5 rounded accent-red-600"
                    />
                    Also revoke existing active keys
                  </label>
                )}
              </div>
            </FieldWithTooltip>
          </div>
        </div>
      </SectionCard>

      {/* ── Section 4: Tool Access ───────────────────────────────────── */}
      <SectionCard icon={<KeyRound className="h-3.5 w-3.5" />} title="Tool Access">
        <div className="flex flex-wrap items-center gap-2">
          {isAdminRole ? (
            <span className="inline-flex items-center rounded-md border border-purple-200 bg-purple-50 px-2.5 py-1 text-xs font-medium text-purple-700">
              All Tools (Admin)
            </span>
          ) : (
            <>
              {normalizedTools.length === 0 ? (
                <span className="inline-flex items-center rounded-md border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) px-2.5 py-1 text-xs text-(--rs-neutral-grey-500)">
                  No tools assigned
                </span>
              ) : (
                normalizedTools.map((toolKey) => (
                  <span
                    key={toolKey}
                    className="inline-flex items-center rounded-md border border-(--rs-primary-200) bg-(--rs-primary-50) px-2.5 py-1 text-xs font-medium text-(--rs-primary-700)"
                  >
                    {getToolDisplayLabel(toolKey)}
                  </span>
                ))
              )}
              <ToolAccessPopover
                userName={values.name}
                isAdmin={false}
                selectedTools={normalizedTools}
                onChange={onToolAccessChange}
                variant="button"
                saveMode={toolAccessSaveMode}
              />
            </>
          )}
        </div>
      </SectionCard>

      {isCreate && onSendSetupEmailChange && (
        <label className="flex cursor-pointer items-center gap-2.5 pt-0.5 text-sm text-(--rs-neutral-grey-700)">
          <input
            type="checkbox"
            checked={Boolean(sendSetupEmail)}
            onChange={(e) => onSendSetupEmailChange(e.target.checked)}
            className="h-4 w-4 rounded accent-(--rs-primary-500)"
          />
          Send the account-setup email now
        </label>
      )}
    </div>
  );
}
