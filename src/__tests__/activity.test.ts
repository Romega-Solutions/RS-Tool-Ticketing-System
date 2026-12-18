import { describe, it, expect } from 'vitest';
import {
  parseActivityUserId,
  parseActivityFilters,
  auditUserFilter,
  userColumnsOrFilter,
  formatRelativeTime,
  formatManilaDateTime,
  toCommentExcerpt,
} from '@/lib/activity';

describe('parseActivityUserId', () => {
  it('treats missing/empty as the global feed (null)', () => {
    expect(parseActivityUserId(null)).toEqual({ ok: true, userId: null });
    expect(parseActivityUserId('')).toEqual({ ok: true, userId: null });
  });
  it('accepts a positive integer', () => {
    expect(parseActivityUserId('42')).toEqual({ ok: true, userId: 42 });
  });
  it('rejects zero, negatives, and non-integers', () => {
    expect(parseActivityUserId('0')).toEqual({ ok: false });
    expect(parseActivityUserId('-3')).toEqual({ ok: false });
    expect(parseActivityUserId('1.5')).toEqual({ ok: false });
    expect(parseActivityUserId('abc')).toEqual({ ok: false });
  });
});

describe('auditUserFilter', () => {
  it('matches what the person did OR what was done to them', () => {
    expect(auditUserFilter(42)).toBe('actor_id.eq.42,target_user_id.eq.42');
  });
  it('refuses anything but a positive integer', () => {
    expect(() => auditUserFilter(0)).toThrow();
    expect(() => auditUserFilter(1.5)).toThrow();
    expect(() => auditUserFilter(Number.NaN)).toThrow();
  });
});

describe('formatRelativeTime', () => {
  const now = new Date('2026-10-20T04:00:00Z'); // Oct 20, 12:00 PM PHT
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  const MIN = 60_000;
  it('shows minutes, then hours, then days', () => {
    expect(formatRelativeTime(ago(20_000), now)).toBe('just now');
    expect(formatRelativeTime(ago(1 * MIN), now)).toBe('1 minute ago');
    expect(formatRelativeTime(ago(59 * MIN), now)).toBe('59 minutes ago');
    expect(formatRelativeTime(ago(60 * MIN), now)).toBe('1 hour ago');
    expect(formatRelativeTime(ago(125 * MIN), now)).toBe('2 hours ago');
    expect(formatRelativeTime(ago(26 * 60 * MIN), now)).toBe('1 day ago');
    expect(formatRelativeTime(ago(6 * 24 * 60 * MIN), now)).toBe('6 days ago');
  });
  it('switches to the Manila date after 7 days', () => {
    expect(formatRelativeTime('2026-10-12T17:00:00Z', now)).toBe('Oct 13'); // 1:00 AM PHT on Oct 13
    expect(formatRelativeTime('2025-12-31T20:00:00Z', now)).toBe('Jan 1'); // already 2026 in Manila
    expect(formatRelativeTime('2025-06-01T00:00:00Z', now)).toBe('Jun 1, 2025');
  });
  it('returns an empty string for a bad timestamp', () => {
    expect(formatRelativeTime('nope', now)).toBe('');
  });
});

describe('formatManilaDateTime', () => {
  it('shows the exact time in Manila (UTC+8) with seconds', () => {
    expect(formatManilaDateTime('2026-10-19T16:55:03Z')).toBe('Oct 20, 2026, 12:55:03 AM PHT');
    expect(formatManilaDateTime('2026-10-20T05:07:09.123Z')).toBe('Oct 20, 2026, 1:07:09 PM PHT');
  });
  it('returns an empty string for a bad timestamp', () => {
    expect(formatManilaDateTime('')).toBe('');
  });
});

