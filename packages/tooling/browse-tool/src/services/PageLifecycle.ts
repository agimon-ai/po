/**
 * Standalone Effect 4.2.1 page lifecycle and bounded reservation service.
 *
 * Manages explicit page generation states:
 *   Reserved -> Active -> Closed
 *   Reserved -> Closed
 *
 * Invariants:
 * - Zero locks or awaits occur inside reservation or state transitions.
 * - Every reserved page receives a strictly monotonic generation that is never reused.
 * - Optional capacity bounds and an injected synchronous reservation seam execute
 *   atomically before any async metadata read or listener publication.
 * - Generation-qualified activation, lookup, and closure prevent stale or late
 *   events from mutating or removing a replacement generation.
 * - Cleanup callbacks and reservation releases run at most once even under
 *   re-entrant closure, duplicate close events, or throwing cleanups.
 * - Pure Effect module: no Node built-ins, no ambient env reads, no host coupling.
 */

import { Context, Effect, Layer } from 'effect';

import { PageLifecycleError } from '../dataTypes/PageLifecycleError.js';
import { browseLog } from '../utils/logger.js';

export type PageLifecycleState = 'Reserved' | 'Active' | 'Closed';

export type PageLifecycleMode = 'playwright' | 'extension' | 'vm';

export type PageLifecycleErrorReason =
  | 'invalid-id'
  | 'capacity-exceeded'
  | 'already-reserved'
  | 'stale-generation'
  | 'disposed';

export interface PageReservationRequest {
  readonly id: string;
  readonly browserId: string;
  readonly generation: number;
  readonly ownerId?: string;
  readonly mode: PageLifecycleMode;
  readonly activePageCount: number;
  readonly browserPageCount: number;
}

export interface PageReservation {
  readonly release: () => void;
}

export type PageReserveFn = (request: PageReservationRequest) => PageReservation | void;

export interface PageLifecycleOptions {
  /** Optional hard limit on total reserved + active pages tracked by this service. */
  readonly maxPages?: number;
  /** Optional hard limit on reserved + active pages per browserId. */
  readonly maxPagesPerBrowser?: number;
  /** Optional synchronous reservation seam compatible with host-level admission. */
  readonly reservePage?: PageReserveFn;
}

export interface ReservePageOptions {
  readonly id: string;
  readonly browserId: string;
  readonly ownerId?: string;
  readonly mode: PageLifecycleMode;
  /** Optional per-call synchronous reservation seam (runs after any service-level seam). */
  readonly reservePage?: PageReserveFn;
  /** Optional cleanup invoked at most once when this generation closes. */
  readonly onCleanup?: () => void;
}

export interface PageLifecycleHandle {
  readonly id: string;
  readonly browserId: string;
  readonly ownerId?: string;
  readonly mode: PageLifecycleMode;
  readonly generation: number;
  readonly state: () => PageLifecycleState;
  /** True iff this handle is still the active/reserved record for its page id. */
  readonly isCurrent: () => boolean;
  /** Register a cleanup callback for when this generation closes. Runs immediately if already closed. */
  readonly registerCleanup: (cleanup: () => void) => () => void;
  /** Transition Reserved -> Active iff still current. Returns true if activated. */
  readonly activate: () => boolean;
  /** Transition to Closed iff still current, running cleanups and releasing reservations once. */
  readonly close: () => boolean;
}

export interface PageLifecycleEntrySnapshot {
  readonly id: string;
  readonly browserId: string;
  readonly ownerId?: string;
  readonly mode: PageLifecycleMode;
  readonly generation: number;
  readonly state: PageLifecycleState;
}

export interface PageLifecycleSnapshot {
  readonly activeCount: number;
  readonly reservedCount: number;
  readonly totalCount: number;
  readonly browserCounts: Readonly<Record<string, number>>;
  readonly nextGeneration: number;
  readonly disposed: boolean;
}

export interface PageLifecycleService {
  readonly reserveSync: (options: ReservePageOptions) => PageLifecycleHandle;
  readonly reserve: (options: ReservePageOptions) => Effect.Effect<PageLifecycleHandle, PageLifecycleError>;
  readonly activateSync: (id: string, generation: number) => boolean;
  readonly closeSync: (id: string, generation?: number) => boolean;
  readonly close: (id: string, generation?: number) => Effect.Effect<boolean>;
  readonly isCurrentSync: (id: string, generation: number) => boolean;
  readonly getGenerationSync: (id: string) => number | undefined;
  readonly getStateSync: (id: string) => PageLifecycleState | undefined;
  readonly listActiveSync: () => ReadonlyArray<PageLifecycleEntrySnapshot>;
  readonly closeAllSync: () => number;
  readonly disposeSync: () => number;
  readonly dispose: Effect.Effect<number>;
  readonly snapshotSync: () => PageLifecycleSnapshot;
  readonly snapshot: Effect.Effect<PageLifecycleSnapshot>;
}

