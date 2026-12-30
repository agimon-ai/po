export const STATUS_KEY = 'po-preset';

/** Compact footer text for the selected preset, domains, and profile. */
export function statusText(preset: string, domains: readonly string[], profile?: string): string {
  return [profile ? `*${profile}*` : undefined, `[${preset}]`, domains.join(',')]
    .filter((part) => Boolean(part))
    .join(':');
}
