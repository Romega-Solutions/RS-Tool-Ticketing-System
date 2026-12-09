import { NextResponse } from 'next/server';
import { z } from 'zod';
import { createAdminClient } from '@/lib/supabase/admin';
import { route, requireSession, parseBody, HttpError, badRequest, forbidden, unauthorized } from '@/lib/api';
import { normalizeRole } from '@/lib/rbac';
import { enforceRateLimit, keyByUser } from '@/lib/rate-limit';
import { generateKey, hashKey, pepper } from '@/lib/bot-api/keys';
import { evaluateGeoAccess } from '@/lib/bot-api/geo';
import { resolveKeyExpiresAt } from '@/lib/bot-api/lifecycle';
import { recordApiGeoBlocked } from '@/lib/bot-api/audit';
import { isPortalKeyScopes, normalizePortalScopes, PORTAL_SCOPES } from '@/lib/bot-api/scopes';
import { recordAudit } from '@/lib/audit';

export const runtime = 'nodejs';

const MAX_ACTIVE_KEYS = 5;
const NO_STORE_HEADERS = { 'Cache-Control': 'private, no-store' } as const;
const REDACTED_KEY_COLUMNS =
  'id, label, key_prefix, scopes, project_ids, rate_read_per_min, rate_write_per_min, created_at, last_used_at, expires_at, revoked_at, rotated_from_id, allowed_ips, allowed_domains, rotation_mode';

const positiveProjectId = z.number().int().min(1).max(2147483647);

