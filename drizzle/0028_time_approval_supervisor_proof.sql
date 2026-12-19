-- Optional supervisor verification proof attachment on timesheet_edit_requests.
-- Hand-authored, additive, idempotent. Apply via scripts/apply-migration.ts or Supabase MCP.
BEGIN;

ALTER TABLE public.timesheet_edit_requests
  ADD COLUMN IF NOT EXISTS supervisor_document_path text,
  ADD COLUMN IF NOT EXISTS supervisor_document_name text;

NOTIFY pgrst, 'reload schema';

COMMIT;
