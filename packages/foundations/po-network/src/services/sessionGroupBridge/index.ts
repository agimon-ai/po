import type { PoSessionPeerDescription } from '@agimon-ai/po-core/hubChannel';
import { createSerialRunner } from '@agimon-ai/po-core/platform';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { normalizeSessionGroupName } from '@agimon-ai/po-core/sessionProtocol';
import type { PoSessionDeliveryMetadata } from '@agimon-ai/po-session';
import { Effect, Schedule, Semaphore } from 'effect';

import { parseRemoteSessionReference, peerSessionReference, type PeerHashCrypto } from '../peerTransport';
import { sha256 } from '../peerTransport/crypto';
import type { SessionGroupBridge, SessionGroupBridgeOptions, SessionGroupAdvert } from './type';

export const PO_SESSION_GROUP_BRIDGE_SERVICE = 'po/session-group-bridge';
export const PO_SESSION_GROUP_BRIDGE_CONTRACT = defineServiceContract<SessionGroupBridge>()('po/session-group-bridge', {
  scope: 'host',
  description: 'Session group bridge: mirrors local session groups to linked hosts and authorizes cross-host delivery.',
});

export { normalizeSessionGroupName } from '@agimon-ai/po-core/sessionProtocol';
export const namedSessionGroupId = (name: string, hostCrypto: PeerHashCrypto): string =>
  `g${sha256(normalizeSessionGroupName(name), 'hex', hostCrypto)}`;
const MAX_CANDIDATE_GROUP_IDS = 64;

function parseBoundedStringArray(raw: string): readonly string[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_CANDIDATE_GROUP_IDS) return undefined;
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of parsed) {
    if (typeof item !== 'string' || item.trim() === '') return undefined;
    if (!seen.has(item)) {
      seen.add(item);
      unique.push(item);
    }
  }
  return unique.length > 0 ? unique : undefined;
}

/** True iff any cross-host group routing metadata key is present. Local auth keys are intentionally orthogonal. */
export function hasGroupRoutingMetadata(metadata: PoSessionDeliveryMetadata | undefined): boolean {
  if (!metadata) return false;
  return (
    metadata.sourceReference !== undefined ||
    metadata.targetReference !== undefined ||
    metadata.groupId !== undefined ||
    metadata.groupIds !== undefined
  );
}

/** Fail-closed parser for immutable cross-host candidate group IDs (`groupIds` + `groupId`, or legacy single `groupId`). */
export function parseCandidateGroupIds(metadata: PoSessionDeliveryMetadata | undefined): readonly string[] | undefined {
  if (!metadata) return undefined;
  if (metadata.groupIds !== undefined) {
    if (typeof metadata.groupId !== 'string' || metadata.groupId.trim() === '') return undefined;
    const ids = parseBoundedStringArray(metadata.groupIds);
    if (!ids || !ids.includes(metadata.groupId)) return undefined;
    return ids;
  }
  if (typeof metadata.groupId === 'string' && metadata.groupId.trim() !== '') return [metadata.groupId];
  return undefined;
}

/** Fail-closed parser for immutable local original group IDs (`localGroupIds`). */
export function parseLocalGroupIds(metadata: PoSessionDeliveryMetadata | undefined): readonly string[] | undefined {
  if (!metadata || metadata.localGroupIds === undefined) return undefined;
  return parseBoundedStringArray(metadata.localGroupIds);
}

/** Builds immutable local authorization basis metadata at send time. */
export function localAuthMetadataFor(
  peer: PoSessionPeerDescription | undefined,
  approvedMention = false,
  hostCrypto?: PeerHashCrypto,
): PoSessionDeliveryMetadata {
  const ids =
    peer && peer.sharedGroups.length > 0
      ? (() => {
          if (!hostCrypto) throw new Error('localAuthMetadataFor requires hostCrypto for shared groups.');
          return [...new Set(peer.sharedGroups.map((name) => namedSessionGroupId(name, hostCrypto)))]
            .sort()
            .slice(0, MAX_CANDIDATE_GROUP_IDS);
        })()
      : [];
  const localGroupIds = ids.length > 0 ? JSON.stringify(ids) : undefined;
  if (!approvedMention && peer?.groupOnly === true && localGroupIds !== undefined) {
    return { localAuthBasis: 'group', localGroupIds };
  }
  return {
    localAuthBasis: 'direct',
    ...(localGroupIds !== undefined ? { localGroupIds } : {}),
  };
}

/**
 * Authorizes a local peer envelope against its recorded original basis.
 * Fails closed on malformed metadata and on legacy local rows lacking `localAuthBasis` (Decision #1).
 */
