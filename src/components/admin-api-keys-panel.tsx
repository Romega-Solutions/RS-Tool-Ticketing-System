'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Ban,
  Bot,
  CheckCircle2,
  KeyRound,
  Loader2,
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

function formatDateTime(iso: string | null): string {
  if (!iso) return 'Never';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZone: 'Asia/Manila',
  });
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

  const [blockTarget, setBlockTarget] = useState<UserRow | null>(null);
  const [blockError, setBlockError] = useState('');
  const [revokeExistingOnBlock, setRevokeExistingOnBlock] = useState(true);
  const [togglingUserId, setTogglingUserId] = useState<number | null>(null);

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
      <div className="rounded-xl border border-(--rs-primary-100) bg-(--rs-primary-50) px-4 py-3 text-sm text-(--rs-neutral-grey-700)">
        Leads, Admins, and the Founder can create personal read-only AI API keys from My Profile. You can inspect all issued keys, revoke any key immediately, or block AI API access per user here.
      </div>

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
              <option value="portal:read">Personal (portal:read)</option>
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
                  <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Status</th>
                  <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Last Used</th>
                  <th className="px-4 py-2.5 text-left text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Expires</th>
                  <th className="px-4 py-2.5 text-right text-xs font-semibold uppercase tracking-wide text-(--rs-neutral-grey-500)">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-(--rs-neutral-grey-100)">
                {keys.map((item) => {
                  const isPortal = item.scopes.includes('portal:read');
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
                              portal:read{item.ownerApiAccessEnabled === false ? ' (AI access blocked)' : ''}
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
                      <td className="px-4 py-3">
                        <KeyStatusBadge status={item.status} />
                      </td>
                      <td className="px-4 py-3 text-xs text-(--rs-neutral-grey-600) whitespace-nowrap">
                        {formatDateTime(item.lastUsedAt)}
                      </td>
                      <td className="px-4 py-3 text-xs text-(--rs-neutral-grey-600) whitespace-nowrap">
                        {item.revokedAt ? `Revoked ${formatDateTime(item.revokedAt)}` : formatDateTime(item.expiresAt)}
                      </td>
                      <td className="px-4 py-3 text-right">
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
