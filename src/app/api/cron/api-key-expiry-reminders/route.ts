import { NextResponse } from 'next/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { route, requireBearer } from '@/lib/api';
import { createNotification } from '@/lib/notifications';

export const runtime = 'nodejs';

const SEVEN_DAYS_MS = 7 * 86_400_000;

type ExpiringKeyRow = {
  id: number;
  user_id: number | null;
  label: string;
  key_prefix: string;
  expires_at: string;
};

type OwnerRow = {
  id: number;
  is_active: number | boolean | null;
};

function formatManilaDate(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'Asia/Manila',
  });
}

// GET /api/cron/api-key-expiry-reminders
// Daily Vercel cron: notify owners of personal AI API keys expiring within 7 days.
export const GET = route(async (req: Request) => {
  requireBearer(req, process.env.CRON_SECRET);

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const horizonIso = new Date(nowMs + SEVEN_DAYS_MS).toISOString();

  const sb = createAdminClient();
  const { data: keys, error: keysErr } = await sb
    .from('api_keys')
    .select('id, user_id, label, key_prefix, expires_at')
    .not('user_id', 'is', null)
    .is('revoked_at', null)
    .is('expiry_reminded_at', null)
    .gt('expires_at', nowIso)
    .lte('expires_at', horizonIso);

  if (keysErr) {
    return NextResponse.json({ ranAt: nowIso, notified: 0, note: keysErr.message });
  }

  const expiring = (keys ?? []) as ExpiringKeyRow[];
  const ownerIds = [...new Set(expiring.map((k) => k.user_id).filter((id): id is number => id != null))];
  if (ownerIds.length === 0) {
    return NextResponse.json({ ranAt: nowIso, notified: 0 });
  }

  const { data: owners, error: ownersErr } = await sb
    .from('users')
    .select('id, is_active')
    .in('id', ownerIds);

  if (ownersErr) {
    return NextResponse.json({ ranAt: nowIso, notified: 0, note: ownersErr.message });
  }

  const activeOwnerIds = new Set(
    ((owners ?? []) as OwnerRow[])
      .filter((u) => Boolean(u.is_active))
      .map((u) => u.id),
  );

  let notified = 0;
  for (const key of expiring) {
    if (key.user_id == null || !activeOwnerIds.has(key.user_id)) continue;

    const { data: claimed, error: claimErr } = await sb
      .from('api_keys')
      .update({ expiry_reminded_at: nowIso })
      .eq('id', key.id)
      .is('expiry_reminded_at', null)
      .select('id')
      .maybeSingle();

    if (claimErr || !claimed) continue;

    const expiresLabel = formatManilaDate(key.expires_at);
    await createNotification({
      userId: key.user_id,
      type: 'api_key_expiring',
      title: `AI API key expiring soon: ${key.label}`,
      body: `Your key "${key.label}" (rsb_live_${key.key_prefix}...) expires on ${expiresLabel}. Rotate it in My Profile before it stops working.`,
      link: '/profile',
    });
    notified += 1;
  }

  return NextResponse.json({ ranAt: nowIso, notified });
});
