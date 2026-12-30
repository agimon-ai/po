import {
  defineIntelligenceContributor,
  PO_INTELLIGENCE_SCHEMA_VERSION,
  type IntelligenceAudience,
  type IntelligenceAuthorityContext,
  type IntelligenceCollectContext,
  type IntelligenceContribution,
  type IntelligenceContributorDefinition,
  type IntelligenceDeltaBatch,
  type IntelligenceReference,
} from '@agimon-ai/po-core/intelligence';

import type { CalendarEvent } from '../../types/calendar';
import { sameCalendarOwner } from '../calendarScope';
import { isRetiredCalendarWake } from '../calendarWake';
import type { CalendarIntelligenceOptions } from './type';

export const CALENDAR_INTELLIGENCE_CONTRIBUTOR_ID = 'po-calendar';
export const CALENDAR_INTELLIGENCE_CONTRIBUTOR_VERSION = '1.0.0';
export const CALENDAR_AVAILABILITY_GRANT = 'calendar:availability';
export const CALENDAR_MAX_BATCH_BYTES = 8 * 1024;
export const CALENDAR_MAX_SIGNAL_COUNT = 8;
export const CALENDAR_MAX_RENDERED_CHARS = 1_200;
export const CALENDAR_MAX_CURSOR_BYTES = 2 * 1024;
export const CALENDAR_MAX_CURSOR_ENTRIES = 64;
export const CALENDAR_MAX_REMOVED_IDS = 32;
export const CALENDAR_MAX_TOMBSTONE_ID_LENGTH = 160;

const CALENDAR_INTELLIGENCE_FAMILIES = ['signal', 'opportunity', 'suppression', 'guidance'] as const;

const DEFAULT_HORIZON_MS = 24 * 60 * 60 * 1000;
const DEFAULT_PREP_LOOKAHEAD_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MIN_PREP_WINDOW_MS = 15 * 60 * 1000;
const DEFAULT_COMMITMENT_DURATION_MS = 30 * 60 * 1000;
const DEFAULT_REVISION_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_TTL_MS = 60 * 60 * 1000;
const MAX_ACTIVE_EVENTS = 200;
const MAX_TITLE_LENGTH = 80;
const AVAILABILITY_BUCKET_MS = 60 * 60 * 1000;
const MS_PER_MINUTE = 60_000;

const UTF8_ENCODER = new TextEncoder();

interface CalendarCursorState {
  readonly v: 1;
  readonly fp: string;
  readonly rev: Record<string, number>;
  readonly st: Record<string, CalendarEvent['status']>;
  readonly ids: string[];
}

interface ApproachingEntry {
  readonly event: CalendarEvent;
  readonly startMs: number;
  readonly endMs: number;
  readonly signalId: string;
  readonly ref: IntelligenceReference;
  readonly authorized: boolean;
  readonly busy: boolean;
}

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).byteLength;
}

function isValidBoundedId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= CALENDAR_MAX_TOMBSTONE_ID_LENGTH;
}

function renderedCharsOfItem(item: IntelligenceContribution): number {
  switch (item.kind) {
    case 'signal':
      return item.summary.length + (item.window?.label?.length ?? 0);
    case 'opportunity':
      return item.summary.length + item.expectedBenefit.length;
    case 'guidance':
      return item.text.length;
    case 'direction':
      return item.desiredOutcome.length;
    case 'suppression':
    case 'inspection':
      return 0;
  }
}

function throwIfAborted(signal: AbortSignal): void {
  if (!signal.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new Error(typeof signal.reason === 'string' ? signal.reason : 'Calendar intelligence collection aborted.');
}

function parseTimestamp(value: string): number {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`Invalid intelligence collection timestamp: "${value}".`);
  return ms;
}

function sanitizeTitle(title: string): string {
  const compact = title.replace(/\s+/gu, ' ').trim();
  if (!compact) return 'Untitled commitment';
  return compact.length > MAX_TITLE_LENGTH ? compact.slice(0, MAX_TITLE_LENGTH) : compact;
}

function eventReference(event: CalendarEvent, windowId?: string): IntelligenceReference {
  return {
    namespace: CALENDAR_INTELLIGENCE_CONTRIBUTOR_ID,
    resourceType: 'calendar-event',
    resourceId: event.id,
    revision: String(event.revision),
    ...(windowId ? { windowId } : {}),
  };
}

