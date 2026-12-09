'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  Ban,
  Bot,
  CheckCircle2,
  Globe,
  KeyRound,
  Loader2,
  RefreshCw,
  ShieldCheck,
  Trash2,
  UserCheck,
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
import { normalizeRole, roleDisplayLabel } from '@/lib/rbac';
import type { UserRow } from '@/components/user-management-table';

interface AdminApiKeyProject {
  id: number;
  identifier: string;
  name: string;
}

export interface AdminApiKey {
  id: number;
  label: string;
  keyPrefix: string;
  scopes: string[];
  projectIds: number[];
  projects: AdminApiKeyProject[];
  rateReadPerMin: number;
  createdAt: string;
  createdBy: number | null;
  createdByName: string | null;
  lastUsedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
  revokedBy: number | null;
  revokedByName: string | null;
  revokeReason: string | null;
  rotatedFromId: number | null;
  userId: number | null;
  allowedIps?: string[];
  allowedDomains?: string[];
  rotationMode?: string | null;
  ownerName: string | null;
  ownerEmail: string | null;
  ownerRole: string | null;
  ownerRoleDisplay: string | null;
  ownerIsActive: boolean | null;
  ownerApiAccessEnabled: boolean | null;
  status: 'active' | 'revoked' | 'expired';
}

interface AdminKeySummary {
  total: number;
  active: number;
  portalKeys: number;
  botKeys: number;
}

type AdminApiTab = 'keys' | 'logs';

