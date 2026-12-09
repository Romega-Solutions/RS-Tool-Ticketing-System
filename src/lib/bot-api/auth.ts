import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { createAdminClient } from '@/lib/supabase/admin';
import { KEY_COLUMNS, parseKey, pepper, verifyKey, verifyKeyDigestOnly, type ApiKey } from './keys';
import { ApiError, etag, fingerprint, invalid, unavailable } from './format';
import { rateHit } from './rate-limit';
import { audit, deriveAuditOutcome } from './audit';
import { evaluateGeoAccess, isOriginAllowed } from './geo';
import { applyKeyProjectFilter, resolveAccountVisibility, resolveWritableProjectIds, type AccountVisibility } from './visibility';
import {
  isPortalKeyScopes,
  isTaskReadOnlyKeyScopes,
  scopePermits,
  type BotScope,
  type PortalScope,
} from './scopes';

export type { BotScope, PortalScope } from './scopes';

export interface ReadContext {
  db: SupabaseClient;
  key: ApiKey;
  req: Request;
  params: Record<string, string>;
  visibility?: AccountVisibility;
}

export interface WriteContext {
  db: SupabaseClient;
  key: ApiKey;
  req: Request;
  params: Record<string, string>;
  visibility: AccountVisibility;
  writableProjectIds: number[];
  rawBody: string;
}

export interface Representation { data: unknown; untrusted: string[]; }
export interface WriteResult {
  status?: number;
  data: unknown;
  untrusted: string[];
  taskId?: number;
  resourceId?: number;
}

type RouteContext = { params: Promise<Record<string, string>> };
type BotRouteHandler = {
  (req: Request): Promise<Response>;
  (req: Request, context: RouteContext): Promise<Response>;
};
type Handler = (context: ReadContext) => Promise<Representation>;
type WriteHandler = (context: WriteContext) => Promise<WriteResult>;
export type ToolGate = (visibility: AccountVisibility) => boolean;

export interface ResourceRouteConfig {
  pattern: string;
  gate?: ToolGate;
  get?: { scope: BotScope; handler: Handler };
  post?: { scope: PortalScope; handler: WriteHandler };
  patch?: { scope: PortalScope; handler: WriteHandler };
  delete?: { scope: PortalScope; handler: WriteHandler };
}

const MAX_WRITE_BODY_BYTES = 262_144;
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const IDEMPOTENCY_TTL_MS = 86_400_000;

function computeIdempotencyRequestHash(pathname: string, rawBody: string): string {
  let bodyForHash: unknown;
  if (rawBody.trim() === '') {
    bodyForHash = {};
  } else {
    try {
      bodyForHash = JSON.parse(rawBody);
    } catch {
      bodyForHash = { raw: rawBody };
    }
  }
  return fingerprint({ route: pathname, body: bodyForHash });
}

type IdempotencyRow = {
  request_hash: string;
  status: number;
  response_body: Record<string, unknown>;
  resource_id: number | null;
  expires_at: string;
};

