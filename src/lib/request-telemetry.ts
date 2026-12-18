import { createAdminClient } from '@/lib/supabase/admin';

export type DeviceType = 'desktop' | 'mobile' | 'tablet' | 'other';
export const DEVICE_TYPES = ['desktop', 'mobile', 'tablet', 'other'] as const;
export type SessionEventType = 'login' | 'logout';

export function normalizeDeviceType(raw: string | null | undefined): DeviceType {
  if (raw === 'desktop' || raw === 'mobile' || raw === 'tablet') return raw;
  return 'other';
}

export interface GeoTelemetry {
  ip: string | null;
  country: string | null;
  region: string | null;
  city: string | null;
}

export interface ClientTelemetry {
  deviceType: DeviceType;
  browser: string | null;
  os: string | null;
}

function cleanHeaderValue(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

function decodeHeaderComponent(raw: string | null | undefined, maxLen: number): string | null {
  const cleaned = cleanHeaderValue(raw, maxLen * 2);
  if (!cleaned) return null;
  try {
    const decoded = decodeURIComponent(cleaned).trim();
    return decoded ? decoded.slice(0, maxLen) : null;
  } catch {
    return cleaned.slice(0, maxLen);
  }
}

function firstHeaderIp(raw: string | null): string | null {
  if (!raw) return null;
  const first = raw.split(',')[0]?.trim();
  if (!first || first.toLowerCase() === 'unknown') return null;
  return first.slice(0, 64);
}

function extractClientIp(headers: Headers): string | null {
  return (
    firstHeaderIp(headers.get('x-vercel-forwarded-for'))
    ?? firstHeaderIp(headers.get('x-real-ip'))
    ?? firstHeaderIp(headers.get('x-forwarded-for'))
  );
}

export function extractGeoFromHeaders(headers: Headers): GeoTelemetry {
  const rawCountry = cleanHeaderValue(headers.get('x-vercel-ip-country'), 16)
    ?? cleanHeaderValue(headers.get('cf-ipcountry'), 16);
  const upperCountry = rawCountry ? rawCountry.toUpperCase() : null;
  const country = upperCountry && upperCountry !== 'XX' && upperCountry !== 'T1' ? upperCountry : null;

  const region = decodeHeaderComponent(headers.get('x-vercel-ip-country-region'), 64);
  const city = decodeHeaderComponent(headers.get('x-vercel-ip-city'), 128);
  const ip = extractClientIp(headers);

  return { ip, country, region, city };
}

function parseSecChPlatform(raw: string | null): string | null {
  const cleaned = cleanHeaderValue(raw, 64)?.replace(/^"+|"+$/g, '').trim();
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (lower === 'unknown') return null;
  if (lower === 'macos') return 'macOS';
  if (lower === 'windows') return 'Windows';
  if (lower === 'android') return 'Android';
  if (lower === 'ios') return 'iOS';
  if (lower === 'chrome os' || lower === 'chromeos') return 'ChromeOS';
  if (lower === 'linux') return 'Linux';
  return cleaned;
}

function parseOsFromUa(ua: string): string | null {
  if (!ua) return null;
  if (/ipad/i.test(ua)) return 'iPadOS';
  if (/iphone|ipod/i.test(ua)) return 'iOS';
  if (/android/i.test(ua)) return 'Android';
  if (/cros/i.test(ua)) return 'ChromeOS';
  if (/windows nt/i.test(ua)) return 'Windows';
  if (/mac os x|macintosh/i.test(ua)) return 'macOS';
  if (/linux/i.test(ua)) return 'Linux';
  return null;
}

function parseBrowserFromSecChUa(raw: string | null): string | null {
  if (!raw) return null;
  const entries: Array<{ brand: string; version: string | null }> = [];
  const pattern = /"([^"]+)"\s*;\s*v="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) {
    const brand = match[1]?.trim() ?? '';
    const version = match[2]?.trim() ?? '';
    if (!brand || /not.*brand/i.test(brand)) continue;
    entries.push({ brand, version: version ? version.split('.')[0] || null : null });
  }
  if (entries.length === 0) return null;

  const preferred: Array<[RegExp, string]> = [
    [/microsoft edge/i, 'Edge'],
    [/opera/i, 'Opera'],
    [/samsung internet/i, 'Samsung Internet'],
    [/brave/i, 'Brave'],
    [/vivaldi/i, 'Vivaldi'],
    [/\barc\b/i, 'Arc'],
    [/google chrome/i, 'Chrome'],
    [/firefox/i, 'Firefox'],
    [/safari/i, 'Safari'],
  ];

  for (const [re, label] of preferred) {
    const found = entries.find((e) => re.test(e.brand));
    if (found) return found.version ? `${label} ${found.version}` : label;
  }

  const nonGeneric = entries.find((e) => !/^chromium$/i.test(e.brand));
  if (nonGeneric) return nonGeneric.version ? `${nonGeneric.brand} ${nonGeneric.version}` : nonGeneric.brand;

  const chromium = entries.find((e) => /^chromium$/i.test(e.brand));
  if (chromium) return chromium.version ? `Chromium ${chromium.version}` : 'Chromium';
  return null;
}

