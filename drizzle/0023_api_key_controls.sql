-- Additive Release 3A API key security & lifecycle controls.
-- Preserves drizzle/0021_bot_api_keys.sql and drizzle/0022_user_scoped_api_keys.sql unmodified.
BEGIN;

ALTER TABLE public.api_keys
  ADD COLUMN IF NOT EXISTS allowed_ips text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS allowed_domains text[] NOT NULL DEFAULT '{}'::text[],
  ADD COLUMN IF NOT EXISTS rotation_mode text,
  ADD COLUMN IF NOT EXISTS expiry_reminded_at timestamptz;

ALTER TABLE public.api_keys
  DROP CONSTRAINT IF EXISTS api_keys_allowed_ips_check,
  DROP CONSTRAINT IF EXISTS api_keys_allowed_domains_check,
  DROP CONSTRAINT IF EXISTS api_keys_rotation_mode_check;

ALTER TABLE public.api_keys
  ADD CONSTRAINT api_keys_allowed_ips_check
    CHECK (array_position(allowed_ips, NULL) IS NULL AND coalesce(array_ndims(allowed_ips), 1) = 1 AND cardinality(allowed_ips) <= 50),
  ADD CONSTRAINT api_keys_allowed_domains_check
    CHECK (array_position(allowed_domains, NULL) IS NULL AND coalesce(array_ndims(allowed_domains), 1) = 1 AND cardinality(allowed_domains) <= 50),
  ADD CONSTRAINT api_keys_rotation_mode_check
    CHECK (rotation_mode IS NULL OR rotation_mode IN ('graceful', 'instant'));

ALTER TABLE public.api_audit_log
  ADD COLUMN IF NOT EXISTS user_id integer REFERENCES public.users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS key_scopes text[],
  ADD COLUMN IF NOT EXISTS country text,
  ADD COLUMN IF NOT EXISTS region text,
  ADD COLUMN IF NOT EXISTS outcome text,
  ADD COLUMN IF NOT EXISTS user_agent text;

ALTER TABLE public.api_audit_log
  DROP CONSTRAINT IF EXISTS api_audit_log_outcome_check;

ALTER TABLE public.api_audit_log
  ADD CONSTRAINT api_audit_log_outcome_check
    CHECK (outcome IS NULL OR outcome IN ('allowed', 'geo_blocked', 'scope_denied', 'rate_limited', 'revoked', 'unauthorized', 'error'));

CREATE INDEX IF NOT EXISTS api_audit_log_user_created_idx
  ON public.api_audit_log(user_id, created_at DESC);

CREATE INDEX IF NOT EXISTS api_audit_log_outcome_created_idx
  ON public.api_audit_log(outcome, created_at DESC);

-- Internal lifecycle enforcement: custom 1-365 day expiration, instant vs graceful rotation,
-- and active key cap enforcement for portal:read keys.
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
      OR NEW.created_at IS DISTINCT FROM OLD.created_at
      OR NEW.rotation_mode IS DISTINCT FROM OLD.rotation_mode THEN
      RAISE EXCEPTION 'Credential lifecycle update forbidden';
    END IF;
    RETURN NEW;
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
