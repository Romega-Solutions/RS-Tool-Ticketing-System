-- User Management UI/UX Revamp: location, indefinite/auto-renew end date, and user_documents.
-- Hand-authored, idempotent. Apply via scripts/apply-migration.ts.
BEGIN;

ALTER TABLE public.users
  ADD COLUMN IF NOT EXISTS location text,
  ADD COLUMN IF NOT EXISTS end_date_auto_renew boolean NOT NULL DEFAULT false;

CREATE TABLE IF NOT EXISTS public.user_documents (
  id serial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  file_name text NOT NULL CHECK (length(file_name) BETWEEN 1 AND 255),
  storage_path text NOT NULL UNIQUE,
  mime_type text NOT NULL,
  size_bytes integer NOT NULL CHECK (size_bytes > 0),
  uploaded_by integer REFERENCES public.users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS user_documents_user_idx
  ON public.user_documents (user_id, created_at DESC);

ALTER TABLE public.user_documents ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.user_documents FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.user_documents_id_seq FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_documents TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.user_documents_id_seq TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
