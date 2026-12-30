import type { NetworkRosterState } from '@agimon-ai/po-mesh';
import { createFederatedDirectory, namedSessionGroupId, type PeerHashCrypto } from '@agimon-ai/po-network';
import type { FederationConsentGrant } from '@agimon-ai/po-web-security/deviceProof';

type Coordinator = { sessionId: string; name: string; generation: string };

/** Only the verified host owner's private coordinator participates. No delivery or execution authority. */
export function cloudDirectory(ports: {
  hostId: string;
  hostCrypto: PeerHashCrypto;
  roster(): NetworkRosterState;
  visible(): Promise<ReadonlySet<string>>;
  coordinator(workspaceId: string): Promise<Coordinator | undefined>;
  read(hostId: string, input: unknown, signal: AbortSignal): Promise<unknown>;
  relay(hostId: string, workspaceId: string, sessionId: string, input: unknown, signal: AbortSignal): Promise<unknown>;
}) {
  const group = namedSessionGroupId('coordinators', ports.hostCrypto);
  async function projection(workspaceId: string, caller?: string) {
    const roster = ports.roster();
    const self = roster.hosts.find((h) => h.hostId === ports.hostId);
    if (!self || roster.hostTrust?.[ports.hostId] !== 'issuer-cloud' || roster.deletedAt !== undefined) return;
    const visible = await ports.visible();
    if (!visible.has(ports.hostId)) return;
    const hosts = roster.hosts.filter(
      (h) =>
        h.hostId !== ports.hostId &&
        visible.has(h.hostId) &&
        (!caller || caller === h.hostId) &&
        h.owner.issuer === self.owner.issuer &&
        h.owner.subject === self.owner.subject &&
        (roster.hostTrust?.[h.hostId] === 'issuer-member' || roster.hostTrust?.[h.hostId] === 'device-pinned'),
    );
    if (!hosts.length) return;
    const session = await ports.coordinator(workspaceId);
    if (!session || ports.roster().epoch !== roster.epoch) return;
    const sources = hosts.map((host) => ({
      networkId: roster.networkId,
      hostId: host.hostId,
      workspaceId,
      generation: JSON.stringify([
        roster.epoch,
        self.owner,
        self.publicKey,
        self.enrollmentGeneration,
        host.publicKey,
        host.enrollmentGeneration,
        session.generation,
      ]),
      read: (signal: AbortSignal) => {
        const input = { kind: 'sessions', workspaceId, groupIds: [group] };
        return !host.endpoints.some((endpoint) => endpoint.startsWith('https://'))
          ? ports.relay(host.hostId, workspaceId, session.sessionId, input, signal)
          : ports.read(host.hostId, input, signal);
      },
    }));
    return { session, sources };
  }
  return {
    async respond(caller: string, input: unknown) {
      if (
        !caller ||
        !input ||
        typeof input !== 'object' ||
        !('kind' in input) ||
        input.kind !== 'sessions' ||
        !('workspaceId' in input) ||
        typeof input.workspaceId !== 'string' ||
        !input.workspaceId ||
        input.workspaceId.length > 256 ||
        !('groupIds' in input) ||
        !Array.isArray(input.groupIds) ||
        input.groupIds.length > 64 ||
        input.groupIds.some((id) => typeof id !== 'string' || !/^g[a-f0-9]{64}$/u.test(id)) ||
        !input.groupIds.includes(group)
      )
        return { sessions: [] };
      const result = await projection(input.workspaceId, caller);
      return { sessions: result ? [{ sessionId: result.session.sessionId, name: result.session.name }] : [] };
    },
    async discover(workspaceId: string, sessionId: string, signal: AbortSignal) {
      const before = await projection(workspaceId);
      if (before?.session.sessionId !== sessionId) return [];
      // Resolve asynchronous visibility and share fences again after the remote reads.
      const rows = await createFederatedDirectory({ sources: () => before.sources }).discover(sessionId, signal);
      const after = await projection(workspaceId);
      if (after?.session.sessionId !== sessionId || signal.aborted) return [];
      const current = new Map(after.sources.map((s) => [s.hostId, s.generation]));
      return before.sources.every((s) => current.get(s.hostId) === s.generation) ? [...rows] : [];
    },
  };
}

/** The C4 grant is narrow: one workspace, one session incarnation and no execution rights. */
export function directoryGrant(g: FederationConsentGrant, sessionId: unknown, parentGeneration: unknown) {
  return (
    g.redelegable === false &&
    g.operations.length === 1 &&
    g.operations[0] === 'directory.discover' &&
    typeof sessionId === 'string' &&
    /^[a-zA-Z0-9_:@.-]{1,256}$/.test(sessionId) &&
    typeof parentGeneration === 'number' &&
    Number.isSafeInteger(parentGeneration) &&
    parentGeneration > 0 &&
    !!g.constraints &&
    Object.keys(g.constraints).length === 3 &&
    g.constraints.package === '@agimon-ai/po-network' &&
    g.constraints.sessionId === sessionId &&
    g.constraints.parentGeneration === parentGeneration
  );
}
