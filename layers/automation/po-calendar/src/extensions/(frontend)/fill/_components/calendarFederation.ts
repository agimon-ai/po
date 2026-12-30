import type { FederationPartialResult } from '@agimon-ai/po-core/web';

import { CalendarReadError } from '../../../../dataTypes/calendarFederationErrors';
import type { CalendarEvent } from '../../../../types/calendar';
import type { CalendarPanelActions } from '../../../workspaces/sessions/(frontend)/_lib/calendarView';

export interface CalendarPrincipal {
  issuer: string;
  subject: string;
}
export interface CalendarHost {
  hostId: string;
  label: string;
  person?: CalendarPrincipal;
  connected: boolean;
  workspaces?: readonly { id: string; name: string; sessionId: string }[];
  /**
   * A computer with no account, admitted on its pairing alone: `hostId` is the pairing id, its events
   * are renamed to that home (an unlinked hub calls every home 'local'), and none of them is an account's.
   */
  unlinked?: boolean;
}
export type CalendarPartial = FederationPartialResult<CalendarEvent> & {
  lastKnown?: readonly CalendarEvent[];
  unlinked?: boolean;
};

/** A composition root can back this synchronous display cache with phone-local storage.
 * Keys include the principal, federation host, workspace/session context and exact range.
 * A storage implementation must discard all matching keys on remove, not just the visible range.
 */
export interface CalendarSnapshotStorage {
  read(key: string): readonly CalendarEvent[] | undefined;
  write(key: string, events: readonly CalendarEvent[]): void;
  remove(prefix: string): void;
}
export function memoryCalendarSnapshots(): CalendarSnapshotStorage {
  const snapshots = new Map<string, readonly CalendarEvent[]>();
  return {
    read: (key) => snapshots.get(key),
    write: (key, events) => {
      // Events arrive as JSON; React Native does not promise structuredClone.
      snapshots.set(key, JSON.parse(JSON.stringify(events)) as readonly CalendarEvent[]);
    },
    remove: (prefix) => {
      for (const key of snapshots.keys()) if (key.startsWith(prefix)) snapshots.delete(key);
    },
  };
}
export const calendarSnapshotPrefix = (principal: CalendarPrincipal, hostId?: string) =>
  JSON.stringify([principal.issuer, principal.subject, ...(hostId ? [hostId] : [])]).slice(0, -1) + ',';
/** An unlinked computer's offline copies, keyed by its pairing; never under any account. */
export const calendarPairingPrefix = (pairingHostId: string) =>
  JSON.stringify(['pairing', pairingHostId]).slice(0, -1) + ',';

/** Last-known rows are display-only and never join the successful results or authorize actions. */
export function calendarDisplayEvents(results: readonly CalendarPartial[], principal?: CalendarPrincipal) {
  const live = mergeCalendarResults(results, principal).events;
  const stale = results.flatMap((result) =>
    result.status === 'unavailable'
      ? (result.lastKnown ?? []).filter(
          (event) =>
            result.unlinked ||
            event.owner.level !== 'global' ||
            sameCalendarPrincipal(event.owner.principal, principal),
        )
      : [],
  );
  return [...live, ...stale].sort((a, b) => (a.nextDueAt ?? a.updatedAt) - (b.nextDueAt ?? b.updatedAt));
}
export const calendarReference = (event: Pick<CalendarEvent, 'homeHostId' | 'id'>) => `${event.homeHostId}/${event.id}`;

