import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { route, requireAdmin, HttpError, badRequest, forbidden } from '@/lib/api';
import { API_AUDIT_LOG_COLUMNS, formatApiAuditLogRow, type ApiAuditLogRow } from '@/lib/bot-api/audit';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;

const querySchema = z.object({
  userId: z
    .string()
    .regex(/^[1-9]\d*$/, 'Invalid userId')
    .refine((v) => Number.isSafeInteger(Number(v)) && Number(v) <= 2147483647, 'Invalid userId')
    .transform(Number)
    .optional(),
  keyId: z
    .string()
    .regex(/^[1-9]\d*$/, 'Invalid keyId')
    .refine((v) => Number.isSafeInteger(Number(v)) && Number(v) <= 2147483647, 'Invalid keyId')
    .transform(Number)
    .optional(),
  outcome: z
    .enum(['allowed', 'geo_blocked', 'scope_denied', 'rate_limited', 'revoked', 'unauthorized', 'error'])
    .optional(),
  country: z
    .string()
    .trim()
    .regex(/^[A-Za-z]{2}$/, 'Country must be a 2-letter ISO code')
    .transform((v) => v.toUpperCase())
    .optional(),
  limit: z
    .string()
    .regex(/^[1-9]\d*$/, 'Invalid limit')
    .transform(Number)
    .refine((n) => n >= 1 && n <= 200, 'Limit must be between 1 and 200')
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
  const session = await requireAdmin();
  if (session.impersonatedBy != null) {
    throw forbidden('API key activity logs are disabled while viewing as another user');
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
  const limit = filters.limit ?? 50;

  const admin = createAdminClient();
  let query = admin
    .from('api_audit_log')
    .select(API_AUDIT_LOG_COLUMNS)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);

  if (filters.userId !== undefined) query = query.eq('user_id', filters.userId);
  if (filters.keyId !== undefined) query = query.eq('key_id', filters.keyId);
  if (filters.outcome !== undefined) query = query.eq('outcome', filters.outcome);
  if (filters.country !== undefined) query = query.eq('country', filters.country);

  const [logsRes, usersRes, keysRes] = await Promise.all([
    query,
    admin.from('users').select('id, name, email'),
    admin.from('api_keys').select('id, label, user_id'),
  ]);

  if (logsRes.error || usersRes.error || keysRes.error) {
    throw new HttpError(500, 'Failed to load API key activity logs');
  }

  const usersById = new Map<number, { name: string | null; email: string | null }>(
    ((usersRes.data ?? []) as Array<{ id: number; name: string | null; email: string | null }>)
      .map((u) => [u.id, { name: u.name, email: u.email }]),
  );
  const keysById = new Map<number, { label: string; user_id: number | null }>(
    ((keysRes.data ?? []) as Array<{ id: number; label: string; user_id: number | null }>)
      .map((k) => [k.id, { label: k.label, user_id: k.user_id }]),
  );

  const logs = ((logsRes.data ?? []) as ApiAuditLogRow[]).map((row) => {
    const keyMeta = row.key_id != null ? keysById.get(row.key_id) : undefined;
    const ownerId = row.user_id ?? keyMeta?.user_id ?? null;
    const owner = ownerId != null ? usersById.get(ownerId) ?? null : null;
    return formatApiAuditLogRow(row, owner, keyMeta?.label ?? null);
  });

  return NextResponse.json({ logs }, { status: 200, headers: NO_STORE_HEADERS });
});
