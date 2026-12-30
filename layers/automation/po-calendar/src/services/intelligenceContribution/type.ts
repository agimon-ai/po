import type { CalendarOwnedSchedule } from '../calendarWake/type';

export interface CalendarIntelligenceOptions {
  /** The session whose owned calendar events this contributor reads. */
  readonly owner: { readonly workspaceId: string; readonly sessionId: string };
  /** Authoritative schedule reader (same source used by calendarWake). */
  readonly ownedSchedule: () => Promise<CalendarOwnedSchedule>;
  /** Optional liveness check called before collection starts. */
  readonly assertAvailable?: () => void;
  /** How far ahead approaching commitments are surfaced (default 24h). */
  readonly horizonMs?: number;
  /** How far ahead preparation window opportunities are surfaced (default 2h). */
  readonly prepLookaheadMs?: number;
  /** Minimum free gap before a commitment to emit a preparation window (default 15m). */
  readonly minPrepWindowMs?: number;
  /** Estimated commitment duration used for conflict detection and windows (default 30m). */
  readonly commitmentDurationMs?: number;
  /** How long recently cancelled or paused events are surfaced without a cursor (default 24h). */
  readonly revisionWindowMs?: number;
  /** Lifetime of emitted contributions before revalidation (default 1h). */
  readonly ttlMs?: number;
}