export function authorizeLocalPeerEnvelope(
  peer: PoSessionPeerDescription | undefined,
  metadata: PoSessionDeliveryMetadata | undefined,
  hostCrypto?: PeerHashCrypto,
): boolean {
  if (!peer) return false;
  const basis = metadata?.localAuthBasis;
  const hasLocalGroupIds = metadata?.localGroupIds !== undefined;
  if (basis !== undefined && basis !== 'group' && basis !== 'direct') return false;
  const localGroupIds = hasLocalGroupIds ? parseLocalGroupIds(metadata) : undefined;
  if (hasLocalGroupIds && !localGroupIds) return false;

  if (basis === 'group' || (hasLocalGroupIds && basis !== 'direct')) {
    if (!localGroupIds || localGroupIds.length === 0) return false;
    if (!hostCrypto) return false;
    return peer.sharedGroups.some((name) => localGroupIds.includes(namedSessionGroupId(name, hostCrypto)));
  }
  if (basis === 'direct') {
    if (peer.groupOnly !== true) return true;
    if (!hostCrypto) return false;
    return (
      localGroupIds !== undefined &&
      peer.sharedGroups.some((name) => localGroupIds.includes(namedSessionGroupId(name, hostCrypto)))
    );
  }
  // Legacy local row without localAuthBasis or localGroupIds: fail closed so a later mention cannot resurrect a revoked group ask.
  return false;
}
const clean = (name: string): string =>
  name
    .replace(/[\p{Cc}\p{Cf}]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 160);

