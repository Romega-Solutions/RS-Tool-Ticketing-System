import { NextResponse } from 'next/server';
import { revalidateTag } from 'next/cache';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { route, requireAdmin, parseBody, HttpError, badRequest, forbidden, notFound } from '@/lib/api';
import { enforceRateLimit, keyByUser } from '@/lib/rate-limit';
import { USERS_LIST_TAG } from '@/lib/cache-tags';
import { recordAudit } from '@/lib/audit';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;

const apiAccessSchema = z.object({
  enabled: z.boolean(),
  revokeExistingKeys: z.boolean().optional(),
}).strict();

type TargetUserRow = {
  id: number;
  api_access_enabled: boolean | null;
};

function noStoreRoute<Args extends unknown[]>(handler: (...args: Args) => Promise<Response>) {
  const wrapped = route(handler);
  return async (...args: Args): Promise<Response> => {
    const res = await wrapped(...args);
    res.headers.set('Cache-Control', 'private, no-store');
    return res;
  };
}

async function parseUserId(params: Promise<{ id: string }>): Promise<number> {
  const raw = (await params).id;
  if (!/^[1-9]\d*$/.test(raw)) throw badRequest('Invalid user id');
  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id > 2147483647) throw badRequest('Invalid user id');
  return id;
}

export const PATCH = noStoreRoute(async (req: Request, context: { params: Promise<{ id: string }> }) => {
  const session = await requireAdmin();
  if (session.impersonatedBy != null) {
    throw forbidden('AI API access changes are disabled while viewing as another user');
  }

  const targetId = await parseUserId(context.params);
  if (targetId === session.id) {
    throw forbidden('You cannot change your own AI API access');
  }

  await enforceRateLimit({
    key: keyByUser('admin-users-write', session.id),
    limit: 30,
    windowSeconds: 60,
  });

  const body = await parseBody(req, apiAccessSchema);
  const admin = createAdminClient();

  const { data: beforeUser, error: userFetchErr } = await admin
    .from('users')
    .select('id, api_access_enabled')
    .eq('id', targetId)
    .maybeSingle();

  if (userFetchErr) throw new HttpError(500, 'Failed to look up user');
  const target = beforeUser as TargetUserRow | null;
  if (!target) throw notFound('User not found');

  const previousEnabled = Boolean(target.api_access_enabled ?? true);
  const nowIso = new Date().toISOString();

  const { error: updateUserErr } = await admin
    .from('users')
    .update({
      api_access_enabled: body.enabled,
      updated_at: nowIso,
    })
    .eq('id', targetId);

  if (updateUserErr) throw new HttpError(500, 'Failed to update AI API access');

  let revokedKeyCount = 0;
  if (!body.enabled && body.revokeExistingKeys) {
    const { data: revokedRows, error: revokeErr } = await admin
      .from('api_keys')
      .update({
        revoked_at: nowIso,
        revoked_by: session.id,
        revoke_reason: 'AI API access disabled by admin',
      })
      .eq('user_id', targetId)
      .is('revoked_at', null)
      .gt('expires_at', nowIso)
      .select('id');

    if (revokeErr) {
      // Best-effort rollback of api_access_enabled so the combined operation stays consistent.
      const { error: rollbackErr } = await admin
        .from('users')
        .update({ api_access_enabled: previousEnabled, updated_at: new Date().toISOString() })
        .eq('id', targetId);
      if (rollbackErr) {
        console.error('[admin/users/api-access] rollback failed:', rollbackErr);
        try {
          revalidateTag(USERS_LIST_TAG, { expire: 0 });
        } catch {
          // Best-effort cache invalidation outside a Next.js request context.
        }
        await recordAudit({
          actorId: session.id,
          action: 'user.api_access_changed',
          targetUserId: targetId,
          details: {
            from: previousEnabled,
            to: body.enabled,
            enabled: body.enabled,
            revokeExistingKeys: false,
            revokedKeyCount: 0,
          },
        });
      }
      throw new HttpError(500, 'Failed to revoke existing API keys');
    }
    revokedKeyCount = Array.isArray(revokedRows) ? revokedRows.length : 0;
  }

  try {
    revalidateTag(USERS_LIST_TAG, { expire: 0 });
  } catch {
    // Best-effort cache invalidation outside a Next.js request context.
  }

  await recordAudit({
    actorId: session.id,
    action: 'user.api_access_changed',
    targetUserId: targetId,
    details: {
      from: previousEnabled,
      to: body.enabled,
      enabled: body.enabled,
      revokeExistingKeys: Boolean(!body.enabled && body.revokeExistingKeys),
      revokedKeyCount,
    },
  });

  return NextResponse.json(
    {
      ok: true,
      userId: targetId,
      apiAccessEnabled: body.enabled,
      revokedKeyCount,
    },
    { status: 200, headers: NO_STORE_HEADERS },
  );
});
