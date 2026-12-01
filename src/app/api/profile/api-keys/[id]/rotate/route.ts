import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { route, requireSession, HttpError, badRequest, forbidden, notFound, unauthorized } from '@/lib/api';
import { normalizeRole } from '@/lib/rbac';
import { enforceRateLimit, keyByUser } from '@/lib/rate-limit';
import { generateKey, hashKey, pepper } from '@/lib/bot-api/keys';
import { recordAudit } from '@/lib/audit';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;
const REDACTED_KEY_COLUMNS =
  'id, label, key_prefix, scopes, rate_read_per_min, created_at, last_used_at, expires_at, revoked_at, rotated_from_id';

const emptyBodySchema = z.object({}).strict();

type KeyDbRow = {
  id: number;
  label: string;
  key_prefix: string;
  scopes: string[];
  rate_read_per_min: number;
  created_at: string;
  last_used_at: string | null;
  expires_at: string;
  revoked_at: string | null;
  rotated_from_id: number | null;
  user_id?: number | null;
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

async function parseEmptyOrStrictObject(req: Request): Promise<void> {
  const rawText = await req.text();
  if (rawText.trim() === '') return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw badRequest('Invalid JSON body');
  }
  const result = emptyBodySchema.safeParse(parsed);
  if (!result.success) {
    throw badRequest('Request body must be empty');
  }
}

function toRedactedKey(row: KeyDbRow) {
  const status = row.revoked_at != null
    ? 'revoked'
    : Date.parse(row.expires_at) <= Date.now()
      ? 'expired'
      : 'active';
  return {
    id: row.id,
    label: row.label,
    keyPrefix: row.key_prefix,
    scopes: row.scopes,
    rateReadPerMin: row.rate_read_per_min,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    rotatedFromId: row.rotated_from_id,
    status,
    hasLiveSuccessor: false,
  };
}

export const POST = noStoreRoute(async (req: Request, context: { params: Promise<{ id: string }> }) => {
  const session = await requireSession();
  if (session.impersonatedBy != null) {
    throw forbidden('API key management is disabled while viewing as another user');
  }

  const admin = createAdminClient();
  const { data: userRow, error: userErr } = await admin
    .from('users')
    .select('id, role, is_active, api_access_enabled')
    .eq('id', session.id)
    .maybeSingle();

  if (userErr) throw new HttpError(500, 'Failed to verify account');
  if (!userRow) throw unauthorized();
  if (!Boolean(userRow.is_active)) throw forbidden('Account is inactive');

  const role = normalizeRole(userRow.role);
  if (role !== 'lead' && role !== 'admin') {
    throw forbidden('AI API keys are only available to Lead and Admin accounts');
  }
  if (userRow.api_access_enabled !== true) {
    throw forbidden('AI API access is disabled for your account');
  }

  await enforceRateLimit({
    key: keyByUser('profile-api-keys-write', session.id),
    limit: 20,
    windowSeconds: 60,
  });

  const keyId = await parseKeyId(context.params);
  await parseEmptyOrStrictObject(req);

  try {
    pepper();
  } catch {
    throw new HttpError(503, 'API key service is unavailable');
  }

  const { data: existing, error: fetchErr } = await admin
    .from('api_keys')
    .select(`${REDACTED_KEY_COLUMNS}, user_id`)
    .eq('id', keyId)
    .maybeSingle();

  if (fetchErr) throw new HttpError(500, 'Failed to look up API key');
  const predecessor = existing as (KeyDbRow & { user_id: number | null }) | null;
  if (
    !predecessor ||
    predecessor.user_id !== session.id ||
    !Array.isArray(predecessor.scopes) ||
    !predecessor.scopes.includes('portal:read')
  ) {
    throw notFound('API key not found');
  }

  if (predecessor.revoked_at != null || Date.parse(predecessor.expires_at) <= Date.now()) {
    throw new HttpError(409, 'Cannot rotate a revoked or expired API key');
  }

  const { data: successorRows, error: succErr } = await admin
    .from('api_keys')
    .select('id')
    .eq('rotated_from_id', predecessor.id)
    .is('revoked_at', null)
    .limit(1);

  if (succErr) throw new HttpError(500, 'Failed to verify key rotation status');
  if (Array.isArray(successorRows) && successorRows.length > 0) {
    throw new HttpError(409, 'This API key has already been rotated');
  }

  const { prefix, token } = generateKey();
  const keyHash = hashKey(token);

  // api_key_lifecycle_trigger() assigns expires_at (+90d) and atomically clamps predecessor expiry to <= 24h.
  const { data: inserted, error: insertErr } = await admin
    .from('api_keys')
    .insert({
      label: predecessor.label,
      key_prefix: prefix,
      key_hash: keyHash,
      scopes: ['portal:read'],
      project_ids: [],
      user_id: session.id,
      created_by: session.id,
      rotated_from_id: predecessor.id,
    })
    .select(REDACTED_KEY_COLUMNS)
    .single();

  if (insertErr || !inserted) {
    const msg = insertErr?.message ?? '';
    if (/Predecessor already has a live successor|Predecessor unavailable|Active API key limit reached/i.test(msg)) {
      throw new HttpError(409, 'This API key cannot be rotated');
    }
    if (/User ineligible/i.test(msg)) {
      throw forbidden('Account is not eligible for AI API keys');
    }
    throw new HttpError(500, 'Failed to rotate API key');
  }

  const row = inserted as KeyDbRow;

  await recordAudit({
    actorId: session.id,
    action: 'api_key.rotated',
    targetUserId: session.id,
    details: {
      keyId: row.id,
      keyPrefix: row.key_prefix,
      rotatedFromId: predecessor.id,
      previousKeyPrefix: predecessor.key_prefix,
      label: row.label,
      scope: 'portal:read',
    },
  });

  return NextResponse.json(
    {
      key: toRedactedKey(row),
      plaintextToken: token,
    },
    { status: 201, headers: NO_STORE_HEADERS },
  );
});
