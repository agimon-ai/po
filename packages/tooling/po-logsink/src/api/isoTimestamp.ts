import { Schema } from 'effect';

/** ISO calendar dates with minute or finer precision. Ingestion requires UTC. */
export function isoTimestamp(allowOffset: boolean) {
  const zone = allowOffset ? /(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/ : /Z$/;
  const pattern = new RegExp(
    /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?/.source + zone.source,
    'u',
  );
  return Schema.String.check(
    Schema.isPattern(pattern),
    Schema.makeFilter(
      (value) => {
        const date = new Date(value.slice(0, 10));
        return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value.slice(0, 10);
      },
      { message: 'Invalid calendar date' },
    ),
  ).annotate({ format: 'date-time' });
}
