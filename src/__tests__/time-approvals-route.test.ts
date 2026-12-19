import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUser } from '@/lib/session';

// Server-side enforcement on POST /api/attendance/edit-requests: the note
// rules and the supervisor/admin/self checks hold even if the UI is bypassed.

const user = (overrides: Partial<SessionUser> = {}): SessionUser => ({
  id: 48, email: 'lead@example.com', name: 'Lead', username: 'lead', role: 'lead',
  team: 'Technical', jobTitle: null, isOnboarding: false, toolAccess: [], ...overrides,
});

function jsonReq(body: unknown) {
  return new Request('http://localhost/api/attendance/edit-requests', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

function mockDb(row: Record<string, unknown> | null) {
  const update = vi.fn(() => {
    const uChain: Record<string, unknown> = {};
    uChain.eq = vi.fn(() => uChain);
    uChain.is = vi.fn(() => uChain);
    uChain.select = vi.fn(async () => ({ data: [{ id: 7 }], error: null }));
    return uChain;
  });
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {};
    chain.select = vi.fn(() => chain);
    chain.eq = vi.fn(() => chain);
    chain.is = vi.fn(() => chain);
    chain.in = vi.fn(() => chain);
    chain.maybeSingle = vi.fn(async () => ({
      data: table === 'timesheet_edit_requests' ? row : null,
      error: null,
    }));
    chain.update = update;
    chain.then = (resolve: (v: { data: unknown; error: null }) => void) => resolve({ data: [], error: null });
    return chain;
  });
  vi.doMock('@/lib/supabase/admin', () => ({ createAdminClient: vi.fn(() => ({ from })) }));
  return { from, update };
}

const pendingRow = (over: Record<string, unknown> = {}) => ({
  id: 7, user_id: 65, date: '2026-10-09', status: 'pending', stage: 'supervisor', supervisor_id: 48,
  timesheet_id: 1, requested_clock_in: null, requested_clock_out: '2026-10-09T15:17:00.000Z', ...over,
});

async function sendReq(session: SessionUser, req: Request) {
  vi.doMock('@/lib/session', () => ({ getSession: vi.fn().mockResolvedValue(session) }));
  vi.doMock('@/lib/notifications', () => ({
    notifyTimeEditDecided: vi.fn(), notifyTimeEditForwarded: vi.fn(), notifyTimeEditRequested: vi.fn(),
  }));
  vi.doMock('@/lib/time-edit-emails', async () => ({
    ...(await vi.importActual<typeof import('@/lib/time-edit-emails')>('@/lib/time-edit-emails')),
    sendTimeEditEmail: vi.fn(),
    sendTimeEditEmailAfterResponse: vi.fn(),
  }));
  const { POST } = await import('@/app/api/attendance/edit-requests/route');
  return POST(req);
}

async function post(session: SessionUser, body: unknown) {
  return sendReq(session, jsonReq(body));
}

