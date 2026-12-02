import { createHash } from 'node:crypto';
import sanitizeHtml from 'sanitize-html';
import { Parser } from 'htmlparser2';

export class ApiError extends Error {
  constructor(public status: number, public code: string, public msg: string, public retryAfter?: number) { super(code); }
}
export const unavailable = () => new ApiError(503, 'unavailable', 'Service unavailable');
export const invalid = () => new ApiError(400, 'invalid_request', 'Invalid request');
export const missing = () => new ApiError(404, 'not_found', 'Not found');
export function text(value: unknown, cap = 1500): { value: string; trunc: boolean } {
  let decoded = '';
  const safe = sanitizeHtml(String(value ?? ''), {
    allowedTags: ['p','div','br','li','h1','h2','h3','pre','blockquote'], allowedAttributes: {},
    nonTextTags: ['script', 'style', 'textarea', 'option'],
  });
  const parser = new Parser({ ontext: s => { decoded += s; }, onopentag: () => { decoded += ' '; }, onclosetag: () => { decoded += ' '; } }, { decodeEntities: true });
  parser.end(safe);
  const chars = Array.from(decoded.replace(/\s+/g, ' ').trim());
  return { value: chars.slice(0, cap).join(''), trunc: chars.length > cap };
}
export function safeUrl(value: unknown): string | null {
  try { const url = new URL(String(value)); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && url.href.length <= 2048 ? url.href : null; } catch { return null; }
}
export function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a],[b]) => a.localeCompare(b)).map(([k,v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  return JSON.stringify(value) ?? 'null';
}
export function fingerprint(value: unknown) { return createHash('sha256').update(canonical(value)).digest('hex'); }
export function etag(value: unknown) { return `"${fingerprint(value)}"`; }
export function fields(raw: string | undefined, allowed: readonly string[]): string[] {
  if (raw === undefined) return [...allowed];
  const selected = raw.split(',');
  if (!selected.length || selected.some(f => !allowed.includes(f)) || new Set(selected).size !== selected.length) throw invalid();
  return allowed.filter(f => selected.includes(f));
}
export function project(row: Record<string, unknown>, selected: string[]) { return Object.fromEntries(selected.map(k => [k, row[k] ?? null])); }
export function compact(rows: Record<string, unknown>[], cols: string[], next: string | null) {
  return { cols, rows: rows.map(r => cols.map(c => r[c] ?? null)), next };
}
// Preserve database microseconds: millisecond-only tuples repeat rows during keyset paging.
export function utcTimestamp(value: unknown): string {
  if (typeof value !== 'string') throw unavailable();
  const match = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d{1,6}))?(Z|[+-]\d\d(?::?\d\d)?)$/.exec(value);
  if (!match) throw unavailable();
  const zone = match[4] === 'Z' ? 'Z' : match[4].length === 3 ? `${match[4]}:00` : match[4];
  const date = new Date(`${match[1]}T${match[2]}.${(match[3] ?? '').padEnd(3, '0').slice(0,3)}${zone}`);
  if (!Number.isFinite(date.getTime())) throw unavailable();
  return date.toISOString().replace('Z', `${(match[3] ?? '').slice(3).padEnd(3, '0')}Z`);
}
// [SPEC-portal-api-phase2 -> NFR-004] Normalize flexible Postgres/ISO timestamps to 6-digit microsecond UTC ISO-8601.
export function parseFlexibleUtcTimestamp(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const match = /^(\d{4})-(\d\d)-(\d\d)[ T](\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d(?::?\d\d)?)?$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]), month = Number(match[2]), day = Number(match[3]);
  const calProbe = new Date(Date.UTC(year, month - 1, day));
  if (calProbe.getUTCFullYear() !== year || calProbe.getUTCMonth() !== month - 1 || calProbe.getUTCDate() !== day) return null;
  const frac = (match[5] ?? '').padEnd(6, '0').slice(0, 6);
  const rawZone = match[6] ?? 'Z';
  const zone = rawZone === 'Z' ? 'Z' : rawZone.length === 3 ? `${rawZone}:00` : rawZone.length === 5 ? `${rawZone.slice(0, 3)}:${rawZone.slice(3)}` : rawZone;
  const date = new Date(`${match[1]}-${match[2]}-${match[3]}T${match[4]}.${frac.slice(0, 3)}${zone}`);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().replace('Z', `${frac.slice(3)}Z`);
}
// [SPEC-portal-api-phase2 -> NFR-004] Recursively sanitize structured JSONB payloads with bounded depth and node limits.
export function cleanJson(
  value: unknown,
  cap = 1500,
  limits: { maxDepth?: number; maxNodes?: number } = {},
): { value: unknown; trunc: boolean } {
  const maxDepth = limits.maxDepth ?? 6;
  const maxNodes = limits.maxNodes ?? 200;
  let nodes = 0;
  let trunc = false;

  const walk = (node: unknown, depth: number): unknown => {
    nodes += 1;
    if (nodes > maxNodes) {
      trunc = true;
      return null;
    }
    if (node === null || node === undefined) return null;
    if (typeof node === 'boolean') return node;
    if (typeof node === 'number') return Number.isFinite(node) ? node : null;
    if (typeof node === 'string') {
      const cleaned = text(node, cap);
      if (cleaned.trunc) trunc = true;
      return cleaned.value;
    }
    if (typeof node !== 'object') return null;

    if (depth >= maxDepth) {
      trunc = true;
      return Array.isArray(node) ? [] : {};
    }

    if (Array.isArray(node)) {
      const out: unknown[] = [];
      for (const item of node) {
        if (nodes >= maxNodes) {
          trunc = true;
          break;
        }
        out.push(walk(item, depth + 1));
      }
      return out;
    }

    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (nodes >= maxNodes) {
        trunc = true;
        break;
      }
      const keyClean = text(k, 120);
      if (keyClean.trunc) trunc = true;
      out[keyClean.value] = walk(v, depth + 1);
    }
    return out;
  };

  return { value: walk(value, 0), trunc };
}
export function safeParseJsonText(raw: unknown, cap = 1500): { value: unknown; trunc: boolean } {
  if (raw === null || raw === undefined) return { value: null, trunc: false };
  if (typeof raw !== 'string') return cleanJson(raw, cap);
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object') {
      return cleanJson(parsed, cap);
    }
  } catch {
    // Plain text fallback when the column contains non-JSON text.
  }
  return text(raw, cap);
}
export function encodeCursor(resource: string, filter: string, tuple: (string | number)[]) {
  return Buffer.from(JSON.stringify({ v: 1, resource, filter, tuple })).toString('base64url');
}
export function decodeCursor(raw: string | undefined, resource: string, filter: string, order: 'id' | 'sequence' | 'time'): (string | number)[] | null {
  if (!raw) return null;
  if (raw.length > 1024 || !/^[A-Za-z0-9_-]+$/.test(raw)) throw invalid();
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString());
    const id = c.tuple?.at(-1);
    if (c.v !== 1 || c.resource !== resource || c.filter !== filter || !Array.isArray(c.tuple) ||
      c.tuple.length !== (order === 'id' ? 1 : 2) || !Number.isSafeInteger(id) || id <= 0 || id > 2147483647 ||
      (order === 'sequence' && (!Number.isSafeInteger(c.tuple[0]) || c.tuple[0] < -2147483648 || c.tuple[0] > 2147483647)) ||
      (order === 'time' && (typeof c.tuple[0] !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{6}Z$/.test(c.tuple[0]) || utcTimestamp(c.tuple[0]) !== c.tuple[0]))) throw invalid();
    return c.tuple;
  } catch { throw invalid(); }
}
