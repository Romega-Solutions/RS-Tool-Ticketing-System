import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { route, requireAdmin, parseBody, HttpError, badRequest, forbidden, notFound } from '@/lib/api';
import { enforceRateLimit, keyByUser } from '@/lib/rate-limit';
import { validateAllowedDomainEntry, validateAllowedIpEntry } from '@/lib/bot-api/geo';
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

const updateAllowlistSchema = z.object({
  allowedIps: z.array(z.string().trim().min(1).max(64)).max(50).optional(),
  allowedDomains: z.array(z.string().trim().min(1).max(255)).max(50).optional(),
}).strict().refine(
  (v) => v.allowedIps !== undefined || v.allowedDomains !== undefined,
  'Provide allowedIps or allowedDomains',
);

type KeyLookupRow = {
  id: number;
  label: string;
  key_prefix: string;
  scopes: string[];
  user_id: number | null;
  revoked_at: string | null;
  allowed_ips?: string[] | null;
  allowed_domains?: string[] | null;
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

export const PATCH = noStoreRoute(async (req: Request, context: { params: Promise<{ id: string }> }) => {
  const session = await requireAdmin();
  if (session.impersonatedBy != null) {
    throw forbidden('API key management is disabled while viewing as another user');
  }

  await enforceRateLimit({
    key: keyByUser('admin-api-keys-write', session.id),
    limit: 30,
    windowSeconds: 60,
  });

  const keyId = await parseKeyId(context.params);
  const body = await parseBody(req, updateAllowlistSchema);

  let normalizedIps: string[] | undefined;
  if (body.allowedIps !== undefined) {
    const dedup = new Set<string>();
    for (const rawIp of body.allowedIps) {
      const valid = validateAllowedIpEntry(rawIp);
      if (!valid) throw badRequest(`Invalid IP or CIDR entry: ${rawIp}`);
      dedup.add(valid);
    }
    normalizedIps = [...dedup];
  }

  let normalizedDomains: string[] | undefined;
  if (body.allowedDomains !== undefined) {
    const dedup = new Set<string>();
    for (const rawDomain of body.allowedDomains) {
      const valid = validateAllowedDomainEntry(rawDomain);
      if (!valid) throw badRequest(`Invalid domain or origin entry: ${rawDomain}`);
      dedup.add(valid);
    }
    normalizedDomains = [...dedup];
  }

  const admin = createAdminClient();
  const { data: existing, error: fetchErr } = await admin
    .from('api_keys')
    .select('id, label, key_prefix, scopes, user_id, revoked_at, allowed_ips, allowed_domains')
    .eq('id', keyId)
    .maybeSingle();

  if (fetchErr) throw new HttpError(500, 'Failed to look up API key');
  const key = existing as KeyLookupRow | null;
  if (!key) throw notFound('API key not found');

  const nextIps = normalizedIps ?? key.allowed_ips ?? [];
  const nextDomains = normalizedDomains ?? key.allowed_domains ?? [];

  const { data: updated, error: updateErr } = await admin
    .from('api_keys')
    .update({
      allowed_ips: nextIps,
      allowed_domains: nextDomains,
    })
    .eq('id', keyId)
    .select('id, allowed_ips, allowed_domains')
    .maybeSingle();

  if (updateErr || !updated) throw new HttpError(500, 'Failed to update API key allowlists');

  await recordAudit({
    actorId: session.id,
    action: 'api_key.restrictions_updated',
    targetUserId: key.user_id ?? null,
    details: {
      keyId: key.id,
      keyPrefix: key.key_prefix,
      label: key.label,
      allowedIpsCount: nextIps.length,
      allowedDomainsCount: nextDomains.length,
    },
  });

  const row = updated as { id: number; allowed_ips?: string[] | null; allowed_domains?: string[] | null };
  return NextResponse.json(
    {
      ok: true,
      id: row.id,
      allowedIps: row.allowed_ips ?? [],
      allowedDomains: row.allowed_domains ?? [],
    },
    { status: 200, headers: NO_STORE_HEADERS },
  );
});

export const DELETE = noStoreRoute(async (req: Request, context: { params: Promise<{ id: string }> }) => {
  const session = await requireAdmin();
  if (session.impersonatedBy != null) {
    throw forbidden('API key management is disabled while viewing as another user');
  }

  await enforceRateLimit({
    key: keyByUser('admin-api-keys-write', session.id),
    limit: 30,
    windowSeconds: 60,
  });

  const keyId = await parseKeyId(context.params);
  const body = await parseOptionalStrictJson(req, revokeBodySchema);
  const reason = body.reason && body.reason.length > 0 ? body.reason : undefined;

  const admin = createAdminClient();
  const { data: existing, error: fetchErr } = await admin
    .from('api_keys')
    .select('id, label, key_prefix, scopes, user_id, revoked_at')
    .eq('id', keyId)
    .maybeSingle();

  if (fetchErr) throw new HttpError(500, 'Failed to look up API key');
  const key = existing as KeyLookupRow | null;
  if (!key) throw notFound('API key not found');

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
    .is('revoked_at', null)
    .select('id, revoked_at')
    .maybeSingle();

  if (updateErr) throw new HttpError(500, 'Failed to revoke API key');
  if (!updated) throw new HttpError(409, 'API key is already revoked');

  await recordAudit({
    actorId: session.id,
    action: 'api_key.revoked',
    targetUserId: key.user_id ?? null,
    details: {
      keyId: key.id,
      keyPrefix: key.key_prefix,
      label: key.label,
      scope: Array.isArray(key.scopes) && key.scopes[0] ? key.scopes[0] : null,
      adminRevoked: true,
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
