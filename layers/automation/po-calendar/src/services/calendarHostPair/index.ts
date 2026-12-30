import type { FederationPrincipal } from '@agimon-ai/po-core';

import { CalendarRequestError } from '../../dataTypes/calendarScopeErrors';
import { calendarVisible } from '../calendarScope';
import {
  CALENDAR_HOST_PAIR_ACTIONS,
  CALENDAR_HOST_PAIR_OPERATIONS,
  CALENDAR_HOST_PAIR_PACKAGE,
  calendarHostPairGrantOperation,
  type CalendarHostPair,
  type CalendarHostPairCaller,
  type CalendarHostPairGrant,
  type CalendarHostPairOperation,
  type CalendarHostPairOptions,
} from './type';

export * from './type';

const same = (left: FederationPrincipal | undefined, right: FederationPrincipal | undefined) =>
  !!left && !!right && left.issuer === right.issuer && left.subject === right.subject;
const generation = (value: number | undefined) => value ?? 1;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const refuse = (message: string, status: 403 | 400 | 409 = 403) => new CalendarRequestError({ message, status });

/**
 * Owned-host Calendar coordination. A pair grant is Calendar-only, host-to-host and owner-device consented; a
 * workspace grant, a teammate, a stale roster or a revoked grant never reaches this code path's transport or scopes.
 * Every call reads the roster and the grant again. Nothing here falls back to a local write.
 */
