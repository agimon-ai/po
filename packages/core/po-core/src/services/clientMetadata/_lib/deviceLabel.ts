const DEVICE_HINTS: readonly { pattern: RegExp; label: string }[] = [
  { pattern: /iphone/iu, label: 'iPhone' },
  { pattern: /ipad/iu, label: 'iPad' },
  { pattern: /android/iu, label: 'Android' },
  { pattern: /macintosh|mac os x/iu, label: 'Mac' },
  { pattern: /windows/iu, label: 'Windows' },
  { pattern: /linux/iu, label: 'Linux' },
];

const BROWSER_HINTS: readonly { pattern: RegExp; label: string }[] = [
  // Order matters: every Chromium user agent also says Safari, and Edge says both.
  { pattern: /edg\//iu, label: 'Edge' },
  { pattern: /firefox\//iu, label: 'Firefox' },
  { pattern: /chrome\/|crios\//iu, label: 'Chrome' },
  { pattern: /safari\//iu, label: 'Safari' },
];

/** Bounded display hints, never the raw user agent or an authorization signal. */
export function clientDeviceLabelsFor(userAgent: string): { platform?: string; browser?: string } {
  return {
    platform: DEVICE_HINTS.find((hint) => hint.pattern.test(userAgent))?.label,
    browser: BROWSER_HINTS.find((hint) => hint.pattern.test(userAgent))?.label,
  };
}

/** A human label for the device list, best effort. */
export function deviceLabelFor(userAgent: string): string {
  const { platform, browser } = clientDeviceLabelsFor(userAgent);
  if (platform !== undefined && browser !== undefined) return `${platform} · ${browser}`;
  return platform ?? browser ?? 'paired device';
}
