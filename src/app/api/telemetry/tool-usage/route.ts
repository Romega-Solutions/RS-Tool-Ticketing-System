import { NextResponse } from 'next/server';
import { z } from 'zod';
import { parseBody, requireSession, route } from '@/lib/api';
import { canAccessPath } from '@/lib/rbac';
import { enforceRateLimit, keyByUser } from '@/lib/rate-limit';
import { createAdminClient } from '@/lib/supabase/admin';
import { parseClientTelemetry } from '@/lib/request-telemetry';
import { normalizeSidebarPath, resolveSidebarToolFromPath, toolUsageWindowBucket } from '@/lib/tool-catalog';

export const runtime = 'nodejs';

const ToolUsageSchema = z.object({
  path: z.string().min(1).max(255),
});

export const POST = route(async (req: Request) => {
  const session = await requireSession();
  if (session.impersonatedBy != null) {
    return NextResponse.json({ ok: true, recorded: false });
  }

  await enforceRateLimit({
    key: keyByUser('telemetry-tool-usage', session.id),
    limit: 60,
    windowSeconds: 60,
  });

  const { path } = await parseBody(req, ToolUsageSchema);
  const cleanPath = normalizeSidebarPath(path);
  if (!cleanPath) {
    return NextResponse.json({ ok: true, recorded: false });
  }

  const tool = resolveSidebarToolFromPath(cleanPath);
  if (!tool || !canAccessPath(cleanPath, session.role, session.toolAccess)) {
    return NextResponse.json({ ok: true, recorded: false });
  }

  const { deviceType } = parseClientTelemetry(req.headers);
  const windowBucket = toolUsageWindowBucket();

  try {
    const sb = createAdminClient();
    const { error } = await sb
      .from('tool_usage_events')
      .upsert(
        {
          user_id: session.id,
          tool_key: tool.key,
          path: cleanPath,
          device_type: deviceType,
          window_bucket: windowBucket,
        },
        { onConflict: 'user_id,tool_key,window_bucket', ignoreDuplicates: true },
      );

    if (error) {
      console.error('[telemetry] tool-usage upsert failed:', error.message);
      return NextResponse.json({ ok: true, recorded: false });
    }
  } catch (err) {
    console.error('[telemetry] tool-usage upsert threw:', err);
    return NextResponse.json({ ok: true, recorded: false });
  }

  return NextResponse.json({ ok: true, recorded: true, toolKey: tool.key });
});
