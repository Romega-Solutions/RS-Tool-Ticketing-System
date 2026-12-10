'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Check,
  Copy,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  Trash2,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  type ApiAuditLogItem,
  formatManilaDateTime,
  OutcomeBadge,
} from '@/components/api-key-audit-shared';
import { PORTAL_SCOPES, type PortalScope } from '@/lib/bot-api/scopes';

export interface ProfileApiKeyProject {
  id: number;
  identifier: string;
  name: string;
}

export interface ProfileApiKey {
  id: number;
  label: string;
  keyPrefix: string;
  scopes: string[];
  projectIds?: number[];
  projects?: ProfileApiKeyProject[];
  rateReadPerMin: number;
  rateWritePerMin?: number;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
  rotatedFromId: number | null;
  allowedIps?: string[];
  allowedDomains?: string[];
  rotationMode?: string | null;
  status: 'active' | 'revoked' | 'expired';
  hasLiveSuccessor: boolean;
}

const SCOPE_META: Record<PortalScope, { label: string; description: string }> = {
  'portal:read': { label: 'Read', description: 'View visible portal data, projects, tasks, and reports.' },
  'portal:create': { label: 'Create', description: 'Create new tasks and post task comments inside your projects.' },
  'portal:update': { label: 'Update', description: 'Edit task details, states, priorities, due dates, and assignees.' },
  'portal:delete': { label: 'Delete', description: 'Archive tasks inside projects you belong to.' },
};

export interface ProfileApiKeysProps {
  isImpersonating: boolean;
  initialApiAccessEnabled: boolean;
}

type ExpiryPreset = 30 | 60 | 90 | 'custom';
type RotationMode = 'graceful' | 'instant';

const DAY_MS = 86_400_000;

function manilaDateInputValue(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * DAY_MS).toLocaleDateString('en-CA', {
    timeZone: 'Asia/Manila',
  });
}

function buildExpiryPayload(
  preset: ExpiryPreset,
  customDate: string,
): { ok: true; payload: { expiresInDays?: number; expiresAt?: string }; previewIso: string } | { ok: false; error: string } {
  if (preset !== 'custom') {
    return {
      ok: true,
      payload: { expiresInDays: preset },
      previewIso: new Date(Date.now() + preset * DAY_MS).toISOString(),
    };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(customDate)) {
    return { ok: false, error: 'Please pick a valid custom expiration date.' };
  }
  const parsedMs = Date.parse(`${customDate}T23:59:59+08:00`);
  if (!Number.isFinite(parsedMs)) {
    return { ok: false, error: 'Invalid custom expiration date.' };
  }
  const nowMs = Date.now();
  const minMs = nowMs + DAY_MS + 60_000;
  const maxMs = nowMs + 365 * DAY_MS - 60_000;
  if (parsedMs < nowMs + DAY_MS - 60_000) {
    return { ok: false, error: 'Expiration date must be at least 1 day from today.' };
  }
  if (parsedMs > nowMs + 365 * DAY_MS + 60_000) {
    return { ok: false, error: 'Expiration date cannot exceed 365 days from today.' };
  }
  const clampedMs = Math.min(Math.max(parsedMs, minMs), maxMs);
  const iso = new Date(clampedMs).toISOString();
  return { ok: true, payload: { expiresAt: iso }, previewIso: iso };
}

function ExpirySelector({
  idPrefix,
  preset,
  customDate,
  onPresetChange,
  onCustomDateChange,
}: {
  idPrefix: string;
  preset: ExpiryPreset;
  customDate: string;
  onPresetChange: (preset: ExpiryPreset) => void;
  onCustomDateChange: (date: string) => void;
}) {
  const minDate = useMemo(() => manilaDateInputValue(1), []);
  const maxDate = useMemo(() => manilaDateInputValue(365), []);
  const preview = useMemo(() => buildExpiryPayload(preset, customDate), [preset, customDate]);

  return (
    <div className="space-y-2">
      <span className="block text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">
        Expiration (1 to 365 days)
      </span>
      <div className="grid grid-cols-4 gap-1.5">
        {([30, 60, 90, 'custom'] as const).map((opt) => {
          const active = preset === opt;
          return (
            <button
              key={String(opt)}
              type="button"
              onClick={() => onPresetChange(opt)}
              className={`rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                active
                  ? 'border-(--rs-primary-500) bg-(--rs-primary-50) text-(--rs-primary-700)'
                  : 'border-(--rs-neutral-grey-200) bg-white text-(--rs-neutral-grey-700) hover:bg-(--rs-neutral-grey-50)'
              }`}
            >
              {opt === 'custom' ? 'Custom' : `${opt} days`}
            </button>
          );
        })}
      </div>
      {preset === 'custom' && (
        <input
          id={`${idPrefix}-custom-expiry`}
          type="date"
          min={minDate}
          max={maxDate}
          value={customDate}
          onChange={(e) => onCustomDateChange(e.target.value)}
          className="w-full rounded-lg border border-(--rs-neutral-grey-200) px-3 py-1.5 text-sm text-(--rs-neutral-grey-900) outline-none focus:border-(--rs-primary-400) focus:ring-2 focus:ring-(--rs-primary-100)"
        />
      )}
      <p className="text-[11px] text-(--rs-neutral-grey-500)">
        {preview.ok
          ? `Expires (Asia/Manila): ${formatManilaDateTime(preview.previewIso)}`
          : preview.error}
      </p>
    </div>
  );
}

