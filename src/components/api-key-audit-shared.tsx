'use client';

export interface ApiAuditLogItem {
  id: number;
  keyId: number | null;
  userId: number | null;
  ownerName: string | null;
  ownerEmail: string | null;
  keyPrefix: string | null;
  keyLabel: string | null;
  scopes: string[];
  requestId: string;
  method: string;
  route: string;
  taskId: number | null;
  status: number;
  errorCode: string | null;
  durationMs: number | null;
  ip: string | null;
  country: string | null;
  region: string | null;
  location: string | null;
  outcome: string;
  userAgent: string | null;
  createdAt: string;
}

export function formatManilaDateTime(iso: string | null): string {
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

export function OutcomeBadge({ outcome, status }: { outcome: string; status: number }) {
  const styles: Record<string, string> = {
    allowed: 'border-emerald-200 bg-emerald-50 text-emerald-700',
    geo_blocked: 'border-red-200 bg-red-50 text-red-700',
    scope_denied: 'border-amber-200 bg-amber-50 text-amber-800',
    rate_limited: 'border-orange-200 bg-orange-50 text-orange-800',
    revoked: 'border-red-200 bg-red-50 text-red-700',
    unauthorized: 'border-(--rs-neutral-grey-200) bg-(--rs-neutral-grey-100) text-(--rs-neutral-grey-700)',
    error: 'border-red-200 bg-red-50 text-red-700',
  };
  const labels: Record<string, string> = {
    allowed: 'Allowed',
    geo_blocked: 'Geo Blocked',
    scope_denied: 'Scope Denied',
    rate_limited: 'Rate Limited',
    revoked: 'Revoked',
    unauthorized: 'Unauthorized',
    error: 'Error',
  };
  const cls = styles[outcome] ?? styles.unauthorized;
  const label = labels[outcome] ?? outcome;
  return (
    <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium whitespace-nowrap ${cls}`}>
      <span>{label}</span>
      <span className="opacity-75 tabular-nums">{status}</span>
    </span>
  );
}