describe('time approval decisions (server-side rules)', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
  });

  it('rejects an approval with no note before reading the request', async () => {
    const { from } = mockDb(pendingRow());
    const res = await post(user(), { id: 7, action: 'approve' });
    expect(res.status).toBe(400);
    expect(from).not.toHaveBeenCalled();
  });

  it('rejects a decline with a blank reason', async () => {
    mockDb(pendingRow());
    const res = await post(user(), { id: 7, action: 'deny', comment: '   ' });
    expect(res.status).toBe(400);
  });

  it('blocks a lead who is not the recorded supervisor', async () => {
    const { update } = mockDb(pendingRow());
    const res = await post(user({ id: 99 }), { id: 7, action: 'approve', comment: 'ok', verifiedFootprint: true });
    expect(res.status).toBe(403);
    expect(update).not.toHaveBeenCalled();
  });

  it('blocks another admin from bypassing Step 1 while waiting on the supervisor', async () => {
    const { update } = mockDb(pendingRow());
    const res = await post(user({ id: 21, role: 'admin' }), { id: 7, action: 'approve', comment: 'bypass' });
    expect(res.status).toBe(403);
    expect(update).not.toHaveBeenCalled();
  });

  it('requires verifiedFootprint confirmation when supervisor approves Step 1', async () => {
    const { update } = mockDb(pendingRow());
    const res = await post(user(), { id: 7, action: 'approve', comment: 'Checked Teams' });
    expect(res.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it('uploads optional supervisor proof via multipart and saves document path and name', async () => {
    const uploadSpy = vi.fn().mockResolvedValue({
      path: 'time-edits/48/teams-proof-123.png',
      name: 'teams-proof.png',
      mimeType: 'image/png',
      sizeBytes: 12,
    });
    vi.doMock('@/lib/storage', async () => ({
      ...(await vi.importActual<typeof import('@/lib/storage')>('@/lib/storage')),
      uploadTimesheetEditDocument: uploadSpy,
    }));
    const { update } = mockDb(pendingRow());
    const form = new FormData();
    form.set('id', '7');
    form.set('action', 'approve');
    form.set('comment', 'Confirmed via MS Teams activity at 10:35 PM');
    form.set('verifiedFootprint', 'true');
    form.set('document', new File([new Uint8Array([1, 2, 3, 4])], 'teams-proof.png', { type: 'image/png' }));

    const res = await sendReq(user(), new Request('http://localhost/api/attendance/edit-requests', {
      method: 'POST',
      body: form,
    }));
    expect(res.status).toBe(200);
    expect(uploadSpy).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      stage: 'admin',
      supervisor_decision: 'approved',
      supervisor_note: 'Confirmed via MS Teams activity at 10:35 PM',
      supervisor_document_path: 'time-edits/48/teams-proof-123.png',
      supervisor_document_name: 'teams-proof.png',
    }));
  });

  it('rejects disallowed supervisor proof file types', async () => {
    const { update } = mockDb(pendingRow());
    const form = new FormData();
    form.set('id', '7');
    form.set('action', 'approve');
    form.set('comment', 'Confirmed via Teams');
    form.set('verifiedFootprint', 'true');
    form.set('document', new File(['bad'], 'script.exe', { type: 'application/octet-stream' }));

    const res = await sendReq(user(), new Request('http://localhost/api/attendance/edit-requests', {
      method: 'POST',
      body: form,
    }));
    expect(res.status).toBe(400);
    expect(update).not.toHaveBeenCalled();
  });

  it('blocks an admin-supervisor who approved Step 1 from deciding Step 2 (conflict of interest)', async () => {
    const { update } = mockDb(pendingRow({ stage: 'admin', supervisor_id: 21, supervisor_decision: 'approved' }));
    const res = await post(user({ id: 21, role: 'admin' }), { id: 7, action: 'approve', comment: 'double approve' });
    expect(res.status).toBe(403);
    expect(update).not.toHaveBeenCalled();

    const denyRes = await post(user({ id: 21, role: 'admin' }), { id: 7, action: 'deny', comment: 'self override' });
    expect(denyRes.status).toBe(403);
    expect(update).not.toHaveBeenCalled();
  });

  it('blocks an admin approving their own request', async () => {
    const { update } = mockDb(pendingRow({ user_id: 21, stage: 'admin', supervisor_id: 24 }));
    const res = await post(user({ id: 21, role: 'admin' }), { id: 7, action: 'approve', comment: 'ok' });
    expect(res.status).toBe(403);
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses to reopen a request the supervisor already rejected', async () => {
    const { update } = mockDb(pendingRow({ status: 'denied', stage: 'done' }));
    const res = await post(user({ id: 21, role: 'admin' }), { id: 7, action: 'approve', comment: 'ok' });
    expect(res.status).toBe(409);
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps the supervisor out of the admin step', async () => {
    const { update } = mockDb(pendingRow({ stage: 'admin', supervisor_decision: 'approved' }));
    const res = await post(user(), { id: 7, action: 'approve', comment: 'ok' });
    expect(res.status).toBe(409);
    expect(update).not.toHaveBeenCalled();
  });
});
