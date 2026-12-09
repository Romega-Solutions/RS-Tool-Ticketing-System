import { NextResponse } from 'next/server';
import { z } from 'zod';
import { parseBody, requireSession, route } from '@/lib/api';
import { enforceRateLimit, keyByUser } from '@/lib/rate-limit';
import { recordSessionEvent } from '@/lib/request-telemetry';

export const runtime = 'nodejs';

const SessionTelemetrySchema = z.object({
  eventType: z.literal('login'),
});

export const POST = route(async (req: Request) => {
  const session = await requireSession();
  if (session.impersonatedBy != null) {
    return NextResponse.json({ ok: true, recorded: false });
  }

  await enforceRateLimit({
    key: keyByUser('telemetry-session', session.id),
    limit: 10,
    windowSeconds: 60,
  });

  const { eventType } = await parseBody(req, SessionTelemetrySchema);
  await recordSessionEvent({
    userId: session.id,
    eventType,
    headers: req.headers,
    dedupeWindowMs: 60_000,
  });

  return NextResponse.json({ ok: true, recorded: true });
});