export function createCalendarHostPair({ ports, store, forOwner }: CalendarHostPairOptions): CalendarHostPair {
  /** Checks one direction of a pair: exact Calendar-only shape, live window, owner device consent, not revoked. */
  const checkGrant = (
    stored: CalendarHostPairGrant | undefined,
    pair: { callingHostId: string; targetHostId: string; owner: FederationPrincipal },
    operation: CalendarHostPairOperation,
    rosterGenerations: { calling: number; target: number },
  ): string => {
    const grant = stored?.payload;
    const now = ports.now();
    const exactConstraints =
      !!grant &&
      Object.keys(grant.constraints).length === 2 &&
      grant.constraints.package === CALENDAR_HOST_PAIR_PACKAGE &&
      grant.constraints.scope === 'host-pair';
    const exactOperations =
      !!grant &&
      grant.operations.length > 0 &&
      grant.operations.every((name) =>
        CALENDAR_HOST_PAIR_OPERATIONS.some((candidate) => name === calendarHostPairGrantOperation(candidate)),
      );
    if (
      !stored ||
      !grant ||
      !stored.ownerDeviceConsent ||
      stored.revoked ||
      grant.workspaceId !== '' ||
      grant.redelegable !== false ||
      !exactConstraints ||
      !exactOperations ||
      !grant.operations.includes(calendarHostPairGrantOperation(operation)) ||
      !same(grant, pair.owner) ||
      grant.callingHostId !== pair.callingHostId ||
      grant.targetHostId !== pair.targetHostId ||
      generation(grant.callingEnrollmentGeneration) !== rosterGenerations.calling ||
      generation(grant.targetEnrollmentGeneration) !== rosterGenerations.target ||
      grant.notBefore > now ||
      grant.expiresAt <= now
    )
      throw refuse('No current Calendar host pair consent covers this.');
    return grant.grantId;
  };
  /** The trusted roster: current, and naming both hosts under the one owner. Never from input. */
  const pinned = async (calling: string, target: string, owner: FederationPrincipal) => {
    const roster = await ports.roster();
    if (!roster || roster.expiresAt <= ports.now()) throw refuse('The host roster is missing or out of date.');
    const find = (hostId: string) => roster.hosts.filter((host) => host.hostId === hostId);
    const [from, to] = [find(calling), find(target)];
    if (from.length !== 1 || to.length !== 1 || !same(from[0]!.owner, owner) || !same(to[0]!.owner, owner))
      throw refuse('Both hosts must be in the roster under the same owner.');
    return { calling: generation(from[0]!.enrollmentGeneration), target: generation(to[0]!.enrollmentGeneration) };
  };

  const sender = async (as: FederationPrincipal, hostId: string, operation: CalendarHostPairOperation) => {
    const self = ports.self();
    if (!self || !same(self.owner, as) || hostId === self.hostId || !hostId)
      throw refuse('Only the owner’s Home coordinator can address another owned host.');
    const generations = await pinned(self.hostId, hostId, self.owner);
    if (generations.calling !== generation(self.enrollmentGeneration))
      throw refuse('This host’s enrollment is not the one in the roster.');
    const grantId = checkGrant(
      await ports.grant({ callingHostId: self.hostId, targetHostId: hostId }),
      { callingHostId: self.hostId, targetHostId: hostId, owner: self.owner },
      operation,
      generations,
    );
    return (body: Record<string, unknown>) => ports.send({ targetHostId: hostId, grantId, operation, body });
  };
  const revision = (value: number) => {
    if (!Number.isSafeInteger(value) || value < 1) throw refuse('A positive reviewed revision is required.', 400);
    return value;
  };

  return {
    async hosts(as) {
      const self = ports.self();
      if (!self || !same(self.owner, as)) return [];
      const roster = await ports.roster().catch(() => undefined);
      if (!roster || roster.expiresAt <= ports.now()) return [];
      const reachable: { hostId: string }[] = [];
      for (const host of roster.hosts) {
        if (host.hostId === self.hostId || !same(host.owner, self.owner)) continue;
        try {
          await sender(as, host.hostId, 'list');
          reachable.push({ hostId: host.hostId });
        } catch {
          // Not paired, revoked or stale: not addressable.
        }
      }
      return reachable;
    },
    async list(as, hostId, input) {
      return (await (
        await sender(as, hostId, 'list')
      )({ input })) as never;
    },
    async get(as, hostId, id) {
      return (await (
        await sender(as, hostId, 'get')
      )({ id })) as never;
    },
    async update(as, hostId, id, patch, expectedRevision) {
      const send = await sender(as, hostId, 'update');
      return (await send({
        id,
        patch,
        expectedRevision: revision(expectedRevision),
        destinationHostId: hostId,
      })) as never;
    },
    async action(as, hostId, id, action, expectedRevision) {
      if (!(CALENDAR_HOST_PAIR_ACTIONS as readonly string[]).includes(action))
        throw refuse('Only pause, resume and cancel are available on another host.', 400);
      const send = await sender(as, hostId, 'action');
      return (await send({
        id,
        action,
        expectedRevision: revision(expectedRevision),
        destinationHostId: hostId,
      })) as never;
    },

    async handle(caller: CalendarHostPairCaller, operation, body) {
      const self = ports.self();
      if (!self || !caller?.principal || !caller.hostId || !caller.grantId)
        throw refuse('A verified host caller is required.');
      const op = (CALENDAR_HOST_PAIR_OPERATIONS as readonly string[]).includes(operation)
        ? (operation as CalendarHostPairOperation)
        : undefined;
      if (!op) throw refuse('Unsupported Calendar host pair operation.');
      // Same owner on both ends; a teammate, even one in the org, is refused here.
      if (!same(caller.principal, self.owner) || caller.hostId === self.hostId)
        throw refuse('Only the same owner’s other host may use this route.');
      const generations = await pinned(caller.hostId, self.hostId, self.owner);
      if (
        (caller.enrollmentGeneration !== undefined && generations.calling !== caller.enrollmentGeneration) ||
        generations.target !== generation(self.enrollmentGeneration)
      )
        throw refuse('The sending host’s enrollment is not the one in the roster.');
      const grantId = checkGrant(
        await ports.grant({ callingHostId: caller.hostId, targetHostId: self.hostId }),
        { callingHostId: caller.hostId, targetHostId: self.hostId, owner: self.owner },
        op,
        generations,
      );
      if (grantId !== caller.grantId) throw refuse('That grant is not the current consent for this pair.');
      const input = isRecord(body) ? body : {};
      const home = forOwner({ level: 'global', principal: self.owner });
      if (op === 'list') return home.page(input.input);
      const id = input.id;
      if (typeof id !== 'string' || !id) throw refuse('An event id is required.', 400);
      const event = await store.get(id);
      // Reach is the Home catalogue's own rule, on this host only.
      if (
        !event ||
        event.homeHostId !== self.hostId ||
        !calendarVisible({ level: 'global', principal: self.owner }, event)
      )
        throw new CalendarRequestError({ message: 'Calendar event was not found.', status: 404 });
      if (op === 'get') return event;
      if (input.destinationHostId !== self.hostId) throw refuse('Write destination does not match this host.', 400);
      // The store applies owner and revision atomically with the write.
      const expected = revision(input.expectedRevision as number);
      const scope = forOwner(event.owner);
      if (op === 'update') return scope.update(id, input.patch, expected);
      if (!(CALENDAR_HOST_PAIR_ACTIONS as readonly string[]).includes(String(input.action)))
        throw refuse('Only pause, resume and cancel are available on another host.', 400);
      return scope.action(id, input.action as 'pause' | 'resume' | 'cancel', expected);
    },
  };
}
