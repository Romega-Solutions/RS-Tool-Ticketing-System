-- ─────────────────────────────────────────────────────────────────────────────
-- user-documents storage bucket — uploaded personnel documents (IDs, contracts)
-- ─────────────────────────────────────────────────────────────────────────────
-- PRIVATE bucket: admins download via short-lived signed URLs and upload via
-- one-time signed direct-upload URLs. Metadata lives in public.user_documents
-- (drizzle/0026_user_management_revamp.sql). 25 MB cap, PDF/images/DOCX.
--
-- Idempotent. Apply with:
--   npx tsx --env-file=.env scripts/apply-migration.ts docs/migrations/add-user-documents-bucket.sql
-- ─────────────────────────────────────────────────────────────────────────────
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'user-documents',
  'user-documents',
  false,
  26214400,
  ARRAY[
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'image/heic',
    'image/heif'
  ]
)
ON CONFLICT (id) DO NOTHING;
