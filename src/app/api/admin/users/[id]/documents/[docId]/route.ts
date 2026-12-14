import { NextResponse } from 'next/server';
import { route, requireAdmin, badRequest, notFound } from '@/lib/api';
import { createAdminClient } from '@/lib/supabase/admin';
import { enforceRateLimit, keyByUser } from '@/lib/rate-limit';
import { removeUserDocument, signUserDocument } from '@/lib/storage';
import { recordAudit } from '@/lib/audit';

export const runtime = 'nodejs';

async function parseIds(params: Promise<{ id: string; docId: string }>): Promise<{ userId: number; docId: number }> {
  const { id, docId } = await params;
  const userId = Number(id);
  const documentId = Number(docId);
  if (!Number.isInteger(userId) || userId <= 0) throw badRequest('Invalid user id');
  if (!Number.isInteger(documentId) || documentId <= 0) throw badRequest('Invalid document id');
  return { userId, docId: documentId };
}

export const GET = route(async (_req: Request, { params }: { params: Promise<{ id: string; docId: string }> }) => {
  await requireAdmin();
  const { userId, docId } = await parseIds(params);
  const admin = createAdminClient();
  const { data: doc, error } = await admin
    .from('user_documents')
    .select('id, file_name, storage_path')
    .eq('id', docId)
    .eq('user_id', userId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!doc) throw notFound('Document not found');

  const url = await signUserDocument(String(doc.storage_path));
  if (!url) throw new Error('Could not generate download link');

  return NextResponse.json({ url, fileName: String(doc.file_name) });
});

export const DELETE = route(async (_req: Request, { params }: { params: Promise<{ id: string; docId: string }> }) => {
  const session = await requireAdmin();
  await enforceRateLimit({ key: keyByUser('admin-users-write', session.id), limit: 30, windowSeconds: 60 });
  const { userId, docId } = await parseIds(params);

  const admin = createAdminClient();
  const { data: doc, error: lookupErr } = await admin
    .from('user_documents')
    .select('id, file_name, storage_path')
    .eq('id', docId)
    .eq('user_id', userId)
    .maybeSingle();
  if (lookupErr) throw new Error(lookupErr.message);
  if (!doc) throw notFound('Document not found');

  const { error: delErr } = await admin
    .from('user_documents')
    .delete()
    .eq('id', docId)
    .eq('user_id', userId);
  if (delErr) throw new Error(delErr.message);

  await removeUserDocument(String(doc.storage_path));
  await recordAudit({
    actorId:      session.id,
    action:       'user.document_removed',
    targetUserId: userId,
    details:      { documentId: docId, fileName: String(doc.file_name) },
  });

  return NextResponse.json({ ok: true });
});
