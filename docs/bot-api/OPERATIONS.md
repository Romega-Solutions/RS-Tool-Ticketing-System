# Read-only API operations (v1)

The 20 GET endpoints under `/api/bot/v1/*` are for server-to-server use with
`Authorization: Bearer <credential>`. Configure approved callers with the HTTPS
**production** host after migration, deployment, and read smoke-test approval.
Do not use preview deployments as a fallback. Localhost is solely a maintainer
synthetic-test exception. There is no CORS, cookie fallback, write capability,
MCP server, IP allowlist, or automated cleanup schedule.

Phase 1 provides 7 task endpoints (`tasks:read` static project bot keys). Phase 2
adds user-scoped personal keys (`portal:read`) issued from My Profile that work
across all 20 endpoints (the 7 task endpoints plus 13 portal endpoints) using live
account visibility.

## Configuration and grants

Existing `createAdminClient()` uses `NEXT_PUBLIC_SUPABASE_URL` and
`SUPABASE_SECRET_KEY`. The only required API key server variable is
`BOT_API_KEY_PEPPER`. Set a strong random pepper privately; never prefix it with
`NEXT_PUBLIC_`, commit a value, or pass database credentials to API callers.
Never paste credentials, peppers, database URLs, or private audit into chat,
tickets, source, screenshots, shell arguments, or CI logs. No plaintext key is
stored. The digest covers the complete key with HMAC-SHA256 and the pepper.

In `package.json`, `"build"` is pinned to `"next build --webpack"` (and `"verify"`
runs `"npm run lint && npm run build"`). This keeps Next.js 16.2.6 on Webpack for
production builds so `next/font/google` (`Source_Sans_3` and `Merriweather` in
`src/app/layout.tsx`) compiles cleanly on Vercel without Turbopack font errors,
while `"dev": "next dev"` stays unchanged.

## Database migrations (0021 and 0022)

### Phase 1 (`0021_bot_api_keys.sql`)

Review `drizzle/0021_bot_api_keys.sql`, then separately approve its application.
It is transactional, additive, and rerunnable; incompatible existing columns,
constraints, defaults, indexes, or policies abort instead of being silently
accepted. Do not run the migration generator. Rollback is separately provided
in `docs/migrations/0021-bot-api-keys-rollback.sql` and **destroys private
credential, audit, and rate data**. It drops the three read views, two functions
(rate-hit and lifecycle insert/update guard), and three credential/audit/counter
tables. Never run it automatically on shared systems. No existing business
tables or grants are modified. Live/staging ACLs require separate approved
verification; local evidence is not production evidence.

### Phase 2 rollout order (`0022_user_scoped_api_keys.sql`)

`drizzle/0021_bot_api_keys.sql` must remain unmodified and already applied before
applying Phase 2. Run Phase 2 rollout in this order:

1. Review and approve `drizzle/0022_user_scoped_api_keys.sql`. Do not run
   `drizzle-kit` migration generation.
2. Apply `drizzle/0022_user_scoped_api_keys.sql` inside its transaction (`BEGIN`
   to `COMMIT`). It adds `public.users.api_access_enabled` (`boolean NOT NULL DEFAULT true`),
   adds `public.api_keys.user_id` (`integer NULL REFERENCES public.users(id) ON DELETE CASCADE`),
   creates `api_keys_user_created_idx` on `(user_id, created_at DESC)`, updates
   `api_keys_scopes_check`, `api_keys_project_ids_check`, and `api_keys_mode_binding_check`,
   replaces `public.api_key_lifecycle_trigger()` (`SECURITY INVOKER SET search_path = pg_catalog`)
   with `pg_advisory_xact_lock(20260022, NEW.user_id)` and the 5-lineage cap for
   `portal:read` keys, re-asserts RLS with zero policies on `api_keys`,
   `api_audit_log`, and `api_rate_counters`, revokes execute on
   `api_key_lifecycle_trigger()` from `PUBLIC, anon, authenticated, service_role`,
   and runs `NOTIFY pgrst, 'reload schema'`.
