export const PORTAL_SCOPES = [
  'portal:read',
  'portal:create',
  'portal:update',
  'portal:delete',
] as const;

export type PortalScope = (typeof PORTAL_SCOPES)[number];
export type BotScope = 'tasks:read' | PortalScope;

export function isPortalScope(value: unknown): value is PortalScope {
  return typeof value === 'string' && (PORTAL_SCOPES as readonly string[]).includes(value);
}

export function isTaskReadOnlyKeyScopes(scopes: unknown): boolean {
  return Array.isArray(scopes) && scopes.length === 1 && scopes[0] === 'tasks:read';
}

export function isPortalKeyScopes(scopes: unknown): scopes is PortalScope[] {
  if (!Array.isArray(scopes) || scopes.length === 0 || scopes.length > PORTAL_SCOPES.length) {
    return false;
  }
  const seen = new Set<string>();
  for (const s of scopes) {
    if (!isPortalScope(s) || seen.has(s)) return false;
    seen.add(s);
  }
  return true;
}

/**
 * Validate, deduplicate, and canonically order requested portal API key scopes.
 */
export function normalizePortalScopes(input: unknown): PortalScope[] | null {
  if (!Array.isArray(input) || input.length === 0) return null;
  const unique = new Set<PortalScope>();
  for (const item of input) {
    if (!isPortalScope(item)) return null;
    unique.add(item);
  }
  return PORTAL_SCOPES.filter((scope) => unique.has(scope));
}

export function scopePermits(keyScopes: unknown, requiredScope: BotScope): boolean {
  if (isTaskReadOnlyKeyScopes(keyScopes)) {
    return requiredScope === 'tasks:read';
  }
  if (!isPortalKeyScopes(keyScopes)) {
    return false;
  }
  if (requiredScope === 'tasks:read') {
    return keyScopes.includes('portal:read');
  }
  return keyScopes.includes(requiredScope);
}