/** Where an event on the web Calendar page lives while this Po also reaches Po Cloud. */
export type CalendarPlace = 'cloud' | 'local';
type Timed = Pick<CalendarEvent, 'nextDueAt' | 'updatedAt'> & { projectedDueAt?: number };
/** Po Cloud's events and this computer's in one run order, each tagged with its place; Po Cloud's go first on a tie. */
export function cloudFirstEvents<T extends Timed>(cloud: readonly T[], local: readonly T[]) {
  const at = (event: T) => event.projectedDueAt ?? event.nextDueAt ?? event.updatedAt;
  return [
    ...cloud.map((event) => ({ ...event, place: 'cloud' as CalendarPlace })),
    ...local.map((event) => ({ ...event, place: 'local' as CalendarPlace })),
  ].sort((a, b) => at(a) - at(b));
}
/** The page's actions over both Calendars: new events go to Po Cloud, and an event's own actions to its host. */
export function joinCalendarActions(
  local: CalendarPanelActions,
  cloud: CalendarPanelActions,
  inCloud: (id: string) => boolean,
): CalendarPanelActions {
  return {
    ...local,
    busy: local.busy || cloud.busy,
    create: (date?: string) => cloud.create(date),
    retry: () => {
      local.retry();
      cloud.retry();
    },
    event: (action, id) => (inCloud(id) ? cloud : local).event(action, id),
  };
}
export const sameCalendarPrincipal = (a?: CalendarPrincipal, b?: CalendarPrincipal) =>
  !!a && !!b && a.issuer === b.issuer && a.subject === b.subject;

/**
 * Unclaimed globals and another person's events never enter a personal join. An unlinked computer has
 * no accounts to tell apart, so the person who paired it owns all of its events.
 */
export function mergeCalendarResults(results: readonly CalendarPartial[], principal?: CalendarPrincipal) {
  const events = new Map<string, CalendarEvent>();
  for (const result of results) {
    if (result.status !== 'ok') continue;
    for (const event of result.items) {
      if (
        !result.unlinked &&
        event.owner.level === 'global' &&
        !sameCalendarPrincipal(event.owner.principal, principal)
      )
        continue;
      events.set(calendarReference(event), event);
    }
  }
  return {
    events: [...events.values()].sort((a, b) => (a.nextDueAt ?? a.updatedAt) - (b.nextDueAt ?? b.updatedAt)),
    unavailable: results.filter((result) => result.status !== 'ok'),
  };
}

/** All hosts settle independently, including hosts with no live connection. */
export async function loadPersonalCalendar(
  hosts: readonly CalendarHost[],
  principal: CalendarPrincipal | undefined,
  read: (hostId: string) => Promise<CalendarEvent[]>,
  now: () => number,
  snapshot?: { storage: CalendarSnapshotStorage; context: string; current: () => boolean },
): Promise<CalendarPartial[]> {
  const own = hosts.filter((host) => host.unlinked || sameCalendarPrincipal(host.person, principal));
  const settled = await Promise.allSettled(
    own.map(async (host) => {
      if (!host.connected) throw new Error('Host is unreachable.');
      const events = await read(host.hostId);
      return host.unlinked ? events.map((event) => ({ ...event, homeHostId: host.hostId })) : events;
    }),
  );
  return settled.map((result, index): CalendarPartial => {
    const { hostId, unlinked } = own[index]!;
    const prefix = unlinked ? calendarPairingPrefix(hostId) : calendarSnapshotPrefix(principal!, hostId);
    const key = prefix + JSON.stringify(snapshot?.context ?? '');
    const fetchedAt = now();
    if (result.status === 'fulfilled') {
      if (snapshot?.current()) snapshot.storage.write(key, result.value);
      return { hostId, fetchedAt, status: 'ok', items: result.value, ...(unlinked ? { unlinked } : {}) };
    }
    const denied = result.reason instanceof CalendarReadError && [401, 403].includes(result.reason.status);
    if (denied && snapshot?.current()) snapshot.storage.remove(prefix);
    return {
      hostId,
      fetchedAt,
      ...(unlinked ? { unlinked } : {}),
      status: denied ? 'denied' : 'unavailable',
      items: [],
      ...(denied ? {} : { lastKnown: snapshot?.storage.read(key) }),
      message: denied
        ? 'This host has not shared these events with you.'
        : 'Last known events. This host is offline; events are read-only.',
    };
  });
}
