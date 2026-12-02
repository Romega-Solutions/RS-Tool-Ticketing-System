'use client';

import { useCallback, useEffect, useState } from 'react';
import {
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

export interface ProfileApiKey {
  id: number;
  label: string;
  keyPrefix: string;
  scopes: string[];
  rateReadPerMin: number;
  createdAt: string;
  lastUsedAt: string | null;
  expiresAt: string;
  revokedAt: string | null;
  rotatedFromId: number | null;
  status: 'active' | 'revoked' | 'expired';
  hasLiveSuccessor: boolean;
}

export interface ProfileApiKeysProps {
  isImpersonating: boolean;
  initialApiAccessEnabled: boolean;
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
  const [keys, setKeys] = useState<ProfileApiKey[]>([]);

  const [createOpen, setCreateOpen] = useState(false);
  const [label, setLabel] = useState('');
  const [createError, setCreateError] = useState('');
  const [creating, setCreating] = useState(false);

  const [pendingRotate, setPendingRotate] = useState<ProfileApiKey | null>(null);
  const [pendingRevoke, setPendingRevoke] = useState<ProfileApiKey | null>(null);
  const [mutating, setMutating] = useState(false);

  const [revealed, setRevealed] = useState<{
    label: string;
    plaintextToken: string;
    rotated: boolean;
  } | null>(null);
  const [copiedToken, setCopiedToken] = useState(false);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  const applyKeysPayload = useCallback((data: {
    apiAccessEnabled?: boolean;
    maxActiveKeys?: number;
    activeCount?: number;
    keys?: ProfileApiKey[];
  }) => {
    setApiAccessEnabled(Boolean(data.apiAccessEnabled ?? true));
    setMaxActiveKeys(data.maxActiveKeys ?? 5);
    setActiveCount(data.activeCount ?? 0);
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

  const closeReveal = () => {
    setRevealed(null);
    setCopiedToken(false);
    setCopiedSnippet(false);
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isImpersonating || !apiAccessEnabled) return;
    const trimmed = label.trim();
    if (!trimmed) {
      setCreateError('Please enter a name for this key.');
      return;
    }
    setCreating(true);
    setCreateError('');
    try {
      const res = await fetch('/api/profile/api-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ label: trimmed }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        key?: ProfileApiKey;
        plaintextToken?: string;
        error?: string;
      };
      if (!res.ok || !data.key || !data.plaintextToken) {
        setCreateError(data.error ?? 'Failed to create API key');
        return;
      }
      setCreateOpen(false);
      setLabel('');
      setRevealed({
        label: data.key.label,
        plaintextToken: data.plaintextToken,
        rotated: false,
      });
      await loadKeys();
    } catch {
      setCreateError('Request failed. Please try again.');
    } finally {
      setCreating(false);
    }
  };

  const handleRotate = async () => {
    if (!pendingRotate || isImpersonating || !apiAccessEnabled) return;
    setMutating(true);
    setError('');
    try {
      const res = await fetch(`/api/profile/api-keys/${pendingRotate.id}/rotate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = (await res.json().catch(() => ({}))) as {
        key?: ProfileApiKey;
        plaintextToken?: string;
        error?: string;
      };
      if (!res.ok || !data.key || !data.plaintextToken) {
        setPendingRotate(null);
        setError(data.error ?? 'Failed to rotate API key');
        if (res.status === 403 || res.status === 409) void loadKeys({ clearError: false });
        return;
      }
      setPendingRotate(null);
      setRevealed({
        label: data.key.label,
        plaintextToken: data.plaintextToken,
        rotated: true,
      });
      await loadKeys();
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
      await loadKeys();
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
              Connect AI assistants like Claude or Cursor to read the same RS Portal data your account can see. Keys are read-only and expire after 90 days.
            </p>
          </div>
        </div>

        <Button
          type="button"
          onClick={() => {
            setLabel('');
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

      <div className="p-6 space-y-4">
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
                          <StatusBadge item={item} />
                        </td>
                        <td className="px-4 py-3 text-xs text-(--rs-neutral-grey-600) whitespace-nowrap">
                          {formatDateTime(item.createdAt)}
                        </td>
                        <td className="px-4 py-3 text-xs text-(--rs-neutral-grey-600) whitespace-nowrap">
                          {formatDateTime(item.lastUsedAt)}
                        </td>
                        <td className="px-4 py-3 text-xs text-(--rs-neutral-grey-600) whitespace-nowrap">
                          {item.revokedAt ? `Revoked ${formatDateTime(item.revokedAt)}` : formatDateTime(item.expiresAt)}
                        </td>
                        <td className="px-4 py-3 text-right">
                          <div className="inline-flex items-center justify-end gap-1">
                            {item.status === 'active' && !item.hasLiveSuccessor && (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                disabled={!canRotate}
                                onClick={() => setPendingRotate(item)}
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
      </div>

      {/* Create Key Dialog */}
      <Dialog open={createOpen} onOpenChange={(open) => { if (!creating) setCreateOpen(open); }}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Create AI API Key</DialogTitle>
            <DialogDescription>
              Give this key a label so you recognize which AI tool or device uses it. Keys expire automatically after 90 days.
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
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setCreateOpen(false)} disabled={creating}>
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={creating || !label.trim()}
                className="gap-1.5 bg-(--rs-primary-500) text-white hover:bg-(--rs-primary-600)"
              >
                {creating && <Loader2 className="h-4 w-4 animate-spin" />}
                Create Key
              </Button>
            </DialogFooter>
          </form>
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
                  {revealed.rotated ? ' Your previous key remains valid for up to 24 hours so you can switch over smoothly.' : ''}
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

      {/* Rotate Confirmation */}
      <ConfirmDialog
        open={pendingRotate !== null}
        onOpenChange={(open) => { if (!open && !mutating) setPendingRotate(null); }}
        loading={mutating}
        title="Rotate this API key?"
        description={
          pendingRotate
            ? `This creates a replacement key for "${pendingRotate.label}". The current key will keep working for up to 24 hours so you can update your AI tool without interruption.`
            : ''
        }
        confirmLabel="Rotate Key"
        onConfirm={() => { void handleRotate(); }}
      />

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