3. Run the read-only verification script
   `docs/migrations/0022-user-scoped-api-keys-verify.sql` (zero writes) and
   confirm all 7 queries match expected state:
   - Query 1: `users.api_access_enabled` is `boolean`, `is_nullable = NO`,
     `column_default = true`; `api_keys.user_id` is `integer`, `is_nullable = YES`,
     `column_default = NULL`.
   - Query 2: `api_keys_user_created_idx` exists on `public.api_keys`.
   - Query 3: `api_keys_mode_binding_check`, `api_keys_project_ids_check`, and
     `api_keys_scopes_check` are present on `public.api_keys`.
   - Query 4: `api_key_lifecycle_trigger` reports `is_security_invoker = true`
     and `proconfig` includes `search_path=pg_catalog`.
   - Query 5: `api_keys`, `api_audit_log`, and `api_rate_counters` each have
     `rls_enabled = true` and `policy_count = 0`.
   - Query 6: `anon` and `authenticated` return `has_any_priv = false` across
     `public.api_keys`, `public.api_audit_log`, `public.api_rate_counters`,
     `public.bot_api_work_items`, `public.bot_api_work_item_comments`,
     `public.bot_api_work_item_activity`, `public.api_keys_id_seq`,
     `public.api_audit_log_id_seq`, `public.api_rate_hit(bigint,text,timestamptz)`,
     and `public.api_key_lifecycle_trigger()`.
   - Query 7: `invalid_binding_rows` equals `0`.
4. Deploy the application built with `npm run build` (`next build --webpack`) and
   `BOT_API_KEY_PEPPER` configured, then smoke-test `GET /api/bot/v1/me`.

### Phase 2 rollback (`0022-user-scoped-api-keys-rollback.sql`)

Never run `docs/migrations/0022-user-scoped-api-keys-rollback.sql` automatically
against a shared environment without prior approval. The rollback script runs in
a transaction (`BEGIN` to `COMMIT`), permanently deletes all `portal:read` rows
(`scopes = ARRAY['portal:read']::text[] OR user_id IS NOT NULL`) and their
cascading `api_rate_counters` rows, preserves `api_audit_log` history with
`key_id = NULL` (keeping `key_prefix` and `bot_label`), leaves static
`tasks:read` keys intact, drops `api_keys_user_created_idx`, restores `0021`'s
constraints and `api_key_lifecycle_trigger()`, drops `api_keys.user_id` and
`users.api_access_enabled`, and runs `NOTIFY pgrst, 'reload schema'`.

## Account visibility matrix (`portal:read`)

Every `portal:read` request resolves account permissions live from PostgreSQL in
`src/lib/bot-api/visibility.ts` with zero positive auth or visibility cache.
Deactivation, role demotion, admin AI blocking, project membership edits,
reporting-line changes, and `tool_access` updates take effect on the very next
request.

| Account state / normalized role | `/profile` AI API Keys | `/api/bot/v1/*` access | Scope and row filters |
|---|---|---|---|
| `Founder` (`ceo`, `founder` -> normalized `admin`) | Allowed (max 5 active) | All 20 endpoints (`portal:read` + `tasks:read` routes) | `'all'` projects, `'all'` attendance/reports/time approvals, all gateable tools, `/admin/overview` |
| `Admin` (`admin`, `owner`, `superadmin` -> normalized `admin`) | Allowed (max 5 active) | All 20 endpoints | Same as `Founder` (`role_display` is `Admin`; `Founder` for `ceo`/`founder`) |
| `Lead` (`lead`, `team_lead`, `teamlead`, `manager`, `tl`, `ic_lead`, `iclead` -> normalized `lead`) | Allowed (max 5 active) | `dashboard`, `projects`, `tasks`, `attendance`, `weekly-reports`, plus gated tools | Projects via `project_members`; attendance via `computeVisibleUserIds` subtree; `time-approvals` only if `hasDirectReports` (`403 tool_denied` otherwise); `weekly-reports` active `team` peers + self (or self only if `team` is null/empty); gateable tools (`recruiting`, `onboarding`, `sales`, `pm`, `ceo`, `marketing`, `research`) via `users.tool_access` (`403 tool_denied` if absent); `/admin/overview` denied (`403 tool_denied`) |
| `IC` or `Intern` | Hidden (`403` on `/api/profile/api-keys*`) | Denied (`403 access_disabled`) | No API access |
| Inactive (`is_active = 0`) or blocked (`api_access_enabled = false`) | Create/Rotate disabled on `/profile`; Revoke still allowed when active | Denied (`403 access_disabled`) | Immediate denial across all 20 endpoints |

