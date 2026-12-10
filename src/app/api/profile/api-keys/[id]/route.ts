import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { route, requireSession, HttpError, badRequest, forbidden, notFound, unauthorized } from '@/lib/api';
import { normalizeRole } from '@/lib/rbac';
import { enforceRateLimit, keyByUser } from '@/lib/rate-limit';
import { isPortalKeyScopes } from '@/lib/bot-api/scopes';
import { recordAudit } from '@/lib/audit';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;

const revokeBodySchema = z.object({
  reason: z
    .string()
    .trim()
    .max(200, 'Reason must be 200 characters or less')
    .refine((v) => !v.includes('\u0000'), 'Invalid characters')
    .optional(),
}).strict();

type KeyLookupRow = {
  id: number;
  label: string;
  key_prefix: string;
  scopes: string[];
  user_id: number | null;
  revoked_at: string | null;
};

function noStoreRoute<Args extends unknown[]>(handler: (...args: Args) => Promise<Response>) {
  const wrapped = route(handler);
  return async (...args: Args): Promise<Response> => {
    const res = await wrapped(...args);
    res.headers.set('Cache-Control', 'private, no-store');
    return res;
  };
}

async function parseKeyId(params: Promise<{ id: string }>): Promise<number> {
  const raw = (await params).id;
  if (!/^[1-9]\d*$/.test(raw)) throw badRequest('Invalid API key id');
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id > 2147483647) throw badRequest('Invalid API key id');
  return id;
}

async function parseOptionalStrictJson<T>(req: Request, schema: z.ZodType<T>): Promise<T> {
  const rawText = await req.text();
  let parsed: unknown = {};
  if (rawText.trim() !== '') {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw badRequest('Invalid JSON body');
    }
  }
  const result = schema.safeParse(parsed);
  if (!result.success) {
    const first = result.error.issues[0];
    const path = first?.path?.join('.');
    throw badRequest(first ? (path ? `${path}: ${first.message}` : first.message) : 'Invalid request body');
  }
  return result.data;
}

export const DELETE = noStoreRoute(async (req: Request, context: { params: Promise<{ id: string }> }) => {
  const session = await requireSession();
  if (session.impersonatedBy != null) {
    throw forbidden('API key management is disabled while viewing as another user');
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

  await enforceRateLimit({
    key: keyByUser('profile-api-keys-write', session.id),
    limit: 20,
    windowSeconds: 60,
  });

  const keyId = await parseKeyId(context.params);
  const body = await parseOptionalStrictJson(req, revokeBodySchema);
  const reason = body.reason && body.reason.length > 0 ? body.reason : undefined;

  const { data: existing, error: fetchErr } = await admin
    .from('api_keys')
    .select('id, label, key_prefix, scopes, user_id, revoked_at')
    .eq('id', keyId)
    .maybeSingle();

  if (fetchErr) throw new HttpError(500, 'Failed to look up API key');
  const key = existing as KeyLookupRow | null;
  if (!key || key.user_id !== session.id || !isPortalKeyScopes(key.scopes)) {
    throw notFound('API key not found');
  }

  if (key.revoked_at != null) {
    throw new HttpError(409, 'API key is already revoked');
  }

  const revokedAt = new Date().toISOString();
  const { data: updated, error: updateErr } = await admin
    .from('api_keys')
    .update({
      revoked_at: revokedAt,
      revoked_by: session.id,
      revoke_reason: reason ?? null,
    })
    .eq('id', keyId)
    .eq('user_id', session.id)
    .is('revoked_at', null)
    .select('id, revoked_at')
    .maybeSingle();

  if (updateErr) throw new HttpError(500, 'Failed to revoke API key');
  if (!updated) throw new HttpError(409, 'API key is already revoked');

  await recordAudit({
    actorId: session.id,
    action: 'api_key.revoked',
    targetUserId: session.id,
    details: {
      keyId: key.id,
      keyPrefix: key.key_prefix,
      label: key.label,
      scopes: key.scopes,
      ...(reason ? { reason } : {}),
    },
  });

  return NextResponse.json(
    {
      ok: true,
      id: updated.id,
      revokedAt: updated.revoked_at,
    },
    { status: 200, headers: NO_STORE_HEADERS },
  );
});
