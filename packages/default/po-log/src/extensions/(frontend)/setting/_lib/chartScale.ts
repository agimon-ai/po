/**
 * The arithmetic behind the charts, kept out of the components so it can be
 * tested as plain functions and shared by Web and Native without DOM imports.
 */

export interface ChartFormatOptions {
  readonly locale?: string;
  readonly translate?: (key: string, fallback: string, params?: Record<string, string | number>) => string;
}

const defaultTranslate = (_key: string, fallback: string, params?: Record<string, string | number>): string => {
  if (params === undefined) return fallback;
  return fallback.replace(/\{(\w+)\}/g, (_match, name: string) => String(params[name] ?? ''));
};

/** Bar length as a fraction of the track, guarding the all-zero series. */
export function barFraction(value: number, max: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  if (!Number.isFinite(max) || max <= 0) return 0;
  return Math.min(1, value / max);
}

/** The largest value in a series, or 0 for an empty one. */
export function seriesMax(values: readonly number[]): number {
  return values.reduce((highest, value) => (Number.isFinite(value) && value > highest ? value : highest), 0);
}

/**
 * Compact token counts. Charts label axes and bars in a few characters, and a
 * raw nine-digit total makes every row the same illegible width.
 */
export function formatTokens(value: number, options?: ChartFormatOptions): string {
  const translate = options?.translate ?? defaultTranslate;
  const locale = options?.locale ?? 'en';
  if (!Number.isFinite(value)) return translate('log.ui.notReported', 'Not reported');
  if (locale !== 'en') {
    return new Intl.NumberFormat(locale, { notation: 'compact', maximumFractionDigits: 1 }).format(Math.round(value));
  }
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`;
  return String(Math.round(value));
}

/** A metered amount in the largest unit that keeps it short: `1h 10m`, `9m`, `45s`, `17.5 MB`. */
export function formatUsage(value: number, unit: 'seconds' | 'bytes', options?: ChartFormatOptions): string {
  const translate = options?.translate ?? defaultTranslate;
  if (!Number.isFinite(value) || value < 0) return translate('log.ui.notReported', 'Not reported');
  if (unit === 'seconds') {
    const hours = Math.floor(value / 3600);
    const minutes = Math.floor((value % 3600) / 60);
    if (hours > 0) {
      return minutes > 0
        ? translate('log.format.hoursMinutes', '{hours}h {minutes}m', { hours, minutes })
        : translate('log.format.hours', '{hours}h', { hours });
    }
    return minutes > 0
      ? translate('log.format.minutes', '{minutes}m', { minutes })
      : translate('log.format.seconds', '{seconds}s', { seconds: Math.round(value) });
  }
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  if (value >= 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${Math.round(value)} B`;
}

/**
 * Evenly spaced x positions for a series, in the 0..1 range.
 *
 * A single point sits at the left edge rather than dividing by zero, which is
 * what a one-bucket timeline is: the sink answered, there is just one day.
 */
export function evenPositions(count: number): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  return Array.from({ length: count }, (_, index) => index / (count - 1));
}