/** One host owns the mirror. Remote snapshots never become outbound adverts. */
export function createSessionGroupBridge(options: SessionGroupBridgeOptions): SessionGroupBridge {
  const snapshots = new Map<string, readonly SessionGroupAdvert[]>();
  const listeners = new Set<() => void>();
  const knownGroups = new Set<string>();
  const mirrorLane = Semaphore.makeUnsafe(1);
  const fallback = createSerialRunner().forKey('group-mirror');
  const mirrorWrites = new Set<Promise<void>>();
  const serialize = async (work: () => Promise<void>) => {
    const pending = options.runMirrorWrite
      ? options.runMirrorWrite(mirrorLane.withPermits(1)(Effect.promise(work).pipe(Effect.uninterruptible)))
      : fallback(work);
    mirrorWrites.add(pending);
    try {
      await pending;
    } finally {
      mirrorWrites.delete(pending);
    }
  };
  const sends = createSerialRunner();
  const activeSends = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;
  let closed = false;
  const localHost = (): string | undefined => options.peers.current()?.hostId;
  const linked = (hostId: string): boolean =>
    options.peers.current()?.peers.some((peer) => peer.hostId === hostId) === true;
  const entries = (): readonly SessionGroupAdvert[] =>
    [...snapshots].flatMap(([hostId, members]) => (hostId === localHost() || linked(hostId) ? members : []));
  const changed = (): void => {
    for (const listener of listeners) listener();
  };
  const mirror = (): Promise<void> =>
    serialize(async () => {
      if (closed) return;
      const desired = new Map<string, Set<string>>();
      for (const member of entries())
        for (const name of member.groups) {
          const id = namedSessionGroupId(name, options.hostCrypto);
          const members = desired.get(id) ?? new Set<string>();
          members.add(member.reference);
          desired.set(id, members);
        }
      for (const id of new Set([...knownGroups, ...desired.keys()])) {
        const members = [...(desired.get(id) ?? [])];
        const current = await options.groups.get(id);
        if (!current) await options.groups.create(id, 'session-group-bridge', members);
        else {
          if (current.ownerAuthority !== 'session-group-bridge') throw new Error('Named group authority conflict.');
          await options.groups.mutate({
            groupId: id,
            authority: current.ownerAuthority,
            expectedRevision: current.revision,
            add: members,
            remove: current.members.filter((reference) => !members.includes(reference)),
          });
        }
        knownGroups.add(id);
      }
      changed();
    });
  const refresh = async (): Promise<void> => {
    const config = options.peers.current();
    if (closed || !config?.peers.length) return;
    const destinations = config.peers.map(({ hostId }) => hostId);
    const send = async (hostId: string) => {
      if (closed || !linked(hostId)) return;
      const work = sends
        .forKey(hostId)(async () => {
          if (closed || !linked(hostId)) return;
          const current = localHost();
          if (current) await options.send(hostId, snapshots.get(current) ?? []);
        })
        .catch(options.onError);
      activeSends.add(work);
      try {
        await work;
      } finally {
        activeSends.delete(work);
      }
    };
    if (options.runAdvertPass) {
      await options.runAdvertPass(
        Effect.forEach(destinations, (hostId) => Effect.promise(() => send(hostId)), {
          concurrency: 4,
          discard: true,
        }),
      );
    } else {
      for (const hostId of destinations) await send(hostId);
    }
  };
  let refreshPoll: ReturnType<NonNullable<SessionGroupBridgeOptions['scheduleRefresh']>> | undefined;
  const syncRefreshTimer = (): void => {
    if (closed || !options.peers.current()?.peers.length) {
      refreshPoll?.interruptUnsafe();
      refreshPoll = undefined;
    } else if (!refreshPoll) {
      const tick = Effect.promise(refresh).pipe(Effect.uninterruptible);
      refreshPoll = options.scheduleRefresh?.(
        Effect.sleep(60_000).pipe(Effect.andThen(Effect.repeat(tick, Schedule.spaced(60_000))), Effect.asVoid),
      );
    }
  };
  const api: SessionGroupBridge = {
    groups: options.groups,
    async updateLocal(sessionId, name, groups) {
      const hostId = localHost();
      if (!hostId || closed) return;
      const reference = peerSessionReference(hostId, sessionId);
      const normalized = [...new Set(groups.map(normalizeSessionGroupName).filter(Boolean))];
      const current = snapshots.get(hostId)?.find((member) => member.reference === reference);
      if (current?.name === clean(name) && JSON.stringify(current.groups) === JSON.stringify(normalized)) return;
      snapshots.set(hostId, [
        ...(snapshots.get(hostId) ?? []).filter((member) => member.reference !== reference),
        { reference, name: clean(name), groups: normalized },
      ]);
      await mirror();
      await refresh();
    },
    async removeLocal(sessionId) {
      const hostId = localHost();
      if (!hostId || closed) return;
      const current = snapshots.get(hostId);
      if (!current) return;
      const reference = peerSessionReference(hostId, sessionId);
      const remaining = current.filter((member) => member.reference !== reference);
      if (remaining.length === current.length) return;
      snapshots.set(hostId, remaining);
      await mirror();
      await refresh();
    },
    async merge(hostId, value) {
      if (closed || !linked(hostId) || !Array.isArray(value) || value.length > 256) return false;
      const members: SessionGroupAdvert[] = [];
      const references = new Set<string>();
      for (const candidate of value as unknown[]) {
        if (!candidate || typeof candidate !== 'object') return false;
        const member = candidate as Partial<SessionGroupAdvert>;
        if (
          typeof member.reference !== 'string' ||
          parseRemoteSessionReference(member.reference)?.hostId !== hostId ||
          references.has(member.reference) ||
          typeof member.name !== 'string' ||
          member.name.length > 256 ||
          !Array.isArray(member.groups) ||
          member.groups.length > 64 ||
          member.groups.some(
            (name) => typeof name !== 'string' || !normalizeSessionGroupName(name) || name.length > 256,
          )
        )
          return false;
        references.add(member.reference);
        members.push({
          reference: member.reference,
          name: clean(member.name),
          groups: [...new Set(member.groups.map(normalizeSessionGroupName))],
        });
      }
      snapshots.set(hostId, members);
      await mirror();
      return true;
    },
    advert: () => snapshots.get(localHost() ?? '') ?? [],
    peersFor(sessionId) {
      const own = snapshots
        .get(localHost() ?? '')
        ?.find((member) => parseRemoteSessionReference(member.reference)?.sessionId === sessionId);
      if (!own) return [];
      return entries()
        .filter((member) => parseRemoteSessionReference(member.reference)?.hostId !== localHost())
        .flatMap((member) => {
          const sharedGroups = own.groups.filter((name) => member.groups.includes(name));
          const hostId = parseRemoteSessionReference(member.reference)!.hostId;
          return sharedGroups.length
            ? [
                {
                  sessionId: member.reference,
                  name: `${clean(hostId)}/${member.name || parseRemoteSessionReference(member.reference)!.sessionId}`,
                  sharedGroups,
                },
              ]
            : [];
        });
    },
    sharedGroupIds(sessionId, target) {
      const peer = api.peersFor(sessionId).find((member) => member.sessionId === target);
      if (!peer || peer.sharedGroups.length === 0) return [];
      return [...new Set(peer.sharedGroups.map((name) => namedSessionGroupId(name, options.hostCrypto)))]
        .sort()
        .slice(0, MAX_CANDIDATE_GROUP_IDS);
    },
    metadataFor(sessionId, target) {
      const ids = api.sharedGroupIds(sessionId, target);
      const hostId = localHost();
      if (ids.length === 0 || !hostId) return undefined;
      return {
        sourceReference: peerSessionReference(hostId, sessionId),
        targetReference: target,
        groupId: ids[0]!,
        groupIds: JSON.stringify(ids),
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
    close() {
      return (closing ??= (async () => {
        closed = true;
        syncRefreshTimer();
        releasePeers();
        await Promise.allSettled(mirrorWrites);
        await Promise.allSettled(activeSends);
        listeners.clear();
        await options.groups.close();
      })());
    },
  };
  const releasePeers = options.peers.subscribe(() => {
    syncRefreshTimer();
    // Remove stale snapshots before relinking the same host, not only from discovery.
    for (const hostId of snapshots.keys()) if (hostId !== localHost() && !linked(hostId)) snapshots.delete(hostId);
    changed();
    void mirror().then(refresh).catch(options.onError);
  });
  syncRefreshTimer();
  return api;
}

export type { SessionGroupBridge, SessionGroupAdvert } from './type';
