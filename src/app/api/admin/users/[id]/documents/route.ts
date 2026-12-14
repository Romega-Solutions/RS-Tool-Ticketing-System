import { NextResponse } from 'next/server';
import { z } from 'zod';
import { route, requireAdmin, parseBody, badRequest, notFound } from '@/lib/api';
import { createAdminClient } from '@/lib/supabase/admin';
import { enforceRateLimit, keyByUser } from '@/lib/rate-limit';
import { checkUploadFile } from '@/lib/direct-upload';
import {
  assertPathNotRecorded,
  createUserDocumentUploadUrl,
  isIssuedUserDocumentPath,
  verifyDirectUpload,
  verifyUploadCheck,
} from '@/lib/storage';
import { recordAudit } from '@/lib/audit';

export const runtime = 'nodejs';

async function userIdFrom(params: Promise<{ id: string }>): Promise<number> {
  const userId = Number((await params).id);
  if (!Number.isInteger(userId) || userId <= 0) throw badRequest('Invalid user id');
  return userId;
}

const prepareSchema = z.object({
  action:   z.literal('prepare'),
  fileName: z.string().trim().min(1).max(255),
  size:     z.number().int().positive(),
  type:     z.string().max(128).default(''),
});

const recordSchema = z.object({
  action:   z.literal('record'),
  path:     z.string().trim().min(1).max(512),
  fileName: z.string().trim().min(1).max(255),
  size:     z.number().int().positive(),
  type:     z.string().max(128),
  check:    z.string().min(1).max(256),
});

const postBodySchema = z.discriminatedUnion('action', [prepareSchema, recordSchema]);

export const GET = route(async (_req: Request, { params }: { params: Promise<{ id: string }> }) => {
  await requireAdmin();
  const userId = await userIdFrom(params);
  const admin = createAdminClient();
  const { data, error } = await admin
    .from('user_documents')
    .select('id, user_id, file_name, mime_type, size_bytes, created_at')
    .eq('user_id', userId)
    .order('created_at', { ascending: false });
  if (error) throw new Error(error.message);

  const documents = (data ?? []).map((row: Record<string, unknown>) => ({
    id:        Number(row.id),
    userId:    Number(row.user_id),
    fileName:  String(row.file_name),
    mimeType:  String(row.mime_type),
    sizeBytes: Number(row.size_bytes),
    createdAt: String(row.created_at),
  }));

  return NextResponse.json({ documents });
});

export const POST = route(async (req: Request, { params }: { params: Promise<{ id: string }> }) => {
  const session = await requireAdmin();
  await enforceRateLimit({ key: keyByUser('admin-users-write', session.id), limit: 30, windowSeconds: 60 });
  const userId = await userIdFrom(params);

  const admin = createAdminClient();
  const { data: userRow, error: userErr } = await admin
    .from('users')
    .select('id')
    .eq('id', userId)
    .maybeSingle();
  if (userErr) throw new Error(userErr.message);
  if (!userRow) throw notFound('User not found');

  const body = await parseBody(req, postBodySchema);

  if (body.action === 'prepare') {
    const check = checkUploadFile({ name: body.fileName, size: body.size, type: body.type }, 'user_document');
    if (!check.ok) throw badRequest(check.error);

    const ticket = await createUserDocumentUploadUrl({
      targetUserId: userId,
      fileName:     body.fileName,
      extension:    check.extension,
      actorId:      session.id,
    });
    return NextResponse.json({ ticket });
  }

  // Record step: verify path ownership, HMAC check, dedupe, and stored object metadata.
  if (!isIssuedUserDocumentPath(body.path, userId)) {
    throw badRequest('Invalid document path');
  }
  try {
    verifyUploadCheck(body.check, {
      path:     body.path,
      recordId: userId,
      kind:     'user_document',
      userId:   session.id,
    });
  } catch (err) {
    throw badRequest(err instanceof Error ? err.message : 'Upload verification failed');
  }

  await assertPathNotRecorded('user_documents', body.path);
  let verified: { path: string; mimeType: string; sizeBytes: number };
  try {
    verified = await verifyDirectUpload('user_document', {
      path:     body.path,
      fileName: body.fileName,
      size:     body.size,
      type:     body.type,
      check:    body.check,
    });
  } catch (err) {
    throw badRequest(err instanceof Error ? err.message : 'Uploaded file could not be verified');
  }

  const { data: inserted, error: insertErr } = await admin
    .from('user_documents')
    .insert({
      user_id:      userId,
      file_name:    body.fileName,
      storage_path: verified.path,
      mime_type:    verified.mimeType,
      size_bytes:   verified.sizeBytes,
      uploaded_by:  session.id,
    })
    .select('id, user_id, file_name, mime_type, size_bytes, created_at')
    .single();
  if (insertErr || !inserted) throw new Error(insertErr?.message ?? 'Failed to record document');

  await recordAudit({
    actorId:      session.id,
    action:       'user.document_uploaded',
    targetUserId: userId,
    details:      { documentId: inserted.id, fileName: inserted.file_name },
  });

  return NextResponse.json(
    {
      document: {
        id:        Number(inserted.id),
        userId:    Number(inserted.user_id),
        fileName:  String(inserted.file_name),
        mimeType:  String(inserted.mime_type),
        sizeBytes: Number(inserted.size_bytes),
        createdAt: String(inserted.created_at),
      },
    },
    { status: 201 },
  );
});