const createKeySchema = z.object({
  label: z
    .string()
    .trim()
    .min(1, 'Label is required')
    .max(200, 'Label must be 200 characters or less')
    .refine((v) => !v.includes('\u0000'), 'Invalid characters'),
  scopes: z.array(z.enum(PORTAL_SCOPES)).min(1, 'Select at least one permission scope').max(4).optional(),
  projectIds: z.array(positiveProjectId).max(100).optional(),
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
};

type UserGateRow = {
  id: number;
  role: string | null;
  is_active: number | boolean | null;
  api_access_enabled: boolean | null;
};

type ProjectSummary = {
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

function isLiveKey(row: Pick<KeyDbRow, 'revoked_at' | 'expires_at'>, nowMs: number): boolean {
  return row.revoked_at == null && Date.parse(row.expires_at) > nowMs;
}

// Mirrors api_key_lifecycle_trigger() in drizzle/0025_api_key_crud_scopes.sql.
function computeLineageState(rows: KeyDbRow[], nowMs = Date.now()) {
  const livePredecessorIds = new Set<number>();
  for (const row of rows) {
    if (isLiveKey(row, nowMs) && row.rotated_from_id != null) {
      livePredecessorIds.add(row.rotated_from_id);
    }
  }
  let activeCount = 0;
  for (const row of rows) {
    if (isLiveKey(row, nowMs) && !livePredecessorIds.has(row.id)) {
      activeCount += 1;
    }
  }
  return { activeCount, livePredecessorIds };
}

function toRedactedKey(
  row: KeyDbRow,
  hasLiveSuccessor: boolean,
  projectsById: Map<number, ProjectSummary>,
  nowMs = Date.now(),
) {
  const status = row.revoked_at != null
    ? 'revoked'
    : Date.parse(row.expires_at) <= nowMs
      ? 'expired'
      : 'active';
  const projectIds = Array.isArray(row.project_ids) ? row.project_ids : [];
  const projects = projectIds.map((pid) => {
    const p = projectsById.get(pid);
    return p ?? { id: pid, identifier: `#${pid}`, name: `Project #${pid}` };
  });

  return {
    id: row.id,
    label: row.label,
    keyPrefix: row.key_prefix,
    scopes: row.scopes,
    projectIds,
    projects,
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
    hasLiveSuccessor,
  };
}

async function loadEligibleProfileUser(userId: number): Promise<UserGateRow> {
  const admin = createAdminClient();
  const { data, error } = await admin
    .from('users')
    .select('id, role, is_active, api_access_enabled')
    .eq('id', userId)
    .maybeSingle();

  if (error) throw new HttpError(500, 'Failed to verify account');
  if (!data) throw unauthorized();

  const row = data as UserGateRow;
  if (!Boolean(row.is_active)) throw forbidden('Account is inactive');

  const role = normalizeRole(row.role);
  if (role !== 'lead' && role !== 'admin') {
    throw forbidden('AI API keys are only available to Lead and Admin accounts');
  }

  return row;
}

async function loadUserMemberProjects(
  admin: ReturnType<typeof createAdminClient>,
  userId: number,
): Promise<ProjectSummary[]> {
  const { data: memberRows, error: memberErr } = await admin
    .from('project_members')
    .select('project_id')
    .eq('user_id', userId)
    .order('project_id');

  if (memberErr || !Array.isArray(memberRows) || memberRows.length === 0) {
    return [];
  }

  const memberIds = [...new Set(
    memberRows
      .map((r) => Number((r as { project_id: unknown }).project_id))
      .filter((id) => Number.isSafeInteger(id) && id > 0),
  )];
  if (memberIds.length === 0) return [];

  const { data: projectRows, error: projErr } = await admin
    .from('projects')
    .select('id, identifier, name')
    .in('id', memberIds)
    .eq('archived', 0)
    .order('name');

  if (projErr || !Array.isArray(projectRows)) return [];
  return (projectRows as ProjectSummary[]).map((p) => ({
    id: p.id,
    identifier: p.identifier,
    name: p.name,
  }));
}

export const GET = noStoreRoute(async () => {
  const session = await requireSession();
  if (session.impersonatedBy != null) {
    throw forbidden('API key management is disabled while viewing as another user');
  }

  const user = await loadEligibleProfileUser(session.id);
  const admin = createAdminClient();
  const [keysRes, availableProjects] = await Promise.all([
    admin
      .from('api_keys')
      .select(REDACTED_KEY_COLUMNS)
      .eq('user_id', session.id)
      .order('created_at', { ascending: false })
      .order('id', { ascending: false }),
    loadUserMemberProjects(admin, session.id),
  ]);

  if (keysRes.error) throw new HttpError(500, 'Failed to load API keys');

  const nowMs = Date.now();
  const rows = ((keysRes.data ?? []) as KeyDbRow[]).filter((r) => isPortalKeyScopes(r.scopes));

  const pinnedIds = [...new Set(rows.flatMap((r) => (Array.isArray(r.project_ids) ? r.project_ids : [])))];
  const projectsById = new Map<number, ProjectSummary>(availableProjects.map((p) => [p.id, p]));
  const missingPinnedIds = pinnedIds.filter((id) => !projectsById.has(id));
  if (missingPinnedIds.length > 0) {
    const { data: extraProjects } = await admin
      .from('projects')
      .select('id, identifier, name')
      .in('id', missingPinnedIds);
    for (const p of (extraProjects ?? []) as ProjectSummary[]) {
      projectsById.set(p.id, p);
    }
  }

  const { activeCount, livePredecessorIds } = computeLineageState(rows, nowMs);

  return NextResponse.json(
    {
      apiAccessEnabled: Boolean(user.api_access_enabled ?? true),
      maxActiveKeys: MAX_ACTIVE_KEYS,
      activeCount,
      availableProjects,
      keys: rows.map((r) => toRedactedKey(r, livePredecessorIds.has(r.id), projectsById, nowMs)),
    },
    { status: 200, headers: NO_STORE_HEADERS },
  );
});

export const POST = noStoreRoute(async (req: Request) => {
  const session = await requireSession();
  if (session.impersonatedBy != null) {
    throw forbidden('API key management is disabled while viewing as another user');
  }

  const user = await loadEligibleProfileUser(session.id);
  if (user.api_access_enabled !== true) {
    throw forbidden('AI API access is disabled for your account');
  }

  const admin = createAdminClient();
  const geo = evaluateGeoAccess(req.headers, []);
  if (!geo.allowed) {
    await recordApiGeoBlocked(admin, req, {
      route: '/api/profile/api-keys',
      userId: session.id,
      country: geo.country,
      region: geo.region,
      ip: geo.ip,
    });
    await recordAudit({
      actorId: session.id,
      action: 'api_key.geo_blocked',
      targetUserId: session.id,
      details: { route: '/api/profile/api-keys', country: geo.country, region: geo.region },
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

  const body = await parseBody(req, createKeySchema);
  const scopes = normalizePortalScopes(body.scopes ?? ['portal:read']);
  if (!scopes) {
    throw badRequest('Invalid permission scopes');
  }

  const projectIds = [...new Set(body.projectIds ?? [])].sort((a, b) => a - b);
  const projectsById = new Map<number, ProjectSummary>();
  if (projectIds.length > 0) {
    const memberProjects = await loadUserMemberProjects(admin, session.id);
    for (const p of memberProjects) {
      projectsById.set(p.id, p);
    }
    const unauthorizedProject = projectIds.some((pid) => !projectsById.has(pid));
    if (unauthorizedProject) {
      throw forbidden('You can only scope an API key to active projects you belong to');
    }
  }

  const expiresAt = resolveKeyExpiresAt({
    expiresInDays: body.expiresInDays,
    expiresAt: body.expiresAt,
  });

  try {
    pepper();
  } catch {
    throw new HttpError(503, 'API key service is unavailable');
  }

  const { data: existingRows, error: listErr } = await admin
    .from('api_keys')
    .select(REDACTED_KEY_COLUMNS)
    .eq('user_id', session.id);

  if (listErr) throw new HttpError(500, 'Failed to check existing API keys');

  const portalRows = ((existingRows ?? []) as KeyDbRow[]).filter((r) => isPortalKeyScopes(r.scopes));
  const { activeCount } = computeLineageState(portalRows);
  if (activeCount >= MAX_ACTIVE_KEYS) {
    throw new HttpError(409, 'Maximum of 5 active API keys reached. Revoke an existing key first.');
  }

  const { prefix, token } = generateKey();
  const keyHash = hashKey(token);

  const { data: inserted, error: insertErr } = await admin
    .from('api_keys')
    .insert({
      label: body.label,
      key_prefix: prefix,
      key_hash: keyHash,
      scopes,
      project_ids: projectIds,
      user_id: session.id,
      created_by: session.id,
      expires_at: expiresAt,
    })
    .select(REDACTED_KEY_COLUMNS)
    .single();

  if (insertErr || !inserted) {
    const msg = insertErr?.message ?? '';
    if (/expiration must be between 1 and 365 days/i.test(msg)) {
      throw badRequest('API key expiration must be between 1 and 365 days from creation');
    }
    if (/Active API key limit reached/i.test(msg)) {
      throw new HttpError(409, 'Maximum of 5 active API keys reached. Revoke an existing key first.');
    }
    if (/User ineligible/i.test(msg)) {
      throw forbidden('Account is not eligible for AI API keys');
    }
    throw new HttpError(500, 'Failed to create API key');
  }

  const row = inserted as KeyDbRow;

  await recordAudit({
    actorId: session.id,
    action: 'api_key.created',
    targetUserId: session.id,
    details: {
      keyId: row.id,
      keyPrefix: row.key_prefix,
      label: row.label,
      scopes: row.scopes,
      projectIds: row.project_ids ?? [],
      expiresAt: row.expires_at,
    },
  });

  return NextResponse.json(
    {
      key: toRedactedKey(row, false, projectsById),
      plaintextToken: token,
    },
    { status: 201, headers: NO_STORE_HEADERS },
  );
});
