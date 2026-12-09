import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { isIP } from 'node:net';
import type { ApiKey } from './keys';
import { unavailable } from './format';
import { extractTrustedGeo, formatGeoCode } from './geo';
import { truncateUserAgent } from './lifecycle';

export type ApiAuditOutcome =
  | 'allowed'
  | 'geo_blocked'
  | 'scope_denied'
  | 'rate_limited'
  | 'revoked'
  | 'unauthorized'
  | 'error';

export interface AuditEntry {
  rid: string;
  method: string;
  route: string;
  taskId?: number;
  status: number;
  code?: string;
  duration: number;
  outcome?: ApiAuditOutcome;
  userId?: number | null;
  country?: string | null;
  region?: string | null;
  ip?: string | null;
}

export function deriveAuditOutcome(
  status: number,
  code?: string,
  isRevokedAttempt = false,
): ApiAuditOutcome {
  if (status >= 200 && status < 400) return 'allowed';
  if (code === 'geo_restricted') return 'geo_blocked';
  if (
    code === 'scope_denied' ||
    code === 'tool_denied' ||
    code === 'origin_denied' ||
    code === 'project_forbidden'
  ) {
    return 'scope_denied';
  }
  if (code === 'rate_limited' || status === 429) return 'rate_limited';
  if (isRevokedAttempt) return 'revoked';
  if (status === 401 || code === 'unauthorized') return 'unauthorized';
  return 'error';
}

export async function audit(db: SupabaseClient, req: Request, key: ApiKey | null, entry: AuditEntry) {
  const geo = extractTrustedGeo(req.headers);
  const ip = entry.ip !== undefined
    ? (entry.ip && isIP(entry.ip) ? entry.ip : null)
    : (geo.ip && isIP(geo.ip) ? geo.ip : null);
  const country = entry.country !== undefined ? entry.country : geo.country;
  const region = entry.region !== undefined ? entry.region : geo.region;
  const outcome = entry.outcome ?? deriveAuditOutcome(entry.status, entry.code);
  const userId = key?.user_id ?? entry.userId ?? null;
  const keyScopes = key && Array.isArray(key.scopes) ? key.scopes : null;
  const userAgent = truncateUserAgent(req.headers.get('user-agent'));

  const { error } = await db.from('api_audit_log').insert({
    key_id: key?.id ?? null,
    user_id: userId,
    key_prefix: key?.key_prefix ?? null,
    bot_label: key?.label.slice(0, 200) ?? null,
    key_scopes: keyScopes,
    request_id: entry.rid,
    method: /^[A-Z]{1,16}$/.test(entry.method) ? entry.method : 'OTHER',
    route: entry.route,
    task_id: entry.taskId ?? null,
    status: entry.status,
    error_code: entry.code ?? null,
    duration_ms: Math.min(2147483647, Math.max(0, Math.round(entry.duration))),
    ip,
    country,
    region,
    outcome,
    user_agent: userAgent,
  });
  if (error) throw unavailable();
}

export const API_AUDIT_LOG_COLUMNS =
  'id, key_id, user_id, key_prefix, bot_label, key_scopes, request_id, method, route, task_id, status, error_code, duration_ms, ip, country, region, outcome, user_agent, created_at';

export interface ApiAuditLogRow {
  id: number;
  key_id: number | null;
  user_id: number | null;
  key_prefix: string | null;
  bot_label: string | null;
  key_scopes: string[] | null;
  request_id: string;
  method: string;
  route: string;
  task_id: number | null;
  status: number;
  error_code: string | null;
  duration_ms: number | null;
  ip: string | null;
  country: string | null;
  region: string | null;
  outcome: string | null;
  user_agent: string | null;
  created_at: string;
}

export function formatApiAuditLogRow(
  row: ApiAuditLogRow,
  owner?: { name: string | null; email: string | null } | null,
  keyLabel?: string | null,
) {
  return {
    id: row.id,
    keyId: row.key_id,
    userId: row.user_id,
    ownerName: owner?.name ?? null,
    ownerEmail: owner?.email ?? null,
    keyPrefix: row.key_prefix,
    keyLabel: keyLabel ?? row.bot_label ?? null,
    scopes: row.key_scopes ?? [],
    requestId: row.request_id,
    method: row.method,
    route: row.route,
    taskId: row.task_id,
    status: row.status,
    errorCode: row.error_code,
    durationMs: row.duration_ms,
    ip: row.ip,
    country: row.country,
    region: row.region,
    location: formatGeoCode(row.country, row.region),
    outcome: row.outcome ?? deriveAuditOutcome(row.status, row.error_code ?? undefined),
    userAgent: row.user_agent,
    createdAt: row.created_at,
  };
}

export async function recordApiGeoBlocked(
  db: SupabaseClient,
  req: Request,
  opts: {
    route: string;
    userId: number;
    keyId?: number | null;
    keyPrefix?: string | null;
    botLabel?: string | null;
    keyScopes?: string[] | null;
    country: string | null;
    region: string | null;
    ip: string | null;
  },
): Promise<void> {
  try {
    const { error } = await db.from('api_audit_log').insert({
      key_id: opts.keyId ?? null,
      user_id: opts.userId,
      key_prefix: opts.keyPrefix ?? null,
      bot_label: opts.botLabel ? opts.botLabel.slice(0, 200) : null,
      key_scopes: opts.keyScopes ?? ['portal:read'],
      request_id: randomUUID(),
      method: /^[A-Z]{1,16}$/.test(req.method) ? req.method : 'POST',
      route: opts.route,
      task_id: null,
      status: 403,
      error_code: 'geo_restricted',
      duration_ms: 0,
      ip: opts.ip && isIP(opts.ip) ? opts.ip : null,
      country: opts.country,
      region: opts.region,
      outcome: 'geo_blocked',
      user_agent: truncateUserAgent(req.headers.get('user-agent')),
    });
    if (error) console.error('[bot-api-audit] geo_blocked insert failed:', error.message);
  } catch (err) {
    console.error('[bot-api-audit] geo_blocked insert threw:', err);
  }
}