function eventCorrelation(event: CalendarEvent) {
  return [{ namespace: CALENDAR_INTELLIGENCE_CONTRIBUTOR_ID, kind: 'event', value: event.id }];
}

function deriveAudience(authority: IntelligenceAuthorityContext): IntelligenceAudience {
  if (authority.lane === 'private') {
    const scope = authority.spaceId && authority.parentSpaceId ? 'personal-in-space' : 'personal';
    return {
      scope,
      partitionKey: authority.partitionKey,
      ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
    };
  }
  const isOrgSeat = authority.constituency === 'org-seat' && Boolean(authority.seatId);
  return {
    scope: isOrgSeat ? 'org-seat' : 'workspace',
    partitionKey: authority.partitionKey,
    ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
    ...(isOrgSeat && authority.seatId ? { seatId: authority.seatId } : {}),
  };
}

function isDetailAuthorized(event: CalendarEvent, authority: IntelligenceAuthorityContext): boolean {
  if (authority.lane === 'private') return true;
  // Organizational lanes may reveal calendar details only when explicitly shared and marked safe for peers.
  return event.centralJob?.visibility === 'shared' && event.peerTitleSafe === true;
}

function isAvailabilityAuthorized(authority: IntelligenceAuthorityContext): boolean {
  return authority.lane === 'private' || authority.grants.includes(CALENDAR_AVAILABILITY_GRANT);
}

function parseCursor(raw: string | undefined, authorityFingerprint: string): CalendarCursorState | undefined {
  if (!raw || raw.length > CALENDAR_MAX_CURSOR_BYTES || utf8ByteLength(raw) > CALENDAR_MAX_CURSOR_BYTES) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const candidate = parsed as Record<string, unknown>;
  if (candidate['v'] !== 1 || candidate['fp'] !== authorityFingerprint) return undefined;
  const revRaw = candidate['rev'];
  const stRaw = candidate['st'];
  const idsRaw = candidate['ids'];
  if (
    !revRaw ||
    typeof revRaw !== 'object' ||
    Array.isArray(revRaw) ||
    !stRaw ||
    typeof stRaw !== 'object' ||
    Array.isArray(stRaw) ||
    !Array.isArray(idsRaw)
  ) {
    return undefined;
  }
  const rev: Record<string, number> = {};
  for (const [key, value] of Object.entries(revRaw as Record<string, unknown>)) {
    if (Object.keys(rev).length >= CALENDAR_MAX_CURSOR_ENTRIES) break;
    if (isValidBoundedId(key) && typeof value === 'number' && Number.isFinite(value)) rev[key] = value;
  }
  const st: Record<string, CalendarEvent['status']> = {};
  for (const [key, value] of Object.entries(stRaw as Record<string, unknown>)) {
    if (Object.keys(st).length >= CALENDAR_MAX_CURSOR_ENTRIES) break;
    if (
      isValidBoundedId(key) &&
      (value === 'active' || value === 'paused' || value === 'cancelled' || value === 'done')
    ) {
      st[key] = value;
    }
  }
  const seenIds = new Set<string>();
  const ids: string[] = [];
  for (const entry of idsRaw) {
    if (ids.length >= CALENDAR_MAX_CURSOR_ENTRIES) break;
    if (isValidBoundedId(entry) && !seenIds.has(entry)) {
      seenIds.add(entry);
      ids.push(entry);
    }
  }
  return { v: 1, fp: authorityFingerprint, rev, st, ids };
}

function encodeCursor(
  authorityFingerprint: string,
  events: readonly CalendarEvent[],
  emittedIds: readonly string[],
): string {
  const rev: Record<string, number> = {};
  const st: Record<string, CalendarEvent['status']> = {};
  const ids: string[] = [];
  const state: CalendarCursorState = {
    v: 1,
    fp: authorityFingerprint,
    rev,
    st,
    ids,
  };

  let encoded = JSON.stringify(state);
  let eventCount = 0;
  for (const event of events) {
    if (eventCount >= CALENDAR_MAX_CURSOR_ENTRIES) break;
    if (!isValidBoundedId(event.id)) continue;
    rev[event.id] = event.revision;
    st[event.id] = event.status;
    const candidate = JSON.stringify(state);
    if (utf8ByteLength(candidate) > CALENDAR_MAX_CURSOR_BYTES) {
      delete rev[event.id];
      delete st[event.id];
      break;
    }
    encoded = candidate;
    eventCount += 1;
  }

  const seenIds = new Set<string>();
  for (const id of emittedIds) {
    if (ids.length >= CALENDAR_MAX_CURSOR_ENTRIES) break;
    if (!isValidBoundedId(id) || seenIds.has(id)) continue;
    seenIds.add(id);
    ids.push(id);
    const candidate = JSON.stringify(state);
    if (utf8ByteLength(candidate) > CALENDAR_MAX_CURSOR_BYTES) {
      ids.pop();
      break;
    }
    encoded = candidate;
  }

  return encoded;
}

