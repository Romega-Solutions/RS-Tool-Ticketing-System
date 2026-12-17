import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildClockInTelemetry,
  buildClockOutTelemetry,
  extractGeoFromHeaders,
  formatBrowserOs,
  formatDeviceLabel,
  formatDeviceSummary,
  formatGeoLocation,
  normalizeDeviceType,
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

  it('prefers x-vercel-forwarded-for over spoofed x-forwarded-for', () => {
    const headers = new Headers({
      'x-vercel-forwarded-for': '203.0.113.50, 10.0.0.2',
      'x-real-ip': '198.51.100.2',
      'x-forwarded-for': '192.0.2.99',
    });
    expect(extractGeoFromHeaders(headers).ip).toBe('203.0.113.50');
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

    const vivaldi = parseClientTelemetry(new Headers({
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36 Vivaldi/7.0',
    }));
    expect(vivaldi).toEqual({ deviceType: 'desktop', browser: 'Vivaldi 7', os: 'Windows' });

    const ddg = parseClientTelemetry(new Headers({
      'user-agent': 'Mozilla/5.0 (Linux; Android 14; Mobile) AppleWebKit/537.36 DuckDuckGo/5 Chrome/130.0.0.0 Mobile Safari/537.36',
    }));
    expect(ddg).toEqual({ deviceType: 'mobile', browser: 'DuckDuckGo 5', os: 'Android' });

    const fbInApp = parseClientTelemetry(new Headers({
      'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148 [FBAN/FBIOS;FBAV/480.0.0.1]',
    }));
    expect(fbInApp).toEqual({ deviceType: 'mobile', browser: 'Facebook 480', os: 'iOS' });

    const igInApp = parseClientTelemetry(new Headers({
      'user-agent': 'Mozilla/5.0 (Linux; Android 14; Mobile) Instagram 350.0.0.1 Android Chrome/130.0.0.0 Mobile Safari/537.36',
    }));
    expect(igInApp).toEqual({ deviceType: 'mobile', browser: 'Instagram 350', os: 'Android' });

    const xiaomiDesktopSite = parseClientTelemetry(new Headers({
      'sec-ch-ua': '"XiaoMiBrowser";v="135", "Chromium";v="135"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Android"',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36',
    }));
    expect(xiaomiDesktopSite).toEqual({ deviceType: 'mobile', browser: 'XiaoMiBrowser 135', os: 'Android' });

    const androidDesktopSite = parseClientTelemetry(new Headers({
      'sec-ch-ua': '"Google Chrome";v="135", "Chromium";v="135"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"Android"',
      'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/135.0.0.0 Safari/537.36',
    }));
    expect(androidDesktopSite).toEqual({ deviceType: 'mobile', browser: 'Chrome 135', os: 'Android' });

    const ipadDesktopUa = parseClientTelemetry(
      new Headers({
        'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/605.1.15',
      }),
      { isTouchMac: true },
    );
    expect(ipadDesktopUa).toEqual({ deviceType: 'tablet', browser: 'Safari 18', os: 'iPadOS' });

    const smartTv = parseClientTelemetry(new Headers({
      'user-agent': 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 7.0) AppleWebKit/537.36 SamsungBrowser/5.0 Chrome/94.0.4606.31 TV Safari/537.36',
    }));
    expect(smartTv.deviceType).toBe('other');

    const consoleUa = parseClientTelemetry(new Headers({
      'user-agent': 'Mozilla/5.0 (PlayStation; PlayStation 5/9.00) AppleWebKit/605.1.15',
    }));
    expect(consoleUa.deviceType).toBe('other');

    const emptyHeaders = parseClientTelemetry(new Headers());
    expect(emptyHeaders).toEqual({ deviceType: 'other', browser: null, os: null });
  });

  it('builds prefixed clock-in and clock-out telemetry payloads', () => {
    const headers = new Headers({
      'x-vercel-forwarded-for': '203.0.113.10',
      'x-vercel-ip-country': 'PH',
      'x-vercel-ip-country-region': '00',
      'x-vercel-ip-city': 'Makati',
      'sec-ch-ua': '"Google Chrome";v="132", "Chromium";v="132"',
      'sec-ch-ua-mobile': '?0',
      'sec-ch-ua-platform': '"macOS"',
    });

    expect(buildClockInTelemetry(headers)).toEqual({
      clock_in_ip: '203.0.113.10',
      clock_in_country: 'PH',
      clock_in_region: '00',
      clock_in_city: 'Makati',
      clock_in_device_type: 'desktop',
      clock_in_browser: 'Chrome 132',
      clock_in_os: 'macOS',
    });

    expect(buildClockOutTelemetry(headers)).toEqual({
      clock_out_ip: '203.0.113.10',
      clock_out_country: 'PH',
      clock_out_region: '00',
      clock_out_city: 'Makati',
      clock_out_device_type: 'desktop',
      clock_out_browser: 'Chrome 132',
      clock_out_os: 'macOS',
      clock_out_source: 'user',
    });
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
    expect(formatDeviceLabel('other')).toBe('Other');
    expect(formatDeviceLabel('unknown')).toBe('Other');

    expect(normalizeDeviceType('desktop')).toBe('desktop');
    expect(normalizeDeviceType('mobile')).toBe('mobile');
    expect(normalizeDeviceType('tablet')).toBe('tablet');
    expect(normalizeDeviceType('other')).toBe('other');
    expect(normalizeDeviceType('unknown')).toBe('other');
    expect(normalizeDeviceType(null)).toBe('other');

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
