import type { SupabaseClient } from '@supabase/supabase-js';
import type { ApiKey } from './keys';
import { ApiError, unavailable } from './format';

export type RateBucket = 'read:minute' | 'write:minute';
export const DEFAULT_WRITE_RATE_PER_MIN = 30;

export async function rateHit(
  db: SupabaseClient,
  key: ApiKey,
  now = Date.now(),
  bucket: RateBucket = 'read:minute',
) {
  const start = Math.floor(now / 60000) * 60000;
  const limit = bucket === 'write:minute'
    ? (key.rate_write_per_min ?? DEFAULT_WRITE_RATE_PER_MIN)
    : key.rate_read_per_min;
  const { data, error } = await db.rpc('api_rate_hit', {
    p_key: key.id,
    p_bucket: bucket,
    p_window: new Date(start).toISOString(),
  });
  if (error || !Number.isSafeInteger(data) || data < 1) throw unavailable();
  if (data > limit) {
    const message = bucket === 'write:minute' ? 'Write limit exceeded' : 'Read limit exceeded';
    throw new ApiError(429, 'rate_limited', message, Math.max(1, Math.ceil((start + 60000 - now) / 1000)));
  }
}
