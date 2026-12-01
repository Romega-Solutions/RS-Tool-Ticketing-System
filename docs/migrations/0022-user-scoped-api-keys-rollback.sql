-- WARNING: permanently removes all user-scoped portal:read API keys and their api_rate_counters rows
-- (api_rate_counters cascades on api_keys delete). Existing api_audit_log rows are preserved with
-- key_id set to NULL while retaining key_prefix and bot_label. Static tasks:read bot keys remain untouched.
-- Never run automatically against a shared environment without prior approval.
BEGIN;

DELETE FROM public.api_keys
WHERE scopes = ARRAY['portal:read']::text[] OR user_id IS NOT NULL;

DROP INDEX IF EXISTS public.api_keys_user_created_idx;

ALTER TABLE public.api_keys
  DROP CONSTRAINT IF EXISTS api_keys_mode_binding_check,
  DROP CONSTRAINT IF EXISTS api_keys_scopes_check,
  DROP CONSTRAINT IF EXISTS api_keys_project_ids_check;

ALTER TABLE public.api_keys
  ADD CONSTRAINT api_keys_scopes_check
    CHECK (scopes = ARRAY['tasks:read']::text[]),
  ADD CONSTRAINT api_keys_project_ids_check
    CHECK (array_position(project_ids, NULL) IS NULL AND coalesce(array_ndims(project_ids), 1) = 1 AND 0 < ALL(project_ids));

CREATE OR REPLACE FUNCTION public.api_key_lifecycle_trigger()
RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $lifecycle$
DECLARE predecessor public.api_keys%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.expires_at > OLD.expires_at
      OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL)
      OR NEW.key_hash IS DISTINCT FROM OLD.key_hash
      OR NEW.key_prefix IS DISTINCT FROM OLD.key_prefix
      OR NEW.rotated_from_id IS DISTINCT FROM OLD.rotated_from_id THEN
      RAISE EXCEPTION 'Credential lifecycle update forbidden';
    END IF;
    RETURN NEW;
  END IF;
  NEW.expires_at := now() + interval '90 days';
  NEW.created_at := now();
  IF NEW.rotated_from_id IS NOT NULL THEN
    SELECT * INTO predecessor FROM public.api_keys WHERE id = NEW.rotated_from_id FOR UPDATE;
    IF NOT FOUND OR predecessor.revoked_at IS NOT NULL OR predecessor.expires_at <= now()
      OR predecessor.scopes <> ARRAY['tasks:read']::text[] THEN
      RAISE EXCEPTION 'Predecessor unavailable';
    END IF;
    IF EXISTS (SELECT 1 FROM public.api_keys WHERE rotated_from_id = predecessor.id AND revoked_at IS NULL) THEN
      RAISE EXCEPTION 'Predecessor already has a live successor';
    END IF;
    NEW.scopes := ARRAY['tasks:read']::text[];
    NEW.project_ids := predecessor.project_ids;
    NEW.rate_read_per_min := predecessor.rate_read_per_min;
    NEW.label := predecessor.label;
    UPDATE public.api_keys SET expires_at = LEAST(expires_at, now() + interval '24 hours') WHERE id = predecessor.id;
  END IF;
  RETURN NEW;
END $lifecycle$;

REVOKE ALL ON FUNCTION public.api_key_lifecycle_trigger() FROM PUBLIC, anon, authenticated, service_role;

ALTER TABLE public.api_keys
  DROP COLUMN IF EXISTS user_id;

ALTER TABLE public.users
  DROP COLUMN IF EXISTS api_access_enabled;

NOTIFY pgrst, 'reload schema';

COMMIT;
