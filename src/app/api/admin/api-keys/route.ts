import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { route, requireAdmin, HttpError, badRequest, forbidden } from '@/lib/api';
import { normalizeRole, roleDisplayLabel } from '@/lib/rbac';
import { isPortalKeyScopes, PORTAL_SCOPES } from '@/lib/bot-api/scopes';

export const runtime = 'nodejs';

const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;
const ADMIN_KEY_COLUMNS =
  'id, label, key_prefix, scopes, project_ids, rate_read_per_min, rate_write_per_min, created_by, created_at, last_used_at, expires_at, revoked_at, revoked_by, revoke_reason, rotated_from_id, user_id, allowed_ips, allowed_domains, rotation_mode';

const querySchema = z.object({
  userId: z
    .string()
    .regex(/^[1-9]\d*$/, 'Invalid userId')
    .refine((v) => Number.isSafeInteger(Number(v)) && Number(v) <= 2147483647, 'Invalid userId')
    .transform(Number)
    .optional(),
  scope: z.enum(['tasks:read', ...PORTAL_SCOPES]).optional(),
  status: z.enum(['active', 'revoked', 'expired']).optional(),
}).strict();

type ApiKeyRow = {
  id: number;
  label: string;
  key_prefix: string;
  scopes: string[];
  project_ids: number[];
  rate_read_per_min: number;
  rate_write_per_min?: number | null;
  created_by: number | null;
  created_at: string;
  last_used_at: string | null;
  expires_at: string;
  revoked_at: string | null;
  revoked_by: number | null;
  revoke_reason: string | null;
  rotated_from_id: number | null;
  user_id: number | null;
  allowed_ips?: string[] | null;
  allowed_domains?: string[] | null;
  rotation_mode?: string | null;
};

type UserRow = {
  id: number;
  name: string;
  username: string;
  email: string;
  role: string | null;
  is_active: number | boolean | null;
  api_access_enabled: boolean | null;
};

type ProjectRow = {
  id: number;
  identifier: string;
  name: string;
};

function noStoreRoute<Args extends unknown[]>(handler: (...args: Args) => Promise<Response>) {
  const wrapped = route(handler);
  return async (...args: Args): Promise<Response> => {
    const res = await wrapped(...args);
    res.headers.set('Cache-Control', 'private, no-store');
    return res;
  };
}

function keyStatus(row: ApiKeyRow, nowMs: number): 'active' | 'revoked' | 'expired' {
  if (row.revoked_at != null) return 'revoked';
  if (Date.parse(row.expires_at) <= nowMs) return 'expired';
  return 'active';
}

export const GET = noStoreRoute(async (req: Request) => {
  const session = await requireAdmin();
  if (session.impersonatedBy != null) {
    throw forbidden('API key management is disabled while viewing as another user');
  }

  const entries = [...new URL(req.url).searchParams.entries()];
  if (new Set(entries.map(([k]) => k)).size !== entries.length) {
    throw badRequest('Duplicate query parameters are not allowed');
  }
  const parsed = querySchema.safeParse(Object.fromEntries(entries));
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw badRequest(first?.message ?? 'Invalid query parameters');
  }
  const filters = parsed.data;

  const admin = createAdminClient();
  const [keysRes, usersRes, projectsRes] = await Promise.all([
    admin
      .from('api_keys')
      .select(ADMIN_KEY_COLUMNS)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false }),
    admin
      .from('users')
      .select('id, name, username, email, role, is_active, api_access_enabled'),
    admin
      .from('projects')
      .select('id, identifier, name'),
  ]);

  if (keysRes.error || usersRes.error || projectsRes.error) {
    throw new HttpError(500, 'Failed to load API keys');
  }

  const usersById = new Map<number, UserRow>(
    ((usersRes.data ?? []) as UserRow[]).map((u) => [u.id, u]),
  );
  const projectsById = new Map<number, ProjectRow>(
    ((projectsRes.data ?? []) as ProjectRow[]).map((p) => [p.id, p]),
  );

  const nowMs = Date.now();
  const allRows = (keysRes.data ?? []) as ApiKeyRow[];

  let active = 0;
  let portalKeys = 0;
  let botKeys = 0;

  for (const row of allRows) {
    if (keyStatus(row, nowMs) === 'active') active += 1;
    if (isPortalKeyScopes(row.scopes)) portalKeys += 1;
    if (Array.isArray(row.scopes) && row.scopes.includes('tasks:read')) botKeys += 1;
  }

  const filtered = allRows.filter((row) => {
    if (filters.userId !== undefined && row.user_id !== filters.userId) return false;
    if (filters.scope !== undefined && (!Array.isArray(row.scopes) || !row.scopes.includes(filters.scope))) {
      return false;
    }
    if (filters.status !== undefined && keyStatus(row, nowMs) !== filters.status) return false;
    return true;
  });

  const keys = filtered.map((row) => {
    const owner = row.user_id != null ? usersById.get(row.user_id) ?? null : null;
    const creator = row.created_by != null ? usersById.get(row.created_by) ?? null : null;
    const revoker = row.revoked_by != null ? usersById.get(row.revoked_by) ?? null : null;
    const projects = (row.project_ids ?? []).map((pid) => {
      const p = projectsById.get(pid);
      return p ? { id: p.id, identifier: p.identifier, name: p.name } : { id: pid, identifier: `#${pid}`, name: `Project #${pid}` };
    });

    return {
      id: row.id,
      label: row.label,
      keyPrefix: row.key_prefix,
      scopes: row.scopes,
      projectIds: row.project_ids ?? [],
      projects,
      rateReadPerMin: row.rate_read_per_min,
      rateWritePerMin: row.rate_write_per_min ?? 30,
      createdAt: row.created_at,
      createdBy: row.created_by,
      createdByName: creator?.name ?? null,
      lastUsedAt: row.last_used_at,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
      revokedBy: row.revoked_by,
      revokedByName: revoker?.name ?? null,
      revokeReason: row.revoke_reason,
      rotatedFromId: row.rotated_from_id,
      userId: row.user_id,
      allowedIps: row.allowed_ips ?? [],
      allowedDomains: row.allowed_domains ?? [],
      rotationMode: row.rotation_mode ?? null,
      ownerName: owner?.name ?? null,
      ownerEmail: owner?.email ?? null,
      ownerRole: owner?.role ? normalizeRole(owner.role) : null,
      ownerRoleDisplay: owner?.role ? roleDisplayLabel(owner.role) : null,
      ownerIsActive: owner ? Boolean(owner.is_active) : null,
      ownerApiAccessEnabled: owner ? Boolean(owner.api_access_enabled ?? true) : null,
      status: keyStatus(row, nowMs),
    };
  });

  return NextResponse.json(
    {
      keys,
      summary: {
        total: allRows.length,
        active,
        portalKeys,
        botKeys,
      },
    },
    { status: 200, headers: NO_STORE_HEADERS },
  );
});
