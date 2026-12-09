import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  extractGeoFromHeaders,
  formatBrowserOs,
  formatDeviceLabel,
  formatDeviceSummary,
  formatGeoLocation,
  parseClientTelemetry,
} from '@/lib/request-telemetry';

describe('extractGeoFromHeaders', () => {
  it('decodes Vercel geo headers and extracts the client IP', () => {
    const headers = new Headers({
      'x-vercel-ip-country': 'us',
      'x-vercel-ip-country-region': 'CA',
      'x-vercel-ip-city': 'San%20Francisco',
      'x-forwarded-for': '198.51.100.24, 10.0.0.1',
    });

    expect(extractGeoFromHeaders(headers)).toEqual({
      ip: '198.51.100.24',
      country: 'US',
      region: 'CA',
      city: 'San Francisco',
    });
  });

  it('falls back to cf-ipcountry, ignores unknown codes, and handles malformed city encoding', () => {
    const headers = new Headers({
      'cf-ipcountry': 'ph',
      'x-vercel-ip-city': '%E0%A4%A',
      'x-real-ip': 'unknown',
    });

    expect(extractGeoFromHeaders(headers)).toEqual({
      ip: null,
      country: 'PH',
      region: null,
      city: '%E0%A4%A',
    });

    expect(extractGeoFromHeaders(new Headers({ 'cf-ipcountry': 'XX' })).country).toBeNull();
  });
});

describe('parseClientTelemetry', () => {
  it('prefers Sec-CH-UA client hints and ignores GREASE brands', () => {
    const headers = new Headers({
      'sec-ch-ua': '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"macOS"',
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
    });

    expect(parseClientTelemetry(headers)).toEqual({
      deviceType: 'desktop',
      browser: 'Chrome 131',
      os: 'macOS',
    });
  });

  it('detects Safari on iOS mobile, iPadOS tablet, Edge on Windows, and Firefox on Linux', () => {
    const iosSafari = parseClientTelemetry(new Headers({
      'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1',
    }));
    expect(iosSafari).toEqual({ deviceType: 'mobile', browser: 'Safari 18', os: 'iOS' });

    const ipad = parseClientTelemetry(new Headers({
      'user-agent': 'Mozilla/5.0 (iPad; CPU OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1',
    }));
    expect(ipad).toEqual({ deviceType: 'tablet', browser: 'Safari 17', os: 'iPadOS' });

    const androidTablet = parseClientTelemetry(new Headers({
      'user-agent': 'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    }));
    expect(androidTablet).toEqual({ deviceType: 'tablet', browser: 'Chrome 130', os: 'Android' });

    const winEdge = parseClientTelemetry(new Headers({
      'sec-ch-ua': '"Microsoft Edge";v="131", "Chromium";v="131", "Not;A=Brand";v="99"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Windows"',
    }));
    expect(winEdge).toEqual({ deviceType: 'desktop', browser: 'Edge 131', os: 'Windows' });

    const linuxFx = parseClientTelemetry(new Headers({
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0',
    }));
    expect(linuxFx).toEqual({ deviceType: 'desktop', browser: 'Firefox 132', os: 'Linux' });
  });
});

describe('telemetry formatters', () => {
  it('omits numeric region codes and formats device summaries', () => {
    expect(formatGeoLocation({ city: 'Manila', region: '00', country: 'PH' })).toBe('Manila, PH');
    expect(formatGeoLocation({ city: 'San Francisco', region: 'CA', country: 'US' })).toBe('San Francisco, CA, US');
    expect(formatGeoLocation({})).toBeNull();

    expect(formatDeviceLabel('desktop')).toBe('Desktop');
    expect(formatDeviceLabel('mobile')).toBe('Mobile');
    expect(formatDeviceLabel('tablet')).toBe('Tablet');
    expect(formatDeviceLabel('unknown')).toBe('Unknown');

    expect(formatBrowserOs({ browser: 'Chrome 131', os: 'macOS' })).toBe('Chrome 131 · macOS');
    expect(formatDeviceSummary({ deviceType: 'desktop', browser: 'Chrome 131', os: 'macOS' })).toBe('Chrome 131 · macOS (Desktop)');
  });
});

describe('recordSessionEvent', () => {
  beforeEach(() => { vi.resetModules(); vi.restoreAllMocks(); });

  it('inserts parsed telemetry and respects dedupeWindowMs', async () => {
    const insert = vi.fn().mockResolvedValue({ error: null });
    const limit = vi.fn()
      .mockResolvedValueOnce({ data: [], error: null })
      .mockResolvedValueOnce({ data: [{ id: 1 }], error: null });
    const gte = vi.fn(() => ({ limit }));
    const eq2 = vi.fn(() => ({ gte }));
    const eq1 = vi.fn(() => ({ eq: eq2 }));
    const select = vi.fn(() => ({ eq: eq1 }));

    vi.doMock('@/lib/supabase/admin', () => ({
      createAdminClient: vi.fn(() => ({ from: vi.fn(() => ({ select, insert })) })),
    }));

    const { recordSessionEvent } = await import('@/lib/request-telemetry');
    const headers = new Headers({
      'x-vercel-ip-country': 'PH',
      'x-vercel-ip-city': 'Manila',
      'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36',
    });

    await recordSessionEvent({ userId: 7, eventType: 'login', headers, dedupeWindowMs: 60_000 });
    expect(insert).toHaveBeenCalledTimes(1);
    expect(insert).toHaveBeenCalledWith(expect.objectContaining({
      user_id: 7,
      event_type: 'login',
      country: 'PH',
      city: 'Manila',
      device_type: 'desktop',
      browser: 'Chrome 131',
      os: 'macOS',
    }));

    await recordSessionEvent({ userId: 7, eventType: 'login', headers, dedupeWindowMs: 60_000 });
    expect(insert).toHaveBeenCalledTimes(1);
  });
});