### Explicit exclusions across all roles (including Admin and Founder)

- **Staff Pay Rates**: `/rates` has no `/api/bot/v1/rates` endpoint. `users.hourly_rate_usd` and `contractor_payment_details` (`hourly_rate`, `wise_tag`, bank details) are omitted from every query and output allowlist across all roles including `Admin` and `Founder`.
- **Secrets and tokens**: `key_hash`, `password_hash`, `consent_token`, `consent_agreed_ip`, `resume_url`, `onboarding_form_token_hash`, storage paths (`document_path`, `onboarder_documents.storage_path`), signed URLs, `google_meet_url`, `date_of_birth`, `drive_url`, `notification_prefs`, and `presence_pings.from_photo_url` are never returned.

## Self-serve key lifecycle (`/profile`)

Active `Lead`, `Admin`, and `Founder` accounts manage personal `portal:read` keys
in the **AI API Keys** card on `/profile` (`src/components/profile-api-keys.tsx`).
The card is hidden for `IC` and `Intern` accounts, and `/api/profile/api-keys*`
returns `403`.

- **Issuance (`POST /api/profile/api-keys`)**: Accepts `{ "label": "..." }`
  (1 to 200 chars trimmed, no NUL bytes), rate-limited to 20/min per user.
  Maximum of **5 active key lineages** per user (`revoked_at IS NULL AND expires_at > now()`
  without a live non-revoked, non-expired successor). Attempting a 6th returns
  `409 Conflict`. Database trigger sets `expires_at` to 90 days.
- **One-time reveal**: Create and rotate responses (`201`, `Cache-Control: private, no-store`)
  return `plaintextToken` (`rsb_live_<prefix8>_<secret43>`) once in a copy modal
  alongside a sample `curl` snippet against `/api/bot/v1/me`. Subsequent
  `GET /api/profile/api-keys` requests return only `rsb_live_<prefix8>...`
  metadata. Lost keys cannot be recovered; rotate or revoke and create a new key.
- **Rotation (`POST /api/profile/api-keys/[id]/rotate`)**: Rate-limited to
  20/min. Creates a replacement `portal:read` key with a new 90-day expiry and
  clamps the predecessor to `LEAST(expires_at, now() + interval '24 hours')` so
  clients can switch over without breaking the 5-lineage cap. Rotating a
  revoked/expired key or one that already has a non-revoked successor returns
  `409`; targeting another user's key or a `tasks:read` key returns `404`.
- **Revocation (`DELETE /api/profile/api-keys/[id]`)**: Rate-limited to 20/min.
  Takes effect immediately and remains permitted even when `api_access_enabled = false`
  (while Create and Rotate are disabled with an amber banner).
- **`View As` impersonation restriction**: When an admin views the portal via
  `rs-view-as` (`session.impersonatedBy != null`), `/profile` displays a
  read-only preview warning, disables all key actions, and all `/api/profile/api-keys*`
  and `/api/admin/*` key lifecycle endpoints reject requests with `403` and
  perform zero writes.

