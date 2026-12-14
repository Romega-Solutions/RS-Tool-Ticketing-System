-- Clock-in and clock-out IP/geo/device/browser telemetry plus close source metadata.
-- Hand-authored, additive, idempotent. Apply via scripts/apply-migration.ts or Supabase MCP.
BEGIN;

ALTER TABLE public.timesheets
  ADD COLUMN IF NOT EXISTS clock_in_ip text,
  ADD COLUMN IF NOT EXISTS clock_in_country text,
  ADD COLUMN IF NOT EXISTS clock_in_region text,
  ADD COLUMN IF NOT EXISTS clock_in_city text,
  ADD COLUMN IF NOT EXISTS clock_in_device_type text,
  ADD COLUMN IF NOT EXISTS clock_in_browser text,
  ADD COLUMN IF NOT EXISTS clock_in_os text,
  ADD COLUMN IF NOT EXISTS clock_out_ip text,
  ADD COLUMN IF NOT EXISTS clock_out_country text,
  ADD COLUMN IF NOT EXISTS clock_out_region text,
  ADD COLUMN IF NOT EXISTS clock_out_city text,
  ADD COLUMN IF NOT EXISTS clock_out_device_type text,
  ADD COLUMN IF NOT EXISTS clock_out_browser text,
  ADD COLUMN IF NOT EXISTS clock_out_os text,
  ADD COLUMN IF NOT EXISTS clock_out_source text,
  ADD COLUMN IF NOT EXISTS clock_out_actor_id integer REFERENCES public.users(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'timesheets_clock_out_source_check'
      AND conrelid = 'public.timesheets'::regclass
  ) THEN
    ALTER TABLE public.timesheets
      ADD CONSTRAINT timesheets_clock_out_source_check
      CHECK (clock_out_source IS NULL OR clock_out_source IN ('user', 'auto', 'admin'));
  END IF;
END $$;

NOTIFY pgrst, 'reload schema';

COMMIT;
