import type { FederationPrincipal } from '@agimon-ai/po-core';
import type { HeadlessHub } from '@agimon-ai/po-core/headlessHub';
import type { SessionShare } from '@agimon-ai/po-core/packageApi';
import { namedSessionGroupId, type PeerHashCrypto } from '@agimon-ai/po-network';

/** Owner groups and explicitly designated owner coordinators participate. A shared chat never inherits host discovery. */
export function ownerDirectorySessions(
  hub: Pick<HeadlessHub, 'snapshot' | 'workspaces'>,
  owner: FederationPrincipal,
  records: readonly { sessionId: string; share?: SessionShare }[],
  hostCrypto: PeerHashCrypto,
) {
  const workspaces = new Set(
    hub
      .workspaces()
      .filter((w) => w.available !== false && !w.sandbox && w.kind !== 'session')
      .map((w) => w.id),
  );
  const shared = new Set(
    records
      .filter(({ share }) => share && (share.visibility === 'team' || share.view?.length || share.interact.length))
      .map((record) => record.sessionId),
  );
  return hub
    .snapshot()
    .flatMap(({ id, workspaceId, startedBy, groups, name, parentSessionId, createdAt, sessionProvenance }) => {
      if (
        !workspaceId ||
        !workspaces.has(workspaceId) ||
        parentSessionId ||
        shared.has(id) ||
        (startedBy && (startedBy.issuer !== owner.issuer || startedBy.subject !== owner.subject))
      )
        return [];
      const memberships = new Set(groups);
      if (sessionProvenance === 'coordinator' && startedBy) memberships.add('coordinators');
      if (!memberships.size) return [];
      const groupIds = [...memberships]
        .map((name) => namedSessionGroupId(name, hostCrypto))
        .sort()
        .slice(0, 64);
      return [{ sessionId: id, workspaceId, name, createdAt, groupIds }];
    });
}