function parseListInput(raw: string): string[] {
  return raw
    .split(/[\n,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function KeyStatusBadge({ status }: { status: AdminApiKey['status'] }) {
  if (status === 'revoked') {
    return (
      <span className="inline-flex items-center rounded-full border border-red-200 bg-red-50 px-2 py-0.5 text-[11px] font-medium text-red-700">
        Revoked
      </span>
    );
  }
  if (status === 'expired') {
    return (
      <span className="inline-flex items-center rounded-full border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-100) px-2 py-0.5 text-[11px] font-medium text-(--rs-neutral-grey-600)">
        Expired
      </span>
    );
  }
  return (
    <span className="inline-flex items-center rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
      Active
    </span>
  );
}

export function AdminApiKeysPanel({
  users,
  currentUserId,
  onApiAccessUpdated,
}: {
  users: UserRow[];
  currentUserId: number;
  onApiAccessUpdated?: (userId: number, enabled: boolean) => void;
}) {
  const [subTab, setSubTab] = useState<AdminApiTab>('keys');

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [keys, setKeys] = useState<AdminApiKey[]>([]);
  const [summary, setSummary] = useState<AdminKeySummary>({
    total: 0,
    active: 0,
    portalKeys: 0,
    botKeys: 0,
  });

  const [filterUserId, setFilterUserId] = useState('');
  const [filterScope, setFilterScope] = useState('');
  const [filterStatus, setFilterStatus] = useState('');

  const [pendingRevoke, setPendingRevoke] = useState<AdminApiKey | null>(null);
  const [revoking, setRevoking] = useState(false);

  const [allowlistTarget, setAllowlistTarget] = useState<AdminApiKey | null>(null);
  const [allowedIpsText, setAllowedIpsText] = useState('');
  const [allowedDomainsText, setAllowedDomainsText] = useState('');
  const [allowlistError, setAllowlistError] = useState('');
  const [savingAllowlist, setSavingAllowlist] = useState(false);

  const [blockTarget, setBlockTarget] = useState<UserRow | null>(null);
  const [blockError, setBlockError] = useState('');
  const [revokeExistingOnBlock, setRevokeExistingOnBlock] = useState(true);
  const [togglingUserId, setTogglingUserId] = useState<number | null>(null);

  const [logsLoading, setLogsLoading] = useState(false);
  const [logsError, setLogsError] = useState('');
  const [logs, setLogs] = useState<ApiAuditLogItem[]>([]);
  const [logFilterUserId, setLogFilterUserId] = useState('');
  const [logFilterOutcome, setLogFilterOutcome] = useState('');
  const [logFilterCountry, setLogFilterCountry] = useState('');

  const fetchKeysData = useCallback(async (userId: string, scope: string, status: string) => {
    const params = new URLSearchParams();
    if (userId) params.set('userId', userId);
    if (scope) params.set('scope', scope);
    if (status) params.set('status', status);
    const qs = params.toString();
    const res = await fetch(`/api/admin/api-keys${qs ? `?${qs}` : ''}`, { cache: 'no-store' });
    const data = (await res.json().catch(() => ({}))) as {
      keys?: AdminApiKey[];
      summary?: AdminKeySummary;
      error?: string;
    };
    return { ok: res.ok, data };
  }, []);

  const loadKeys = useCallback(async (options?: { clearError?: boolean }) => {
    if (options?.clearError !== false) setError('');
    try {
      const { ok, data } = await fetchKeysData(filterUserId, filterScope, filterStatus);
      if (!ok) {
        setError(data.error ?? 'Failed to load API keys');
        return;
      }
      setKeys(Array.isArray(data.keys) ? data.keys : []);
      if (data.summary) setSummary(data.summary);
    } catch {
      setError('Failed to load API keys');
    } finally {
      setLoading(false);
    }
  }, [fetchKeysData, filterUserId, filterScope, filterStatus]);

  const fetchLogsData = useCallback(async (userId: string, outcome: string, country: string) => {
    const params = new URLSearchParams({ limit: '100' });
    if (userId) params.set('userId', userId);
    if (outcome) params.set('outcome', outcome);
    const cleanCountry = country.trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(cleanCountry)) {
      params.set('country', cleanCountry);
    }
    const res = await fetch(`/api/admin/api-keys/logs?${params.toString()}`, { cache: 'no-store' });
    const data = (await res.json().catch(() => ({}))) as { logs?: ApiAuditLogItem[]; error?: string };
    return { ok: res.ok, data };
  }, []);

  const loadLogs = useCallback(async () => {
    setLogsLoading(true);
    setLogsError('');
    try {
      const { ok, data } = await fetchLogsData(logFilterUserId, logFilterOutcome, logFilterCountry);
      if (!ok) {
        setLogsError(data.error ?? 'Failed to load activity logs');
        return;
      }
      setLogs(Array.isArray(data.logs) ? data.logs : []);
    } catch {
      setLogsError('Failed to load activity logs');
    } finally {
      setLogsLoading(false);
    }
  }, [fetchLogsData, logFilterCountry, logFilterOutcome, logFilterUserId]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const { ok, data } = await fetchKeysData(filterUserId, filterScope, filterStatus);
        if (cancelled) return;
        if (!ok) {
          setError(data.error ?? 'Failed to load API keys');
          return;
        }
        setError('');
        setKeys(Array.isArray(data.keys) ? data.keys : []);
        if (data.summary) setSummary(data.summary);
      } catch {
        if (!cancelled) setError('Failed to load API keys');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [fetchKeysData, filterUserId, filterScope, filterStatus]);

  useEffect(() => {
    if (subTab !== 'logs') return;
    let cancelled = false;
    (async () => {
      try {
        const { ok, data } = await fetchLogsData(logFilterUserId, logFilterOutcome, logFilterCountry);
        if (cancelled) return;
        if (!ok) {
          setLogsError(data.error ?? 'Failed to load activity logs');
          return;
        }
        setLogsError('');
        setLogs(Array.isArray(data.logs) ? data.logs : []);
      } catch {
        if (!cancelled) setLogsError('Failed to load activity logs');
      } finally {
        if (!cancelled) setLogsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [fetchLogsData, logFilterCountry, logFilterOutcome, logFilterUserId, subTab]);

  const handleRevokeKey = async () => {
    if (!pendingRevoke) return;
    setRevoking(true);
    setError('');
    try {
      const res = await fetch(`/api/admin/api-keys/${pendingRevoke.id}`, {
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
      await loadKeys();
    } catch {
      setPendingRevoke(null);
      setError('Request failed. Please try again.');
    } finally {
      setRevoking(false);
    }
  };

  const handleSaveAllowlists = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!allowlistTarget) return;
    setSavingAllowlist(true);
    setAllowlistError('');
    try {
      const res = await fetch(`/api/admin/api-keys/${allowlistTarget.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          allowedIps: parseListInput(allowedIpsText),
          allowedDomains: parseListInput(allowedDomainsText),
        }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setAllowlistError(data.error ?? 'Failed to save allowlists');
        return;
      }
      setAllowlistTarget(null);
      await loadKeys();
    } catch {
      setAllowlistError('Request failed. Please try again.');
    } finally {
      setSavingAllowlist(false);
    }
  };

  const updateUserApiAccess = async (
    target: UserRow,
    enabled: boolean,
    revokeExistingKeys: boolean,
  ) => {
    const inBlockDialog = !enabled && blockTarget?.id === target.id;
    setTogglingUserId(target.id);
    if (inBlockDialog) {
      setBlockError('');
    } else {
      setError('');
    }
    try {
      const res = await fetch(`/api/admin/users/${target.id}/api-access`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, revokeExistingKeys }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        apiAccessEnabled?: boolean;
        error?: string;
      };
      if (!res.ok) {
        const message = data.error ?? `Failed to update AI API access for ${target.name}`;
        if (inBlockDialog) {
          if (res.status === 404 || res.status === 409) {
            setBlockTarget(null);
            setBlockError('');
            setError(message);
            void loadKeys({ clearError: false });
          } else {
            setBlockError(message);
            if (res.status === 403) void loadKeys({ clearError: false });
          }
        } else {
          setError(message);
          if (res.status === 403 || res.status === 409) void loadKeys({ clearError: false });
        }
        return;
      }
      onApiAccessUpdated?.(target.id, Boolean(data.apiAccessEnabled ?? enabled));
      setBlockError('');
      setBlockTarget(null);
      await loadKeys();
    } catch {
      if (inBlockDialog) {
        setBlockError('Request failed. Please try again.');
      } else {
        setError('Request failed. Please try again.');
      }
    } finally {
      setTogglingUserId(null);
    }
  };

  const eligibleUsers = useMemo(
    () =>
      users
        .filter((u) => {
          const r = normalizeRole(u.role);
          return u.isActive && (r === 'lead' || r === 'admin');
        })
        .sort((a, b) => a.name.localeCompare(b.name)),
    [users],
  );

  const selectCls =
    'rounded-lg border border-(--rs-neutral-grey-200) bg-white px-2.5 py-1.5 text-sm text-(--rs-neutral-grey-700) outline-none focus:border-(--rs-primary-400) focus:ring-2 focus:ring-(--rs-primary-100)';

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-(--rs-primary-100) bg-(--rs-primary-50) px-4 py-3 text-sm text-(--rs-neutral-grey-700)">
        <span>
          Leads, Admins, and the Founder can create personal read-only AI API keys from My Profile (geo-locked to PH &amp; California by default).
        </span>
        <div className="inline-flex rounded-lg border border-(--rs-neutral-grey-200) bg-white p-0.5">
          <button
            type="button"
            onClick={() => setSubTab('keys')}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors cursor-pointer ${
              subTab === 'keys'
                ? 'bg-(--rs-primary-500) text-white'
                : 'text-(--rs-neutral-grey-600) hover:text-(--rs-neutral-grey-900)'
            }`}
          >
            <KeyRound className="h-3.5 w-3.5" />
            Keys &amp; Access
          </button>
          <button
            type="button"
            onClick={() => { setLogsLoading(true); setSubTab('logs'); }}
            className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-xs font-medium transition-colors cursor-pointer ${
              subTab === 'logs'
                ? 'bg-(--rs-primary-500) text-white'
                : 'text-(--rs-neutral-grey-600) hover:text-(--rs-neutral-grey-900)'
            }`}
          >
            <Activity className="h-3.5 w-3.5" />
            Activity Logs
          </button>
        </div>
      </div>

      {subTab === 'keys' ? (
        <>
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {error}
            </div>
          )}

          {/* Summary metrics */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-xl border border-(--rs-neutral-grey-200) bg-white p-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Total Keys</p>
              <p className="mt-1 text-2xl font-serif font-bold text-(--rs-neutral-grey-900) tabular-nums">{summary.total}</p>
            </div>
            <div className="rounded-xl border border-(--rs-neutral-grey-200) bg-white p-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Active</p>
              <p className="mt-1 text-2xl font-serif font-bold text-emerald-700 tabular-nums">{summary.active}</p>
            </div>
            <div className="rounded-xl border border-(--rs-neutral-grey-200) bg-white p-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Personal Keys</p>
              <p className="mt-1 text-2xl font-serif font-bold text-(--rs-primary-600) tabular-nums">{summary.portalKeys}</p>
            </div>
            <div className="rounded-xl border border-(--rs-neutral-grey-200) bg-white p-4">
              <p className="text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Project Bot Keys</p>
              <p className="mt-1 text-2xl font-serif font-bold text-(--rs-neutral-grey-800) tabular-nums">{summary.botKeys}</p>
            </div>
          </div>

          {/* Issued Keys Section */}
          <section className="rounded-xl border border-(--rs-neutral-grey-200) bg-white overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) px-4 py-3">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-(--rs-primary-600)" />
                <h2 className="text-sm font-semibold text-(--rs-neutral-grey-900)">Issued API Keys</h2>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select
                  aria-label="Filter by user"
                  value={filterUserId}
                  onChange={(e) => { setLoading(true); setFilterUserId(e.target.value); }}
                  className={selectCls}
                >
                  <option value="">All owners</option>
                  {eligibleUsers.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.name}
                    </option>
                  ))}
                </select>
                <select
                  aria-label="Filter by scope"
                  value={filterScope}
                  onChange={(e) => { setLoading(true); setFilterScope(e.target.value); }}
                  className={selectCls}
                >
                  <option value="">All key types</option>
                  <option value="portal:read">Personal Read (portal:read)</option>
                  <option value="portal:create">Personal Create (portal:create)</option>
                  <option value="portal:update">Personal Update (portal:update)</option>
                  <option value="portal:delete">Personal Delete (portal:delete)</option>
                  <option value="tasks:read">Project Bot (tasks:read)</option>
                </select>
                <select
                  aria-label="Filter by status"
                  value={filterStatus}
                  onChange={(e) => { setLoading(true); setFilterStatus(e.target.value); }}
                  className={selectCls}
                >
                  <option value="">All statuses</option>
                  <option value="active">Active</option>
                  <option value="revoked">Revoked</option>
                  <option value="expired">Expired</option>
                </select>
                {(filterUserId || filterScope || filterStatus) && (
                  <button
                    type="button"
                    onClick={() => {
                      setLoading(true);
                      setFilterUserId('');
                      setFilterScope('');
                      setFilterStatus('');
                    }}
                    className="text-xs font-medium text-(--rs-primary-600) hover:underline"
                  >
                    Clear
                  </button>
                )}
              </div>
            </div>

            {loading ? (
              <div className="flex items-center gap-2 px-4 py-8 text-(--rs-neutral-grey-500)">
                <Loader2 className="h-4 w-4 animate-spin" />
                <span className="text-sm">Loading API keys…</span>
              </div>
            ) : keys.length === 0 ? (
              <div className="px-4 py-10 text-center text-sm italic text-(--rs-neutral-grey-400)">
                No API keys match the selected filters.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50)/60">
                      <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Key</th>
                      <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Owner / Scope</th>
                      <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Allowlists</th>
                      <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Status</th>
                      <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Last Used</th>
                      <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Expires</th>
                      <th className="px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-(--rs-neutral-grey-100)">
                    {keys.map((item) => {
                      const isPortal = item.scopes.some((s) => s.startsWith('portal:'));
                      const ipCount = item.allowedIps?.length ?? 0;
                      const domainCount = item.allowedDomains?.length ?? 0;
                      return (
                        <tr key={item.id} className="hover:bg-(--rs-neutral-grey-50)/60">
                          <td className="px-4 py-3">
                            <div className="font-medium text-(--rs-neutral-grey-900)">{item.label}</div>
                            <code className="mt-0.5 inline-block rounded bg-(--rs-neutral-grey-100) px-1.5 py-0.5 font-mono text-[11px] text-(--rs-neutral-grey-700)">
                              rsb_live_{item.keyPrefix}…
                            </code>
                          </td>
                          <td className="px-4 py-3">
                            {isPortal ? (
                              <div>
                                <div className="flex items-center gap-1.5 font-medium text-(--rs-neutral-grey-900)">
                                  <UserCheck className="h-3.5 w-3.5 text-(--rs-primary-500)" />
                                  <span>{item.ownerName ?? `User #${item.userId}`}</span>
                                  {item.ownerRoleDisplay && (
                                    <span className="rounded bg-(--rs-neutral-grey-100) px-1.5 py-0.5 text-[10px] font-medium text-(--rs-neutral-grey-600)">
                                      {item.ownerRoleDisplay}
                                    </span>
                                  )}
                                </div>
                                <div className="text-xs text-(--rs-neutral-grey-400)">
                                  {item.scopes.join(', ')}
                                  {item.projects.length > 0 ? ` · ${item.projects.map((p) => p.identifier).join(', ')}` : ''}
                                  {item.ownerApiAccessEnabled === false ? ' (AI access blocked)' : ''}
                                </div>
                              </div>
                            ) : (
                              <div>
                                <div className="flex items-center gap-1.5 font-medium text-(--rs-neutral-grey-800)">
                                  <Bot className="h-3.5 w-3.5 text-(--rs-neutral-grey-500)" />
                                  <span>Project Bot</span>
                                </div>
                                <div className="text-xs text-(--rs-neutral-grey-400)">
                                  tasks:read · {item.projects.map((p) => p.identifier).join(', ') || 'No projects'}
                                </div>
                              </div>
                            )}
                          </td>
                          <td className="px-4 py-3 text-xs text-(--rs-neutral-grey-600)">
                            <div className="flex flex-wrap gap-1">
                              <span className="rounded bg-(--rs-neutral-grey-100) px-1.5 py-0.5 text-[11px] tabular-nums">
                                {ipCount} IP{ipCount === 1 ? '' : 's'}
                              </span>
                              <span className="rounded bg-(--rs-neutral-grey-100) px-1.5 py-0.5 text-[11px] tabular-nums">
                                {domainCount} Domain{domainCount === 1 ? '' : 's'}
                              </span>
                            </div>
                          </td>
                          <td className="px-4 py-3">
                            <KeyStatusBadge status={item.status} />
                          </td>
                          <td className="px-4 py-3 text-xs text-(--rs-neutral-grey-600) whitespace-nowrap">
                            {formatManilaDateTime(item.lastUsedAt)}
                          </td>
                          <td className="px-4 py-3 text-xs text-(--rs-neutral-grey-600) whitespace-nowrap">
                            {item.revokedAt ? `Revoked ${formatManilaDateTime(item.revokedAt)}` : formatManilaDateTime(item.expiresAt)}
                          </td>
                          <td className="px-4 py-3 text-right">
                            <div className="inline-flex items-center justify-end gap-1">
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                onClick={() => {
                                  setAllowlistError('');
                                  setAllowedIpsText((item.allowedIps ?? []).join('\n'));
                                  setAllowedDomainsText((item.allowedDomains ?? []).join('\n'));
                                  setAllowlistTarget(item);
                                }}
                                className="h-7 px-2 text-xs text-(--rs-neutral-grey-600) hover:text-(--rs-neutral-grey-900)"
                              >
                                <Globe className="h-3.5 w-3.5 mr-1" />
                                Allowlists
                              </Button>
                              {item.revokedAt == null && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  disabled={revoking}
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
            )}
          </section>

          {/* Per-user AI API Access Controls */}
          <section className="rounded-xl border border-(--rs-neutral-grey-200) bg-white overflow-hidden">
            <div className="border-b border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) px-4 py-3 flex items-center gap-2">
              <ShieldCheck className="h-4 w-4 text-(--rs-primary-600)" />
              <div>
                <h2 className="text-sm font-semibold text-(--rs-neutral-grey-900)">Account AI API Access</h2>
                <p className="text-xs text-(--rs-neutral-grey-500)">
                  Blocking AI access immediately stops all personal keys for that account without deleting their portal login.
                </p>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50)/60">
                    <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Account</th>
                    <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Role</th>
                    <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">AI Access</th>
                    <th className="px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-(--rs-neutral-grey-100)">
                  {eligibleUsers.map((user) => {
                    const isSelf = user.id === currentUserId;
                    const busy = togglingUserId === user.id;
                    return (
                      <tr key={user.id} className="hover:bg-(--rs-neutral-grey-50)/60">
                        <td className="px-4 py-3">
                          <div className="font-medium text-(--rs-neutral-grey-900)">{user.name}</div>
                          <div className="text-xs text-(--rs-neutral-grey-400)">{user.email}</div>
                        </td>
                        <td className="px-4 py-3">
                          <span className="inline-block rounded border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-100) px-2 py-0.5 text-xs font-medium text-(--rs-neutral-grey-700)">
                            {roleDisplayLabel(user.role)}
                          </span>
                        </td>
                        <td className="px-4 py-3">
                          {user.apiAccessEnabled ? (
                            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                              <CheckCircle2 className="h-3 w-3" />
                              Allowed
                            </span>
                          ) : (
                            <span className="inline-flex items-center gap-1 rounded-full border border-red-200 bg-red-50 px-2 py-0.5 text-[11px] font-medium text-red-700">
                              <Ban className="h-3 w-3" />
                              Blocked
                            </span>
                          )}
                        </td>
                        <td className="px-4 py-3 text-right">
                          {isSelf ? (
                            <span className="text-xs italic text-(--rs-neutral-grey-400)">Your account</span>
                          ) : user.apiAccessEnabled ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              onClick={() => {
                                setBlockError('');
                                setRevokeExistingOnBlock(true);
                                setBlockTarget(user);
                              }}
                              className="h-7 gap-1 text-xs text-red-600 border-red-200 hover:bg-red-50 hover:text-red-700"
                            >
                              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Ban className="h-3.5 w-3.5" />}
                              Block AI Access
                            </Button>
                          ) : (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              disabled={busy}
                              onClick={() => void updateUserApiAccess(user, true, false)}
                              className="h-7 gap-1 text-xs text-emerald-700 border-emerald-200 hover:bg-emerald-50"
                            >
                              {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                              Allow AI Access
                            </Button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>
        </>
      ) : (
        <section className="rounded-xl border border-(--rs-neutral-grey-200) bg-white overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) px-4 py-3">
            <div className="flex items-center gap-2">
              <Activity className="h-4 w-4 text-(--rs-primary-600)" />
              <h2 className="text-sm font-semibold text-(--rs-neutral-grey-900)">API Key Activity Logs</h2>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                aria-label="Filter logs by owner"
                value={logFilterUserId}
                onChange={(e) => { setLogsLoading(true); setLogFilterUserId(e.target.value); }}
                className={selectCls}
              >
                <option value="">All owners</option>
                {eligibleUsers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </select>
              <select
                aria-label="Filter logs by outcome"
                value={logFilterOutcome}
                onChange={(e) => { setLogsLoading(true); setLogFilterOutcome(e.target.value); }}
                className={selectCls}
              >
                <option value="">All outcomes</option>
                <option value="allowed">Allowed</option>
                <option value="geo_blocked">Geo Blocked</option>
                <option value="scope_denied">Scope Denied</option>
                <option value="rate_limited">Rate Limited</option>
                <option value="revoked">Revoked</option>
                <option value="unauthorized">Unauthorized</option>
              </select>
              <input
                type="text"
                aria-label="Filter logs by country code"
                maxLength={2}
                placeholder="Country (PH)"
                value={logFilterCountry}
                onChange={(e) => { setLogsLoading(true); setLogFilterCountry(e.target.value.toUpperCase()); }}
                className="w-28 rounded-lg border border-(--rs-neutral-grey-200) bg-white px-2.5 py-1.5 text-sm text-(--rs-neutral-grey-700) outline-none focus:border-(--rs-primary-400) focus:ring-2 focus:ring-(--rs-primary-100)"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={logsLoading}
                onClick={() => void loadLogs()}
                className="h-8 px-2.5 text-xs gap-1"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${logsLoading ? 'animate-spin' : ''}`} />
                Refresh
              </Button>
              {(logFilterUserId || logFilterOutcome || logFilterCountry) && (
                <button
                  type="button"
                  onClick={() => {
                    setLogsLoading(true);
                    setLogFilterUserId('');
                    setLogFilterOutcome('');
                    setLogFilterCountry('');
                  }}
                  className="text-xs font-medium text-(--rs-primary-600) hover:underline"
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          {logsError && (
            <div className="m-4 rounded-lg border border-red-200 bg-red-50 px-4 py-2.5 text-sm text-red-700">
              {logsError}
            </div>
          )}

          {logsLoading ? (
            <div className="flex items-center gap-2 px-4 py-8 text-(--rs-neutral-grey-500)">
              <Loader2 className="h-4 w-4 animate-spin" />
              <span className="text-sm">Loading activity logs…</span>
            </div>
          ) : logs.length === 0 ? (
            <div className="px-4 py-10 text-center text-sm italic text-(--rs-neutral-grey-400)">
              No API activity logs match the selected filters.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="border-b border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50)/60">
                    <th className="px-4 py-2.5 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Timestamp</th>
                    <th className="px-4 py-2.5 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Owner</th>
                    <th className="px-4 py-2.5 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Key</th>
                    <th className="px-4 py-2.5 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Scopes</th>
                    <th className="px-4 py-2.5 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Request</th>
                    <th className="px-4 py-2.5 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Outcome</th>
                    <th className="px-4 py-2.5 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">IP</th>
                    <th className="px-4 py-2.5 text-left font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Location</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-(--rs-neutral-grey-100)">
                  {logs.map((log) => (
                    <tr key={log.id} className="hover:bg-(--rs-neutral-grey-50)/60">
                      <td className="px-4 py-2.5 text-(--rs-neutral-grey-600) whitespace-nowrap">
                        {formatManilaDateTime(log.createdAt)}
                      </td>
                      <td className="px-4 py-2.5">
                        {log.ownerName ? (
                          <div className="font-medium text-(--rs-neutral-grey-900)">{log.ownerName}</div>
                        ) : (
                          <span className="italic text-(--rs-neutral-grey-400)">System / Unverified</span>
                        )}
                      </td>
                      <td className="px-4 py-2.5">
                        <div className="font-medium text-(--rs-neutral-grey-800)">{log.keyLabel ?? 'N/A'}</div>
                        {log.keyPrefix && (
                          <code className="text-[10px] font-mono text-(--rs-neutral-grey-500)">
                            rsb_live_{log.keyPrefix}…
                          </code>
                        )}
                      </td>
                      <td className="px-4 py-2.5 text-(--rs-neutral-grey-600)">
                        {log.scopes.length > 0 ? log.scopes.join(', ') : '—'}
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[11px] text-(--rs-neutral-grey-700)">
                        {log.method} {log.route}
                      </td>
                      <td className="px-4 py-2.5">
                        <OutcomeBadge outcome={log.outcome} status={log.status} />
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[11px] text-(--rs-neutral-grey-600) whitespace-nowrap">
                        {log.ip ?? 'N/A'}
                      </td>
                      <td className="px-4 py-2.5 text-(--rs-neutral-grey-700) whitespace-nowrap">
                        {log.location ?? 'Unknown'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Allowlist Editor Dialog */}
      <Dialog
        open={allowlistTarget !== null}
        onOpenChange={(open) => {
          if (!open && !savingAllowlist) {
            setAllowlistTarget(null);
            setAllowlistError('');
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Edit IP &amp; Domain Allowlists</DialogTitle>
            <DialogDescription>
              {allowlistTarget
                ? `Configure optional IP/CIDR geo-bypass entries and allowed browser origins for "${allowlistTarget.label}".`
                : ''}
            </DialogDescription>
          </DialogHeader>
          <form onSubmit={handleSaveAllowlists} className="space-y-4">
            {allowlistError && (
              <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                {allowlistError}
              </div>
            )}
            <div>
              <label htmlFor="admin-allowed-ips" className="block text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500) mb-1">
                Allowed IPs / CIDRs (one per line)
              </label>
              <textarea
                id="admin-allowed-ips"
                rows={3}
                value={allowedIpsText}
                onChange={(e) => setAllowedIpsText(e.target.value)}
                placeholder="e.g. 203.0.113.10 or 198.51.100.0/24"
                className="w-full rounded-lg border border-(--rs-neutral-grey-200) px-3 py-2 font-mono text-xs text-(--rs-neutral-grey-900) outline-none focus:border-(--rs-primary-400) focus:ring-2 focus:ring-(--rs-primary-100)"
              />
            </div>
            <div>
              <label htmlFor="admin-allowed-domains" className="block text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500) mb-1">
                Allowed Domains / Origins (one per line)
              </label>
              <textarea
                id="admin-allowed-domains"
                rows={3}
                value={allowedDomainsText}
                onChange={(e) => setAllowedDomainsText(e.target.value)}
                placeholder="e.g. https://app.example.com or internal.example.com"
                className="w-full rounded-lg border border-(--rs-neutral-grey-200) px-3 py-2 font-mono text-xs text-(--rs-neutral-grey-900) outline-none focus:border-(--rs-primary-400) focus:ring-2 focus:ring-(--rs-primary-100)"
              />
            </div>
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setAllowlistTarget(null);
                  setAllowlistError('');
                }}
                disabled={savingAllowlist}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={savingAllowlist}
                className="gap-1.5 bg-(--rs-primary-500) text-white hover:bg-(--rs-primary-600)"
              >
                {savingAllowlist && <Loader2 className="h-4 w-4 animate-spin" />}
                Save Allowlists
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* Revoke key confirmation */}
      <ConfirmDialog
        open={pendingRevoke !== null}
        onOpenChange={(open) => { if (!open && !revoking) setPendingRevoke(null); }}
        destructive
        loading={revoking}
        title="Revoke this API key?"
        description={
          pendingRevoke
            ? `"${pendingRevoke.label}" (rsb_live_${pendingRevoke.keyPrefix}...) will stop working immediately. Any connected AI tool or automation using this key will lose access.`
            : ''
        }
        confirmLabel="Revoke Key"
        onConfirm={() => { void handleRevokeKey(); }}
      />

      {/* Block user AI access dialog */}
      <Dialog
        open={blockTarget !== null}
        onOpenChange={(open) => {
          if (!open && togglingUserId == null) {
            setBlockTarget(null);
            setBlockError('');
          }
        }}
      >
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Block AI API access?</DialogTitle>
            <DialogDescription>
              {blockTarget
                ? `${blockTarget.name} will immediately lose AI API access and will not be able to create or rotate personal keys until re-enabled.`
                : ''}
            </DialogDescription>
          </DialogHeader>

          {blockError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
              {blockError}
            </div>
          )}

          <label className="flex items-start gap-2.5 rounded-lg border border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-50) p-3 text-sm text-(--rs-neutral-grey-800) cursor-pointer">
            <input
              type="checkbox"
              checked={revokeExistingOnBlock}
              onChange={(e) => setRevokeExistingOnBlock(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded accent-red-600"
            />
            <div>
              <span className="font-medium">Also revoke all existing active keys</span>
              <p className="text-xs text-(--rs-neutral-grey-500) mt-0.5">
                Leave unchecked if you only want to pause access temporarily without erasing their keys.
              </p>
            </div>
          </label>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setBlockTarget(null);
                setBlockError('');
              }}
              disabled={togglingUserId != null}
            >
              Cancel
            </Button>
            <Button
              type="button"
              disabled={!blockTarget || togglingUserId != null}
              onClick={() => {
                if (blockTarget) void updateUserApiAccess(blockTarget, false, revokeExistingOnBlock);
              }}
              className="gap-1.5 bg-red-600 text-white hover:bg-red-700"
            >
              {togglingUserId != null && <Loader2 className="h-4 w-4 animate-spin" />}
              Block AI Access
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