describe('parseActivityFilters', () => {
  const fixedNow = new Date('2026-12-18T00:00:00Z'); // Dec 18, 2026 PHT

  it('parses valid filter parameters including PHT date bounds', () => {
    const res = parseActivityFilters(new URLSearchParams({
      userId: '5',
      projectId: '12',
      from: '2026-12-01',
      to: '2026-12-09',
      type: 'comment',
      role: 'lead',
      team: 'Technical',
    }), fixedNow);
    expect(res).toEqual({
      ok: true,
      filters: {
        userId: 5,
        projectIds: [12],
        projectId: 12,
        from: '2026-12-01',
        to: '2026-12-09',
        fromIso: '2026-11-30T16:00:00.000Z',
        toIso: '2026-12-09T15:59:59.999Z',
        types: ['comment'],
        type: 'comment',
        devices: [],
        roles: ['lead'],
        role: 'lead',
        teams: ['Technical'],
        team: 'Technical',
        page: 1,
        pageSize: 25,
      },
    });
  });

  it('parses multi-select filters, device normalization, and pagination', () => {
    const params = new URLSearchParams({
      types: 'comment,clock',
      devices: 'mobile,unknown',
      projectIds: '3,7',
      roles: 'admin,lead',
      teams: 'Technical,Sales',
      page: '2',
      pageSize: '50',
    });
    const res = parseActivityFilters(params, fixedNow);
    expect(res).toEqual({
      ok: true,
      filters: {
        userId: null,
        projectIds: [3, 7],
        projectId: null,
        from: null,
        to: null,
        fromIso: null,
        toIso: null,
        types: ['comment', 'clock'],
        type: null,
        devices: ['mobile', 'other'],
        roles: ['admin', 'lead'],
        role: null,
        teams: ['Technical', 'Sales'],
        team: null,
        page: 2,
        pageSize: 50,
      },
    });
  });

  it('enforces 365-day maximum history range with tech@romega-solutions.com notice', () => {
    const okYear = parseActivityFilters(new URLSearchParams({
      from: '2025-12-18',
      to: '2026-12-18',
    }), fixedNow);
    expect(okYear.ok).toBe(true);

    const tooOld = parseActivityFilters(new URLSearchParams({
      from: '2025-12-17',
      to: '2026-12-18',
    }), fixedNow);
    expect(tooOld.ok).toBe(false);
    if (!tooOld.ok) expect(tooOld.error).toContain('tech@romega-solutions.com');
  });

  it('rejects invalid parameters, devices, pageSize, and inverted date ranges', () => {
    expect(parseActivityFilters(new URLSearchParams({ userId: '0' }), fixedNow)).toMatchObject({ ok: false });
    expect(parseActivityFilters(new URLSearchParams({ projectId: 'abc' }), fixedNow)).toMatchObject({ ok: false });
    expect(parseActivityFilters(new URLSearchParams({ from: '2026-02-30' }), fixedNow)).toMatchObject({ ok: false });
    expect(parseActivityFilters(new URLSearchParams({ from: '2026-12-10', to: '2026-12-01' }), fixedNow)).toMatchObject({ ok: false });
    expect(parseActivityFilters(new URLSearchParams({ type: 'unknown' }), fixedNow)).toMatchObject({ ok: false });
    expect(parseActivityFilters(new URLSearchParams({ device: 'smartwatch' }), fixedNow)).toMatchObject({ ok: false });
    expect(parseActivityFilters(new URLSearchParams({ role: 'superuser' }), fixedNow)).toMatchObject({ ok: false });
    expect(parseActivityFilters(new URLSearchParams({ page: '0' }), fixedNow)).toMatchObject({ ok: false });
    expect(parseActivityFilters(new URLSearchParams({ pageSize: '15' }), fixedNow)).toMatchObject({ ok: false });
  });
});

describe('userColumnsOrFilter', () => {
  it('builds validated PostgREST OR filter across multiple user columns', () => {
    expect(userColumnsOrFilter(['user_id', 'supervisor_id', 'decided_by'], 12))
      .toBe('user_id.eq.12,supervisor_id.eq.12,decided_by.eq.12');
    expect(() => userColumnsOrFilter(['user_id'], 0)).toThrow();
  });
});

describe('toCommentExcerpt', () => {
  it('strips HTML tags, decodes entities, and collapses whitespace', () => {
    expect(toCommentExcerpt('<p>Hello &amp; <strong>welcome</strong>&nbsp;to &quot;RTS&quot;</p>'))
      .toBe('Hello & welcome to "RTS"');
  });

  it('returns null when content is empty or only whitespace/tags', () => {
    expect(toCommentExcerpt('<p>&nbsp; </p>')).toBeNull();
    expect(toCommentExcerpt('')).toBeNull();
  });

  it('truncates long text with ellipsis', () => {
    const out = toCommentExcerpt('<p>' + 'a'.repeat(50) + '</p>', 20);
    expect(out).toBe('a'.repeat(19) + '…');
  });
});