function buildBatch(
  items: readonly IntelligenceContribution[],
  removedIds: readonly string[],
  nextCursor: string,
  isDelta: boolean,
): IntelligenceDeltaBatch {
  return {
    items: [...items],
    ...(isDelta ? { removedIds: [...removedIds] } : {}),
    nextCursor,
    isDelta,
  };
}

/**
 * Pure, read-only Calendar intelligence contributor for proactive steering.
 * Enforces owner isolation, lane-bounded audience scoping, host-authorized
 * coarse availability, private-detail/ID redaction in organizational lanes,
 * and strict payload, signal, rendered-char, cursor, and tombstone budgets.
 */
export function createCalendarIntelligenceContributor(
  options: CalendarIntelligenceOptions,
): IntelligenceContributorDefinition<typeof CALENDAR_INTELLIGENCE_FAMILIES> {
  const selfOwner = {
    level: 'session' as const,
    workspaceId: options.owner.workspaceId,
    sessionId: options.owner.sessionId,
  };
  const horizonMs = options.horizonMs ?? DEFAULT_HORIZON_MS;
  const prepLookaheadMs = options.prepLookaheadMs ?? DEFAULT_PREP_LOOKAHEAD_MS;
  const minPrepWindowMs = options.minPrepWindowMs ?? DEFAULT_MIN_PREP_WINDOW_MS;
  const commitmentDurationMs = options.commitmentDurationMs ?? DEFAULT_COMMITMENT_DURATION_MS;
  const revisionWindowMs = options.revisionWindowMs ?? DEFAULT_REVISION_WINDOW_MS;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;

  return defineIntelligenceContributor({
    id: CALENDAR_INTELLIGENCE_CONTRIBUTOR_ID,
    label: 'Calendar',
    version: CALENDAR_INTELLIGENCE_CONTRIBUTOR_VERSION,
    description:
      'Approaching commitments, preparation windows, occurrence revisions and cancellations, authorized availability, and schedule conflicts.',
    families: CALENDAR_INTELLIGENCE_FAMILIES,
    supportsDelta: true,
    maxSignalCount: CALENDAR_MAX_SIGNAL_COUNT,
    async collect(context: IntelligenceCollectContext): Promise<IntelligenceDeltaBatch> {
      throwIfAborted(context.signal);
      options.assertAvailable?.();

      const { authority } = context;
      if (authority.sessionId !== options.owner.sessionId) {
        throw new Error('Calendar intelligence authority session does not match contributor owner.');
      }
      if (authority.workspaceId !== undefined && authority.workspaceId !== options.owner.workspaceId) {
        throw new Error('Calendar intelligence authority workspace does not match contributor owner.');
      }

      const nowMs = parseTimestamp(context.now);
      const observedAt = new Date(nowMs).toISOString();
      const expiresAt = new Date(nowMs + ttlMs).toISOString();
      const audience = deriveAudience(authority);
      const prevCursor = parseCursor(context.cursor, authority.authorityFingerprint);
      const availabilityAuthorized = isAvailabilityAuthorized(authority);
      const isDelta = prevCursor !== undefined;

      const schedule = await options.ownedSchedule();
      throwIfAborted(context.signal);
      if (schedule.status !== 'ok') {
        throw new Error(schedule.reason);
      }

      const ownedEvents = schedule.events
        .filter((event) => sameCalendarOwner(selfOwner, event.owner) && !isRetiredCalendarWake(event))
        .toSorted((a, b) => a.id.localeCompare(b.id));

      // Only events whose details are authorized for this lane are ever recorded in the cursor.
      const cursorEvents = ownedEvents.filter((event) => isDetailAuthorized(event, authority));

      const activeEvents = ownedEvents.filter((event) => event.status === 'active');
      const canCheckBusy = activeEvents.length <= MAX_ACTIVE_EVENTS;
      const busyIds = new Set<string>();
      if (canCheckBusy) {
        for (const event of activeEvents) {
          throwIfAborted(context.signal);
          if (!isDetailAuthorized(event, authority)) continue;
          if (await schedule.busy(event.id)) busyIds.add(event.id);
        }
      }

      const items: IntelligenceContribution[] = [];
      let signalCount = 0;
      let renderedChars = 0;

      const computeRemovedIds = (emittedIds: readonly string[]): string[] => {
        if (!prevCursor) return [];
        const emittedIdSet = new Set(emittedIds);
        return prevCursor.ids
          .filter((id) => !emittedIdSet.has(id) && isValidBoundedId(id))
          .slice(0, CALENDAR_MAX_REMOVED_IDS);
      };

      const pushItem = (item: IntelligenceContribution): boolean => {
        if (item.kind === 'signal' && signalCount >= CALENDAR_MAX_SIGNAL_COUNT) return false;
        const itemChars = renderedCharsOfItem(item);
        if (renderedChars + itemChars > CALENDAR_MAX_RENDERED_CHARS) return false;

        const nextItems = [...items, item];
        const nextEmittedIds = nextItems.map((entry) => entry.id);
        const nextRemovedIds = computeRemovedIds(nextEmittedIds);
        const nextCursor = encodeCursor(authority.authorityFingerprint, cursorEvents, nextEmittedIds);
        const candidateBatch = buildBatch(nextItems, nextRemovedIds, nextCursor, isDelta);
        if (utf8ByteLength(JSON.stringify(candidateBatch)) > CALENDAR_MAX_BATCH_BYTES) return false;

        items.push(item);
        if (item.kind === 'signal') signalCount += 1;
        renderedChars += itemChars;
        return true;
      };

      const approaching: ApproachingEntry[] = [];
      const emittedAvailabilityBuckets = new Set<number>();

      pushItem({
        version: PO_INTELLIGENCE_SCHEMA_VERSION,
        id: 'po-calendar:guidance:scheduling',
        revision: CALENDAR_INTELLIGENCE_CONTRIBUTOR_VERSION,
        observedAt,
        expiresAt,
        audience,
        kind: 'guidance',
        appliesTo: [],
        references: [],
        guidanceType: 'calendar-scheduling',
        text: 'Use Calendar only for wall-clock or cron-bound commitments. Do not duplicate or retime existing commitments without approval.',
      });

      for (const event of ownedEvents) {
        const authorized = isDetailAuthorized(event, authority);

        // Unauthorized events in organizational lanes never expose IDs, revisions, cancellations, pauses, or exact details.
        if (!authorized) {
          if (!availabilityAuthorized) continue;
          if (event.status !== 'active') continue;
          if (event.nextDueAt === null || event.nextDueAt < nowMs || event.nextDueAt > nowMs + horizonMs) {
            continue;
          }
          const startMs = event.nextDueAt;
          const endMs = startMs + commitmentDurationMs;
          const bucketStartMs = Math.floor(startMs / AVAILABILITY_BUCKET_MS) * AVAILABILITY_BUCKET_MS;
          if (emittedAvailabilityBuckets.has(bucketStartMs)) continue;
          const bucketEndMs = Math.max(
            bucketStartMs + AVAILABILITY_BUCKET_MS,
            Math.ceil(endMs / AVAILABILITY_BUCKET_MS) * AVAILABILITY_BUCKET_MS,
          );
          const pushed = pushItem({
            version: PO_INTELLIGENCE_SCHEMA_VERSION,
            id: `po-calendar:availability:${bucketStartMs}`,
            revision: '1',
            observedAt,
            expiresAt: new Date(Math.min(bucketEndMs, nowMs + ttlMs)).toISOString(),
            audience,
            references: [
              {
                namespace: CALENDAR_INTELLIGENCE_CONTRIBUTOR_ID,
                resourceType: 'calendar-availability',
                resourceId: `bucket-${bucketStartMs}`,
                revision: '1',
                windowId: `${bucketStartMs}-${bucketEndMs}`,
              },
            ],
            kind: 'signal',
            signalType: 'calendar-availability',
            state: 'busy',
            summary: 'Busy during an upcoming window.',
            window: {
              startAt: new Date(bucketStartMs).toISOString(),
              endAt: new Date(bucketEndMs).toISOString(),
            },
          });
          if (pushed) emittedAvailabilityBuckets.add(bucketStartMs);
          continue;
        }

        const safeTitle = sanitizeTitle(event.title);
        const prevRev = prevCursor?.rev[event.id];
        const prevStatus = prevCursor?.st[event.id];
        const isChangedSinceCursor =
          prevCursor !== undefined &&
          (prevRev !== event.revision || (prevStatus !== undefined && prevStatus !== event.status));
        const isRecentChange = event.updatedAt >= nowMs - revisionWindowMs && event.updatedAt <= nowMs + ttlMs;

        if (event.status === 'cancelled') {
          if (isChangedSinceCursor || isRecentChange) {
            const ref = eventReference(event);
            pushItem({
              version: PO_INTELLIGENCE_SCHEMA_VERSION,
              id: `po-calendar:cancelled:${event.id}:${event.revision}`,
              revision: String(event.revision),
              observedAt,
              expiresAt,
              audience,
              references: [ref],
              correlationKeys: eventCorrelation(event),
              kind: 'signal',
              signalType: 'calendar-commitment-cancelled',
              state: 'cancelled',
              summary: `Commitment cancelled: ${safeTitle}.`,
            });
            pushItem({
              version: PO_INTELLIGENCE_SCHEMA_VERSION,
              id: `po-calendar:suppression:cancelled:${event.id}:${event.revision}`,
              revision: String(event.revision),
              observedAt,
              expiresAt,
              audience,
              references: [ref],
              correlationKeys: eventCorrelation(event),
              kind: 'suppression',
              targetRefs: [ref],
              reason: 'not-actionable',
              until: expiresAt,
              invalidatedBy: [ref],
            });
          }
          continue;
        }

        if (event.status === 'paused') {
          if (isChangedSinceCursor || isRecentChange) {
            const ref = eventReference(event);
            pushItem({
              version: PO_INTELLIGENCE_SCHEMA_VERSION,
              id: `po-calendar:paused:${event.id}:${event.revision}`,
              revision: String(event.revision),
              observedAt,
              expiresAt,
              audience,
              references: [ref],
              correlationKeys: eventCorrelation(event),
              kind: 'signal',
              signalType: 'calendar-commitment-paused',
              state: 'paused',
              summary: `Commitment paused: ${safeTitle}.`,
            });
            pushItem({
              version: PO_INTELLIGENCE_SCHEMA_VERSION,
              id: `po-calendar:suppression:paused:${event.id}:${event.revision}`,
              revision: String(event.revision),
              observedAt,
              expiresAt,
              audience,
              references: [ref],
              correlationKeys: eventCorrelation(event),
              kind: 'suppression',
              targetRefs: [ref],
              reason: 'snoozed',
              until: expiresAt,
              invalidatedBy: [ref],
            });
          }
          continue;
        }

        if (event.status !== 'active') continue;

        const isBusy = busyIds.has(event.id);
        const ref = eventReference(event);

        if (prevCursor !== undefined && prevRev !== undefined && prevRev !== event.revision) {
          pushItem({
            version: PO_INTELLIGENCE_SCHEMA_VERSION,
            id: `po-calendar:revised:${event.id}:${event.revision}`,
            revision: String(event.revision),
            observedAt,
            expiresAt,
            audience,
            references: [ref],
            correlationKeys: eventCorrelation(event),
            kind: 'signal',
            signalType: 'calendar-commitment-revised',
            state: 'revised',
            summary: `Commitment revised (r${event.revision}): ${safeTitle}.`,
          });
        }

        if (isBusy) {
          pushItem({
            version: PO_INTELLIGENCE_SCHEMA_VERSION,
            id: `po-calendar:suppression:busy:${event.id}:${event.revision}`,
            revision: String(event.revision),
            observedAt,
            expiresAt,
            audience,
            references: [ref],
            correlationKeys: eventCorrelation(event),
            kind: 'suppression',
            targetRefs: [ref],
            reason: 'already-in-progress',
            until: expiresAt,
            invalidatedBy: [ref],
          });
        }

        if (event.nextDueAt === null || event.nextDueAt < nowMs || event.nextDueAt > nowMs + horizonMs) {
          continue;
        }

        const startMs = event.nextDueAt;
        const endMs = startMs + commitmentDurationMs;
        const windowId = `${event.id}@${startMs}`;
        const windowedRef = eventReference(event, windowId);
        const signalId = `po-calendar:approaching:${event.id}:${event.revision}:${startMs}`;
        const minutesUntil = Math.max(0, Math.round((startMs - nowMs) / MS_PER_MINUTE));

        const pushed = pushItem({
          version: PO_INTELLIGENCE_SCHEMA_VERSION,
          id: signalId,
          revision: String(event.revision),
          observedAt,
          expiresAt: new Date(Math.min(endMs, nowMs + ttlMs)).toISOString(),
          audience,
          references: [windowedRef],
          correlationKeys: eventCorrelation(event),
          kind: 'signal',
          signalType: 'calendar-commitment-approaching',
          state: isBusy ? 'in-progress' : 'approaching',
          summary: `Upcoming commitment "${safeTitle}" starts in ${minutesUntil}m.`,
          measurement: { value: minutesUntil, unit: 'minutes' },
          window: {
            startAt: new Date(startMs).toISOString(),
            endAt: new Date(endMs).toISOString(),
            label: safeTitle,
          },
        });

        if (pushed) {
          approaching.push({
            event,
            startMs,
            endMs,
            signalId,
            ref: windowedRef,
            authorized: true,
            busy: isBusy,
          });
        }
      }

      approaching.sort((a, b) => a.startMs - b.startMs || a.event.id.localeCompare(b.event.id));

      // Preparation windows: only emit actionable preparation advice for authorized commitments.
      let cursorEndMs = nowMs;
      for (const entry of approaching) {
        const freeStartMs = Math.max(nowMs, cursorEndMs);
        const gapMs = entry.startMs - freeStartMs;
        if (entry.authorized && !entry.busy && entry.startMs <= nowMs + prepLookaheadMs && gapMs >= minPrepWindowMs) {
          const gapMinutes = Math.floor(gapMs / MS_PER_MINUTE);
          const safeTitle = sanitizeTitle(entry.event.title);
          pushItem({
            version: PO_INTELLIGENCE_SCHEMA_VERSION,
            id: `po-calendar:prep:${entry.event.id}:${entry.event.revision}:${entry.startMs}`,
            revision: String(entry.event.revision),
            observedAt,
            expiresAt: new Date(entry.startMs).toISOString(),
            audience,
            references: [entry.ref],
            correlationKeys: eventCorrelation(entry.event),
            kind: 'opportunity',
            intent: 'prepare',
            summary: `Preparation window of ${gapMinutes}m before "${safeTitle}".`,
            evidenceRefs: [entry.signalId],
            expectedBenefit: 'Practical window to prepare before the commitment starts.',
            deadline: new Date(entry.startMs).toISOString(),
            costHint: 'low',
          });
        }
        if (entry.endMs > cursorEndMs) cursorEndMs = entry.endMs;
      }

      // Schedule conflicts: detect pairwise overlaps among authorized approaching active commitments.
      for (let i = 0; i < approaching.length; i++) {
        const first = approaching[i]!;
        for (let j = i + 1; j < approaching.length; j++) {
          const second = approaching[j]!;
          if (second.startMs >= first.endMs) break;
          const overlapStart = Math.max(first.startMs, second.startMs);
          const overlapEnd = Math.min(first.endMs, second.endMs);
          pushItem({
            version: PO_INTELLIGENCE_SCHEMA_VERSION,
            id: `po-calendar:conflict:${first.event.id}:${first.event.revision}:${second.event.id}:${second.event.revision}`,
            revision: `${first.event.revision}:${second.event.revision}`,
            observedAt,
            expiresAt: new Date(overlapEnd).toISOString(),
            audience,
            references: [first.ref, second.ref],
            correlationKeys: [...eventCorrelation(first.event), ...eventCorrelation(second.event)],
            kind: 'signal',
            signalType: 'calendar-conflict',
            state: 'conflict',
            summary: `Schedule conflict between "${sanitizeTitle(first.event.title)}" and "${sanitizeTitle(second.event.title)}".`,
            window: {
              startAt: new Date(overlapStart).toISOString(),
              endAt: new Date(overlapEnd).toISOString(),
            },
          });
        }
      }

      const emittedIds = items.map((item) => item.id);
      const nextCursor = encodeCursor(authority.authorityFingerprint, cursorEvents, emittedIds);
      const removedIds = computeRemovedIds(emittedIds);
      while (
        removedIds.length > 0 &&
        utf8ByteLength(JSON.stringify(buildBatch(items, removedIds, nextCursor, isDelta))) > CALENDAR_MAX_BATCH_BYTES
      ) {
        removedIds.pop();
      }

      return buildBatch(items, removedIds, nextCursor, isDelta);
    },
  });
}
