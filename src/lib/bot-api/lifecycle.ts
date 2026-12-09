import { badRequest } from '@/lib/api';

export const MIN_EXPIRY_DAYS = 1;
export const DEFAULT_EXPIRY_DAYS = 90;
export const MAX_EXPIRY_DAYS = 365;
const DAY_MS = 86_400_000;
const CLOCK_SKEW_MS = 60_000;

/**
 * Resolve and validate API key expiration between 1 and 365 days from nowMs.
 */
export function resolveKeyExpiresAt(
  input: { expiresInDays?: number; expiresAt?: string },
  nowMs = Date.now(),
): string {
  if (input.expiresInDays !== undefined && input.expiresAt !== undefined) {
    throw badRequest('Specify either expiresInDays or expiresAt, not both');
  }

  if (input.expiresInDays !== undefined) {
    if (
      !Number.isInteger(input.expiresInDays) ||
      input.expiresInDays < MIN_EXPIRY_DAYS ||
      input.expiresInDays > MAX_EXPIRY_DAYS
    ) {
      throw badRequest('Expiration must be between 1 and 365 days');
    }
    return new Date(nowMs + input.expiresInDays * DAY_MS).toISOString();
  }

  if (input.expiresAt !== undefined) {
    const ms = Date.parse(input.expiresAt);
    if (!Number.isFinite(ms)) {
      throw badRequest('Expiration date must be a valid ISO timestamp');
    }
    if (ms < nowMs + MIN_EXPIRY_DAYS * DAY_MS - CLOCK_SKEW_MS) {
      throw badRequest('Expiration must be at least 1 day in the future');
    }
    if (ms > nowMs + MAX_EXPIRY_DAYS * DAY_MS + CLOCK_SKEW_MS) {
      throw badRequest('Expiration cannot exceed 365 days from today');
    }
    return new Date(ms).toISOString();
  }

  return new Date(nowMs + DEFAULT_EXPIRY_DAYS * DAY_MS).toISOString();
}

/**
 * Normalize and truncate User-Agent strings for audit logging while stripping any live token leaks.
 */
export function truncateUserAgent(raw: string | null): string | null {
  if (!raw) return null;
  const sanitized = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/rsb_live_[A-Za-z0-9_-]*/g, '[redacted]')
    .trim();
  if (!sanitized) return null;
  return sanitized.slice(0, 200);
}
