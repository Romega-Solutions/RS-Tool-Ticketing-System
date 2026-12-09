import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { route, requireSession, HttpError, badRequest, forbidden, notFound, unauthorized } from '@/lib/api';
import { normalizeRole } from '@/lib/rbac';
import { enforceRateLimit, keyByUser } from '@/lib/rate-limit';
import { generateKey, hashKey, pepper } from '@/lib/bot-api/keys';
import { evaluateGeoAccess } from '@/lib/bot-api/geo';
import { resolveKeyExpiresAt } from '@/lib/bot-api/lifecycle';
import { recordApiGeoBlocked } from '@/lib/bot-api/audit';
import { isPortalKeyScopes } from '@/lib/bot-api/scopes';
import { recordAudit } from '@/lib/audit';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;
const REDACTED_KEY_COLUMNS =
  'id, label, key_prefix, scopes, project_ids, rate_read_per_min, rate_write_per_min, created_at, last_used_at, expires_at, revoked_at, rotated_from_id, allowed_ips, allowed_domains, rotation_mode';

const rotateBodySchema = z.object({
  mode: z.enum(['graceful', 'instant']).optional(),
  expiresInDays: z.number().int().min(1).max(365).optional(),
  expiresAt: z.string().trim().min(1).max(64).optional(),
}).strict();

type KeyDbRow = {
  id: number;
  label: string;
  key_prefix: string;
  scopes: string[];
  project_ids?: number[] | null;
  rate_read_per_min: number;
  rate_write_per_min?: number | null;
  created_at: string;
  last_used_at: string | null;
  expires_at: string;
  revoked_at: string | null;
  rotated_from_id: number | null;
  allowed_ips?: string[] | null;
  allowed_domains?: string[] | null;
  rotation_mode?: string | null;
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

async function parseRotateBody(req: Request): Promise<z.infer<typeof rotateBodySchema>> {
  const rawText = await req.text();
  let parsed: unknown = {};
  if (rawText.trim() !== '') {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      throw badRequest('Invalid JSON body');
    }
  }
  const result = rotateBodySchema.safeParse(parsed);
  if (!result.success) {
    const first = result.error.issues[0];
    const path = first?.path?.join('.');
    throw badRequest(first ? (path ? `${path}: ${first.message}` : first.message) : 'Invalid request body');
  }
  return result.data;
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
    projectIds: row.project_ids ?? [],
    rateReadPerMin: row.rate_read_per_min,
    rateWritePerMin: row.rate_write_per_min ?? 30,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    expiresAt: row.expires_at,
    revokedAt: row.revoked_at,
    rotatedFromId: row.rotated_from_id,
    allowedIps: row.allowed_ips ?? [],
    allowedDomains: row.allowed_domains ?? [],
    rotationMode: row.rotation_mode ?? null,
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

  const geo = evaluateGeoAccess(req.headers, []);
  if (!geo.allowed) {
    const rawId = (await context.params).id;
    const keyIdForLog = /^[1-9]\d*$/.test(rawId) && Number.isSafeInteger(Number(rawId)) ? Number(rawId) : null;
    await recordApiGeoBlocked(admin, req, {
      route: '/api/profile/api-keys/{id}/rotate',
      userId: session.id,
      keyId: keyIdForLog,
      country: geo.country,
      region: geo.region,
      ip: geo.ip,
    });
    await recordAudit({
      actorId: session.id,
      action: 'api_key.geo_blocked',
      targetUserId: session.id,
      details: { route: '/api/profile/api-keys/{id}/rotate', keyId: keyIdForLog, country: geo.country, region: geo.region },
    });
    return NextResponse.json(
      { error: 'Access restricted to allowed regions', code: 'geo_restricted' },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  await enforceRateLimit({
    key: keyByUser('profile-api-keys-write', session.id),
    limit: 20,
    windowSeconds: 60,
  });

  const keyId = await parseKeyId(context.params);
  const body = await parseRotateBody(req);
  const mode = body.mode ?? 'graceful';
  const expiresAt = resolveKeyExpiresAt({
    expiresInDays: body.expiresInDays,
    expiresAt: body.expiresAt,
  });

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
    !isPortalKeyScopes(predecessor.scopes)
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

  // api_key_lifecycle_trigger() handles instant revoke vs 24h overlap and expiration validation atomically.
  const { data: inserted, error: insertErr } = await admin
    .from('api_keys')
    .insert({
      label: predecessor.label,
      key_prefix: prefix,
      key_hash: keyHash,
      scopes: predecessor.scopes,
      project_ids: predecessor.project_ids ?? [],
      user_id: session.id,
      created_by: session.id,
      rotated_from_id: predecessor.id,
      rotation_mode: mode,
      expires_at: expiresAt,
    })
    .select(REDACTED_KEY_COLUMNS)
    .single();

  if (insertErr || !inserted) {
    const msg = insertErr?.message ?? '';
    if (/expiration must be between 1 and 365 days/i.test(msg)) {
      throw badRequest('API key expiration must be between 1 and 365 days from creation');
    }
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
      scopes: row.scopes,
      projectIds: row.project_ids ?? [],
      mode,
      expiresAt: row.expires_at,
    },
  });

  return NextResponse.json(
    {
      key: toRedactedKey(row),
      plaintextToken: token,
      mode,
    },
    { status: 201, headers: NO_STORE_HEADERS },
  );
});
