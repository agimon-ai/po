/**
 * Local copy of the host's formatRunDuration (src/web/lib/sessionSummary.ts):
 * this plugin keeps zero host-lib imports so its later move into the owning
 * package is a file relocation.
 */
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

export function formatRunDuration(
  elapsedMs: number,
  t?: (key: string, english: string, vars?: Readonly<Record<string, string | number>>) => string,
): string {
  if (elapsedMs < MINUTE_MS) return t?.('workflow.duration.lessThanMinute', '<1m') ?? '<1m';
  if (elapsedMs < HOUR_MS)
    return (
      t?.('workflow.duration.minutes', '{minutes}m', { minutes: Math.floor(elapsedMs / MINUTE_MS) }) ??
      `${Math.floor(elapsedMs / MINUTE_MS)}m`
    );
  const hours = Math.floor(elapsedMs / HOUR_MS);
  const minutes = Math.floor((elapsedMs % HOUR_MS) / MINUTE_MS);
  return (
    t?.('workflow.duration.hoursMinutes', '{hours}h {minutes}m', {
      hours,
      minutes: String(minutes).padStart(2, '0'),
    }) ?? `${hours}h ${String(minutes).padStart(2, '0')}m`
  );
}
