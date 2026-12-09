import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { route, requireSession, HttpError, badRequest, forbidden, unauthorized } from '@/lib/api';
import { normalizeRole } from '@/lib/rbac';
import { API_AUDIT_LOG_COLUMNS, formatApiAuditLogRow, type ApiAuditLogRow } from '@/lib/bot-api/audit';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;

const querySchema = z.object({
  outcome: z
    .enum(['allowed', 'geo_blocked', 'scope_denied', 'rate_limited', 'revoked', 'unauthorized', 'error'])
    .optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d*$/, 'Invalid limit')
    .transform(Number)
    .refine((n) => n >= 1 && n <= 100, 'Limit must be between 1 and 100')
    .optional(),
}).strict();

function noStoreRoute<Args extends unknown[]>(handler: (...args: Args) => Promise<Response>) {
  const wrapped = route(handler);
  return async (...args: Args): Promise<Response> => {
    const res = await wrapped(...args);
    res.headers.set('Cache-Control', 'private, no-store');
    return res;
  };
}

export const GET = noStoreRoute(async (req: Request) => {
  const session = await requireSession();
  if (session.impersonatedBy != null) {
    throw forbidden('API key activity logs are disabled while viewing as another user');
  }

  const admin = createAdminClient();
  const { data: userRow, error: userErr } = await admin
    .from('users')
    .select('id, role, is_active')
    .eq('id', session.id)
    .maybeSingle();

  if (userErr) throw new HttpError(500, 'Failed to verify account');
  if (!userRow) throw unauthorized();
  if (!Boolean(userRow.is_active)) throw forbidden('Account is inactive');

  const role = normalizeRole(userRow.role);
  if (role !== 'lead' && role !== 'admin') {
    throw forbidden('AI API keys are only available to Lead and Admin accounts');
  }

  const entries = [...new URL(req.url).searchParams.entries()];
  if (new Set(entries.map(([k]) => k)).size !== entries.length) {
    throw badRequest('Duplicate query parameters are not allowed');
  }
  const parsed = querySchema.safeParse(Object.fromEntries(entries));
  if (!parsed.success) {
    throw badRequest(parsed.error.issues[0]?.message ?? 'Invalid query parameters');
  }
  const filters = parsed.data;
  const limit = filters.limit ?? 25;

  const { data: ownKeys, error: keysErr } = await admin
    .from('api_keys')
    .select('id, label')
    .eq('user_id', session.id);

  if (keysErr) throw new HttpError(500, 'Failed to load API keys');

  const ownKeyList = (ownKeys ?? []) as Array<{ id: number; label: string }>;
  const keyLabelById = new Map<number, string>(ownKeyList.map((k) => [k.id, k.label]));
  const ownKeyIds = ownKeyList.map((k) => k.id).filter((id) => Number.isSafeInteger(id) && id > 0);

  let query = admin
    .from('api_audit_log')
    .select(API_AUDIT_LOG_COLUMNS)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);

  if (ownKeyIds.length > 0) {
    query = query.or(`user_id.eq.${session.id},key_id.in.(${ownKeyIds.join(',')})`);
  } else {
    query = query.eq('user_id', session.id);
  }
  if (filters.outcome !== undefined) {
    query = query.eq('outcome', filters.outcome);
  }

  const { data: logsData, error: logsErr } = await query;
  if (logsErr) throw new HttpError(500, 'Failed to load API key activity logs');

  const logs = ((logsData ?? []) as ApiAuditLogRow[]).map((row) =>
    formatApiAuditLogRow(row, null, row.key_id != null ? keyLabelById.get(row.key_id) ?? null : null),
  );

  return NextResponse.json({ logs }, { status: 200, headers: NO_STORE_HEADERS });
});
