'use client';

import { useEffect, useRef } from 'react';
import { usePathname } from 'next/navigation';
import { resolveSidebarToolFromPath, toolUsageWindowBucket } from '@/lib/tool-catalog';

export function ToolUsageTracker() {
  const pathname = usePathname();
  const seenBuckets = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    if (!pathname) return;
    const tool = resolveSidebarToolFromPath(pathname);
    if (!tool) return;

    const bucket = toolUsageWindowBucket();
    if (seenBuckets.current.get(tool.key) === bucket) return;
    seenBuckets.current.set(tool.key, bucket);

    void fetch('/api/telemetry/tool-usage', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: pathname }),
      keepalive: true,
    }).catch(() => {});
  }, [pathname]);

  return null;
}