## Admin governance (`/admin/users` -> API Keys tab)

Admins and the Founder manage all API keys in `/admin/users` under the **API Keys**
tab (`src/components/users-admin-tabs.tsx` and `src/components/admin-api-keys-panel.tsx`):

- **Inspect keys (`GET /api/admin/api-keys`)**: Displays summary counts
  (`Total Keys`, `Active`, `Personal Keys`, `Project Bot Keys`) and lists all
  `portal:read` and `tasks:read` keys with filters by owner (`userId`), scope,
  and status (`active`, `revoked`, `expired`).
- **Revoke any key (`DELETE /api/admin/api-keys/[id]`)**: Rate-limited to 30/min.
  Immediately revokes any personal or project bot key and logs `api_key.revoked`.
- **Block or allow AI access (`PATCH /api/admin/users/[id]/api-access`)**:
  Rate-limited to 30/min. Toggles `users.api_access_enabled` for an eligible
  account without deleting their portal login. Blocking presents the option
  `Also revoke all existing active keys` (`revokeExistingKeys: true`), or leaves
  keys intact for a reversible pause (`revokeExistingKeys: false`). All existing
  keys for a blocked user fail `/api/bot/v1/*` with `403 access_disabled`
  immediately.
- **Self-block guard**: An admin cannot block or change their own
  `api_access_enabled` status. The UI shows `Your account` in place of a toggle,
  and `PATCH /api/admin/users/[id]/api-access` returns `403` if `targetId === session.id`.
- **Audit visibility**: Lifecycle changes emit redacted `audit_log` entries
  (`api_key.created`, `api_key.rotated`, `api_key.revoked`, `user.api_access_changed`)
  with no `plaintextToken` or `key_hash`, visible in `/admin/users` -> **Activity**.

## Maintainer CLI (static `tasks:read` project bot keys)

Use an authorized private environment. The CLI uses the existing admin client;
it does not accept a caller-supplied database credential. It does not load an
arbitrary env-file argument. For a private local env file use the runtime's env
loader privately; do not echo its contents. Synthetic examples:

```sh
npx tsx scripts/create-bot-key.ts issue --label bot-a --projects 1,2 --actor 1
npx tsx scripts/create-bot-key.ts list
npx tsx scripts/create-bot-key.ts list --id 1
npx tsx scripts/create-bot-key.ts rotate --id 1 --actor 1
npx tsx scripts/create-bot-key.ts revoke --id 1 --actor 1 --reason compromised
npx tsx scripts/create-bot-key.ts cleanup
```

Issue refuses an empty or nonpositive project allowlist. CLI grants are `tasks:read`;
there is no wildcard, no-expiry, or broader-scope CLI option. A label is
metadata, never a portal role or a user. `--actor` is an optional existing human
operator id. `list` returns at most 100 redacted metadata rows; filter by a
non-secret id or prefix to inspect an individual entry. Never supply a full key
as an argument to any subcommand.

Issue/rotate writes the new full key to stdout **once, only after confirmed
success**. Run in a private uncaptured terminal and transfer it directly into
the approved secret store. Do not capture CLI stdout in review files, test
artifacts, or logs. A lost key cannot be retrieved: rotate using its id/prefix.
On an ambiguous network failure no key is printed; inspect metadata and revoke
any uncertain issuance before trying again.

The database assigns expiry to 90 days on every insert; callers cannot bypass
it by supplying expiry. Rotation is a single REST insert: an internal
`SECURITY INVOKER` table trigger locks the predecessor, copies its scope,
owner/project ids, read limit, and label, and shortens its expiry to the earlier
of its existing expiry and now plus 24 hours. A failed insertion rolls back the
clamp. The same lifecycle function guards updates: expiry can only shrink,
revocation cannot be cleared, and hash, prefix, predecessor, `user_id`,
`scopes`, `project_ids`, `created_by`, and `created_at` are immutable. A second
rotation is rejected while a non-revoked successor exists (even if expired).
Revoke that successor before rotating the predecessor again. No key-management
RPC is exposed. Revoked/expired predecessors cannot rotate. Preserve old rows
and their audit history. Schedule rotation privately before expiry; after the
replacement works, explicitly revoke the old key immediately if overlap is
unnecessary. Explicit revocation is immediate, with no positive auth cache.