export class PageLifecycle extends Context.Service<PageLifecycle, PageLifecycleService>()('browse/PageLifecycle') {}

interface PageRecord {
  readonly id: string;
  readonly browserId: string;
  readonly ownerId: string | undefined;
  readonly mode: PageLifecycleMode;
  readonly generation: number;
  state: PageLifecycleState;
  readonly cleanups: Set<() => void>;
  readonly releases: Array<() => void>;
  released: boolean;
}

function invokeSafely(label: string, fn: () => void): void {
  try {
    fn();
  } catch (error) {
    browseLog.warn(`[PageLifecycle] ${label} failed`, error);
  }
}

export function makePageLifecycle(options: PageLifecycleOptions = {}): Effect.Effect<PageLifecycleService> {
  return Effect.sync(() => {
    const entries = new Map<string, PageRecord>();
    const browserCounts = new Map<string, number>();
    let nextGeneration = 1;
    let disposed = false;

    const getBrowserCount = (browserId: string): number => browserCounts.get(browserId) ?? 0;

    const decrementBrowserCount = (browserId: string): void => {
      const next = getBrowserCount(browserId) - 1;
      if (next <= 0) {
        browserCounts.delete(browserId);
      } else {
        browserCounts.set(browserId, next);
      }
    };

    const runReleases = (record: PageRecord): void => {
      if (record.released) return;
      record.released = true;
      const releases = record.releases.splice(0, record.releases.length);
      for (const release of releases) {
        invokeSafely(`reservation release for ${record.id} (gen ${record.generation})`, release);
      }
    };

    const closeRecord = (record: PageRecord): boolean => {
      if (record.state === 'Closed') return false;
      record.state = 'Closed';
      if (entries.get(record.id) === record) {
        entries.delete(record.id);
      }
      decrementBrowserCount(record.browserId);

      const cleanups = Array.from(record.cleanups);
      record.cleanups.clear();
      for (const cleanup of cleanups) {
        invokeSafely(`cleanup for ${record.id} (gen ${record.generation})`, cleanup);
      }
      runReleases(record);
      return true;
    };

    const isRecordCurrent = (record: PageRecord): boolean =>
      record.state !== 'Closed' && entries.get(record.id) === record;

    const reserveSync = (req: ReservePageOptions): PageLifecycleHandle => {
      if (disposed) {
        throw new PageLifecycleError({
          reason: 'disposed',
          message: 'Cannot reserve page on a disposed PageLifecycle service.',
          id: req.id,
          browserId: req.browserId,
        });
      }
      if (!req.id) {
        throw new PageLifecycleError({
          reason: 'invalid-id',
          message: 'Page id must be a non-empty string.',
          id: req.id,
          browserId: req.browserId,
        });
      }
      if (!req.browserId) {
        throw new PageLifecycleError({
          reason: 'invalid-id',
          message: 'Browser id must be a non-empty string.',
          id: req.id,
          browserId: req.browserId,
        });
      }
      if (entries.has(req.id)) {
        throw new PageLifecycleError({
          reason: 'already-reserved',
          message: `Page "${req.id}" is already reserved.`,
          id: req.id,
          browserId: req.browserId,
        });
      }

      const activePageCount = entries.size;
      const browserPageCount = getBrowserCount(req.browserId);

      if (options.maxPages !== undefined && activePageCount >= options.maxPages) {
        throw new PageLifecycleError({
          reason: 'capacity-exceeded',
          message: `Page limit reached (${activePageCount}/${options.maxPages}).`,
          id: req.id,
          browserId: req.browserId,
        });
      }
      if (options.maxPagesPerBrowser !== undefined && browserPageCount >= options.maxPagesPerBrowser) {
        throw new PageLifecycleError({
          reason: 'capacity-exceeded',
          message: `Browser "${req.browserId}" page limit reached (${browserPageCount}/${options.maxPagesPerBrowser}).`,
          id: req.id,
          browserId: req.browserId,
        });
      }

      const generation = nextGeneration++;
      const reservationRequest: PageReservationRequest = {
        id: req.id,
        browserId: req.browserId,
        generation,
        ownerId: req.ownerId,
        mode: req.mode,
        activePageCount,
        browserPageCount,
      };

      const releases: Array<() => void> = [];
      const seams = [options.reservePage, req.reservePage].filter((seam): seam is PageReserveFn => seam !== undefined);

      try {
        for (const seam of seams) {
          const reservation = seam(reservationRequest);
          if (reservation && typeof reservation.release === 'function') {
            releases.push(reservation.release);
          }
        }
      } catch (error) {
        for (const release of releases.reverse()) {
          invokeSafely(`rollback release for ${req.id} (gen ${generation})`, release);
        }
        throw error;
      }

      const record: PageRecord = {
        id: req.id,
        browserId: req.browserId,
        ownerId: req.ownerId,
        mode: req.mode,
        generation,
        state: 'Reserved',
        cleanups: new Set(),
        releases,
        released: false,
      };

      if (req.onCleanup) {
        record.cleanups.add(req.onCleanup);
      }

      entries.set(req.id, record);
      browserCounts.set(req.browserId, browserPageCount + 1);

      return {
        id: record.id,
        browserId: record.browserId,
        ownerId: record.ownerId,
        mode: record.mode,
        generation: record.generation,
        state: () => record.state,
        isCurrent: () => isRecordCurrent(record),
        registerCleanup: (cleanup: () => void) => {
          if (record.state === 'Closed') {
            invokeSafely(`late cleanup for ${record.id} (gen ${record.generation})`, cleanup);
            return () => undefined;
          }
          record.cleanups.add(cleanup);
          return () => {
            record.cleanups.delete(cleanup);
          };
        },
        activate: () => {
          if (!isRecordCurrent(record) || record.state !== 'Reserved') {
            return false;
          }
          record.state = 'Active';
          return true;
        },
        close: () => closeRecord(record),
      };
    };

    const reserve = (req: ReservePageOptions): Effect.Effect<PageLifecycleHandle, PageLifecycleError> =>
      Effect.try({
        try: () => reserveSync(req),
        catch: (error) =>
          error instanceof PageLifecycleError
            ? error
            : new PageLifecycleError({
                reason: 'capacity-exceeded',
                message: error instanceof Error ? error.message : String(error),
                id: req.id,
                browserId: req.browserId,
              }),
      });

    const activateSync = (id: string, generation: number): boolean => {
      const record = entries.get(id);
      if (!record || record.generation !== generation || record.state !== 'Reserved') {
        return false;
      }
      record.state = 'Active';
      return true;
    };

    const closeSync = (id: string, generation?: number): boolean => {
      const record = entries.get(id);
      if (!record) return false;
      if (generation !== undefined && record.generation !== generation) {
        return false;
      }
      return closeRecord(record);
    };

    const isCurrentSync = (id: string, generation: number): boolean => {
      const record = entries.get(id);
      return record !== undefined && record.state !== 'Closed' && record.generation === generation;
    };

    const getGenerationSync = (id: string): number | undefined => entries.get(id)?.generation;

    const getStateSync = (id: string): PageLifecycleState | undefined => entries.get(id)?.state;

    const listActiveSync = (): ReadonlyArray<PageLifecycleEntrySnapshot> =>
      Array.from(entries.values()).map((record) => ({
        id: record.id,
        browserId: record.browserId,
        ownerId: record.ownerId,
        mode: record.mode,
        generation: record.generation,
        state: record.state,
      }));

    const closeAllSync = (): number => {
      const records = Array.from(entries.values());
      let closed = 0;
      for (const record of records) {
        if (closeRecord(record)) {
          closed += 1;
        }
      }
      return closed;
    };

    const disposeSync = (): number => {
      disposed = true;
      return closeAllSync();
    };

    const snapshotSync = (): PageLifecycleSnapshot => {
      let activeCount = 0;
      let reservedCount = 0;
      for (const record of entries.values()) {
        if (record.state === 'Active') activeCount += 1;
        else if (record.state === 'Reserved') reservedCount += 1;
      }
      const counts: Record<string, number> = {};
      for (const [browserId, count] of browserCounts.entries()) {
        counts[browserId] = count;
      }
      return {
        activeCount,
        reservedCount,
        totalCount: entries.size,
        browserCounts: counts,
        nextGeneration,
        disposed,
      };
    };

    return {
      reserveSync,
      reserve,
      activateSync,
      closeSync,
      close: (id: string, generation?: number) => Effect.sync(() => closeSync(id, generation)),
      isCurrentSync,
      getGenerationSync,
      getStateSync,
      listActiveSync,
      closeAllSync,
      disposeSync,
      dispose: Effect.sync(disposeSync),
      snapshotSync,
      snapshot: Effect.sync(snapshotSync),
    } satisfies PageLifecycleService;
  });
}

export function pageLifecycleLayer(options: PageLifecycleOptions = {}): Layer.Layer<PageLifecycle> {
  return Layer.effect(PageLifecycle, makePageLifecycle(options));
}

export const PageLifecycleLive: Layer.Layer<PageLifecycle> = pageLifecycleLayer();
