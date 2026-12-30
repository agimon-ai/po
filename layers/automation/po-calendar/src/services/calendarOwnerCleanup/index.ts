import { canonicalCalendarJson } from '../../schemas/calendar';
import type { CalendarEvent, CalendarOwner } from '../../types/calendar';
import type { CalendarOwnerCleanup, CalendarOwnerCleanupOptions, CalendarOwnerState } from './type';

/**
 * Found in the live or sleeping directory is `exists`. Absence is `missing` only once the hub says its catalogue is
 * complete for the owner's workspace (`directoryReady`), so until then absence blocks work instead of cancelling.
 */
export function readOwnerState(
  sessions: {
    scopes?(): readonly { sessionId: string }[];
    dormant?(): readonly { sessionId: string }[];
    directoryReady?(workspaceId: string): boolean;
  },
  owner: CalendarOwner,
  hostId: string,
): CalendarOwnerState {
  if (owner.level !== 'session') return 'exists';
  if (owner.hostId && owner.hostId !== hostId) return 'unknown';
  try {
    if (!sessions.scopes || !sessions.dormant) return 'unknown';
    const has = (list: readonly { sessionId: string }[]) => list.some((entry) => entry.sessionId === owner.sessionId);
    if (has(sessions.scopes()) || has(sessions.dormant())) return 'exists';
    return sessions.directoryReady?.(owner.workspaceId) === true ? 'missing' : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** Cancels events whose owner was deleted for good. Cleanup is tracked so disposal can wait for it. */
export function createCalendarOwnerCleanup({
  store,
  abort,
  onError,
}: CalendarOwnerCleanupOptions): CalendarOwnerCleanup {
  const tracked = new Set<Promise<void>>();
  let disposed = false;
  const track = (work: Promise<void>) => {
    const entry = work.catch(onError).finally(() => tracked.delete(entry));
    tracked.add(entry);
    return entry;
  };
  const live = (event: CalendarEvent) => event.status === 'active' || event.status === 'paused';
  /** Only this host's own rows: another host's claim on an owner is never ours to cancel. */
  const local = (event: CalendarEvent) =>
    event.homeHostId === store.hostId &&
    (!('hostId' in event.owner) || !event.owner.hostId || event.owner.hostId === store.hostId);
  const cancel = async (event: CalendarEvent) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await store.update(event.id, { status: 'cancelled' }, event.revision, event.owner);
        abort?.(event.id);
        return;
      } catch (error) {
        // A concurrent edit moved the revision: look again, and stop if the event is no longer ours to cancel.
        const current = await store.get(event.id);
        if (
          !current ||
          !live(current) ||
          !local(current) ||
          canonicalCalendarJson(current.owner) !== canonicalCalendarJson(event.owner)
        )
          return;
        if (attempt === 1) throw error;
        event = current;
      }
    }
  };
  const cancelWhere = (match: (owner: CalendarOwner) => boolean) =>
    track(
      (async () => {
        if (disposed) return;
        const failures: unknown[] = [];
        for (const event of await store.list())
          if (live(event) && local(event) && match(event.owner))
            await cancel(event).catch((error: unknown) => failures.push(error));
        if (failures.length) throw failures[0];
      })(),
    );
  return {
    ownerDeleted(owner) {
      const exact = canonicalCalendarJson(owner);
      return cancelWhere((saved) => canonicalCalendarJson(saved) === exact);
    },
    sessionDeleted(sessionId) {
      return cancelWhere((saved) => saved.level === 'session' && saved.sessionId === sessionId);
    },
    workspaceDeleted(workspaceId) {
      return cancelWhere((saved) => saved.level !== 'global' && saved.workspaceId === workspaceId);
    },
    cancelMissing(event) {
      return track(live(event) && local(event) ? cancel(event) : Promise.resolve());
    },
    async drain() {
      while (tracked.size) await Promise.all(tracked);
    },
    async dispose() {
      await this.drain();
      disposed = true;
    },
  };
}