function parseBrowserFromUa(ua: string): string | null {
  if (!ua) return null;
  const rules: Array<[RegExp, string]> = [
    [/FBAV\/(\d+)/i, 'Facebook'],
    [/Instagram\s+(\d+)/i, 'Instagram'],
    [/DuckDuckGo\/(\d+)/i, 'DuckDuckGo'],
    [/XiaoMiBrowser\/(\d+)/i, 'XiaoMiBrowser'],
    [/MiuiBrowser\/(\d+)/i, 'MiuiBrowser'],
    [/HeyTapBrowser\/(\d+)/i, 'HeyTapBrowser'],
    [/VivoBrowser\/(\d+)/i, 'VivoBrowser'],
    [/HuaweiBrowser\/(\d+)/i, 'HuaweiBrowser'],
    [/UCBrowser\/(\d+)/i, 'UCBrowser'],
    [/Edg(?:A|iOS)?\/(\d+)/i, 'Edge'],
    [/(?:OPR|Opera)\/(\d+)/i, 'Opera'],
    [/SamsungBrowser\/(\d+)/i, 'Samsung Internet'],
    [/Vivaldi\/(\d+)/i, 'Vivaldi'],
    [/(?:Firefox|FxiOS)\/(\d+)/i, 'Firefox'],
    [/(?:Chrome|CriOS)\/(\d+)/i, 'Chrome'],
    [/Version\/(\d+)(?:\.\d+)*\s+.*Safari\//i, 'Safari'],
  ];
  for (const [re, label] of rules) {
    const m = re.exec(ua);
    if (m?.[1]) return `${label} ${m[1]}`;
  }
  if (/FBAN|FBAV/i.test(ua)) return 'Facebook';
  if (/Instagram/i.test(ua)) return 'Instagram';
  if (/DuckDuckGo/i.test(ua)) return 'DuckDuckGo';
  if (/XiaoMiBrowser/i.test(ua)) return 'XiaoMiBrowser';
  if (/MiuiBrowser/i.test(ua)) return 'MiuiBrowser';
  if (/Safari\//i.test(ua) && !/Chrome|CriOS|Chromium/i.test(ua)) return 'Safari';
  return null;
}

const OTHER_DEVICE_UA_RE = /smart-?tv|smarttv|tizen|web0s|webos|bravia|aftb|aftm|aftt|afts|googletv|appletv|roku|crkey|viera|netcast|hbbtv|playstation|xbox|nintendo/i;
const MOBILE_ONLY_BROWSER_RE = /xiaomibrowser|miuibrowser|heytapbrowser|vivobrowser|huaweibrowser|ucbrowser|opera mini/i;

export function parseClientTelemetry(
  headers: Headers,
  opts?: { isTouchMac?: boolean },
): ClientTelemetry {
  const ua = headers.get('user-agent') ?? '';
  const chMobile = headers.get('sec-ch-ua-mobile')?.trim() ?? '';
  const chPlatform = headers.get('sec-ch-ua-platform');
  const chUa = headers.get('sec-ch-ua');

  let os = parseSecChPlatform(chPlatform) ?? parseOsFromUa(ua);
  const browser = parseBrowserFromSecChUa(chUa) ?? parseBrowserFromUa(ua);

  const isMobileOnlyBrowser = MOBILE_ONLY_BROWSER_RE.test(`${ua} ${chUa ?? ''} ${browser ?? ''}`);
  const isTouchMacMatch = opts?.isTouchMac === true && (os === 'macOS' || /macintosh|mac os x/i.test(ua));

  let deviceType: DeviceType = 'other';
  if (OTHER_DEVICE_UA_RE.test(ua)) {
    deviceType = 'other';
  } else if (
    /ipad|tablet|playbook|silk\//i.test(ua)
    || (!isMobileOnlyBrowser && /android/i.test(ua) && !/mobile/i.test(ua))
    || isTouchMacMatch
  ) {
    deviceType = 'tablet';
    if (isTouchMacMatch) {
      os = 'iPadOS';
    }
  } else if (
    chMobile === '?1'
    || /iphone|ipod|mobile|windows phone|iemobile|opera mini/i.test(ua)
    || isMobileOnlyBrowser
    || os === 'iOS'
    || (os === 'Android' && !/tablet|pad/i.test(ua))
  ) {
    deviceType = 'mobile';
  } else if (chMobile === '?0' || /windows nt|macintosh|mac os x|linux x86_64|x11|cros/i.test(ua)) {
    deviceType = 'desktop';
  }

  return { deviceType, browser, os };
}

export function formatGeoLocation(geo: {
  city?: string | null;
  region?: string | null;
  country?: string | null;
}): string | null {
  const parts: string[] = [];
  const city = geo.city?.trim() || null;
  const regionRaw = geo.region?.trim() || null;
  const region = regionRaw && !/^\d+$/.test(regionRaw) ? regionRaw : null;
  const country = geo.country?.trim() || null;

  if (city) parts.push(city);
  if (region && region !== city) parts.push(region);
  if (country) parts.push(country);

  return parts.length > 0 ? parts.join(', ') : null;
}

export function formatDeviceLabel(deviceType: DeviceType | string | null | undefined): string {
  switch (deviceType) {
    case 'desktop': return 'Desktop';
    case 'mobile': return 'Mobile';
    case 'tablet': return 'Tablet';
    default: return 'Other';
  }
}

export function formatBrowserOs(client: { browser?: string | null; os?: string | null }): string | null {
  const parts = [client.browser?.trim(), client.os?.trim()].filter((v): v is string => !!v);
  return parts.length > 0 ? parts.join(' · ') : null;
}

export function formatDeviceSummary(client: {
  deviceType?: DeviceType | string | null;
  browser?: string | null;
  os?: string | null;
}): string | null {
  const browserOs = formatBrowserOs(client);
  const deviceLabel = client.deviceType ? formatDeviceLabel(client.deviceType) : null;
  if (browserOs && deviceLabel) return `${browserOs} (${deviceLabel})`;
  return browserOs ?? deviceLabel ?? null;
}

export type ClockOutSource = 'user' | 'auto' | 'admin';

export interface ClockInTelemetryPayload {
  clock_in_ip: string | null;
  clock_in_country: string | null;
  clock_in_region: string | null;
  clock_in_city: string | null;
  clock_in_device_type: DeviceType;
  clock_in_browser: string | null;
  clock_in_os: string | null;
}

export interface ClockOutTelemetryPayload {
  clock_out_ip: string | null;
  clock_out_country: string | null;
  clock_out_region: string | null;
  clock_out_city: string | null;
  clock_out_device_type: DeviceType;
  clock_out_browser: string | null;
  clock_out_os: string | null;
  clock_out_source: 'user';
}

export function buildClockInTelemetry(
  headers: Headers,
  opts?: { isTouchMac?: boolean },
): ClockInTelemetryPayload {
  const geo = extractGeoFromHeaders(headers);
  const client = parseClientTelemetry(headers, opts);
  return {
    clock_in_ip: geo.ip,
    clock_in_country: geo.country,
    clock_in_region: geo.region,
    clock_in_city: geo.city,
    clock_in_device_type: client.deviceType,
    clock_in_browser: client.browser,
    clock_in_os: client.os,
  };
}

export function buildClockOutTelemetry(
  headers: Headers,
  opts?: { isTouchMac?: boolean },
): ClockOutTelemetryPayload {
  const geo = extractGeoFromHeaders(headers);
  const client = parseClientTelemetry(headers, opts);
  return {
    clock_out_ip: geo.ip,
    clock_out_country: geo.country,
    clock_out_region: geo.region,
    clock_out_city: geo.city,
    clock_out_device_type: client.deviceType,
    clock_out_browser: client.browser,
    clock_out_os: client.os,
    clock_out_source: 'user',
  };
}

export async function recordSessionEvent(opts: {
  userId: number;
  eventType: SessionEventType;
  headers: Headers;
  dedupeWindowMs?: number;
  isTouchMac?: boolean;
}): Promise<void> {
  try {
    const admin = createAdminClient();
    if (opts.dedupeWindowMs && opts.dedupeWindowMs > 0) {
      const sinceIso = new Date(Date.now() - opts.dedupeWindowMs).toISOString();
      const { data: recent, error: lookupErr } = await admin
        .from('user_session_events')
        .select('id')
        .eq('user_id', opts.userId)
        .eq('event_type', opts.eventType)
        .gte('created_at', sinceIso)
        .limit(1);
      if (lookupErr) {
        console.error('[telemetry] session lookup failed:', lookupErr.message);
        return;
      }
      if ((recent ?? []).length > 0) return;
    }

    const geo = extractGeoFromHeaders(opts.headers);
    const client = parseClientTelemetry(opts.headers, { isTouchMac: opts.isTouchMac });
    const { error } = await admin.from('user_session_events').insert({
      user_id: opts.userId,
      event_type: opts.eventType,
      ip: geo.ip,
      country: geo.country,
      region: geo.region,
      city: geo.city,
      device_type: client.deviceType,
      browser: client.browser,
      os: client.os,
    });
    if (error) console.error('[telemetry] session insert failed:', error.message);
  } catch (err) {
    console.error('[telemetry] session insert threw:', err);
  }
}