function StatusBadge({ item }: { item: ProfileApiKey }) {
  if (item.status === 'revoked') {
    return (
      <span className="inline-flex items-center rounded-full border border-red-200 bg-red-50 px-2 py-0.5 text-[11px] font-medium text-red-700">
        Revoked
      </span>
    );
  }
  if (item.status === 'expired') {
    return (
      <span className="inline-flex items-center rounded-full border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-100) px-2 py-0.5 text-[11px] font-medium text-(--rs-neutral-grey-600)">
        Expired
      </span>
    );
  }
  if (item.hasLiveSuccessor) {
    return (
      <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-800">
        Rotating (24h window)
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
      Active
    </span>
  );
}

export function ProfileApiKeys({ isImpersonating, initialApiAccessEnabled }: ProfileApiKeysProps) {
  const [loading, setLoading] = useState(!isImpersonating);
  const [error, setError] = useState('');
  const [apiAccessEnabled, setApiAccessEnabled] = useState(initialApiAccessEnabled);
  const [maxActiveKeys, setMaxActiveKeys] = useState(5);
  const [activeCount, setActiveCount] = useState(0);
  const [availableProjects, setAvailableProjects] = useState<ProfileApiKeyProject[]>([]);
  const [keys, setKeys] = useState<ProfileApiKey[]>([]);

  const [createOpen, setCreateOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [createScopes, setCreateScopes] = useState<PortalScope[]>(['portal:read']);
  const [confirmDeleteScope, setConfirmDeleteScope] = useState(false);
  const [createProjectIds, setCreateProjectIds] = useState<number[]>([]);
  const [createExpiryPreset, setCreateExpiryPreset] = useState<ExpiryPreset>(90);
  const [createCustomDate, setCreateCustomDate] = useState(() => manilaDateInputValue(90));
  const [createError, setCreateError] = useState('');
  const [creating, setCreating] = useState(false);

  const [pendingRotate, setPendingRotate] = useState<ProfileApiKey | null>(null);
  const [rotateMode, setRotateMode] = useState<RotationMode>('graceful');
  const [rotateExpiryPreset, setRotateExpiryPreset] = useState<ExpiryPreset>(90);
  const [rotateCustomDate, setRotateCustomDate] = useState(() => manilaDateInputValue(90));
  const [rotateError, setRotateError] = useState('');

  const [pendingRevoke, setPendingRevoke] = useState<ProfileApiKey | null>(null);
  const [mutating, setMutating] = useState(false);

  const [revealed, setRevealed] = useState<{
    label: string;
    plaintextToken: string;
    rotated: boolean;
    rotationMode?: RotationMode;
  } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const [logs, setLogs] = useState<ApiAuditLogItem[]>([]);
  const [logsLoading, setLogsLoading] = useState(!isImpersonating);
  const [logsOutcome, setLogsOutcome] = useState('');

  const applyKeysPayload = useCallback((data: {
    apiAccessEnabled?: boolean;
    maxActiveKeys?: number;
    activeCount?: number;
    availableProjects?: ProfileApiKeyProject[];
    keys?: ProfileApiKey[];
  }) => {
    setApiAccessEnabled(Boolean(data.apiAccessEnabled ?? true));
    setMaxActiveKeys(data.maxActiveKeys ?? 5);
    setActiveCount(data.activeCount ?? 0);
    setAvailableProjects(Array.isArray(data.availableProjects) ? data.availableProjects : []);
    setKeys(Array.isArray(data.keys) ? data.keys : []);
  }, []);

  const loadKeys = useCallback(async (options?: { clearError?: boolean }) => {
    if (isImpersonating) return;
    if (options?.clearError !== false) setError('');
    try {
      const res = await fetch('/api/profile/api-keys', { cache: 'no-store' });
      const data = (await res.json().catch(() => ({}))) as {
        apiAccessEnabled?: boolean;
        maxActiveKeys?: number;
        activeCount?: number;
        availableProjects?: ProfileApiKeyProject[];
        keys?: ProfileApiKey[];
        error?: string;
      };
      if (!res.ok) {
        setError(data.error ?? 'Failed to load AI API keys');
        return;
      }
      applyKeysPayload(data);
    } catch {
      setError('Failed to load AI API keys');
    } finally {
      setLoading(false);
    }
  }, [applyKeysPayload, isImpersonating]);

  const fetchLogsData = useCallback(async (outcomeFilter: string) => {
    const params = new URLSearchParams({ limit: '25' });
    if (outcomeFilter) params.set('outcome', outcomeFilter);
    const res = await fetch(`/api/profile/api-keys/logs?${params.toString()}`, { cache: 'no-store' });
    const data = (await res.json().catch(() => ({}))) as { logs?: ApiAuditLogItem[] };
    return { ok: res.ok, logs: Array.isArray(data.logs) ? data.logs : [] };
  }, []);

  const loadLogs = useCallback(async (outcomeFilter = logsOutcome) => {
    if (isImpersonating) return;
    setLogsLoading(true);
    try {
      const { ok, logs: nextLogs } = await fetchLogsData(outcomeFilter);
      if (ok) setLogs(nextLogs);
    } catch {
      // Non-blocking activity fetch
    } finally {
      setLogsLoading(false);
    }
  }, [fetchLogsData, isImpersonating, logsOutcome]);

  useEffect(() => {
    if (isImpersonating) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch('/api/profile/api-keys', { cache: 'no-store' });
        const data = (await res.json().catch(() => ({}))) as {
          apiAccessEnabled?: boolean;
          maxActiveKeys?: number;
          activeCount?: number;
          availableProjects?: ProfileApiKeyProject[];
          keys?: ProfileApiKey[];
          error?: string;
        };
        if (cancelled) return;
        if (!res.ok) {
          setError(data.error ?? 'Failed to load AI API keys');
          return;
        }
        applyKeysPayload(data);
      } catch {
        if (!cancelled) setError('Failed to load AI API keys');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [applyKeysPayload, isImpersonating]);

  useEffect(() => {
    if (isImpersonating) return;
    let cancelled = false;
    (async () => {
      try {
        const { ok, logs: nextLogs } = await fetchLogsData(logsOutcome);
        if (!cancelled && ok) setLogs(nextLogs);
      } catch {
        // Non-blocking activity fetch
      } finally {
        if (!cancelled) setLogsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [fetchLogsData, isImpersonating, logsOutcome]);

  const closeReveal = () => {
    setRevealed(null);
    setCopiedToken(false);
    setCopiedSnippet(false);
  };

  const toggleCreateScope = (scope: PortalScope) => {
    setCreateScopes((prev) => {
      const exists = prev.includes(scope);
      const next = exists ? prev.filter((s) => s !== scope) : [...prev, scope];
      if (scope === 'portal:delete' && exists) {
        setConfirmDeleteScope(false);
      }
      return PORTAL_SCOPES.filter((s) => next.includes(s));
    });
  };

  const toggleCreateProject = (projectId: number) => {
    setCreateProjectIds((prev) =>
      prev.includes(projectId)
        ? prev.filter((id) => id !== projectId)
        : [...prev, projectId].sort((a, b) => a - b),
    );
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isImpersonating || !apiAccessEnabled) return;
    const trimmed = label.trim();
    if (!trimmed) {
      setCreateError('Please enter a name for this key.');
      return;
    }
    if (createScopes.length === 0) {
      setCreateError('Select at least one permission scope.');
      return;
    }
    if (createScopes.includes('portal:delete') && !confirmDeleteScope) {
      setCreateError('Confirm that you understand Delete access can archive tasks.');
      return;
    }
    const expiry = buildExpiryPayload(createExpiryPreset, createCustomDate);
    if (!expiry.ok) {
      setCreateError(expiry.error);
      return;
    }
    setCreating(true);
    setCreateError('');
    try {
      const res = await fetch('/api/profile/api-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: trimmed,
          scopes: createScopes,
          ...(createProjectIds.length > 0 ? { projectIds: createProjectIds } : {}),
          ...expiry.payload,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        key?: ProfileApiKey;
        plaintextToken?: string;
        error?: string;
      };
      if (!res.ok || !data.key || !data.plaintextToken) {
        setCreateError(data.error ?? 'Failed to create API key');
        if (res.status === 403) void loadLogs();
        return;
      }
      setCreateOpen(false);
      setLabel('');
      setCreateScopes(['portal:read']);
      setConfirmDeleteScope(false);
      setCreateProjectIds([]);
      setRevealed({
        label: data.key.label,
        plaintextToken: data.plaintextToken,
        rotated: false,
      });
      await Promise.all([loadKeys(), loadLogs()]);
    } catch {
      setCreateError('Request failed. Please try again.');
    } finally {
      setCreating(false);
    }
  };

  const handleRotate = async () => {
    if (!pendingRotate || isImpersonating || !apiAccessEnabled) return;
    const expiry = buildExpiryPayload(rotateExpiryPreset, rotateCustomDate);
    if (!expiry.ok) {
      setRotateError(expiry.error);
      return;
    }
    setMutating(true);
    setRotateError('');
    setError('');
    try {
      const res = await fetch(`/api/profile/api-keys/${pendingRotate.id}/rotate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: rotateMode, ...expiry.payload }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        key?: ProfileApiKey;
        plaintextToken?: string;
        mode?: RotationMode;
        error?: string;
      };
      if (!res.ok || !data.key || !data.plaintextToken) {
        if (res.status === 400) {
          setRotateError(data.error ?? 'Invalid rotation settings');
          return;
        }
        setPendingRotate(null);
        setError(data.error ?? 'Failed to rotate API key');
        if (res.status === 403 || res.status === 409) {
          void loadKeys({ clearError: false });
          void loadLogs();
        }
        return;
      }
      setPendingRotate(null);
      setRevealed({
        label: data.key.label,
        plaintextToken: data.plaintextToken,
        rotated: true,
        rotationMode: data.mode ?? rotateMode,
      });
      await Promise.all([loadKeys(), loadLogs()]);
    } catch {
      setPendingRotate(null);
      setError('Request failed. Please try again.');
    } finally {
      setMutating(false);
    }
  };

  const handleRevoke = async () => {
    if (!pendingRevoke || isImpersonating) return;
    setMutating(true);
    setError('');
    try {
      const res = await fetch(`/api/profile/api-keys/${pendingRevoke.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setPendingRevoke(null);
        setError(data.error ?? 'Failed to revoke API key');
        if (res.status === 403 || res.status === 409) void loadKeys({ clearError: false });
        return;
      }
      setPendingRevoke(null);
      await Promise.all([loadKeys(), loadLogs()]);
    } catch {
      setPendingRevoke(null);
      setError('Request failed. Please try again.');
    } finally {
      setMutating(false);
    }
  };

  const copyText = async (value: string, kind: 'token' | 'snippet') => {
    try {
      await navigator.clipboard.writeText(value);
      if (kind === 'token') {
        setCopiedToken(true);
        setTimeout(() => setCopiedToken(false), 2000);
      } else {
        setCopiedSnippet(true);
        setTimeout(() => setCopiedSnippet(false), 2000);
      }
    } catch {
      // Clipboard API may be unavailable in restricted contexts; the text remains selectable.
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'https://your-portal-url';
  const snippet = revealed
    ? `curl -H "Authorization: Bearer ${revealed.plaintextToken}" "${origin}/api/bot/v1/me"`
    : '';

  const canMint = !isImpersonating && apiAccessEnabled && activeCount < maxActiveKeys;

  return (
    <section className="rounded-xl border border-(--rs-neutral-grey-200) bg-white shadow-sm overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-(--rs-neutral-grey-100) px-6 py-4">
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-(--rs-primary-50) text-(--rs-primary-600)">
            <KeyRound className="h-4 w-4" />
          </div>
          <div>
            <div className="flex items-center gap-2.5">
              <h2 className="text-base font-semibold text-(--rs-neutral-grey-900)">AI API Keys</h2>
              {!isImpersonating && (
                <span className="inline-flex items-center rounded-full border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) px-2.5 py-0.5 text-xs font-medium text-(--rs-neutral-grey-700) tabular-nums">
                  {activeCount} / {maxActiveKeys} active keys
                </span>
              )}
            </div>
            <p className="text-xs text-(--rs-neutral-grey-500) mt-0.5">
              Connect AI assistants like Claude or Cursor to read or update RS Portal projects you belong to. Choose custom lifetimes up to 1 year.
            </p>
          </div>
        </div>

        <Button
          type="button"
          onClick={() => {
            setLabel('');
            setCreateScopes(['portal:read']);
            setConfirmDeleteScope(false);
            setCreateProjectIds([]);
            setCreateExpiryPreset(90);
            setCreateCustomDate(manilaDateInputValue(90));
            setCreateError('');
            setCreateOpen(true);
          }}
          disabled={!canMint || loading}
          className="gap-1.5 bg-(--rs-primary-500) text-white hover:bg-(--rs-primary-600)"
        >
          <Plus className="h-4 w-4" />
          Create API Key
        </Button>
      </div>

      <div className="p-6 space-y-6">
        {isImpersonating && (
          <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <ShieldAlert className="h-4 w-4 shrink-0 mt-0.5 text-amber-700" />
            <div>
              <p className="font-medium">Read-only preview active</p>
              <p className="text-xs text-amber-800 mt-0.5">
                AI API keys cannot be viewed, created, rotated, or revoked while viewing as another user. Exit View As to manage your own keys.
              </p>
            </div>
          </div>
        )}

        {!isImpersonating && !apiAccessEnabled && (
          <div className="flex items-start gap-3 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-700" />
            <div>
              <p className="font-medium">AI API access disabled by administrator</p>
              <p className="text-xs text-amber-800 mt-0.5">
                Creating and rotating keys is disabled for your account, and existing keys cannot read portal data until an admin re-enables access. You can still revoke any remaining keys below.
              </p>
            </div>
          </div>
        )}

        {error && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700">
            {error}
          </div>
        )}

        {!isImpersonating && (
          loading ? (
            <div className="flex items-center gap-2 py-6 text-(--rs-neutral-grey-500)">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span className="text-sm">Loading API keys…</span>
            </div>
          ) : keys.length === 0 ? (
            <div className="rounded-lg border border-dashed border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) px-6 py-8 text-center">
              <p className="text-sm font-medium text-(--rs-neutral-grey-700)">No AI API keys yet</p>
              <p className="text-xs text-(--rs-neutral-grey-500) mt-1">
                Create a personal API key when you want to connect an AI client to your RS Portal workspace.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-lg border border-(--rs-neutral-grey-200)">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50)">
                    <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Label</th>
                    <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Key</th>
                    <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Scopes &amp; Projects</th>
                    <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Status</th>
                    <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Created</th>
                    <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Last Used</th>
                    <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Expires</th>
                    <th className="px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-(--rs-neutral-grey-100)">
                  {keys.map((item) => {
                    const canRotate = !isImpersonating && apiAccessEnabled && item.status === 'active' && !item.hasLiveSuccessor && !mutating;
                    const canRevoke = !isImpersonating && item.revokedAt == null && !mutating;
                    return (
                      <tr key={item.id} className="hover:bg-(--rs-neutral-grey-50)/60">
                        <td className="px-4 py-3 font-medium text-(--rs-neutral-grey-900)">{item.label}</td>
                        <td className="px-4 py-3">
                          <code className="rounded bg-(--rs-neutral-grey-100) px-2 py-0.5 font-mono text-xs text-(--rs-neutral-grey-700)">
                            rsb_live_{item.keyPrefix}…
                          </code>
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap gap-1">
                            {item.scopes.map((scope) => (
                              <span
                                key={scope}
                                className={`rounded px-1.5 py-0.5 font-mono text-[10px] font-medium ${
                                  scope === 'portal:delete'
                                    ? 'bg-red-50 text-red-700 border border-red-200'
                                    : scope === 'portal:read'
                                      ? 'bg-(--rs-neutral-grey-100) text-(--rs-neutral-grey-700)'
                                      : 'bg-(--rs-primary-50) text-(--rs-primary-700)'
                                }`}
                              >
                                {scope}
                              </span>
                            ))}
                          </div>
                          <div className="mt-1 text-[11px] text-(--rs-neutral-grey-500)">
                            {item.projects && item.projects.length > 0
                              ? `Projects: ${item.projects.map((p) => p.identifier).join(', ')}`
                              : 'All your projects'}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          <StatusBadge item={item} />
                        </td>
                        <td className="px-4 py-3 text-xs text-(--rs-neutral-grey-600) whitespace-nowrap">
                          {formatManilaDateTime(item.createdAt)}
                        </td>
                        <td className="px-4 py-3 text-xs text-(--rs-neutral-grey-600) whitespace-nowrap">
                          {formatManilaDateTime(item.lastUsedAt)}
                        </td>
                        <td className="px-4 py-3 text-xs text-(--rs-neutral-grey-600) whitespace-nowrap">
                          {item.revokedAt ? `Revoked ${formatManilaDateTime(item.revokedAt)}` : formatManilaDateTime(item.expiresAt)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center justify-end gap-1">
                            {item.status === 'active' && !item.hasLiveSuccessor && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={!canRotate}
                                onClick={() => {
                                  setRotateMode('graceful');
                                  setRotateExpiryPreset(90);
                                  setRotateCustomDate(manilaDateInputValue(90));
                                  setRotateError('');
                                  setPendingRotate(item);
                                }}
                                className="h-7 px-2.5 text-(--rs-neutral-grey-600) hover:text-(--rs-neutral-grey-900)"
                              >
                                <RefreshCw className="h-3.5 w-3.5 mr-1" />
                                Rotate
                              </Button>
                            )}
                            {item.revokedAt == null && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={!canRevoke}
                                onClick={() => setPendingRevoke(item)}
                                className="h-7 px-2.5 text-red-600 hover:bg-red-50 hover:text-red-700"
                              >
                                <Trash2 className="h-3.5 w-3.5 mr-1" />
                                Revoke
                              </Button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )
        )}

        {/* Recent Activity scoped to current user's keys */}
        {!isImpersonating && (
          <div className="rounded-lg border border-(--rs-neutral-grey-200) overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) px-4 py-2.5">
              <div className="flex items-center gap-2">
                <Activity className="h-4 w-4 text-(--rs-primary-600)" />
                <h3 className="text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-700)">Recent Activity</h3>
              </div>
              <div className="flex items-center gap-2">
                <select
                  aria-label="Filter recent key activity"
                  value={logsOutcome}
                  onChange={(e) => { setLogsLoading(true); setLogsOutcome(e.target.value); }}
                  className="rounded-lg border border-(--rs-neutral-grey-200) bg-white px-2.5 py-1 text-xs text-(--rs-neutral-grey-700) outline-none focus:border-(--rs-primary-400)"
                >
                  <option value="">All outcomes</option>
                  <option value="allowed">Allowed</option>
                  <option value="geo_blocked">Geo Blocked</option>
                  <option value="scope_denied">Scope Denied</option>
                  <option value="rate_limited">Rate Limited</option>
                  <option value="revoked">Revoked</option>
                  <option value="unauthorized">Unauthorized</option>
                </select>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={logsLoading}
                  onClick={() => void loadLogs()}
                  className="h-7 px-2 text-xs"
                >
                  <RefreshCw className={`h-3 w-3 ${logsLoading ? 'animate-spin' : ''}`} />
                </Button>
              </div>
            </div>

            {logsLoading ? (
              <div className="flex items-center gap-2 px-4 py-5 text-(--rs-neutral-grey-500)">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span className="text-xs">Loading recent activity…</span>
              </div>
            ) : logs.length === 0 ? (
              <div className="px-4 py-6 text-center text-xs italic text-(--rs-neutral-grey-400)">
                No API key activity recorded yet.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead>
                    <tr className="border-b border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50)/60">
                      <th className="px-4 py-2 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Time</th>
                      <th className="px-4 py-2 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Key</th>
                      <th className="px-4 py-2 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Request</th>
                      <th className="px-4 py-2 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Outcome</th>
                      <th className="px-4 py-2 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">IP / Location</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-(--rs-neutral-grey-100)">
                    {logs.map((log) => (
                      <tr key={log.id} className="hover:bg-(--rs-neutral-grey-50)/60">
                        <td className="px-4 py-2.5 text-(--rs-neutral-grey-600) whitespace-nowrap">
                          {formatManilaDateTime(log.createdAt)}
                        </td>
                        <td className="px-4 py-2.5">
                          <div className="font-medium text-(--rs-neutral-grey-800)">{log.keyLabel ?? 'Account Action'}</div>
                          {log.keyPrefix && (
                            <code className="text-[10px] text-(--rs-neutral-grey-500) font-mono">
                              rsb_live_{log.keyPrefix}…
                            </code>
                          )}
                        </td>
                        <td className="px-4 py-2.5 font-mono text-[11px] text-(--rs-neutral-grey-700)">
                          {log.method} {log.route}
                        </td>
                        <td className="px-4 py-2.5">
                          <OutcomeBadge outcome={log.outcome} status={log.status} />
                        </td>
                        <td className="px-4 py-2.5 text-(--rs-neutral-grey-600) whitespace-nowrap">
                          {log.location ?? 'Unknown'}{log.ip ? ` · ${log.ip}` : ''}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Create Key Dialog */}
      <Dialog open={createOpen} onOpenChange={(open) => { if (!creating) setCreateOpen(open); }}>
        <DialogContent className="max-w-lg max-h-[90vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>Create AI API Key</DialogTitle>
            <DialogDescription>
              Give this key a label, choose its permission scopes, and set an expiration up to 1 year.
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleCreate} className="space-y-4">
            {createError && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {createError}
              </div>
            )}
            <div>
              <label htmlFor="api-key-label" className="block text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500) mb-1.5">
                Key Label
              </label>
              <input
                id="api-key-label"
                type="text"
                autoFocus
                required
                maxLength={200}
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. Cursor Desktop"
                className="w-full rounded-lg border border-(--rs-neutral-grey-200) px-3 py-2 text-sm text-(--rs-neutral-grey-900) outline-none transition-all focus:border-(--rs-primary-400) focus:ring-2 focus:ring-(--rs-primary-100)"
              />
            </div>

            <div className="space-y-2">
              <span className="block text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">
                Permission Scopes
              </span>
              <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                {PORTAL_SCOPES.map((scope) => {
                  const checked = createScopes.includes(scope);
                  const meta = SCOPE_META[scope];
                  const isDelete = scope === 'portal:delete';
                  return (
                    <label
                      key={scope}
                      className={`flex items-start gap-2 rounded-lg border p-2.5 cursor-pointer transition-colors ${
                        checked
                          ? isDelete
                            ? 'border-red-400 bg-red-50/70'
                            : 'border-(--rs-primary-500) bg-(--rs-primary-50)/50'
                          : 'border-(--rs-neutral-grey-200) hover:bg-(--rs-neutral-grey-50)'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleCreateScope(scope)}
                        className={`mt-0.5 ${isDelete ? 'accent-red-600' : 'accent-(--rs-primary-600)'}`}
                      />
                      <div className="text-xs leading-snug">
                        <div className="font-semibold text-(--rs-neutral-grey-900)">
                          {meta.label}{' '}
                          <code className="font-mono text-[10px] font-normal text-(--rs-neutral-grey-500)">
                            ({scope})
                          </code>
                        </div>
                        <p className="text-[11px] text-(--rs-neutral-grey-500) mt-0.5">{meta.description}</p>
                      </div>
                    </label>
                  );
                })}
              </div>

              {createScopes.includes('portal:delete') && (
                <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2.5 text-xs text-red-800 space-y-2">
                  <div className="flex items-start gap-2">
                    <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-red-600" />
                    <span>
                      Delete access allows this key to archive tasks inside your projects. Only grant it if an automated workflow needs to remove tasks.
                    </span>
                  </div>
                  <label className="flex items-center gap-2 font-medium text-red-900 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={confirmDeleteScope}
                      onChange={(e) => setConfirmDeleteScope(e.target.checked)}
                      className="accent-red-600"
                    />
                    <span>I understand this key can archive tasks in permitted projects.</span>
                  </label>
                </div>
              )}
            </div>

            {availableProjects.length > 0 && (
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="block text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">
                    Project Scope (Optional)
                  </span>
                  {createProjectIds.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setCreateProjectIds([])}
                      className="text-[11px] font-medium text-(--rs-primary-600) hover:underline cursor-pointer"
                    >
                      Clear (all my projects)
                    </button>
                  )}
                </div>
                <div className="max-h-36 overflow-y-auto rounded-lg border border-(--rs-neutral-grey-200) divide-y divide-(--rs-neutral-grey-100)">
                  {availableProjects.map((proj) => {
                    const checked = createProjectIds.includes(proj.id);
                    return (
                      <label
                        key={proj.id}
                        className="flex items-center gap-2.5 px-3 py-2 text-xs hover:bg-(--rs-neutral-grey-50) cursor-pointer"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleCreateProject(proj.id)}
                          className="accent-(--rs-primary-600)"
                        />
                        <span className="rounded bg-(--rs-neutral-grey-100) px-1.5 py-0.5 font-mono text-[10px] font-medium text-(--rs-neutral-grey-700)">
                          {proj.identifier}
                        </span>
                        <span className="text-(--rs-neutral-grey-800) truncate">{proj.name}</span>
                      </label>
                    );
                  })}
                </div>
                <p className="text-[11px] text-(--rs-neutral-grey-500)">
                  {createProjectIds.length === 0
                    ? 'Applies to all projects your account belongs to.'
                    : `Pinned to ${createProjectIds.length} selected project${createProjectIds.length === 1 ? '' : 's'}.`}
                </p>
              </div>
            )}

            <ExpirySelector
              idPrefix="create-key"
              preset={createExpiryPreset}
              customDate={createCustomDate}
              onPresetChange={setCreateExpiryPreset}
              onCustomDateChange={setCreateCustomDate}
            />
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)} disabled={creating}>
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={
                  creating ||
                  !label.trim() ||
                  createScopes.length === 0 ||
                  (createScopes.includes('portal:delete') && !confirmDeleteScope)
                }
                className="gap-1.5 bg-(--rs-primary-500) text-white hover:bg-(--rs-primary-600)"
              >
                {creating && <Loader2 className="h-4 w-4 animate-spin" />}
                Create Key
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Rotate Key Dialog (Graceful vs Instant Roll) */}
      <Dialog
        open={pendingRotate !== null}
        onOpenChange={(open) => {
          if (!open && !mutating) {
            setPendingRotate(null);
            setRotateError('');
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Rotate API Key</DialogTitle>
            <DialogDescription>
              {pendingRotate
                ? `Create a replacement key for "${pendingRotate.label}" (rsb_live_${pendingRotate.keyPrefix}...).`
                : ''}
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {rotateError && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {rotateError}
              </div>
            )}

            <div className="space-y-2">
              <span className="block text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">
                Rotation Mode
              </span>
              <label
                className={`flex items-start gap-2.5 rounded-lg border p-3 cursor-pointer transition-colors ${
                  rotateMode === 'graceful'
                    ? 'border-(--rs-primary-500) bg-(--rs-primary-50)/50'
                    : 'border-(--rs-neutral-grey-200) hover:bg-(--rs-neutral-grey-50)'
                }`}
              >
                <input
                  type="radio"
                  name="rotation-mode"
                  value="graceful"
                  checked={rotateMode === 'graceful'}
                  onChange={() => setRotateMode('graceful')}
                  className="mt-0.5 accent-(--rs-primary-600)"
                />
                <div className="text-xs">
                  <div className="font-semibold text-(--rs-neutral-grey-900)">Graceful Rotate (24-hour overlap)</div>
                  <p className="text-(--rs-neutral-grey-600) mt-0.5">
                    Keeps the current key working for up to 24 hours so you can update bots without downtime.
                  </p>
                </div>
              </label>
              <label
                className={`flex items-start gap-2.5 rounded-lg border p-3 cursor-pointer transition-colors ${
                  rotateMode === 'instant'
                    ? 'border-red-500 bg-red-50/60'
                    : 'border-(--rs-neutral-grey-200) hover:bg-(--rs-neutral-grey-50)'
                }`}
              >
                <input
                  type="radio"
                  name="rotation-mode"
                  value="instant"
                  checked={rotateMode === 'instant'}
                  onChange={() => setRotateMode('instant')}
                  className="mt-0.5 accent-red-600"
                />
                <div className="text-xs">
                  <div className="font-semibold text-red-800">Instant Roll (compromised key)</div>
                  <p className="text-red-700 mt-0.5">
                    Creates a new key and revokes the old key immediately in the same database transaction.
                  </p>
                </div>
              </label>
            </div>

            <ExpirySelector
              idPrefix="rotate-key"
              preset={rotateExpiryPreset}
              customDate={rotateCustomDate}
              onPresetChange={setRotateExpiryPreset}
              onCustomDateChange={setRotateCustomDate}
            />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setPendingRotate(null);
                setRotateError('');
              }}
              disabled={mutating}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={mutating}
              onClick={() => { void handleRotate(); }}
              className={`gap-1.5 text-white ${
                rotateMode === 'instant'
                  ? 'bg-red-600 hover:bg-red-700'
                  : 'bg-(--rs-primary-500) hover:bg-(--rs-primary-600)'
              }`}
            >
              {mutating && <Loader2 className="h-4 w-4 animate-spin" />}
              {rotateMode === 'instant' ? 'Instant Roll Key' : 'Rotate Key'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* One-time Token Reveal Modal */}
      <Dialog open={revealed !== null} onOpenChange={(open) => { if (!open) closeReveal(); }}>
        <DialogContent className="max-w-xl">
          <DialogHeader>
            <DialogTitle>{revealed?.rotated ? 'New Replacement Key Created' : 'API Key Created'}</DialogTitle>
            <DialogDescription>
              Copy your key for <span className="font-medium text-(--rs-neutral-grey-900)">{revealed?.label}</span> now.
            </DialogDescription>
          </DialogHeader>

          {revealed && (
            <div className="space-y-4">
              <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5 text-amber-700" />
                <span>
                  This secret key will only be shown once. Copy and store it securely before closing this dialog.
                  {revealed.rotated
                    ? revealed.rotationMode === 'instant'
                      ? ' Your previous key was revoked immediately.'
                      : ' Your previous key remains valid for up to 24 hours so you can switch over smoothly.'
                    : ''}
                </span>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">API Key</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void copyText(revealed.plaintextToken, 'token')}
                    className="h-7 gap-1.5 text-xs"
                  >
                    {copiedToken ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                    {copiedToken ? 'Copied' : 'Copy Key'}
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded-lg border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) p-3 font-mono text-xs text-(--rs-neutral-grey-900) select-all">
                  {revealed.plaintextToken}
                </pre>
              </div>

              <div>
                <div className="flex items-center justify-between mb-1.5">
                  <span className="text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Quick Connection Test</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => void copyText(snippet, 'snippet')}
                    className="h-7 gap-1.5 text-xs"
                  >
                    {copiedSnippet ? <Check className="h-3.5 w-3.5 text-emerald-600" /> : <Copy className="h-3.5 w-3.5" />}
                    {copiedSnippet ? 'Copied' : 'Copy Snippet'}
                  </Button>
                </div>
                <pre className="overflow-x-auto rounded-lg border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) p-3 font-mono text-[11px] text-(--rs-neutral-grey-700) select-all">
                  {snippet}
                </pre>
              </div>
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              onClick={closeReveal}
              className="bg-(--rs-primary-500) text-white hover:bg-(--rs-primary-600)"
            >
              I&apos;ve saved my key
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Revoke Confirmation */}
      <ConfirmDialog
        open={pendingRevoke !== null}
        onOpenChange={(open) => { if (!open && !mutating) setPendingRevoke(null); }}
        destructive
        loading={mutating}
        title="Revoke this API key?"
        description={
          pendingRevoke
            ? `"${pendingRevoke.label}" (rsb_live_${pendingRevoke.keyPrefix}...) will stop working immediately. Any AI tool using this key will lose access.`
            : ''
        }
        confirmLabel="Revoke Key"
        onConfirm={() => { void handleRevoke(); }}
      />
    </section>
  );
}
