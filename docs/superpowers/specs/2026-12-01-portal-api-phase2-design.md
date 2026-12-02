# spec-portal-api-phase2

## Metadata

| Field | Value |
|---|---|
| **Feature** | RS Portal Phase 2 AI API (User-Scoped Read Access and Key Lifecycle) |
| **Parent feature** | None |
| **Sub-features** | None (single-document architecture specification covering 5 Phase 2 subsystems) |
| **Requirement refs** | BR-001, BR-002, BR-003, BR-004, BR-005, FR-001, FR-002, FR-003, FR-004, FR-005, FR-006, FR-007, FR-008, FR-009, FR-010, FR-011, FR-012, FR-013, FR-014, FR-015, FR-016, FR-017, FR-018, FR-019, FR-020, FR-021, FR-022, NFR-001, NFR-002, NFR-003, NFR-004, NFR-005 |
| **Feature type** | Architecture |
| **Status** | Draft |

Status values: Draft, Review, Approved, Implemented.

## Description

RS Portal Phase 2 AI API extends the Phase 1 read-only Bearer gateway (`/api/bot/v1/*`) from static project-bound bot keys (`tasks:read`) to account-bound user-scoped keys (`portal:read`) issued self-serve by active Lead, Admin, and Founder users. On every API request, a live account visibility resolver derives the caller's effective role, team, reporting subtree, direct-report status, project memberships, and `users.tool_access` permissions from PostgreSQL so privilege changes, deactivations, and admin access blocks take effect immediately with zero positive auth cache. All endpoints remain strictly read-only, exclude staff pay rates (`users.hourly_rate_usd`, `/rates`, and `contractor_payment_details`) and credential secrets across every role, require `api_audit_log` durability before releasing responses, and ship with a `--webpack` Next.js production build fix and an additive migration `drizzle/0022_user_scoped_api_keys.sql` that leaves `drizzle/0021_bot_api_keys.sql` untouched.

## Components

| Component | Responsibility | Owns data | Technology |
|---|---|---|---|
| Migration `0022_user_scoped_api_keys.sql` + Rollback + Verify | Add `users.api_access_enabled` and `api_keys.user_id`; update CHECK constraints and `api_key_lifecycle_trigger()`; reload PostgREST schema cache | `public.users`, `public.api_keys` schema/constraints/triggers | PostgreSQL DDL / PL/pgSQL (`SECURITY INVOKER`) |
| Key Primitives & Route Auth (`src/lib/bot-api/keys.ts`, `src/lib/bot-api/auth.ts`) | Generate/HMAC-SHA256 hash/constant-time verify keys; dispatch `tasks:read` vs `portal:read` scopes; enforce `GET`-only, no `Origin`, rate limits, ETag/304, and fail-closed `api_audit_log` | `public.api_keys`, `public.api_rate_counters`, `public.api_audit_log` | Node.js `node:crypto`, Supabase `service_role` client |
| Live Account Visibility Resolver (`src/lib/bot-api/visibility.ts`) | Resolve active owner row (`is_active`, `api_access_enabled`, `normalizeRole`), project visibility, reporting-chain subtree, direct-report flag, and `hasToolAccess` on every request | Reads `users`, `project_members`, `user_reporting`, `user_secondary_leads` | TypeScript on Node.js runtime |
| Phase 2 Multi-Tool Read Handlers (`src/lib/bot-api/read.ts`, `src/lib/bot-api/read-portal.ts`, `/api/bot/v1/*`) | Extend 7 Phase 1 task endpoints for `portal:read` and serve 13 new read-only portal endpoints with strict input schemas, field allowlists, HTML-to-text sanitization, and secret/pay exclusion | Reads portal business tables via `createAdminClient()` | Next.js App Router Route Handlers, Zod, `sanitize-html`, `htmlparser2` |
| Self-Serve & Admin Key Lifecycle APIs + UI (`/profile`, `/admin/users`, `/api/profile/api-keys*`, `/api/admin/api-keys*`, `/api/admin/users/[id]/api-access`) | Allow active Lead/Admin/Founder users to mint (max 5 active), reveal once, rotate, and revoke personal keys; allow Admin/Founder to inspect, revoke, and block/unblock AI access; record `audit_log` | Writes `public.api_keys`, `public.users.api_access_enabled`, `public.audit_log`, `public.rate_limits` | Next.js App Router APIs + React Client Components |
| Build & Test Suite (`package.json`, `vitest.config.ts`, `src/__tests__/*`) | Pin production build to `next build --webpack`; enforce unit, boundary, lifecycle, and migration tests with >= 70% coverage | Test fixtures and coverage configuration | Next.js 16.2.6 (Webpack), Vitest 4.x |

## Component boundaries

| Boundary | What crosses it | Protocol | Auth |
|---|---|---|---|
| External AI Agent -> `/api/bot/v1/*` | `GET` requests with `Authorization: Bearer <token>`, optional `If-None-Match`, query params; responses `{v:1, rid, data, untrusted}` or `{ok:false, rid, error}` | HTTPS JSON (no CORS, no cookies) | Bearer key verified via HMAC-SHA256 (`BOT_API_KEY_PEPPER`) against `api_keys.key_hash` |
| Auth Gateway (`auth.ts`) -> Live Visibility Resolver (`visibility.ts`) | Verified `ApiKey` record (`user_id`, `scopes`) -> `AccountVisibility` (`role`, `team`, `visibleProjectIds`, `visibleAttendanceUserIds`, `hasDirectReports`, `toolAccess`) | In-process TypeScript call | Trusted server boundary (`service_role` DB read) |
| Portal Browser -> Key Lifecycle APIs (`/api/profile/api-keys*`, `/api/admin/*`) | Cookie session requests; JSON `{ label }` / `{ enabled, revokeExistingKeys }` -> redacted key metadata or one-time `plaintextToken` | HTTPS JSON (same-origin) | Supabase SSR session cookie via `getSession()` (`impersonatedBy` blocked `403`) |
| Next.js Server Handlers -> Supabase Postgres / PostgREST | Parameterized queries and `api_rate_hit` RPC | HTTPS / PostgREST (`createAdminClient()`) | `SUPABASE_SECRET_KEY` (`service_role` bypassing RLS) |
| Browser Realtime (`user-management-table.tsx`) -> Supabase Realtime | `postgres_changes` events on `public.users` | WSS (Supabase Realtime) | Supabase `authenticated` client under existing `public.users` RLS |

## Data flow

```mermaid
flowchart TD
  Start([Inbound HTTP Request to /api/bot/v1/*]) --> MethodCheck{Method is GET?}
  MethodCheck -->|No| Err405[405 method_not_allowed Allow GET]
  MethodCheck -->|Yes| OriginCheck{Origin header present?}
  OriginCheck -->|Yes| Err403Origin[403 origin_denied]
  OriginCheck -->|No| KeyAuth[Parse Bearer + Lookup prefix + timingSafeEqual HMAC]
  KeyAuth -->|Invalid / Revoked / Expired| Err401[401 unauthorized]
  KeyAuth -->|Valid| ScopeCheck{Scope permitted for route?}
  ScopeCheck -->|No| Err403Scope[403 scope_denied]
  ScopeCheck -->|Yes| ModeBranch{Key mode?}
  ModeBranch -->|tasks:read| StaticScope[Bind key.project_ids > 0]
  ModeBranch -->|portal:read| LiveVis[Resolve live user row + role + api_access_enabled]
  LiveVis -->|User missing| Err401
  LiveVis -->|Inactive / Blocked / IC / Intern| Err403Disabled[403 access_disabled]
  LiveVis -->|Eligible Lead or Admin| ToolGate{Tool visible to account?}
  ToolGate -->|No| Err403Tool[403 tool_denied]
  ToolGate -->|Yes| RateHit[RPC api_rate_hit]
  StaticScope --> RateHit
  RateHit -->|Over limit| Err429[429 rate_limited Retry-After]
  RateHit -->|Within budget| UpdateUsed[Update last_used_at if stale > 60s]
  UpdateUsed --> ExecuteRead[Execute scoped query + allowlist + text sanitize]
  ExecuteRead -->|Missing or foreign ID| Err404[404 not_found]
  ExecuteRead -->|Bad param / field / cursor| Err400[400 invalid_request]
  ExecuteRead -->|Representation ready| ComputeETag[Compute strong ETag]
  ComputeETag --> CondCheck{If-None-Match matches or *?}
  CondCheck -->|Yes| Prep304[Prepare 304 empty body]
  CondCheck -->|No| Prep200[Prepare 200 v:1 rid data untrusted]
  Err405 --> AuditWrite
  Err403Origin --> AuditWrite
  Err401 --> AuditWrite
  Err403Scope --> AuditWrite
  Err403Disabled --> AuditWrite
  Err403Tool --> AuditWrite
  Err429 --> AuditWrite
  Err404 --> AuditWrite
  Err400 --> AuditWrite
  Prep304 --> AuditWrite
  Prep200 --> AuditWrite[Await INSERT into api_audit_log]
  AuditWrite -->|DB / Config / Audit Error| Err503[503 unavailable Strip ETag/Data]
  AuditWrite -->|Success| End([Emit HTTP Response with X-Request-Id])
  Err503 --> End
```

**Note:** PNG rendering requires mermaid-cli. To generate:

```bash
npm install -g @mermaid-js/mermaid-cli
mmdc -i diagram.mmd -o diagram.png
```

