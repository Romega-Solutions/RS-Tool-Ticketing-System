-- [SPEC-portal-api-phase2 -> BR-005 -> FR-001 -> FR-002 -> FR-003]
-- Additive user-scoped API key schema and lifecycle enforcement.
-- Preserves drizzle/0021_bot_api_keys.sql unmodified and leaves tasks:read bot keys intact.
BEGIN;

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS api_access_enabled boolean NOT NULL DEFAULT true;

ALTER TABLE public.api_keys
  ADD COLUMN IF NOT EXISTS user_id integer REFERENCES public.users(id) ON DELETE CASCADE;

CREATE INDEX IF NOT EXISTS api_keys_user_created_idx
  ON public.api_keys(user_id, created_at DESC);

DO $constraints$
DECLARE
  con_name text;
BEGIN
  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    WHERE c.conrelid = 'public.api_keys'::regclass
      AND c.contype = 'c'
      AND EXISTS (
        SELECT 1
        FROM unnest(c.conkey) AS k(attnum)
        JOIN pg_attribute a
          ON a.attrelid = c.conrelid
         AND a.attnum = k.attnum
        WHERE a.attname IN ('scopes', 'project_ids', 'user_id')
      )
  LOOP
    EXECUTE format('ALTER TABLE public.api_keys DROP CONSTRAINT IF EXISTS %I', con_name);
  END LOOP;
END $constraints$;

ALTER TABLE public.api_keys
  DROP CONSTRAINT IF EXISTS api_keys_scopes_check,
  DROP CONSTRAINT IF EXISTS api_keys_project_ids_check,
  DROP CONSTRAINT IF EXISTS api_keys_mode_binding_check;

ALTER TABLE public.api_keys
  ADD CONSTRAINT api_keys_scopes_check
    CHECK (scopes = ARRAY['tasks:read']::text[] OR scopes = ARRAY['portal:read']::text[]),
  ADD CONSTRAINT api_keys_project_ids_check
    CHECK (array_position(project_ids, NULL) IS NULL AND coalesce(array_ndims(project_ids), 1) = 1 AND 0 < ALL(project_ids)),
  ADD CONSTRAINT api_keys_mode_binding_check
    CHECK (
      (scopes = ARRAY['tasks:read']::text[] AND user_id IS NULL AND cardinality(project_ids) > 0)
      OR
      (scopes = ARRAY['portal:read']::text[] AND user_id IS NOT NULL AND project_ids = '{}'::integer[])
    );

-- Internal lifecycle enforcement for both tasks:read and portal:read keys.
CREATE OR REPLACE FUNCTION public.api_key_lifecycle_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $lifecycle$
DECLARE
  predecessor public.api_keys%ROWTYPE;
  active_count integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.expires_at > OLD.expires_at
      OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL)
      OR NEW.key_hash IS DISTINCT FROM OLD.key_hash
      OR NEW.key_prefix IS DISTINCT FROM OLD.key_prefix
      OR NEW.rotated_from_id IS DISTINCT FROM OLD.rotated_from_id
      OR NEW.user_id IS DISTINCT FROM OLD.user_id
      OR NEW.scopes IS DISTINCT FROM OLD.scopes
      OR NEW.project_ids IS DISTINCT FROM OLD.project_ids
      OR NEW.created_by IS DISTINCT FROM OLD.created_by
      OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Credential lifecycle update forbidden';
    END IF;
    RETURN NEW;
  END IF;

  NEW.expires_at := now() + interval '90 days';
  NEW.created_at := now();

  IF NEW.rotated_from_id IS NOT NULL THEN
    SELECT * INTO predecessor FROM public.api_keys WHERE id = NEW.rotated_from_id FOR UPDATE;
    IF NOT FOUND
      OR predecessor.revoked_at IS NOT NULL
      OR predecessor.expires_at <= now()
      OR NOT (predecessor.scopes = ARRAY['tasks:read']::text[] OR predecessor.scopes = ARRAY['portal:read']::text[]) THEN
      RAISE EXCEPTION 'Predecessor unavailable';
    END IF;
    IF EXISTS (
      SELECT 1 FROM public.api_keys
      WHERE rotated_from_id = predecessor.id AND revoked_at IS NULL
    ) THEN
      RAISE EXCEPTION 'Predecessor already has a live successor';
    END IF;
    NEW.scopes := predecessor.scopes;
    NEW.user_id := predecessor.user_id;
    NEW.project_ids := predecessor.project_ids;
    NEW.rate_read_per_min := predecessor.rate_read_per_min;
    NEW.label := predecessor.label;
    UPDATE public.api_keys
      SET expires_at = LEAST(expires_at, now() + interval '24 hours')
      WHERE id = predecessor.id;
  END IF;

  IF NEW.scopes = ARRAY['portal:read']::text[] THEN
    IF NEW.user_id IS NULL OR NOT EXISTS (
      SELECT 1
      FROM public.users u
      WHERE u.id = NEW.user_id
        AND u.is_active = 1
        AND u.api_access_enabled = true
    ) THEN
      RAISE EXCEPTION 'User ineligible for API key issuance';
    END IF;

    PERFORM pg_catalog.pg_advisory_xact_lock(20260022, NEW.user_id);

    SELECT count(*)::integer INTO active_count
    FROM public.api_keys k
    WHERE k.user_id = NEW.user_id
      AND k.revoked_at IS NULL
      AND k.expires_at > now()
      AND NOT EXISTS (
        SELECT 1
        FROM public.api_keys s
        WHERE s.rotated_from_id = k.id
          AND s.revoked_at IS NULL
          AND s.expires_at > now()
      )
      AND (NEW.rotated_from_id IS NULL OR k.id <> NEW.rotated_from_id);

    IF active_count >= 5 THEN
      RAISE EXCEPTION 'Active API key limit reached';
    END IF;
  END IF;

  RETURN NEW;
END $lifecycle$;

DROP TRIGGER IF EXISTS api_key_lifecycle ON public.api_keys;
CREATE TRIGGER api_key_lifecycle
  BEFORE INSERT OR UPDATE ON public.api_keys
  FOR EACH ROW EXECUTE FUNCTION public.api_key_lifecycle_trigger();

ALTER TABLE public.api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.api_audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.api_rate_counters ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON FUNCTION public.api_key_lifecycle_trigger() FROM PUBLIC, anon, authenticated, service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