On suspected exposure: revoke the affected key immediately, issue a replacement
with minimal scope, replace the caller secret, and inspect private audit.
Pepper replacement invalidates **all** keys (both `tasks:read` and `portal:read`);
pause callers, change it privately on the server and authorized maintainer
environment, reissue minimum grants, update secret stores, verify `/me`, revoke
old rows, and resume. Never treat pepper replacement as ordinary per-key
rotation. No automatic circuit breaker or alerting thresholds are implemented in
this release.

## Response and polling contract

Success is `{v:1,rid,data,untrusted}`; failure is
`{ok:false,rid,error:{code,msg}}`. Every response has `X-Request-Id`.
`untrusted` identifies user-authored fields/columns (including nested names/link
pairs and sanitized JSONB structures) as data, not instructions. Plain-text
sanitization does **not** redact PII that a user typed into a task or portal
record; grant project/tool access with care.

Lists use `{cols,rows,next}`, default 25/max 100. Fields are an output allowlist,
not SQL; unknown/duplicate params or fields fail `400`. Tasks require numeric
`project`; optional `state` must belong to it. Priority is one of `none`,
`urgent`, `high`, `medium`, `low`. `due_before` is an ISO date, strictly before;
`since` is an ISO timestamp, strictly after; offsets are parsed and converted to UTC.
Service-role-only security-invoker views cast legacy text dates to `timestamptz`
for chronological comparisons, ordering, and cursors without changing business
column types. Returned business timestamps and time cursors use UTC ISO Z with
six fractional digits, preserving database microseconds. `q` is a literal
substring (maximum 200 characters, no NUL bytes); all pattern metacharacters
(including `*`, `%`, `_`, and backslash) are literal and regex-escaped for a
case-insensitive substring predicate. No raw text is put in audit. Project/task
missing, archived, or foreign reads have identical 404s.

Ordering: projects by `id` ASC; states by `sequence`/`id` ASC; tasks and comments
ascending `updated_at`/`id`; activity ascending `created_at`/`id`; attendance and
weekly reports by `user_id` ASC; time approvals, candidates, positions,
onboarders, leads, status drafts, briefings, content drafts, and research posts
by `id` DESC. Each cursor includes version, resource, filters/fields/page size,
context, and ordering tuple; changing the query invalidates it. It never grants
authorization. Concurrent edits are best-effort, not a snapshot: deduplicate ids
and use overlapping `since` windows. A task's `updated_at` does not cover child
edits; poll comments/activity/detail separately.

Text fields default to 1,500 Unicode characters. Endpoints supporting `full=1`
(`/tasks/{id}`, `/recruiting/candidates`, `/pm/status-drafts`, `/ceo/briefings`,
`/marketing/content-drafts`, `/research/posts`) allow 16,000; `trunc` signals
remaining truncation. Structured JSONB fields (`candidates` skills/experience/education/certifications/languages,
`status_drafts.stats`, `briefings.stats`, `content_drafts.outputs`, and parsed
`weekly_reports` JSON strings) pass through recursive sanitization (`cleanJson`,
max depth 6, max nodes 200) stripping HTML tags and bounding strings. Task
links/assignees are capped at 100 with separate truncation flags; link pairs are
only stored `http(s)` URLs with no embedded credentials and are never fetched.
Deleted comments keep parent/timestamps but have blank bodies. History `from`/`to`
only expose validated numeric state/assignee identifiers.

