-- Read-only verification script for drizzle/0022_user_scoped_api_keys.sql.
-- Executes zero writes and returns structured verification checks.

-- 1. Verify users.api_access_enabled and api_keys.user_id column types, nullability, and defaults.
SELECT
  table_name,
  column_name,
  data_type,
  is_nullable,
  column_default
FROM information_schema.columns
WHERE table_schema = 'public'
  AND (
    (table_name = 'users' AND column_name = 'api_access_enabled')
    OR (table_name = 'api_keys' AND column_name = 'user_id')
  )
ORDER BY table_name, ordinal_position;

-- 2. Verify api_keys_user_created_idx exists.
SELECT
  schemaname,
  tablename,
  indexname,
  indexdef
FROM pg_indexes
WHERE schemaname = 'public'
  AND tablename = 'api_keys'
  AND indexname = 'api_keys_user_created_idx';

-- 3. Verify all expected CHECK constraints on public.api_keys.
SELECT
  conname,
  pg_get_constraintdef(oid) AS definition
FROM pg_constraint
WHERE conrelid = 'public.api_keys'::regclass
  AND contype = 'c'
ORDER BY conname;

-- 4. Verify api_key_lifecycle_trigger() is SECURITY INVOKER with search_path=pg_catalog.
SELECT
  p.proname,
  NOT p.prosecdef AS is_security_invoker,
  p.proconfig
FROM pg_proc p
JOIN pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname = 'public'
  AND p.proname = 'api_key_lifecycle_trigger';

-- 5. Verify RLS enabled and zero policies on the 3 bot API tables.
SELECT
  c.relname AS table_name,
  c.relrowsecurity AS rls_enabled,
  (SELECT count(*)::integer FROM pg_policy pol WHERE pol.polrelid = c.oid) AS policy_count
FROM pg_class c
WHERE c.oid IN (
  'public.api_keys'::regclass,
  'public.api_audit_log'::regclass,
  'public.api_rate_counters'::regclass
)
ORDER BY c.relname;

-- 6. Verify anon and authenticated have zero privileges across bot API tables, sequences, views, and functions.
SELECT
  r.rolname,
  'table' AS object_type,
  t.obj AS object_name,
  has_table_privilege(r.rolname, t.obj, 'SELECT')
    OR has_table_privilege(r.rolname, t.obj, 'INSERT')
    OR has_table_privilege(r.rolname, t.obj, 'UPDATE')
    OR has_table_privilege(r.rolname, t.obj, 'DELETE') AS has_any_priv
FROM (VALUES ('anon'), ('authenticated')) AS r(rolname)
CROSS JOIN (
  VALUES
    ('public.api_keys'),
    ('public.api_audit_log'),
    ('public.api_rate_counters'),
    ('public.bot_api_work_items'),
    ('public.bot_api_work_item_comments'),
    ('public.bot_api_work_item_activity')
) AS t(obj)
UNION ALL
SELECT
  r.rolname,
  'sequence' AS object_type,
  s.obj AS object_name,
  has_sequence_privilege(r.rolname, s.obj, 'USAGE')
    OR has_sequence_privilege(r.rolname, s.obj, 'SELECT')
    OR has_sequence_privilege(r.rolname, s.obj, 'UPDATE') AS has_any_priv
FROM (VALUES ('anon'), ('authenticated')) AS r(rolname)
CROSS JOIN (
  VALUES
    ('public.api_keys_id_seq'),
    ('public.api_audit_log_id_seq')
) AS s(obj)
UNION ALL
SELECT
  r.rolname,
  'function' AS object_type,
  f.obj AS object_name,
  has_function_privilege(r.rolname, f.obj, 'EXECUTE') AS has_any_priv
FROM (VALUES ('anon'), ('authenticated')) AS r(rolname)
CROSS JOIN (
  VALUES
    ('public.api_rate_hit(bigint,text,timestamptz)'),
    ('public.api_key_lifecycle_trigger()')
) AS f(obj)
ORDER BY rolname, object_type, object_name;

-- 7. Verify zero existing api_keys rows violate api_keys_mode_binding_check.
SELECT count(*)::integer AS invalid_binding_rows
FROM public.api_keys
WHERE NOT (
  (scopes = ARRAY['tasks:read']::text[] AND user_id IS NULL AND cardinality(project_ids) > 0)
  OR
  (scopes = ARRAY['portal:read']::text[] AND user_id IS NOT NULL AND project_ids = '{}'::integer[])
);
