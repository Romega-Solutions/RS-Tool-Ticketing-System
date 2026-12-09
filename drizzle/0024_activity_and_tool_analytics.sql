-- Additive server-only activity & tool utilization telemetry tables.
-- Hand-authored, idempotent. Apply via scripts/apply-migration.ts.
BEGIN;

CREATE TABLE IF NOT EXISTS public.user_session_events (
  id bigserial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  event_type text NOT NULL CHECK (event_type IN ('login', 'logout')),
  ip text,
  country text,
  region text,
  city text,
  device_type text NOT NULL DEFAULT 'unknown' CHECK (device_type IN ('desktop', 'mobile', 'tablet', 'unknown')),
  browser text,
  os text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS user_session_events_created_idx
  ON public.user_session_events (created_at DESC);

CREATE INDEX IF NOT EXISTS user_session_events_user_created_idx
  ON public.user_session_events (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS public.tool_usage_events (
  id bigserial PRIMARY KEY,
  user_id integer NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  tool_key text NOT NULL CHECK (length(tool_key) BETWEEN 1 AND 64),
  path text NOT NULL CHECK (length(path) BETWEEN 1 AND 255),
  device_type text NOT NULL DEFAULT 'unknown' CHECK (device_type IN ('desktop', 'mobile', 'tablet', 'unknown')),
  window_bucket timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT tool_usage_events_user_tool_window_uniq UNIQUE (user_id, tool_key, window_bucket)
);

CREATE INDEX IF NOT EXISTS tool_usage_events_created_idx
  ON public.tool_usage_events (created_at DESC);

CREATE INDEX IF NOT EXISTS tool_usage_events_tool_created_idx
  ON public.tool_usage_events (tool_key, created_at DESC);

CREATE INDEX IF NOT EXISTS tool_usage_events_user_created_idx
  ON public.tool_usage_events (user_id, created_at DESC);

ALTER TABLE public.user_session_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tool_usage_events ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.user_session_events, public.tool_usage_events FROM PUBLIC, anon, authenticated;
REVOKE ALL ON SEQUENCE public.user_session_events_id_seq, public.tool_usage_events_id_seq FROM PUBLIC, anon, authenticated;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.user_session_events, public.tool_usage_events TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.user_session_events_id_seq, public.tool_usage_events_id_seq TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;