Or use [Mermaid Live Editor](https://mermaid.live) to render online.

### Requirement: End-to-end request processing and fail-closed audit

The system SHALL process every `/api/bot/v1/*` request through method, origin, cryptographic key verification, scope validation, live account visibility (for `portal:read`), atomic rate limiting, handler allowlist projection, and awaited `api_audit_log` persistence before returning any payload or status.

#### Scenario: Successful primary read with account-bound key

- **GIVEN** an active `lead` user with `api_access_enabled = true`, `'sales'` in `users.tool_access`, and an active non-revoked `portal:read` key
- **WHEN** an API client sends `GET /api/bot/v1/sales/leads` with `Authorization: Bearer <token>` and no `Origin` header
- **THEN** the system SHALL resolve the user's live visibility from PostgreSQL, enforce `api_rate_hit`, sanitize lead text fields, compute a strong `ETag`, await an `api_audit_log` insert with `status = 200`, and return `200` with `X-Request-Id`, `Cache-Control: private, no-store`, `Vary: Authorization`, and `{ v: 1, rid, data, untrusted }`

#### Scenario: Conditional request match without bypass

- **GIVEN** a valid key and an unchanged representation matching the strong `ETag` (or `If-None-Match: *`)
- **WHEN** the client sends `GET` with `If-None-Match`
- **THEN** the system SHALL run full authentication, live visibility resolution, `api_rate_hit`, and `api_audit_log` write before returning `304 Not Modified` with an empty body and `X-Request-Id`
- **AND** if `api_rate_hit` exceeds `rate_read_per_min`, the system SHALL return `429` with `Retry-After` instead of `304`

#### Scenario: Missing, malformed, revoked, or expired Bearer token rejected uniformly

- **GIVEN** a request to any `/api/bot/v1/*` endpoint with a missing, malformed, revoked, or expired `Authorization: Bearer` token (or a token whose prefix does not match any `api_keys` row)
- **WHEN** `auth.ts` verifies the credential
- **THEN** the system SHALL return audited `401` with `{ ok: false, rid, error: { code: "unauthorized", msg: "Invalid credentials" } }` and zero business data

#### Scenario: Browser Origin requests denied without CORS headers

- **GIVEN** an inbound request to `/api/bot/v1/*` carrying an `Origin` header (even with a valid Bearer token)
- **WHEN** `auth.ts` checks transport headers
- **THEN** the system SHALL reject the request with audited `403` (`code: "origin_denied"`) before database credential verification and emit zero `Access-Control-*` headers

#### Scenario: Fail-closed permanent failure when storage or audit is unavailable

- **GIVEN** any request to `/api/bot/v1/*` where `BOT_API_KEY_PEPPER` is unset, or `api_keys`, `users`, `api_rate_hit`, `last_used_at`, business table query, or `api_audit_log` insert fails
- **WHEN** the handler attempts to finalize the response
- **THEN** the system SHALL suppress any `data` body and strip `ETag` and `Retry-After` headers
- **AND** the system SHALL return `503` with `{ ok: false, rid, error: { code: "unavailable", msg: "Service unavailable" } }` without leaking database messages or stack traces

## Topology

```mermaid
flowchart LR
  Agent["External AI Agent<br/>Server-to-Server"] -->|HTTPS Bearer GET| BotGW["/api/bot/v1/*<br/>auth.ts + visibility.ts"]
  Browser["Portal User Browser<br/>Lead / Admin / Founder"] -->|HTTPS Session Cookie| WebAPI["Key Lifecycle APIs<br/>profile/api-keys + admin/api-keys"]
  Browser -->|WSS Realtime| SupaRT["Supabase Realtime<br/>public.users"]
  BotGW -->|service_role| SupaDB[(Supabase PostgreSQL<br/>api_keys + portal tables)]
  WebAPI -->|service_role| SupaDB
  BotGW -->|Audit INSERT| AuditLog[(api_audit_log)]
  WebAPI -->|Audit INSERT| AdminAudit[(audit_log)]
```

**Note:** PNG rendering requires mermaid-cli. To generate:

```bash
npm install -g @mermaid-js/mermaid-cli
mmdc -i diagram.mmd -o diagram.png
```

Or use [Mermaid Live Editor](https://mermaid.live) to render online.

## Cloud boundaries

| Component | Cloud / Region | Reason |
|---|---|---|
| Next.js Application (`/api/bot/v1/*`, `/api/profile/*`, `/api/admin/*`, UI pages) | Vercel (Node.js runtime, built with `next build --webpack`) | Serves SSR pages and serverless Route Handlers with `VERCEL=1` and `x-vercel-forwarded-for` platform header |
| PostgreSQL Database, PostgREST, Supabase Auth, Realtime | Supabase Cloud | Owns persistent relational storage, RLS enforcement, `api_rate_hit` RPC, `api_key_lifecycle_trigger()`, and Realtime `users` channel |

## Failure modes

| Failure | Impact | Detection | Mitigation |
|---|---|---|---|
| `BOT_API_KEY_PEPPER` missing in runtime environment | All Bearer auth and key minting/rotation fail | `pepper()` throws `configuration_unavailable` | Fail closed with `503 unavailable` on `/api/bot/v1/*` and `503` on key mint/rotate; log sanitized `rid` only |
| `api_audit_log` or `api_rate_hit` DB outage | Audit durability or rate enforcement unavailable | Supabase query/RPC returns error | Fail closed `503 unavailable` with no data, no `ETag`, and sanitized server log `{ rid, code: "audit_unavailable" }` |
| PostgREST schema cache stale after `0022` DDL | New `users.api_access_enabled` or `api_keys.user_id` FK queries fail | PostgREST returns `PGRST200` / schema cache error | Include `NOTIFY pgrst, 'reload schema'` in `0022` and rollback scripts; treat DB errors as `503` |
| Stale user permissions after demotion or block | Terminated or demoted user retains AI access | Live DB read in `visibility.ts` | Zero positive auth/visibility cache; resolve `users`, `project_members`, and reporting tree per request |
| Optional module tables not applied in an environment | Queries to `onboarders`, `research_posts`, `briefings`, `status_drafts`, `content_drafts` fail | PostgREST relation/column error | Fail closed `503 unavailable` without exposing internal relation names |
| Turbopack `next/font/google` build error on Vercel | Production deployment fails at build step | `next build` exits non-zero on Google font fetch/bundle | Pin `package.json` `"build"` script to `"next build --webpack"` |

## Non-functional requirements addressed

| NFR | Target | How this architecture achieves it |
|---|---|---|
| NFR-001: Zero-write AI safety | 0 business mutations via `/api/bot/v1/*` | Every `/api/bot/v1/*` route exports only `botRoute` handlers enforcing `req.method === 'GET'`, returning audited `405` (`Allow: GET`) for all other HTTP methods |
| NFR-002: Pay-rate & secret isolation | 0 occurrences of `hourly_rate_usd`, `password_hash`, `key_hash`, `token_hash`, `consent_token`, or raw tokens in any response or log | Explicit output column allowlists on every query and handler; `users.hourly_rate_usd` and `contractor_payment_details` omitted from all API selects |
| NFR-003: Real-time revocation & privilege sync | Immediate denial on revocation, deactivation, demotion, or `api_access_enabled = false` | Every request queries `api_keys` and `public.users` live with zero positive cache |
| NFR-004: Bounded payloads & rate protection | Max 100 rows/page, 1,500-char default text cap (16,000 with `full=1` where supported), 120 reads/min/key default | Atomic `api_rate_hit` counter, `limit + 1` keyset cursors, `text()` sanitization/truncation, and `trunc` flags |
| NFR-005: Build reliability & test coverage | Green `next build --webpack` and >= 70% automated test coverage on Phase 2 modules | Webpack production build script in `package.json` plus mocked unit/route tests and opt-in disposable Postgres migration tests |

## Design decisions

| Decision | Options considered | Chosen | Rationale |
|---|---|---|---|
| Scope model for personal keys | (A) Per-tool scopes (`sales:read`, `ats:read`) stored in `api_keys.scopes`; (B) Single `portal:read` scope bound to `api_keys.user_id` with live visibility lookup | (B) Single `portal:read` scope + live DB visibility | Automatically stays synchronized when an admin updates `tool_access`, reporting lines, project membership, role, or `api_access_enabled` without rotating keys |
| Schema evolution for `api_keys` | (A) Edit `0021_bot_api_keys.sql`; (B) Create additive `0022_user_scoped_api_keys.sql` | (B) Additive `0022_user_scoped_api_keys.sql` | `0021` is already applied in production and immutable; additive DDL preserves live bot keys and audit history |
| Concurrency guard for max-5 active keys | (A) Application-side check only; (B) `SELECT ... FOR UPDATE` on `users`; (C) `pg_advisory_xact_lock(20260022, user_id)` inside `api_key_lifecycle_trigger()` | (C) Advisory xact lock inside trigger + app pre-check (`409`) | Serializes concurrent inserts atomically without requiring `UPDATE` privilege on `public.users` inside a `SECURITY INVOKER` trigger |
| Admin AI block semantics | (A) Auto-revoke all user keys irrevocably; (B) Set `users.api_access_enabled = false` with optional `revokeExistingKeys` flag | (B) Reversible `api_access_enabled` flag + optional `revokeExistingKeys` | Separates reversible access blocking from irreversible key revocation while immediately denying all API requests on `false` |
| Next.js 16 production bundler | (A) Remove `next/font/google`; (B) Use `"build": "next build --webpack"` | (B) `"build": "next build --webpack"` | Preserves existing typography (`Source_Sans_3`, `Merriweather`) and avoids Turbopack `next/font/google` build failures |

## Sub-feature breakdown

| Sub-feature | Spec section | Description |
|---|---|---|
| Additive Migration `0022` | Subsystem 1 | Schema additions (`users.api_access_enabled`, `api_keys.user_id`), CHECK constraints, trigger update, rollback, verify SQL |
| Live Account Visibility Resolver | Subsystem 2 | Real-time permission and row-scope computation mirroring `SessionUser` and UI gates |
| Multi-Tool Read Endpoints | Subsystem 3 | Extended 7 Phase 1 routes plus 13 new `/api/bot/v1/*` read-only portal endpoints |
| Self-Serve & Admin Key Lifecycle | Subsystem 4 | `/profile` and `/admin/users` UIs plus `/api/profile/api-keys*`, `/api/admin/api-keys*`, `/api/admin/users/[id]/api-access` |
| Production Build & Testability | Subsystem 5 | `"build": "next build --webpack"`, validation pipeline, and >= 70% coverage targets |

---

### Subsystem 1: Additive Migration `0022_user_scoped_api_keys.sql`, Rollback, and Verify SQL

```mermaid
erDiagram
  USERS ||--o{ API_KEYS : "owns (user_id, ON DELETE CASCADE)"
  USERS ||--o{ API_KEYS : "creates (created_by, ON DELETE SET NULL)"
  USERS ||--o{ API_KEYS : "revokes (revoked_by, ON DELETE SET NULL)"
  API_KEYS ||--o| API_KEYS : "rotates_from (rotated_from_id)"
  API_KEYS ||--o{ API_AUDIT_LOG : "logs (key_id, ON DELETE SET NULL)"
  API_KEYS ||--o{ API_RATE_COUNTERS : "meters (key_id, ON DELETE CASCADE)"

  USERS {
    int id PK
    text role
    jsonb tool_access
    int is_active
    boolean api_access_enabled
  }
  API_KEYS {
    bigint id PK
    text label
    text key_prefix UK
    text key_hash
    text_arr scopes
    int_arr project_ids
    int rate_read_per_min
    timestamptz expires_at
    timestamptz revoked_at
    bigint rotated_from_id FK
    int user_id FK
  }
  API_RATE_COUNTERS {
    bigint key_id PK
    text bucket PK
    timestamptz window_start PK
    int count
  }
  API_AUDIT_LOG {
    bigint id PK
    bigint key_id FK
    text request_id
    text route
    smallint status
  }
```

#### Schema and Migration Specification (`drizzle/0022_user_scoped_api_keys.sql`)

`drizzle/0021_bot_api_keys.sql` MUST remain completely unmodified. All Phase 2 database changes live in a transactional (`BEGIN;` ... `COMMIT;`), idempotent migration `drizzle/0022_user_scoped_api_keys.sql`, mirrored in `src/db/schema.ts` with new columns appended at the end of their table definitions so `getTableConfig(...).columns` order matches PostgreSQL `information_schema.columns ORDER BY ordinal_position` (preserving `src/__tests__/bot-api-migration.test.ts` parity):

| Target | Change | Exact Definition / Rule |
|---|---|---|
| `public.users` | Add column `api_access_enabled` | `boolean NOT NULL DEFAULT true`. Existing rows default to `true`. Preserves existing RLS and `supabase_realtime` publication membership for `user-management-table.tsx`. In `src/db/schema.ts` (`users`), append `apiAccessEnabled` at the END after `notificationPrefs`. |
| `public.api_keys` | Add column `user_id` | `integer NULL REFERENCES public.users(id) ON DELETE CASCADE`. In `src/db/schema.ts` (`apiKeys`), MUST be appended at the END after `rotatedFromId` so `getTableConfig(apiKeys).columns` matches `ALTER TABLE public.api_keys ADD COLUMN user_id` ordinal position. |
| `public.api_keys` | Add index `api_keys_user_created_idx` | `btree (user_id, created_at DESC)`. |
| `public.api_keys` | Drop prior `scopes` / `project_ids` CHECKs dynamically | Iterate `pg_constraint` on `public.api_keys` (`contype = 'c'`) where `conkey` references `scopes`, `project_ids`, or `user_id` (plus explicit `DROP CONSTRAINT IF EXISTS`) so inline names from `0021` are cleanly replaced regardless of environment constraint naming. |
| `public.api_keys` | Constraint `api_keys_scopes_check` | `CHECK (scopes = ARRAY['tasks:read']::text[] OR scopes = ARRAY['portal:read']::text[])`. |
| `public.api_keys` | Constraint `api_keys_project_ids_check` | `CHECK (array_position(project_ids, NULL) IS NULL AND coalesce(array_ndims(project_ids), 1) = 1 AND 0 < ALL(project_ids))`. |
| `public.api_keys` | Constraint `api_keys_mode_binding_check` | `CHECK ((scopes = ARRAY['tasks:read']::text[] AND user_id IS NULL AND cardinality(project_ids) > 0) OR (scopes = ARRAY['portal:read']::text[] AND user_id IS NOT NULL AND project_ids = '{}'::integer[]))`. |
| `public.api_key_lifecycle_trigger()` | Replace trigger function (`SECURITY INVOKER SET search_path = pg_catalog`) | Preserves `0021` `tasks:read` rules; extends `UPDATE` immutability and `INSERT` rotation/active-cap enforcement for `portal:read`. |
| ACLs & RLS | Re-assert `service_role`-only access | Keep `ENABLE ROW LEVEL SECURITY` with zero `pg_policy` policies on `api_keys`, `api_audit_log`, `api_rate_counters`; keep `REVOKE ALL ... FROM PUBLIC, anon, authenticated, service_role` on `api_key_lifecycle_trigger()`; keep `0021` `service_role` table/sequence/function/view grants unchanged. |
| PostgREST cache | Refresh schema cache | Execute `NOTIFY pgrst, 'reload schema';` before `COMMIT;` so PostgREST immediately exposes `users.api_access_enabled`, `api_keys.user_id`, and `api_keys_user_id_fkey`. |

#### Updated `api_key_lifecycle_trigger()` Rules

1. **On `UPDATE`**: Reject (`RAISE EXCEPTION 'Credential lifecycle update forbidden'`) if any of the following occur:
   - `NEW.expires_at > OLD.expires_at`
   - `OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL`
   - `NEW.key_hash IS DISTINCT FROM OLD.key_hash`
   - `NEW.key_prefix IS DISTINCT FROM OLD.key_prefix`
   - `NEW.rotated_from_id IS DISTINCT FROM OLD.rotated_from_id`
   - `NEW.user_id IS DISTINCT FROM OLD.user_id`
   - `NEW.scopes IS DISTINCT FROM OLD.scopes`
   - `NEW.project_ids IS DISTINCT FROM OLD.project_ids`
   - `NEW.created_by IS DISTINCT FROM OLD.created_by`
   - `NEW.created_at IS DISTINCT FROM OLD.created_at`
2. **On `INSERT`**:
   - Overwrite `NEW.expires_at := now() + interval '90 days'` and `NEW.created_at := now()`.
   - If `NEW.rotated_from_id IS NOT NULL`:
     - Lock predecessor (`SELECT * INTO predecessor FROM public.api_keys WHERE id = NEW.rotated_from_id FOR UPDATE`).
     - Reject (`RAISE EXCEPTION 'Predecessor unavailable'`) if not found, `predecessor.revoked_at IS NOT NULL`, `predecessor.expires_at <= now()`, or `predecessor.scopes` is neither `ARRAY['tasks:read']::text[]` nor `ARRAY['portal:read']::text[]`.
     - Reject (`RAISE EXCEPTION 'Predecessor already has a live successor'`) if an existing row has `rotated_from_id = predecessor.id AND revoked_at IS NULL`.
     - Copy `NEW.scopes := predecessor.scopes`, `NEW.user_id := predecessor.user_id`, `NEW.project_ids := predecessor.project_ids`, `NEW.rate_read_per_min := predecessor.rate_read_per_min`, `NEW.label := predecessor.label`.
     - Clamp predecessor expiry: `UPDATE public.api_keys SET expires_at = LEAST(expires_at, now() + interval '24 hours') WHERE id = predecessor.id`.
   - If `NEW.scopes = ARRAY['portal:read']::text[]`:
     - Verify `NEW.user_id IS NOT NULL`.
     - Verify target user exists and is active with AI access enabled (`EXISTS (SELECT 1 FROM public.users u WHERE u.id = NEW.user_id AND u.is_active = 1 AND u.api_access_enabled = true)`), otherwise raise `'User ineligible for API key issuance'`.
     - Acquire transaction advisory lock `PERFORM pg_catalog.pg_advisory_xact_lock(20260022, NEW.user_id)`.
     - Count active lineages for `NEW.user_id`: rows `k` in `public.api_keys` where `k.user_id = NEW.user_id AND k.revoked_at IS NULL AND k.expires_at > now()` AND NOT `EXISTS (SELECT 1 FROM public.api_keys s WHERE s.rotated_from_id = k.id AND s.revoked_at IS NULL AND s.expires_at > now())` (unconditionally excluding any 24h-clamped predecessor with a live non-revoked, non-expired successor regardless of whether `NEW.rotated_from_id` is `NULL` or non-`NULL`), and additionally excluding `k.id = NEW.rotated_from_id` when `NEW.rotated_from_id IS NOT NULL` so rotation replaces a live lineage without incrementing past 5. If count `>= 5`, raise `'Active API key limit reached'`.

#### Rollback (`docs/migrations/0022-user-scoped-api-keys-rollback.sql`) and Verify (`docs/migrations/0022-user-scoped-api-keys-verify.sql`)

- **Rollback (`0022-user-scoped-api-keys-rollback.sql`)**: Transactional (`BEGIN;` ... `COMMIT;`) with leading `WARNING` comment noting `portal:read` keys and their `api_rate_counters` rows are deleted while `api_audit_log` rows preserve `key_prefix`/`bot_label` with `key_id = NULL`, and `tasks:read` keys are untouched. Deletes rows where `scopes = ARRAY['portal:read']::text[] OR user_id IS NOT NULL`; drops `api_keys_user_created_idx`; drops `api_keys_mode_binding_check`, `api_keys_scopes_check`, `api_keys_project_ids_check`; restores `0021`'s `api_keys_scopes_check` (`scopes = ARRAY['tasks:read']::text[]`), `api_keys_project_ids_check`, and `0021`'s `api_key_lifecycle_trigger()`; revokes execute on `api_key_lifecycle_trigger()` from `PUBLIC, anon, authenticated, service_role`; drops `api_keys.user_id` and `users.api_access_enabled`; emits `NOTIFY pgrst, 'reload schema'`.
- **Verify (`0022-user-scoped-api-keys-verify.sql`)**: Strictly read-only `SELECT` checks asserting column types/nullability/defaults for `users.api_access_enabled` and `api_keys.user_id`, presence of `api_keys_user_created_idx`, presence of all CHECK constraints on `api_keys`, `SECURITY INVOKER` + `search_path=pg_catalog` on `api_key_lifecycle_trigger()`, RLS enabled with 0 policies on the 3 bot API tables, `false` privilege checks for `anon` and `authenticated` across tables/sequences/views/functions, and zero existing `api_keys` rows violating `api_keys_mode_binding_check`.

### Requirement: Dual-mode credential schema and binding constraints

The database migration `drizzle/0022_user_scoped_api_keys.sql` MUST preserve `drizzle/0021_bot_api_keys.sql` unmodified while adding `users.api_access_enabled`, `api_keys.user_id`, mutually exclusive binding constraints for `tasks:read` static keys vs `portal:read` user-bound keys, an updated `api_key_lifecycle_trigger()`, and companion rollback and read-only verification scripts.

#### Scenario: Static bot key accepted and bound check enforced

- **GIVEN** `0021_bot_api_keys.sql` and `0022_user_scoped_api_keys.sql` are applied
- **WHEN** `service_role` inserts a row into `api_keys` with `scopes = ['tasks:read']`, `user_id = NULL`, and `project_ids = [1, 2]`
- **THEN** the database SHALL accept the row and set `expires_at` to `now() + 90 days`
- **AND** attempting to insert `scopes = ['tasks:read']` with `project_ids = []` or `user_id = 5` SHALL fail with a CHECK constraint violation

#### Scenario: Account-bound key accepted and non-empty project array rejected

- **GIVEN** an active user row with `id = 7` and `api_access_enabled = true`
- **WHEN** `service_role` inserts into `api_keys` with `scopes = ['portal:read']`, `user_id = 7`, and `project_ids = []`
- **THEN** the database SHALL accept the row and set `expires_at` to `now() + 90 days`
- **AND** attempting to insert `scopes = ['portal:read']` with `user_id = NULL` or `project_ids = [1]` SHALL fail with a CHECK constraint violation

#### Scenario: Atomic rotation and immutability via lifecycle trigger

- **GIVEN** an active unexpired `portal:read` key `K1` owned by `user_id = 7`
- **WHEN** `service_role` inserts a rotation row with `rotated_from_id = K1.id` (even if the insert attempts to supply a different `user_id`, `scopes`, `project_ids`, or `label`)
- **THEN** the trigger SHALL overwrite `NEW.user_id`, `NEW.scopes`, `NEW.project_ids`, `NEW.rate_read_per_min`, and `NEW.label` from `K1` and clamp `K1.expires_at` to `LEAST(K1.expires_at, now() + 24 hours)`
- **AND** any subsequent `UPDATE` attempting to change `user_id`, `scopes`, `project_ids`, `key_hash`, `key_prefix`, `rotated_from_id`, `created_by`, `created_at`, increase `expires_at`, or clear `revoked_at` SHALL fail with an exception

#### Scenario: Concurrent issuance capped at 5 active keys per user

- **GIVEN** user `7` already holds 5 active (`revoked_at IS NULL AND expires_at > now()`) `portal:read` keys
- **WHEN** two concurrent transactions attempt to insert a 6th fresh (`rotated_from_id IS NULL`) `portal:read` key for `user_id = 7`
- **THEN** `pg_advisory_xact_lock(20260022, 7)` SHALL serialize the transactions and both inserts SHALL be rejected by the lifecycle trigger

#### Scenario: Rollback and read-only verification

- **GIVEN** a database with `0021` and `0022` applied containing both `tasks:read` and `portal:read` keys
- **WHEN** `0022-user-scoped-api-keys-verify.sql` runs
- **THEN** all verification queries SHALL execute zero writes and confirm schema, trigger, RLS, and zero-`anon`/`authenticated` ACL invariants
- **AND** when `0022-user-scoped-api-keys-rollback.sql` runs, `tasks:read` keys and `api_audit_log` rows SHALL survive, `portal:read` keys SHALL be removed, `0021` constraints and trigger SHALL be restored, and `0022` SHALL cleanly reapply afterward

---

### Subsystem 2: Live Account Visibility Resolver (`src/lib/bot-api/visibility.ts`)

`src/lib/bot-api/visibility.ts` resolves the authoritative permission state for a `portal:read` key on every request using `createAdminClient()`, mirroring `SessionUser` (`src/lib/session.ts`), `src/lib/rbac.ts`, `src/lib/tickets.ts`, `src/lib/reporting-tree-server.ts`, and `src/lib/time-approvals-server.ts`.

#### Resolved `AccountVisibility` Contract

| Field | Type | Source & Derivation |
|---|---|---|
| `userId` | `number` | `users.id` matching `api_keys.user_id` |
| `name` | `string` | `users.name` |
| `username` | `string` | `users.username` |
| `rawRole` | `string` | `users.role` |
| `role` | `'lead' \| 'admin'` | `normalizeRole(users.role)`; `'founder'`, `'ceo'`, `'owner'`, `'superadmin'` normalize to `'admin'`; `'ic'` and `'intern'` fail with `403 access_disabled` |
| `roleDisplay` | `string` | `roleDisplayLabel(users.role)` (e.g., `'Founder'`, `'Admin'`, `'Lead'`) |
| `team` | `string \| null` | `users.team` |
| `jobTitle` | `string \| null` | `users.job_title` |
| `approvedHoursPerWeek` | `number` | `users.approved_hours_per_week ?? 15` |
| `toolAccess` | `GateableToolKey[]` | Filtered via `isGateableToolKey` from `users.tool_access` |
| `visibleTools` | `string[]` | Complete live list of accessible tool keys for `/api/bot/v1/me` discovery |
| `isAdmin` | `boolean` | `role === 'admin'` |
| `canSeeTimeApprovals` | `boolean` | `role === 'admin' \|\| hasDirectReports` (`user_reporting.reports_to_user_id = userId` for >= 1 active user); `src/lib/bot-api/visibility.ts` MUST run checked Supabase queries throwing `unavailable()` (`503`) on any `.error`, rather than calling `hasDirectReports()` in `src/lib/time-approvals-server.ts` (which swallows errors and returns `false`) |
| `canAccessWeeklyReports` | `boolean` | `canAccessReports(role)` (`true` for both `lead` and `admin`) |
| `visibleProjectIds` | `'all' \| number[]` | `'all'` if `role === 'admin'`; else `project_members.project_id` rows for `userId` |
| `visibleAttendanceUserIds` | `'all' \| number[]` | `'all'` if `role === 'admin'`; else `computeVisibleUserIds(graph, userId, MAX_REPORTING_DEPTH)` (loaded when `attendance` or `dashboard` requests it, e.g., via a lazy loader or route option on the visibility resolver) |

#### Portal Tool Gate Matrix

| Tool / Section | Visibility Gate (`visibility.ts`) | Denial Status & Code | Row / Scope Filter |
|---|---|---|---|
| `dashboard` | Eligible active `lead` or `admin` | `403 access_disabled` if inactive/blocked/demoted | `visibleProjectIds`, `userId` for personal hours/tasks |
| `projects`, `tasks`, `states`, `comments`, `activity` | Eligible active `lead` or `admin` | `404 not_found` for non-member/archived IDs | `visibleProjectIds` (`'all'` for `admin`, `project_members` for `lead`) |
| `attendance` | Eligible active `lead` or `admin` | `403 access_disabled` if inactive/blocked/demoted | `getVisibleUserIds` (`'all'` for `admin`, reporting subtree for `lead`) |
| `time_approvals` | `canSeeTimeApprovals(role, hasDirectReports)` | `403 tool_denied` if `lead` has 0 active direct reports | `admin` sees all; `lead` sees `supervisor_id = userId OR user_id = userId` |
| `weekly_reports` | `canAccessReports(role)` (`lead` or `admin`) | `403 access_disabled` if demoted | `admin` sees all active users; `lead` with non-empty `team` sees active users in `team` plus self; `lead` with `team === null` or `""` scopes strictly to `user_id = visibility.userId` only (never `.eq('team', null)` or empty-string peer matching) |
| `recruiting` | `hasToolAccess('recruiting', role, toolAccess)` | `403 tool_denied` | All candidates/positions (excluding secret tokens/signed URLs) |
| `onboarding` | `hasToolAccess('onboarding', role, toolAccess)` | `403 tool_denied` | All onboarders (excluding tokens & `contractor_payment_details`) |
| `sales` | `hasToolAccess('sales', role, toolAccess)` | `403 tool_denied` | All CRM `leads` |
| `pm` | `hasToolAccess('pm', role, toolAccess)` | `403 tool_denied` | All `status_drafts` |
| `ceo` | `hasToolAccess('ceo', role, toolAccess)` | `403 tool_denied` | All `briefings` |
| `marketing` | `hasToolAccess('marketing', role, toolAccess)` | `403 tool_denied` | All `content_drafts` |
| `research` | `hasToolAccess('research', role, toolAccess)` | `403 tool_denied` | All `research_posts` (drafts and published, matching `/research`) |
| `admin_overview` | `canAccessAdmin(role)` (`admin` only) | `403 tool_denied` for `lead` | Full non-pay `overtime_requests`, `presence_pings`, LMS summary, staff directory |
| `rates` (`/rates` and `users.hourly_rate_usd`) | Never visible in AI API | Not exposed (no endpoint; column omitted everywhere) | Excluded for ALL roles including `admin` and `founder` |

### Requirement: Live account eligibility and tool visibility resolution

The visibility resolver (`src/lib/bot-api/visibility.ts`) SHALL query PostgreSQL on every `portal:read` request without positive caching and enforce identical role normalization, `tool_access` gating, project membership, reporting-tree scoping, and `hasDirectReports` checks as the RS Portal UI.

#### Scenario: Founder/CEO/Owner role normalization grants admin visibility

- **GIVEN** an active user with `users.role = 'founder'` (or `'ceo'` or `'owner'`), `api_access_enabled = true`, and `tool_access = []`
- **WHEN** `resolveAccountVisibility` evaluates a `portal:read` request for that user
- **THEN** `role` SHALL normalize to `'admin'`, `roleDisplay` SHALL be `'Founder'` for `'founder'`/`'ceo'` and `'Admin'` for `'owner'`, `visibleProjectIds` SHALL be `'all'`, and all non-pay tools (including `admin_overview` and every `GATEABLE_TOOL_KEYS` entry) SHALL be visible

#### Scenario: Lead with partial tool_access and direct reports

- **GIVEN** an active `lead` user with `api_access_enabled = true`, `tool_access = ['sales', 'pm']`, `project_members` membership in project `4`, and 1 active direct report in `user_reporting`
- **WHEN** `resolveAccountVisibility` runs
- **THEN** `visibleTools` SHALL include `dashboard`, `projects`, `tasks`, `attendance`, `time_approvals`, `weekly_reports`, `sales`, and `pm`
- **AND** `visibleTools` SHALL exclude `recruiting`, `onboarding`, `ceo`, `marketing`, `research`, and `admin_overview`
- **AND** `visibleProjectIds` SHALL equal `[4]`

#### Scenario: Immediate denial after deactivation, block, or demotion

- **GIVEN** a valid unexpired, non-revoked `portal:read` key whose owner is updated in `public.users` to `is_active = 0`, `api_access_enabled = false`, or `role = 'ic'`
- **WHEN** the caller sends any `/api/bot/v1/*` request using that key
- **THEN** `auth.ts` and `visibility.ts` SHALL immediately reject the request with `403` (`code: "access_disabled"`) on the very next request without waiting for key expiration or revocation

#### Scenario: Static `tasks:read` key bypasses user lookup

- **GIVEN** an active `tasks:read` key with `user_id = NULL` and `project_ids = [1, 2]`
- **WHEN** the caller requests `GET /api/bot/v1/projects`
- **THEN** `visibility.ts` SHALL NOT query `public.users` for an account owner and SHALL scope project queries solely to `key.project_ids`

---

### Subsystem 3: Read-Only Multi-Tool Endpoints (`/api/bot/v1/*`)

#### Shared Protocol Rules for All 20 `/api/bot/v1/*` Endpoints

1. **Transport & Caching**: `GET`-only (`HEAD`, `OPTIONS`, `POST`, `PUT`, `PATCH`, `DELETE` return audited `405` with `Allow: GET` and no business read); reject requests containing an `Origin` header with audited `403 origin_denied` and zero `Access-Control-*` headers; ignore cookies (`session`, `rs-view-as`); emit `X-Request-Id`, `Cache-Control: private, no-store`, `Vary: Authorization`, and strong `ETag` (`If-None-Match` strong/wildcard comparison returning audited `304`).
2. **Envelopes**:
   - Success list: `{ v: 1, rid, data: { cols, rows, next }, untrusted }` (default `limit = 25`, max `100`, `limit + 1` keyset pagination).
   - Success object (`/me`, `/tasks/{id}`, `/dashboard`, `/admin/overview`): `{ v: 1, rid, data: { ... }, untrusted }`.
   - Error: `{ ok: false, rid, error: { code, msg } }`.
3. **Query & Field Strictness**: All query schemas use strict Zod objects; duplicate query parameter keys or unknown parameter names fail `400 invalid_request`; unknown or duplicate `fields` names fail `400 invalid_request`; `q` search strings are capped at 200 characters, reject `\u0000`, and escape regex/pattern metacharacters via `literalSearch()`.
4. **Sanitization & Truncation**: All user-authored text (and AI-generated text derived from user inputs) passes through `text(value, cap)` (`1,500` Unicode characters default; `16,000` where `full=1` is supported), sets `trunc: true` when any field exceeds its cap, validates links via `safeUrl()`, and lists every present user-authored field name in `untrusted`. Structured JSONB columns (`candidates` `skills, experience, education, certifications, languages`; `status_drafts.stats`; `briefings.stats`; `content_drafts.outputs`, including `outputs.newsletter_html`) MUST NOT be passed directly to `text()`; instead they pass through a recursive JSON sanitization helper `cleanJson(value, cap)` (in `src/lib/bot-api/format.ts` or `src/lib/bot-api/read-portal.ts`) that walks arrays and plain objects up to bounded depth and node limits, applies `text(leaf, cap)` to every string leaf (stripping HTML tags and bounding HTML-bearing leaves such as `outputs.newsletter_html`), preserves numbers/booleans/`null`, and sets `trunc: true` if any string leaf or depth/node limit truncates. JSON-encoded string columns in `weekly_reports` (`client_engagements`, `risks`, `meetings`) MUST be parsed safely (`JSON.parse` inside `try/catch`): when valid JSON, recursively sanitize with `cleanJson(parsed, cap)`; when malformed or plain text, fall back to `text(raw, cap)`.
5. **Timestamp Normalization**: All returned timestamps normalize Postgres `CURRENT_TIMESTAMP` strings (e.g., `2026-10-16 15:46:18.387301+00`) and ISO strings to canonical UTC ISO-8601 `Z` format with 6-digit microsecond precision (`YYYY-MM-DDTHH:MM:SS.ffffffZ`), with `parseFlexibleUtcTimestamp` preserving the same 6-digit microsecond UTC format as `utcTimestamp()`.

#### Endpoint Contract Catalog

##### A. Extended Phase 1 Endpoints (`tasks:read` OR `portal:read`)

| Method & Path | Scope & Gate | Scope Resolution | Notes & Changes from Phase 1 |
|---|---|---|---|
| `GET /api/bot/v1/me` | `tasks:read` or `portal:read` | Key metadata + `visibility` if `portal:read` | `tasks:read`: unchanged `{ label, scopes, project_ids, limits, expires_at }`. `portal:read`: adds `account: { id, name, username, role, role_display, team, job_title, visible_tools, has_time_approvals, is_admin }`. Never includes `email`, `hourly_rate_usd`, `password_hash`, `key_hash`, `created_by`. |
| `GET /api/bot/v1/projects` | `tasks:read` or `portal:read` | `tasks:read`: `key.project_ids`; `portal:read`: `'all'` (`admin`) or `visibleProjectIds` (`lead`) | Identical `cols` (`id,identifier,name,trunc`), keyset `id ASC`, `archived = 0`. |
| `GET /api/bot/v1/projects/{id}/states` | `tasks:read` or `portal:read` | Active non-archived project within resolved project scope | Identical `cols` (`id,name,group,order,trunc`), keyset `(sequence, id)`. Foreign/archived/missing -> `404`. |
| `GET /api/bot/v1/tasks` | `tasks:read` or `portal:read` | `project` query param checked against resolved project scope | Identical query filters (`project,state,priority,due_before,q,since,limit,cursor,fields`), `bot_api_work_items` view, keyset `(updated_at_ts, id)`. |
| `GET /api/bot/v1/tasks/{id}` | `tasks:read` or `portal:read` | Task non-archived and inside resolved non-archived project scope | Identical `detailCols`, `full=1`, capped `links`/`assignees`/`counts`. |
| `GET /api/bot/v1/tasks/{id}/comments` | `tasks:read` or `portal:read` | Task inside resolved project scope | Identical `cols`, blank body on deleted comments (`deleted_at` kept). |
| `GET /api/bot/v1/tasks/{id}/activity` | `tasks:read` or `portal:read` | Task inside resolved project scope | Identical `cols` and `safeHistory()` numeric ID filter. |

##### B. New Phase 2 Multi-Tool Endpoints (`portal:read` only)

| Endpoint | Gate | Query Params | DB Tables & Verified Columns | Output Allowlist (`fields`) & Ordering | `untrusted` Fields | Excluded Sensitive Fields |
|---|---|---|---|---|---|---|
| `GET /api/bot/v1/dashboard` | `portal:read`, active `lead`/`admin` | `fields` | `users` (`id,approved_hours_per_week`), `attendance` (`week_start` + day statuses), `weekly_reports` (`submitted_at`), `timesheets` (`date,duration_seconds`), `projects`, `work_items`, `project_states`, `work_item_assignees`, `work_item_labels`, `labels`, `work_item_activity` | Object keys: `date_pht`, `is_friday_report_due`, `my_hours`, `attendance_today`, `reports_summary`, `workspace_priorities`, `my_tasks`, `upcoming_deadlines`, `blockers`, `project_health`, `recent_activity`, `trunc` | `my_tasks`, `upcoming_deadlines`, `blockers`, `project_health`, `recent_activity` | `users.hourly_rate_usd`, FX rates, `password_hash`, `email` |
| `GET /api/bot/v1/attendance` | `portal:read`, active `lead`/`admin` (`getVisibleUserIds`) | `week` (`YYYY-MM-DD` Mon) OR `month` (`YYYY-MM`), `limit`, `cursor`, `fields` (default `week` = current PHT Monday; error `400` if both `week` and `month`) | `users` (`id,name,team,role,member_code,approved_hours_per_week`), `attendance` (`id,user_id,week_start,monday_status..sunday_status,notes,submitted_at,edited_by,edited_at`), `timesheets` (`user_id,date,duration_seconds,clocked_in_at,clocked_out_at`), `overtime_requests` (`user_id,granted_seconds,week_start,status`) | Week `cols` (`users.id ASC`): `user_id,name,team,role,member_code,week_start,monday,tuesday,wednesday,thursday,friday,saturday,sunday,notes,submitted_at,edited_at,edited_by_name,timesheet_seconds_total,allowance_seconds,open_clocked_in_at,trunc`. Month `cols` (`users.id ASC`): `user_id,name,team,role,month,present,wfh,leave,absent,weekend_work,workdays,total_seconds,trunc` | `name,team,notes,edited_by_name` | `users.hourly_rate_usd`, `password_hash`, `email`, `date_of_birth`, `drive_url` |
| `GET /api/bot/v1/time-approvals` | `portal:read`, `canSeeTimeApprovals` (`403 tool_denied` otherwise) | `status`, `stage`, `user_id`, `limit`, `cursor`, `fields` | `timesheet_edit_requests` (`id,user_id,timesheet_id,date,current_clock_in,current_clock_out,requested_clock_in,requested_clock_out,reason,document_name,status,requested_at,decided_by,decided_at,decision_comment,stage,supervisor_id,supervisor_decision,supervisor_note,supervisor_decided_at`), `users` (`id,name`) | `cols` (`id DESC`): `id,user_id,requester_name,timesheet_id,date,current_clock_in,current_clock_out,requested_clock_in,requested_clock_out,reason,document_name,has_document,status,stage,requested_at,supervisor_id,supervisor_name,supervisor_decision,supervisor_note,supervisor_decided_at,decided_by,decided_by_name,decided_at,decision_comment,trunc` | `requester_name,reason,document_name,supervisor_name,supervisor_note,decided_by_name,decision_comment` | `document_path` (storage path/signed URL), `supervisor_reminded_at` |
| `GET /api/bot/v1/weekly-reports` | `portal:read`, `canAccessReports` (`admin` all; `lead` own non-empty `team` + self, or `user_id = visibility.userId` only when `team` is `null`/`""`) | `week` (`YYYY-MM-DD` Mon, default current PHT Mon), `user_id`, `submitted` (`true\|false`), `limit`, `cursor`, `fields` | `users` (`id,name,role,team,job_title`), `weekly_reports` (`id,user_id,week_start,client_engagements,risks,ideas,meetings,submitted_at,updated_at`) | `cols` (`users.id ASC`): `user_id,name,role,team,job_title,report_id,week_start,submitted_at,updated_at,client_engagements,risks,meetings,ideas,trunc` (`client_engagements,risks,meetings` parsed safely as JSON arrays via `cleanJson` with `text()` fallback if malformed) | `name,team,job_title,client_engagements,risks,meetings,ideas` | `users.hourly_rate_usd`, `password_hash`, `email` |
| `GET /api/bot/v1/recruiting/candidates` | `portal:read`, `hasToolAccess('recruiting')` | `status`, `source`, `position_id`, `q`, `full=1`, `limit`, `cursor`, `fields` | `candidates` (`id,full_name,email,phone,position,position_id,source,status,rating,notes,linkedin_url,location,website,summary,skills,experience,education,certifications,languages,parsed_at,assigned_to,created_by,application_code,is_public_talent,consent_status,created_at,updated_at`) | `cols` (`id DESC`): `id,application_code,full_name,email,phone,position,position_id,source,status,rating,notes,linkedin_url,location,website,summary,skills,experience,education,certifications,languages,parsed_at,assigned_to,created_by,is_public_talent,consent_status,created_at,updated_at,trunc` (`skills,experience,education,certifications,languages` JSONB sanitized via `cleanJson`) | `full_name,email,phone,position,notes,linkedin_url,location,website,summary,skills,experience,education,certifications,languages` | `consent_token`, `consent_agreed_ip`, `resume_url`, `*_requests.token_hash`, `*_documents.signed_url` |
| `GET /api/bot/v1/recruiting/positions` | `portal:read`, `hasToolAccess('recruiting')` | `is_open` (`true\|false`), `placement_type`, `employment_type`, `q`, `limit`, `cursor`, `fields` | `positions` (`id,job_title,slug,location,job_description,is_open,placement_type,compensation,employment_type,openings,created_by,created_at,updated_at`), `users` (`id,name`), `candidates` (`id,position,position_id`) | `cols` (`id DESC`): `id,job_title,slug,location,job_description,is_open,placement_type,compensation,employment_type,openings,applicant_count,created_by,created_by_name,created_at,updated_at,trunc` | `job_title,location,job_description,compensation,created_by_name` | Legacy unused `positions.client` |
| `GET /api/bot/v1/onboarding/onboarders` | `portal:read`, `hasToolAccess('onboarding')` | `status`, `type` (`contractor\|intern`), `q`, `limit`, `cursor`, `fields` | `onboarders` (`id,candidate_id,user_id,full_name,personal_email,romega_email,phone,onboarder_type,role_title,team,direct_supervisor,direct_supervisor_id,onboarding_lead,onboarding_lead_id,onboarding_session_id,meeting_availability,onboarding_form_submitted_at,status,sow_sent_at,sow_signed_at,teams_installed_at,gmail_created_at,signature_set_at,jibble_invited_at,wise_setup_at,group_chats_joined_at,orientation_done_at,start_date,notes,created_at,updated_at`), `onboarding_sessions` (`id,session_date,status`) | `cols` (`id DESC`): `id,candidate_id,user_id,full_name,personal_email,romega_email,phone,onboarder_type,role_title,team,direct_supervisor,direct_supervisor_id,onboarding_lead,onboarding_lead_id,status,start_date,sow_sent_at,sow_signed_at,onboarding_form_submitted_at,meeting_availability,session_date,session_status,day1_completed_count,day1_total_count,notes,created_at,updated_at,trunc` | `full_name,personal_email,romega_email,phone,role_title,team,direct_supervisor,onboarding_lead,notes` | `onboarding_form_token_hash`, `contractor_payment_details` (`hourly_rate`, `wise_tag`, `bank_*`), `onboarder_documents.storage_path`, `google_meet_url` |
| `GET /api/bot/v1/sales/leads` | `portal:read`, `hasToolAccess('sales')` | `stage`, `assigned_to`, `q`, `limit`, `cursor`, `fields` | `leads` (`id,name,email,company,stage,value,notes,assigned_to,created_at,updated_at`), `users` (`id,name`) | `cols` (`id DESC`): `id,name,email,company,stage,value,notes,assigned_to,assigned_to_name,created_at,updated_at,trunc` | `name,email,company,notes,assigned_to_name` | `users.hourly_rate_usd` (not joined) |
| `GET /api/bot/v1/pm/status-drafts` | `portal:read`, `hasToolAccess('pm')` | `week_start` (`YYYY-MM-DD` Mon), `full=1`, `limit`, `cursor`, `fields` | `status_drafts` (`id,week_start,stats,draft,model,tokens_in,tokens_out,generated_at,generated_by`) | `cols` (`id DESC`): `id,week_start,stats,draft,model,tokens_in,tokens_out,generated_at,generated_by,trunc` (`stats` JSONB sanitized via `cleanJson`) | `stats,draft` | None beyond user-authored text sanitization |
| `GET /api/bot/v1/ceo/briefings` | `portal:read`, `hasToolAccess('ceo')` | `date` (`YYYY-MM-DD`), `full=1`, `limit`, `cursor`, `fields` | `briefings` (`id,date,stats,narrative,model,tokens_in,tokens_out,generated_at,generated_by`) | `cols` (`id DESC`): `id,date,stats,narrative,model,tokens_in,tokens_out,generated_at,generated_by,trunc` (`stats` JSONB sanitized via `cleanJson`) | `stats,narrative` | None beyond user-authored text sanitization |
| `GET /api/bot/v1/marketing/content-drafts` | `portal:read`, `hasToolAccess('marketing')` | `source_type`, `q`, `full=1`, `limit`, `cursor`, `fields` | `content_drafts` (`id,source_title,source_type,source_content,outputs,model,tokens_in,tokens_out,created_at,created_by`) | `cols` (`id DESC`): `id,source_title,source_type,source_content,outputs,model,tokens_in,tokens_out,created_at,created_by,trunc` (`outputs` JSONB sanitized via `cleanJson`, stripping HTML tags and bounding `outputs.newsletter_html`) | `source_title,source_content,outputs` | None beyond user-authored text sanitization |
| `GET /api/bot/v1/research/posts` | `portal:read`, `hasToolAccess('research')` | `published` (`true\|false`), `q`, `full=1`, `limit`, `cursor`, `fields` | `research_posts` (`id,title,slug,summary,cover_image_path,body_html,published,published_at,author_id,author_name,created_at,updated_at`) | `cols` (`id DESC`): `id,title,slug,summary,cover_url,body,published,published_at,author_id,author_name,created_at,updated_at,trunc` | `title,summary,body,author_name` | Raw unsanitized `body_html` replaced by `text(body_html)` |
| `GET /api/bot/v1/admin/overview` | `portal:read`, `canAccessAdmin(role)` (`403 tool_denied` for `lead`) | `fields` (subset of `overtime_requests,presence_pings,lms_summary,staff_directory`) | `overtime_requests` (`id,user_id,week_start,status,reason,requested_at,decided_by,decided_at,approved_until,granted_seconds`), `presence_pings` (`id,from_user_id,from_name,to_user_id,status,message,response_message,created_at,deadline_at,acknowledged_at,missed_at`), `lms_courses`, `lms_lessons`, `lms_course_assignments`, `lms_lesson_completions`, `users` | Object keys: `overtime_requests`, `overtime_trunc`, `presence_pings`, `presence_pings_trunc`, `lms_summary`, `staff_directory`, `staff_trunc`, `trunc` | `overtime_requests,presence_pings,lms_summary,staff_directory` (with `requester_name,reason`; `from_name,to_user_name,message,response_message`; `title`; `name,team,job_title` sanitized) | `users.hourly_rate_usd`, `password_hash`, `date_of_birth`, `drive_url`, `notification_prefs`, `presence_pings.from_photo_url` |

**Object Payload Bounds (`dashboard` & `admin/overview`)**:
- `GET /api/bot/v1/dashboard`: Scopes `upcoming_deadlines`, `blockers`, `project_health`, and `recent_activity` strictly to `visibleProjectIds`, scopes `attendance_today` to `visibleAttendanceUserIds`, and scopes `reports_summary` to active users in `team` plus self (for `lead` with non-empty `team`), strictly `user_id = visibility.userId` (for `lead` when `team` is `null` or `""`, never `.eq('team', null)` or empty-string peer matching), or all active staff (for `admin`). Never includes `hourly_rate_usd` or pay totals.
- `GET /api/bot/v1/admin/overview`: Returns up to 50 `overtime_requests` (`id DESC`: `id, user_id, requester_name` [joined from `users`], `week_start, status, reason, requested_at, decided_by, decided_at, approved_until, granted_seconds`), up to 50 `presence_pings` (`created_at DESC, id DESC`: `id, from_user_id, from_name, to_user_id, to_user_name` [resolved from `users`], `status, message, response_message, created_at, deadline_at, acknowledged_at, missed_at`, keeping `from_photo_url` excluded), `lms_summary` per course (`course_id, title, assigned_count, completed_count, lesson_count`), and up to 100 `staff_directory` rows (`is_active DESC, id ASC`: `id, name, username, email, role, role_display, team, job_title, is_active, api_access_enabled, approved_hours_per_week, member_code` without `hourly_rate_usd`, `password_hash`, `date_of_birth`, `drive_url`, or `notification_prefs`).

### Requirement: Multi-tool read-only API contract and pay-rate exclusion

Every endpoint under `/api/bot/v1/*` SHALL enforce strict read-only semantics (`GET` only), require `portal:read` for the 13 new portal endpoints while supporting both `tasks:read` and `portal:read` on the 7 existing endpoints, sanitize all untrusted text, and exclude `users.hourly_rate_usd`, `/rates`, `contractor_payment_details`, `password_hash`, and capability tokens across all roles including Admin and Founder.

#### Scenario: Static tasks:read key denied on Phase 2 portal routes

- **GIVEN** an active `tasks:read` bot key with `project_ids = [1]`
- **WHEN** the caller sends `GET /api/bot/v1/dashboard` or `GET /api/bot/v1/sales/leads`
- **THEN** the endpoint SHALL return `403` with `error.code = "scope_denied"` and zero business data
- **AND** the request SHALL be recorded in `api_audit_log`

#### Scenario: Lead accesses visible tools and is denied hidden tools and admin overview

- **GIVEN** an active `portal:read` key bound to a `lead` with `tool_access = ['sales']`, `project_members` membership in project `1`, and 0 direct reports
- **WHEN** the caller requests `GET /api/bot/v1/sales/leads` and `GET /api/bot/v1/projects`
- **THEN** both SHALL return `200` with sanitized rows (project `1` only for `/projects`)
- **AND** requests to `/api/bot/v1/recruiting/candidates`, `/api/bot/v1/time-approvals`, or `/api/bot/v1/admin/overview` SHALL return `403` with `error.code = "tool_denied"`

#### Scenario: Uniform 404 for missing, archived, or non-member project and task IDs

- **GIVEN** an active `portal:read` key owned by a `lead` who is only a member of project `1` (while project `2` is active non-member and project `3` is archived, and task `99` belongs to project `2`)
- **WHEN** the caller requests `GET /api/bot/v1/projects/2/states`, `GET /api/bot/v1/projects/3/states`, `GET /api/bot/v1/tasks/99`, or `GET /api/bot/v1/tasks/999999`
- **THEN** every request SHALL return an identical audited `404` (`code: "not_found"`) without revealing whether the record is missing, archived, or unshared

#### Scenario: Staff pay rates excluded for Admin and Founder across all routes

- **GIVEN** an active `portal:read` key owned by a `founder` or `admin` user and `users.hourly_rate_usd = 55.00` plus `contractor_payment_details.hourly_rate = 40.00` in the database
- **WHEN** the caller queries `/api/bot/v1/attendance`, `/api/bot/v1/onboarding/onboarders`, `/api/bot/v1/dashboard`, and `/api/bot/v1/admin/overview`
- **THEN** no response body or `cols` array SHALL contain `hourly_rate_usd`, `hourly_rate`, `wise_tag`, `bank_account_number`, or `password_hash`
- **AND** `/api/bot/v1/rates` SHALL NOT exist (returning framework 404 or never routed)

#### Scenario: Sensitive recruiting and onboarding tokens excluded

- **GIVEN** `candidates` rows with populated `consent_token`, `consent_agreed_ip`, `resume_url` and `onboarders` rows with `onboarding_form_token_hash` and `contractor_payment_details`
- **WHEN** an authorized user calls `GET /api/bot/v1/recruiting/candidates` or `GET /api/bot/v1/onboarding/onboarders`
- **THEN** those fields and `contractor_payment_details` SHALL be absent from the database `select()` list and the HTTP JSON payload

#### Scenario: Untrusted text sanitization, truncation cap, and timestamp normalization

- **GIVEN** a `research_posts` row whose `body_html` contains `<script>alert(1)</script><p>2,000 characters...</p>` and `created_at` is stored as `2026-10-16 15:46:18.387301+00`
- **WHEN** an authorized user calls `GET /api/bot/v1/research/posts` without `full=1` and then with `?full=1`
- **THEN** the response SHALL omit `<script>` tags and unsafe markup, normalize `created_at` to `2026-10-16T15:46:18.387301Z`, list all present user-authored field names in `untrusted`, truncate `body` at `1,500` chars with `trunc: true` when `full=1` is omitted, and expand the cap to `16,000` chars when `full=1` is supplied

#### Scenario: Strict input validation, error codes, and unsupported HTTP methods

- **GIVEN** a valid `portal:read` key
- **WHEN** the caller passes `?week=2026-12-01&month=2026-12` to `/attendance`, passes `?fields=hourly_rate_usd` or duplicate `?limit=10&limit=20`, or sends `POST`/`HEAD`/`OPTIONS`/`DELETE`
- **THEN** invalid/duplicate parameters or disallowed `fields` SHALL return audited `400` (`invalid_request`)
- **AND** non-`GET` methods SHALL return audited `405` (`method_not_allowed`, `Allow: GET`)

---

### Subsystem 4: Self-Serve Profile & Admin User Management Key Lifecycle APIs & UI

```mermaid
sequenceDiagram
  actor LeadAdmin as Lead / Admin / Founder
  participant ProfileUI as Profile Page (/profile)
  participant KeyAPI as /api/profile/api-keys
  participant DB as Postgres (api_keys + audit_log)
  actor Agent as AI Client

  LeadAdmin->>ProfileUI: Click Create API Key (label)
  ProfileUI->>KeyAPI: POST /api/profile/api-keys (session cookie)
  KeyAPI->>KeyAPI: Check session, !impersonatedBy, role, api_access_enabled
  KeyAPI->>DB: INSERT api_keys (portal:read, user_id, key_hash)
  alt Active keys >= 5
    DB-->>KeyAPI: Trigger exception
    KeyAPI-->>ProfileUI: 409 Conflict
  else Success
    DB-->>KeyAPI: Metadata row (expires_at +90d)
    KeyAPI->>DB: INSERT audit_log (api_key.created, redacted)
    KeyAPI-->>ProfileUI: 201 Created (plaintextToken once)
    ProfileUI-->>LeadAdmin: Show copy-once modal
  end
  LeadAdmin->>Agent: Configure Bearer token
  Agent->>DB: GET /api/bot/v1/me (Bearer token)
```

#### Lifecycle API Contracts

All lifecycle APIs use the portal session `route()` wrapper (`{ error }` on errors) and MUST reject `session.impersonatedBy != null` (`View As` active) with `403`.

| Endpoint | Auth & Guards | Rate Limit | Request Contract | Success Response | Error Codes |
|---|---|---|---|---|---|
| `GET /api/profile/api-keys` | `requireSession()`, `!impersonatedBy` (`403`), `role in ['lead','admin']` (`403` for `ic`/`intern`), `is_active = 1` (`403`) | None (or read standard) | No body | `200`: `{ apiAccessEnabled, maxActiveKeys: 5, activeCount, keys: RedactedKey[] }` (`activeCount` counts active lineages: `revoked_at IS NULL AND expires_at > now() AND NOT EXISTS (live non-revoked, non-expired successor)`, matching `api_key_lifecycle_trigger()`) | `401`, `403`, `500` |
| `POST /api/profile/api-keys` | Same + `api_access_enabled = true` (`403`); app pre-check counts active lineages (`revoked_at IS NULL AND expires_at > now() AND NOT EXISTS (live non-revoked, non-expired successor)`) | `20/min` (`keyByUser('profile-api-keys-write')`) | Strict JSON `{ label: string (1..200 trimmed) }` | `201` (`no-store`): `{ key: RedactedKey, plaintextToken }` (one-time reveal) + `audit_log` (`api_key.created`) | `400`, `401`, `403`, `409` (>=5 active lineages), `429`, `503` |
| `POST /api/profile/api-keys/[id]/rotate` | Same + key owned by `session.id` and `scopes = ['portal:read']` (`404` otherwise) | `20/min` | Empty body or `{}` strict | `201` (`no-store`): `{ key: RedactedKey, plaintextToken }` (one-time reveal; predecessor clamped to <=24h) + `audit_log` (`api_key.rotated`) | `400`, `401`, `403`, `404`, `409` (revoked/expired/has successor), `429`, `503` |
| `DELETE /api/profile/api-keys/[id]` | `requireSession()`, `!impersonatedBy`, `role in ['lead','admin']`, owned by `session.id` (`404` otherwise); allowed even if `api_access_enabled = false` | `20/min` | Optional `{ reason?: string (max 200) }` | `200`: `{ ok: true, id, revokedAt }` + `audit_log` (`api_key.revoked`) | `400`, `401`, `403`, `404`, `409` (already revoked), `429`, `500` |
| `GET /api/admin/api-keys` | `requireAdmin()`, `!impersonatedBy` (`403`) | None | Optional query `userId`, `scope` (`tasks:read\|portal:read`), `status` (`active\|revoked\|expired`) | `200`: `{ keys: AdminRedactedKey[], summary: { total, active, portalKeys, botKeys } }` | `400`, `401`, `403`, `500` |
| `DELETE /api/admin/api-keys/[id]` | `requireAdmin()`, `!impersonatedBy` (`403`) | `30/min` (`keyByUser('admin-api-keys-write')`) | Optional `{ reason?: string (max 200) }` | `200`: `{ ok: true, id, revokedAt }` + `audit_log` (`api_key.revoked`) | `400`, `401`, `403`, `404`, `409` (already revoked), `429`, `500` |
| `PATCH /api/admin/users/[id]/api-access` | `requireAdmin()`, `!impersonatedBy` (`403`), `targetId !== session.id` (`403`) | `30/min` (`keyByUser('admin-users-write')`) | Strict JSON `{ enabled: boolean, revokeExistingKeys?: boolean }` | `200`: `{ ok: true, userId, apiAccessEnabled, revokedKeyCount }`, `revalidateTag(USERS_LIST_TAG, { expire: 0 })` + `audit_log` (`user.api_access_changed`) | `400`, `401`, `403`, `404`, `429`, `500` |

#### UI Integration Specification

- **My Profile (`src/app/(app)/profile/page.tsx` and `src/app/api/profile/me/route.ts`)**:
  - `GET /api/profile/me` (`src/app/api/profile/me/route.ts`) returns `isImpersonating: session.impersonatedBy != null` alongside `user` so `ProfilePage` (Client Component) distinguishes active `View As` impersonation from non-eligible roles (`ic`/`intern`).
  - Render an `AI API Keys` card ONLY when the resolved profile user's normalized role is `'lead'` or `'admin'` (hidden for `'ic'` and `'intern'`).
  - If `isImpersonating` is `true` (`rs-view-as` active), show a read-only warning banner inside the `AI API Keys` card and disable Create/Rotate/Revoke buttons without issuing mutating key requests.
  - If `apiAccessEnabled === false`, show an amber warning banner stating AI access has been disabled by an administrator and disable Create/Rotate while allowing Revoke on any remaining keys.
  - Display active key count (`X / 5 active keys`, driven by `activeCount` over active lineages `revoked_at IS NULL AND expires_at > now() AND NOT EXISTS (live non-revoked, non-expired successor)`), key table (`label`, `rsb_live_<prefix>...`, `status`, `created`, `last used`, `expires`), and actions (`Create API Key`, `Rotate`, `Revoke` with confirmation).
  - Display the generated `plaintextToken` ONCE in an explicit dismissible copy modal immediately after Create or Rotate with a clear warning that it cannot be viewed again.
- **User Management (`src/components/users-admin-tabs.tsx`, `src/components/user-management-table.tsx`, `src/app/(app)/admin/users/page.tsx`, `src/app/api/admin/users/route.ts`)**:
  - `UsersAdminTabs` adds a 4th tab `['api-keys', 'API Keys']` rendering the Admin API Keys management panel (`GET /api/admin/api-keys`, filter by user/scope/status, revoke any key, and toggle per-user `api_access_enabled` via `PATCH /api/admin/users/[id]/api-access`).
  - `src/app/(app)/admin/users/page.tsx` and `src/app/api/admin/users/route.ts` (`GET`, `POST`, and `PATCH`) select `api_access_enabled` and include `apiAccessEnabled: Boolean(u.api_access_enabled ?? true)` on `UserRow` (editable via the dedicated `/api/admin/users/[id]/api-access` endpoint or badge/toggle in User Management), and `src/components/user-management-table.tsx` normalizes snake_case `api_access_enabled` into `apiAccessEnabled` during Supabase Realtime `postgres_changes` `UPDATE` (and `INSERT`) handling so `UserRow` stays in sync.
  - `src/lib/audit.ts` adds `AuditAction` types `'user.api_access_changed'`, `'api_key.created'`, `'api_key.rotated'`, `'api_key.revoked'` with redacted `details` (no `plaintextToken` or `key_hash`) so the Activity tab surfaces every key and access change cleanly.

### Requirement: Self-serve and admin key lifecycle management

The key lifecycle subsystem SHALL allow active `lead`, `admin`, and `founder` accounts (with `api_access_enabled = true`) to create, rotate, and revoke up to 5 active `portal:read` keys on My Profile with one-time plaintext reveal, enable admins to inspect, revoke, and toggle `api_access_enabled` in User Management (excluding self-blocking), and reject all key lifecycle operations while `View As` impersonation is active.

#### Scenario: Self-serve key creation and one-time plaintext reveal

- **GIVEN** an active `lead` user signed in directly (no `rs-view-as` cookie) with `api_access_enabled = true` and 0 active keys
- **WHEN** the user submits `POST /api/profile/api-keys` with `{ "label": "Cursor Desktop" }`
- **THEN** the endpoint SHALL return `201` with `Cache-Control: private, no-store`, a non-empty `plaintextToken` matching `^rsb_live_[A-Za-z0-9_-]{8}_[A-Za-z0-9_-]{43}$`, redacted metadata (`scopes: ['portal:read']`, `expiresAt` +90 days), and an `audit_log` entry without the secret
- **AND** subsequent `GET /api/profile/api-keys` calls SHALL return the key metadata without `plaintextToken` or `key_hash`

#### Scenario: Self-serve rotation clamps predecessor and rejects foreign or spent keys

- **GIVEN** an eligible user owning an active `portal:read` key `K1` and another user owning key `K2`
- **WHEN** the user sends `POST /api/profile/api-keys/[K1.id]/rotate`
- **THEN** the endpoint SHALL return `201` (`no-store`) with a new `plaintextToken`, clamp `K1.expires_at` to `<= now() + 24 hours`, record `api_key.rotated` in `audit_log`, and return `409` on a second rotation of `K1` and `404` when targeting `K2` or a `tasks:read` key

#### Scenario: Enforce 5 active keys limit per user

- **GIVEN** an eligible user already has 5 active key lineages (`revoked_at IS NULL AND expires_at > now() AND NOT EXISTS (live non-revoked, non-expired successor)`, including when any lineage has a 24-hour rotated predecessor still inside its grace window)
- **WHEN** the user sends `POST /api/profile/api-keys` with `{ "label": "Sixth Key" }` (while `GET /api/profile/api-keys` and `/profile` report `activeCount = 5`)
- **THEN** the endpoint SHALL return `409` and insert no row into `api_keys`
- **AND** when the user instead has 4 active lineages plus 1 rotated predecessor inside its 24h grace window, `activeCount` SHALL equal `4` and creating a 5th key SHALL succeed
- **AND** after revoking 1 active key via `DELETE /api/profile/api-keys/[id]`, creating a new key SHALL succeed

#### Scenario: View As impersonation blocked across all key management APIs

- **GIVEN** an admin who has set `rs-view-as` to impersonate a `lead` user (`session.impersonatedBy != null`)
- **WHEN** the browser calls `GET /api/profile/api-keys`, `POST /api/profile/api-keys`, `POST /api/profile/api-keys/[id]/rotate`, `DELETE /api/profile/api-keys/[id]`, `GET /api/admin/api-keys`, `DELETE /api/admin/api-keys/[id]`, or `PATCH /api/admin/users/[id]/api-access`
- **THEN** every endpoint SHALL reject the request with `403` and perform zero database writes

#### Scenario: IC and Intern accounts barred from self-serve key management

- **GIVEN** an active user whose normalized role is `'ic'` or `'intern'`
- **WHEN** the user opens `/profile` or calls `/api/profile/api-keys*`
- **THEN** `/profile` SHALL hide the AI API Keys section and `/api/profile/api-keys*` SHALL return `403`

#### Scenario: Admin blocks user AI access and optionally revokes existing keys

- **GIVEN** an admin targeting user `id = 12` (`12 !== session.id`) who holds 2 active `portal:read` keys
- **WHEN** the admin sends `PATCH /api/admin/users/12/api-access` with `{ "enabled": false, "revokeExistingKeys": false }`
- **THEN** `users.api_access_enabled` SHALL become `false`, `audit_log` SHALL record `user.api_access_changed`, and both keys SHALL fail `/api/bot/v1/*` with `403 access_disabled`
- **AND** when `{ "enabled": false, "revokeExistingKeys": true }` is sent, both active keys SHALL also be stamped with `revoked_at` and `revoked_by = session.id`
- **AND** targeting `session.id` on `PATCH /api/admin/users/[id]/api-access` SHALL fail with `403`

---

### Subsystem 5: Vercel Production Build Fix & Testability / Coverage Requirements

- **`package.json` Build Script**: Change `"build": "next build"` to `"build": "next build --webpack"` so Next.js 16.2.6 uses Webpack for production builds (avoiding Turbopack's `next/font/google` build failure on `Source_Sans_3` and `Merriweather` in `src/app/layout.tsx`, while leaving `"dev": "next dev"` and `next.config.ts` untouched; `"verify": "npm run lint && npm run build"` inherits `--webpack` automatically).
- **Automated Verification Pipeline**: Implementation MUST pass `npm test`, `npm run lint`, `npm run build` (Webpack), and `npx tsc --noEmit`.
- **Coverage Target (`>= 70%`)**:
  - Configure Vitest coverage (using `@vitest/coverage-v8` compatible with `vitest` 4.1.5 in `vitest.config.ts`) targeting Phase 2 modules (`src/lib/bot-api/**`, `src/app/api/bot/v1/**`, `src/app/api/profile/api-keys/**`, `src/app/api/admin/api-keys/**`, `src/app/api/admin/users/[id]/api-access/**`) with >= 70% statement, branch, function, and line coverage.
  - Update `src/__tests__/bot-api-migration.test.ts` (keeping `0021` checks intact) and add `0022` schema/migration/rollback/verify tests covering dual-mode constraints, `api_key_lifecycle_trigger()`, and `src/db/schema.ts` column parity when `0021` + `0022` are applied.

### Requirement: Production Webpack build script in package.json

`package.json` SHALL define `"build": "next build --webpack"` so production and `verify` builds use Webpack rather than Turbopack for `next/font/google` and exit cleanly alongside lint, tests, and TypeScript checks.

#### Scenario: Production build executes with Webpack and passes verification

- **GIVEN** `package.json` contains `"build": "next build --webpack"` and `src/app/layout.tsx` imports `next/font/google`
- **WHEN** a developer or Vercel CI runs `npm run build`, `npm run lint`, `npm test`, and `npx tsc --noEmit`
- **THEN** `next build --webpack` SHALL complete with exit code `0` without Turbopack `next/font/google` errors
- **AND** `npm test`, `npm run lint`, and `npx tsc --noEmit` SHALL all exit `0`

### Requirement: Automated Phase 2 test coverage threshold

The automated Vitest suite SHALL achieve at least 70% statement, branch, function, and line coverage across all Phase 2 server libraries and API routes.

#### Scenario: Phase 2 automated test suite meets >= 70% coverage threshold

- **GIVEN** black-box unit, route, lifecycle, and migration tests exist under `src/__tests__/` for all 5 Phase 2 subsystems
- **WHEN** `vitest run --coverage` executes against Phase 2 files
- **THEN** statements, branches, functions, and lines coverage SHALL each be >= 70%
- **AND** all security invariants (no pay rates, no hashes/tokens, `View As` `403`, fail-closed `503`) SHALL be asserted

## Submodule scope

Not applicable. RS Portal is a single repository with no Git submodules.

## Error handling

| Error condition | Handling strategy | Outcome |
|---|---|---|
| Malformed query, duplicate param, unknown `fields`, invalid cursor (`/api/bot/v1/*`) | Strict Zod + `fields()` + `decodeCursor()` check before business query | Audited `400 invalid_request`; zero data returned |
| Missing/malformed/revoked/expired Bearer key or missing `user_id` row (`/api/bot/v1/*`) | Constant-time HMAC comparison (`timingSafeEqual`) + uniform rejection | Audited `401 unauthorized` (`Invalid credentials`) |
| Browser `Origin` header on `/api/bot/v1/*` | Early header check before auth lookup | Audited `403 origin_denied`; zero `Access-Control-*` headers |
| Scope mismatch (`tasks:read` key on Phase 2 route) | Scope array allowlist check | Audited `403 scope_denied` |
| Deactivated, `api_access_enabled = false`, or demoted (`ic`/`intern`) key owner | Live DB lookup in `visibility.ts` | Audited `403 access_disabled` |
| Eligible `lead` lacking tool, `canSeeTimeApprovals`, or `admin` privilege | Tool/role gate check in `visibility.ts` / handler | Audited `403 tool_denied` |
| Missing, archived, or non-member project/task ID | Scoped existence check before detail/child reads | Audited uniform `404 not_found` |
| Non-`GET` method on `/api/bot/v1/*` | Method guard before auth lookup | Audited `405 method_not_allowed` with `Allow: GET` |
| `api_rate_hit` exceeds `rate_read_per_min` | Atomic counter increment with `Retry-After` computation | Audited `429 rate_limited` with `Retry-After` seconds |
| `View As` active, `ic`/`intern`, or non-admin on key lifecycle APIs | `requireSession`/`requireAdmin` + `impersonatedBy != null` check | `403 Forbidden`; zero DB mutations |
| Active key limit (>=5), revoked/expired rotation, or already-revoked target | App pre-check + DB trigger advisory lock | `409 Conflict` |
| Missing `BOT_API_KEY_PEPPER`, DB failure, or `api_audit_log` insert failure | Catch all non-`ApiError` exceptions; strip `ETag`/`Retry-After` | `503 unavailable` with no privileged data |

## Events

| Event name | Producer | Consumer(s) | Payload summary | Guarantee |
|---|---|---|---|---|
| `api_audit_log` row | `src/lib/bot-api/audit.ts` on every `/api/bot/v1/*` request | Private operational audit / cleanup CLI (`scripts/create-bot-key.ts cleanup`) | `key_id`, `key_prefix`, `bot_label`, `request_id`, `method`, `route`, `task_id`, `status`, `error_code`, `duration_ms`, `ip` (platform-only) | Synchronous fail-closed before HTTP response is released |
| `audit_log` (`api_key.created`, `api_key.rotated`, `api_key.revoked`, `user.api_access_changed`) | Profile & Admin key lifecycle routes (`src/lib/audit.ts`) | Admin Activity panel (`/admin/users` -> Activity tab) via `/api/admin/activity` | `actor_id`, `action`, `target_user_id`, `details` (`keyId`, `keyPrefix`, `label`, `scope`, `enabled`; never secrets/hashes) | Best-effort write (`recordAudit`) |
| `postgres_changes` (`public.users`) | Supabase Realtime | `src/components/user-management-table.tsx` | Updated `public.users` row columns (`api_access_enabled` included) | At-most-once best-effort UI refresh |

## Traceability

| Requirement | Spec section | Verified by |
|---|---|---|
| BR-001 (Read-only first) | Requirement: End-to-end request processing and fail-closed audit; Subsystem 3 | Route tests verifying `405 Allow: GET` for all non-GET methods across 20 endpoints |
| BR-002 (Self-serve Profile + Admin controls) | Subsystem 4: Self-Serve Profile & Admin User Management Key Lifecycle | Lifecycle route tests (`/api/profile/api-keys*`, `/api/admin/api-keys*`, `/api/admin/users/[id]/api-access`) + UI component tests |
| BR-003 (Exclude Staff Pay Rates; expose all visible sections) | Subsystem 2 & Subsystem 3 | Route payload & select-column assertions verifying absence of `hourly_rate_usd`, `hourly_rate`, `password_hash`, and `/rates` |
| BR-004 (`"build": "next build --webpack"`) | Subsystem 5 | `package.json` inspection + `npm run build` CI execution |
| BR-005 (Preserve `0021`; additive `0022` + rollback + verify) | Subsystem 1 | `0021` immutability diff check + `0022` migration/rollback/verify tests |
| FR-001..FR-004 (Migration `0022`, trigger, rollback, verify) | Subsystem 1 Scenarios | Disposable Postgres apply/reapply/rollback/concurrency test + static SQL assertions |
| FR-005..FR-008 (Live visibility resolver for `admin`/`founder`, `lead`, inactive/blocked) | Subsystem 2 Scenarios | Unit tests for `visibility.ts` covering role normalization, `tool_access`, `project_members`, reporting tree, and `hasDirectReports` |
| FR-009..FR-015 (7 extended + 13 new `/api/bot/v1/*` endpoints & exclusions) | Subsystem 3 Scenarios | Black-box endpoint tests per route verifying filters, allowlists, `untrusted`, `ETag`/`304`, and `400`/`401`/`403`/`404`/`405`/`429`/`503` |
| FR-016..FR-020 (Profile/Admin key APIs, max-5 cap, `View As` block, `audit_log`) | Subsystem 4 Scenarios | Black-box session API tests verifying `403` on `impersonatedBy`, `409` on 6th key, one-time token reveal, and `audit_log` hygiene |
| FR-021..FR-022 & NFR-001..NFR-005 (Build fix, security, >= 70% coverage) | Subsystem 5 Scenarios & Non-functional requirements | `vitest run --coverage` (>= 70%), `npm run lint`, `npm run build`, `npx tsc --noEmit` |
