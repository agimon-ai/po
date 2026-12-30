const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;

/** How long a run has gone on, to the minute: "<1m", "12m", "2h 05m". */
export function formatRunDuration(elapsedMs: number): string {
  if (elapsedMs < MINUTE_MS) return '<1m';
  if (elapsedMs < HOUR_MS) return `${Math.floor(elapsedMs / MINUTE_MS)}m`;
  const hours = Math.floor(elapsedMs / HOUR_MS);
  const minutes = Math.floor((elapsedMs % HOUR_MS) / MINUTE_MS);
  return `${hours}h ${String(minutes).padStart(2, '0')}m`;
}

/** A status clock read at `now`: "running · 12m". */
export function clockText(clock: { label: string; since: number }, now: number): string {
  return `${clock.label} · ${formatRunDuration(Math.max(0, now - clock.since))}`;
}

/** Milliseconds until a clock read at `now` shows a different minute. */
export function clockRefreshMs(since: number, now: number): number {
  const elapsed = Math.max(0, now - since);
  return MINUTE_MS - (elapsed % MINUTE_MS);
}