async function executeResourceRequest(
  config: ResourceRouteConfig,
  req: Request,
  context?: RouteContext,
): Promise<Response> {
  const rid = randomUUID();
  const started = performance.now();
  const headers = new Headers({
    'X-Request-Id': rid,
    'Cache-Control': 'private, no-store',
    Vary: 'Authorization',
  });
  let db: SupabaseClient | undefined;
  let key: ApiKey | null = null;
  let status = 200;
  let code: string | undefined;
  let body: unknown;
  let params: Record<string, string> = {};
  let resolvedTaskId: number | undefined;
  let revokedAttempt = false;
  let geoDecision: ReturnType<typeof evaluateGeoAccess> | null = null;

  const allowedMethods: string[] = [];
  if (config.get) allowedMethods.push('GET');
  if (config.post) allowedMethods.push('POST');
  if (config.patch) allowedMethods.push('PATCH');
  if (config.delete) allowedMethods.push('DELETE');

  try {
    db = createAdminClient();
    const method = req.method.toUpperCase();
    const activeRead = method === 'GET' ? config.get : undefined;
    const activeWrite =
      method === 'POST'
        ? config.post
        : method === 'PATCH'
          ? config.patch
          : method === 'DELETE'
            ? config.delete
            : undefined;

    if (!activeRead && !activeWrite) {
      headers.set('Allow', allowedMethods.join(', '));
      throw new ApiError(405, 'method_not_allowed', 'Method not allowed');
    }

    const originHeader = req.headers.get('Origin');
    const auth = req.headers.get('Authorization') ?? '';
    const token = /^Bearer ([^ ]+)$/.exec(auth)?.[1] ?? '';
    const parsed = parseKey(token);

    if (!parsed && originHeader !== null) {
      geoDecision = evaluateGeoAccess(req.headers, null);
      if (!geoDecision.allowed) {
        throw new ApiError(403, 'geo_restricted', 'Access restricted to allowed regions');
      }
      throw new ApiError(403, 'origin_denied', 'Browser requests are not allowed');
    }

    const secret = pepper();
    let candidate: ApiKey | null = null;
    if (parsed) {
      const result = await db.from('api_keys').select(KEY_COLUMNS).eq('key_prefix', parsed.prefix).maybeSingle();
      if (result.error) throw unavailable();
      candidate = result.data as ApiKey | null;
    }

    const verified = verifyKey(token, candidate, secret);
    if (verified) {
      key = candidate!;
    } else if (candidate && candidate.revoked_at != null && verifyKeyDigestOnly(token, candidate, secret)) {
      revokedAttempt = true;
    }

    geoDecision = evaluateGeoAccess(req.headers, key?.allowed_ips ?? null);
    if (!geoDecision.allowed) {
      throw new ApiError(403, 'geo_restricted', 'Access restricted to allowed regions');
    }

    if (originHeader !== null) {
      if (!key || !isOriginAllowed(originHeader, key.allowed_domains)) {
        throw new ApiError(403, 'origin_denied', 'Browser requests are not allowed');
      }
      headers.set('Access-Control-Allow-Origin', originHeader);
      headers.set('Vary', 'Authorization, Origin');
    }

    if (!key) throw new ApiError(401, 'unauthorized', 'Invalid credentials');

    const isTaskKey = isTaskReadOnlyKeyScopes(key.scopes);
    const isPortalKey = isPortalKeyScopes(key.scopes);
    if (!isTaskKey && !isPortalKey) {
      throw new ApiError(403, 'scope_denied', 'Scope denied');
    }

    const requiredScope = activeRead ? activeRead.scope : activeWrite!.scope;
    if (!scopePermits(key.scopes, requiredScope)) {
      throw new ApiError(403, 'scope_denied', 'Scope denied');
    }

    if (
      !Number.isSafeInteger(key.id) || key.id <= 0 ||
      !Array.isArray(key.project_ids) || key.project_ids.some(id => !Number.isSafeInteger(id) || id <= 0) ||
      !Number.isSafeInteger(key.rate_read_per_min) || key.rate_read_per_min < 1 ||
      (key.rate_write_per_min != null && (!Number.isSafeInteger(key.rate_write_per_min) || key.rate_write_per_min < 1))
    ) {
      throw unavailable();
    }

    let visibility: AccountVisibility | undefined;
    if (isPortalKey) {
      if (!Number.isSafeInteger(key.user_id) || Number(key.user_id) <= 0) {
        throw unavailable();
      }
      visibility = await resolveAccountVisibility(db, Number(key.user_id), {
        includeAttendance: config.pattern === '/api/bot/v1/attendance' || config.pattern === '/api/bot/v1/dashboard',
        includeMemberProjects: Boolean(activeWrite),
      });
      if (config.gate && !config.gate(visibility)) {
        throw new ApiError(403, 'tool_denied', 'Tool access denied');
      }
      visibility.visibleProjectIds = applyKeyProjectFilter(visibility.visibleProjectIds, key.project_ids);
    } else if (key.user_id != null) {
      throw unavailable();
    }

    await rateHit(db, key, Date.now(), activeWrite ? 'write:minute' : 'read:minute');

    const before = new Date(Date.now() - 60000).toISOString();
    const used = await db.from('api_keys').update({ last_used_at: new Date().toISOString() }).eq('id', key.id).or(`last_used_at.is.null,last_used_at.lt.${before}`);
    if (used.error) throw unavailable();

    params = await context?.params ?? {};

    if (activeRead) {
      const representation = await activeRead.handler({ req, params, db, key, visibility });
      const url = new URL(req.url);
      const tag = etag({
        v: 1,
        ...representation,
        selection: {
          path: url.pathname,
          query: [...url.searchParams].sort(([a], [b]) => a.localeCompare(b)),
        },
      });
      headers.set('ETag', tag);
      // Strong comparison only; wildcard still requires a fully authorized representation.
      const tags = req.headers.get('If-None-Match')?.split(',').map(s => s.trim()) ?? [];
      if (tags.includes(tag) || tags.includes('*')) status = 304;
      else body = { v: 1, rid, ...representation };
    } else if (activeWrite) {
      if (!visibility) throw unavailable();
      const rawBody = await req.text();
      if (Buffer.byteLength(rawBody, 'utf8') > MAX_WRITE_BODY_BYTES) {
        throw invalid();
      }

      const url = new URL(req.url);
      const hasIdempotencyHeader = method === 'POST' && req.headers.has('Idempotency-Key');
      let idemKey: string | null = null;
      let requestHash: string | null = null;
      let replayed = false;

      if (hasIdempotencyHeader) {
        const rawIdem = req.headers.get('Idempotency-Key') ?? '';
        if (!IDEMPOTENCY_KEY_RE.test(rawIdem)) {
          throw new ApiError(400, 'invalid_request', 'Invalid Idempotency-Key header');
        }
        idemKey = rawIdem;
        requestHash = computeIdempotencyRequestHash(url.pathname, rawBody);

        const existingRes = await db
          .from('api_idempotency_keys')
          .select('request_hash, status, response_body, resource_id, expires_at')
          .eq('key_id', key.id)
          .eq('method', 'POST')
          .eq('route', url.pathname)
          .eq('idempotency_key', idemKey)
          .maybeSingle();

        if (existingRes.error) throw unavailable();
        const existing = existingRes.data as IdempotencyRow | null;
        if (existing) {
          const expiresMs = Date.parse(existing.expires_at);
          if (Number.isFinite(expiresMs) && expiresMs > Date.now()) {
            if (existing.request_hash !== requestHash) {
              throw new ApiError(409, 'idempotency_conflict', 'Idempotency-Key reused with a different request payload');
            }
            status = Number(existing.status);
            headers.set('X-Idempotent-Replay', 'true');
            body = { ...(existing.response_body ?? {}), rid };
            if (existing.resource_id != null && Number.isSafeInteger(existing.resource_id)) {
              resolvedTaskId = existing.resource_id;
            }
            replayed = true;
          } else {
            const delRes = await db
              .from('api_idempotency_keys')
              .delete()
              .eq('key_id', key.id)
              .eq('method', 'POST')
              .eq('route', url.pathname)
              .eq('idempotency_key', idemKey);
            if (delRes.error) throw unavailable();
          }
        }
      }

      if (!replayed) {
        const writableProjectIds = resolveWritableProjectIds(visibility.memberProjectIds ?? [], key.project_ids);
        const result = await activeWrite.handler({
          req,
          params,
          db,
          key,
          visibility,
          writableProjectIds,
          rawBody,
        });
        status = result.status ?? (method === 'POST' ? 201 : 200);
        body = { v: 1, rid, data: result.data, untrusted: result.untrusted };
        resolvedTaskId = result.taskId ?? result.resourceId;

        if (idemKey && requestHash) {
          const expiresAt = new Date(Date.now() + IDEMPOTENCY_TTL_MS).toISOString();
          const insertRes = await db.from('api_idempotency_keys').insert({
            key_id: key.id,
            method: 'POST',
            route: url.pathname,
            idempotency_key: idemKey,
            request_hash: requestHash,
            status,
            response_body: body,
            resource_id: result.resourceId ?? result.taskId ?? null,
            expires_at: expiresAt,
          });
          if (insertRes.error) {
            const errCode = (insertRes.error as { code?: string }).code;
            const errMsg = (insertRes.error as { message?: string }).message ?? '';
            if (errCode === '23505' || /duplicate key/i.test(errMsg)) {
              const raceRes = await db
                .from('api_idempotency_keys')
                .select('request_hash, status, response_body, resource_id, expires_at')
                .eq('key_id', key.id)
                .eq('method', 'POST')
                .eq('route', url.pathname)
                .eq('idempotency_key', idemKey)
                .maybeSingle();
              const race = raceRes.data as IdempotencyRow | null;
              if (!race || race.request_hash !== requestHash) {
                throw new ApiError(409, 'idempotency_conflict', 'Idempotency-Key reused with a different request payload');
              }
              status = Number(race.status);
              headers.set('X-Idempotent-Replay', 'true');
              body = { ...(race.response_body ?? {}), rid };
            } else {
              throw unavailable();
            }
          }
        }
      }
    }
  } catch (error) {
    const safe = error instanceof ApiError ? error : unavailable();
    status = safe.status;
    code = safe.code;
    if (safe.retryAfter) headers.set('Retry-After', String(safe.retryAfter));
    body = { ok: false, rid, error: { code, msg: safe.msg } };
  }

  try {
    if (!db) throw unavailable();
    const id = params.id && /^\d+$/.test(params.id) ? Number(params.id) : undefined;
    const paramTaskId =
      config.pattern.includes('/tasks/{id}') && Number.isSafeInteger(id) && Number(id) > 0 && Number(id) <= 2147483647
        ? id
        : undefined;
    await audit(db, req, key, {
      rid,
      method: req.method,
      route: config.pattern,
      taskId: resolvedTaskId ?? paramTaskId,
      status,
      code,
      duration: performance.now() - started,
      outcome: deriveAuditOutcome(status, code, revokedAttempt),
      country: geoDecision?.country,
      region: geoDecision?.region,
      ip: geoDecision?.ip,
    });
  } catch {
    status = 503;
    headers.delete('ETag');
    headers.delete('Retry-After');
    headers.delete('X-Idempotent-Replay');
    body = { ok: false, rid, error: { code: 'unavailable', msg: 'Service unavailable' } };
    console.error(JSON.stringify({ rid, code: 'audit_unavailable' }));
  }

  return new Response(
    status === 304 || req.method === 'HEAD' ? null : JSON.stringify(body),
    {
      status,
      headers: {
        ...Object.fromEntries(headers),
        ...(status !== 304 ? { 'Content-Type': 'application/json' } : {}),
      },
    },
  );
}

// [SPEC-portal-api-phase2 -> FR-005..FR-015 -> NFR-001 -> NFR-003]
export function botRoute(scope: BotScope, handler: Handler, pattern: string, gate?: ToolGate): BotRouteHandler {
  return (req: Request, context?: RouteContext) =>
    executeResourceRequest({ pattern, gate, get: { scope, handler } }, req, context);
}

export function botResourceRoute(config: ResourceRouteConfig): BotRouteHandler {
  return (req: Request, context?: RouteContext) => executeResourceRequest(config, req, context);
}