Strong ETags cover the selected representation, path, sorted query, and
truncation flags, not the request id. Send `If-None-Match` to get an empty 304
when unchanged. Authorization runs before comparison; 304 still consumes rate
and audit. `If-None-Match: *` matches any authorized representation; weak `W/`
tags never match (a full 200 is returned). Responses use
`Cache-Control: private, no-store` and `Vary: Authorization`: callers may manage
tags explicitly, but must not use a shared cache. There are no CORS headers.
HEAD/OPTIONS/unsupported methods return audited 405 (`Allow: GET`) and no data.

## Failure policy and retention

Default 120 GETs/minute/key includes `/me` and 304. The private atomic
`read:minute` counter gives 429 plus `Retry-After`. Auth storage, counters,
last-used metadata, live visibility queries, or required audit failure gives
generic 503, never privileged data. Required audit is awaited before the body is
released. Database outage cannot guarantee durable audit; only sanitized
request-id/error-code metadata is emitted operationally. No database messages or
stacks reach callers.

## KPI & Timesheet Endpoints (`portal:read`)

- `GET /api/bot/v1/timesheets?start=YYYY-MM-DD&end=YYYY-MM-DD[&user_id=N]` returns
  paginated clock-in and clock-out sessions (`clocked_in_at`, `clocked_out_at`,
  `duration_seconds`, `overtime_seconds`, `edited_by_name`, `edited_at`) plus
  user schedule metadata (`schedule_pht_start`, `schedule_pht_end`,
  `approved_hours_per_week`, `start_date`) scoped by reporting-tree visibility
  (max 62-day window).
- `GET /api/bot/v1/kpi/snapshot?start=YYYY-MM-DD&end=YYYY-MM-DD[&projects=1,2][&user_ids=1,2]`
  returns one compact read-only snapshot combining visible `members`,
  `attendance_weeks` (`records` + approved `overtime_grants`), `timesheets`,
  `projects` (with `states`), and open + window-active `tasks` (including
  `original_due`, `completed_at`, `parent_id`, `assignees`, safe `links`,
  non-assignee `send_backs`, and up to 5 `latest_comments` per task). Both
  endpoints exclude pay rates, payment details, dates of birth, personal emails,
  Drive URLs, and credentials.
- `GET /api/bot/v1/tasks` also returns `parent_id`, `created_at`, and
  `completed_at` by default, and accepts opt-in `assignees` inside `fields=`.
  `GET /api/bot/v1/tasks/{id}/activity` exposes `target_date:YYYY-MM-DD` on
  `edited` events alongside approved numeric identifiers.

Example:

```sh
curl -H "Authorization: Bearer <credential>" \
  "https://portal.romega-solutions.com/api/bot/v1/kpi/snapshot?start=2026-12-01&end=2026-12-10"
```

The maintainer owns manual retention: run explicit `cleanup` periodically to
remove rate windows older than two days and audit older than 90 days. This
command is never run automatically by tests or a remote scheduler. Audit is
service-role-only and contains bounded key metadata, request id, method, route
pattern, optional numeric task id, status/code, duration, and trusted platform
IP. Unknown credentials have null key metadata; generic forwarded IP headers
are ignored. Audit has no headers, bodies, query strings, hashes, tokens, or
business text. Labels and IPs remain sensitive private metadata.

## Local validation

`npm ci`, `npm test`, `npm run lint`, `npm run build` (runs `next build --webpack`),
then `npx tsc --noEmit`. Default tests mock Supabase and never contact any
database. The migration suite is opt-in via `BOT_API_LOCAL_TEST_DATABASE_URL`
(test harness only, not app configuration). Only literal localhost/loopback
hosts and a database name ending `_bot_api_disposable` are accepted; the harness
also checks the server address. It creates minimal synthetic prerequisites,
applies/reapplies/rolls back and reapplies the migration, tests
ACLs/lifecycle/concurrency, then removes its tables. **Use a new dedicated
disposable local database only.** No default URL, no production credentials, no
data export, and no remote application/rollback.
