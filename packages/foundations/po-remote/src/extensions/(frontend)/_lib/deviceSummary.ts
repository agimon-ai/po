/** Browser and operating system read from a user agent, for a person deciding whether a device is theirs. */
export interface DeviceSummary {
  browser?: string;
  os?: string;
}

// Order matters: Edge and Opera also say Chrome, and Chrome also says Safari.
const BROWSERS: ReadonlyArray<[RegExp, string]> = [
  [/\bEdgA?\/|\bEdg\//u, 'Edge'],
  [/\bOPR\//u, 'Opera'],
  [/\bFirefox\/|\bFxiOS\//u, 'Firefox'],
  [/\bChrome\/|\bCriOS\//u, 'Chrome'],
  [/\bSafari\//u, 'Safari'],
];

// iPad and iPhone also say "like Mac OS X"; Android also says Linux.
const SYSTEMS: ReadonlyArray<[RegExp, string]> = [
  [/\biPhone\b/u, 'iPhone'],
  [/\biPad\b/u, 'iPad'],
  [/\bAndroid\b/u, 'Android'],
  [/\bCrOS\b/u, 'ChromeOS'],
  [/\bMac OS X\b|\bMacintosh\b/u, 'macOS'],
  [/\bWindows\b/u, 'Windows'],
  [/\bLinux\b/u, 'Linux'],
];

/** A best-effort guess: the header is set by the device itself, so it is a clue, never proof. */
export function deviceSummary(userAgent: string | undefined): DeviceSummary {
  if (!userAgent) return {};
  return {
    browser: BROWSERS.find(([pattern]) => pattern.test(userAgent))?.[1],
    os: SYSTEMS.find(([pattern]) => pattern.test(userAgent))?.[1],
  };
}

type Translate = (key: string, fallback: string, vars?: Record<string, string>) => string;

/** One readable line, such as "Chrome on macOS", or the raw header when nothing is recognised. */
export function deviceSummaryText(userAgent: string | undefined, t: Translate): string {
  const { browser, os } = deviceSummary(userAgent);
  if (browser && os) return t('remote.ui.browserOnOs', '{browser} on {os}', { browser, os });
  return browser ?? os ?? userAgent ?? t('remote.ui.unknownDevice', 'Unknown device');
}
