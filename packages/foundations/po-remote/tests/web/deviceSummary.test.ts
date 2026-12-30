import { describe, expect, it } from 'vitest';

import { deviceSummary, deviceSummaryText } from '../../src/extensions/(frontend)/_lib/deviceSummary';

const t = (_key: string, fallback: string, vars?: Record<string, string>): string =>
  fallback.replace(/\{(\w+)\}/gu, (_, name: string) => vars?.[name] ?? '');

describe('deviceSummary', () => {
  it('reads the browser before its look-alikes and the phone before macOS', () => {
    expect(
      deviceSummary(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
      ),
    ).toEqual({ browser: 'Safari', os: 'iPhone' });
    expect(
      deviceSummary(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36 Edg/120.0',
      ),
    ).toEqual({ browser: 'Edge', os: 'Windows' });
    expect(
      deviceSummary(
        'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Mobile Safari/537.36',
      ),
    ).toEqual({ browser: 'Chrome', os: 'Android' });
  });

  it('falls back to the raw header, then to a neutral label', () => {
    expect(deviceSummaryText('Mozilla/5.0 (Macintosh) Firefox/121.0', t)).toBe('Firefox on macOS');
    expect(deviceSummaryText('curl/8.4', t)).toBe('curl/8.4');
    expect(deviceSummaryText(undefined, t)).toBe('Unknown device');
  });
});
