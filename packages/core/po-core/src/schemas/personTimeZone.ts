import { defineServiceContract } from './serverScope';

export const PO_PERSON_TIME_ZONE_SERVICE = 'po/person-time-zone';

/** Where a session learned the person's zone. A profile's own zone wins over the device's. */
export type PersonTimeZoneSource = 'profile' | 'device';

export interface PersonTimeZone {
  readonly timeZone: string;
  readonly source: PersonTimeZoneSource;
}

/**
 * The person's IANA timezone for one session. The host records the device zone a client sends with each
 * message; the profile package records the selected profile's zone. Never the server's own zone, because
 * Po may run on a machine far from the person.
 */
export interface PoPersonTimeZone {
  read(): PersonTimeZone | undefined;
  /** The selected profile's zone, or undefined when it declares none. */
  setProfile(timeZone: string | undefined): void;
}

export const PO_PERSON_TIME_ZONE_CONTRACT = defineServiceContract<PoPersonTimeZone>()(PO_PERSON_TIME_ZONE_SERVICE, {
  scope: 'session',
  description: "Read the person's time zone, never the server's own.",
});

/** True for a zone name this runtime's Intl accepts, such as `Australia/Sydney`. */
export function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** The system prompt line. It names no clock time, so it stays stable and the prompt cache holds. */
export function personTimeZoneLine(zone: PersonTimeZone | undefined): string {
  return zone === undefined
    ? "Person's timezone: unknown. Ask the person before acting on a clock time or date; never assume the server's zone."
    : `Person's timezone: ${zone.timeZone} (from their ${zone.source}). Read and write dates and clock times in this zone unless the person names another.`;
}
