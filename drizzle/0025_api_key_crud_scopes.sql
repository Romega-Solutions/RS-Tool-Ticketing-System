-- Additive Release 3B project-scoped CRUD API key scopes, write rate limits, and idempotency storage.
-- Preserves drizzle/0021..0024 unmodified.
BEGIN;

ALTER TABLE public.api_keys
  ADD COLUMN IF NOT EXISTS rate_write_per_min integer NOT NULL DEFAULT 30;

ALTER TABLE public.api_keys
  DROP CONSTRAINT IF EXISTS api_keys_scopes_check,
  DROP CONSTRAINT IF EXISTS api_keys_mode_binding_check,
  DROP CONSTRAINT IF EXISTS api_keys_rate_write_per_min_check;

ALTER TABLE public.api_keys
  ADD CONSTRAINT api_keys_scopes_check
    CHECK (
      scopes = ARRAY['tasks:read']::text[]
      OR (
        array_position(scopes, NULL) IS NULL
        AND coalesce(array_ndims(scopes), 1) = 1
        AND cardinality(scopes) BETWEEN 1 AND 4
        AND scopes <@ ARRAY['portal:read', 'portal:create', 'portal:update', 'portal:delete']::text[]
      )
    ),
  ADD CONSTRAINT api_keys_mode_binding_check
    CHECK (
      (scopes = ARRAY['tasks:read']::text[] AND user_id IS NULL AND cardinality(project_ids) > 0)
      OR
      (scopes <@ ARRAY['portal:read', 'portal:create', 'portal:update', 'portal:delete']::text[] AND cardinality(scopes) >= 1 AND user_id IS NOT NULL)
    ),
  ADD CONSTRAINT api_keys_rate_write_per_min_check
    CHECK (rate_write_per_min > 0);

DO $rate_constraints$
DECLARE
  con_name text;
BEGIN
  FOR con_name IN
    SELECT c.conname
    FROM pg_constraint c
    WHERE c.conrelid = 'public.api_rate_counters'::regclass
      AND c.contype = 'c'
      AND EXISTS (
        SELECT 1
        FROM unnest(c.conkey) AS k(attnum)
        JOIN pg_attribute a
          ON a.attrelid = c.conrelid
         AND a.attnum = k.attnum
        WHERE a.attname = 'bucket'
      )
  LOOP
    EXECUTE format('ALTER TABLE public.api_rate_counters DROP CONSTRAINT IF EXISTS %I', con_name);
  END LOOP;
END $rate_constraints$;

ALTER TABLE public.api_rate_counters
  DROP CONSTRAINT IF EXISTS api_rate_counters_bucket_check;

ALTER TABLE public.api_rate_counters
  ADD CONSTRAINT api_rate_counters_bucket_check
    CHECK (bucket IN ('read:minute', 'write:minute'));

CREATE TABLE IF NOT EXISTS public.api_idempotency_keys (
  key_id bigint NOT NULL REFERENCES public.api_keys(id) ON DELETE CASCADE,
  method text NOT NULL CHECK (method IN ('POST')),
  route text NOT NULL CHECK (length(route) BETWEEN 1 AND 255),
  idempotency_key text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  request_hash text NOT NULL CHECK (request_hash ~ '^[a-f0-9]{64}$'),
  status smallint NOT NULL,
  response_body jsonb NOT NULL,
  resource_id integer,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '24 hours'),
  PRIMARY KEY (key_id, method, route, idempotency_key)
);

CREATE INDEX IF NOT EXISTS api_idempotency_keys_expires_idx
  ON public.api_idempotency_keys(expires_at);

ALTER TABLE public.api_idempotency_keys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.api_idempotency_keys FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.api_idempotency_keys TO service_role;

-- Internal lifecycle enforcement: custom 1-365 day expiration, instant vs graceful rotation,
-- CRUD portal scopes, project-pinned user keys, and active key cap enforcement.
CREATE OR REPLACE FUNCTION public.api_key_lifecycle_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $lifecycle$
DECLARE
  predecessor public.api_keys%ROWTYPE;
  active_count integer;
  distinct_scopes integer;
  distinct_projects integer;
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
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
      OR NEW.rotation_mode IS DISTINCT FROM OLD.rotation_mode
      OR NEW.rate_write_per_min IS DISTINCT FROM OLD.rate_write_per_min THEN
      RAISE EXCEPTION 'Credential lifecycle update forbidden';
    END IF;
    RETURN NEW;
  END IF;

  SELECT count(DISTINCT s)::integer INTO distinct_scopes
  FROM unnest(COALESCE(NEW.scopes, '{}'::text[])) AS s;
  IF distinct_scopes <> cardinality(COALESCE(NEW.scopes, '{}'::text[])) THEN
    RAISE EXCEPTION 'Duplicate scopes are not allowed';
  END IF;

  SELECT count(DISTINCT p)::integer INTO distinct_projects
  FROM unnest(COALESCE(NEW.project_ids, '{}'::integer[])) AS p;
  IF distinct_projects <> cardinality(COALESCE(NEW.project_ids, '{}'::integer[])) THEN
    RAISE EXCEPTION 'Duplicate project IDs are not allowed';
  END IF;

  NEW.created_at := now();
  IF NEW.expires_at IS NULL THEN
    NEW.expires_at := NEW.created_at + interval '90 days';
  END IF;

  IF NEW.expires_at < NEW.created_at + interval '1 day' - interval '1 minute'
    OR NEW.expires_at > NEW.created_at + interval '365 days' + interval '1 minute' THEN
    RAISE EXCEPTION 'API key expiration must be between 1 and 365 days from creation';
  END IF;

  IF NEW.rotated_from_id IS NOT NULL THEN
    SELECT * INTO predecessor FROM public.api_keys WHERE id = NEW.rotated_from_id FOR UPDATE;
    IF NOT FOUND
      OR predecessor.revoked_at IS NOT NULL
      OR predecessor.expires_at <= now()
      OR NOT (
        predecessor.scopes = ARRAY['tasks:read']::text[]
        OR (
          cardinality(predecessor.scopes) >= 1
          AND predecessor.scopes <@ ARRAY['portal:read', 'portal:create', 'portal:update', 'portal:delete']::text[]
        )
      ) THEN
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
    NEW.rate_write_per_min := predecessor.rate_write_per_min;
    NEW.label := predecessor.label;
    NEW.allowed_ips := predecessor.allowed_ips;
    NEW.allowed_domains := predecessor.allowed_domains;

    IF NEW.rotation_mode = 'instant' THEN
      UPDATE public.api_keys
        SET revoked_at = now(),
            revoked_by = COALESCE(NEW.created_by, predecessor.user_id),
            revoke_reason = 'Instant roll replacement'
        WHERE id = predecessor.id;
    ELSE
      NEW.rotation_mode := 'graceful';
      UPDATE public.api_keys
        SET expires_at = LEAST(expires_at, now() + interval '24 hours')
        WHERE id = predecessor.id;
    END IF;
  END IF;

  IF cardinality(COALESCE(NEW.scopes, '{}'::text[])) >= 1
    AND NEW.scopes <@ ARRAY['portal:read', 'portal:create', 'portal:update', 'portal:delete']::text[] THEN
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
