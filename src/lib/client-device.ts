export function detectTouchMac(): boolean {
  if (typeof navigator === 'undefined') return false;
  const isMac = navigator.platform === 'MacIntel' || /Macintosh/i.test(navigator.userAgent ?? '');
  return isMac && (navigator.maxTouchPoints ?? 0) > 1;
}
