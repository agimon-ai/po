const HOST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function isHostId(hostId: string): boolean {
  return HOST_ID.test(hostId);
}

/** Runtime-only identity. Only canonical host UUIDs reserve a namespace. */
export function qualifyHostId(hostId: string, localId: string): string {
  if (!HOST_ID.test(hostId)) throw new Error('Invalid host identity.');
  return localId.startsWith(`${hostId}/`) ? localId : `${hostId}/${localId}`;
}

export function splitHostId(key: string): { hostId: string; localId: string } | undefined {
  const separator = key.indexOf('/');
  if (separator < 1 || separator === key.length - 1) return undefined;
  const hostId = key.slice(0, separator);
  return HOST_ID.test(hostId) ? { hostId, localId: key.slice(separator + 1) } : undefined;
}

/** Refuse a foreign host key instead of silently sending it to this host. */
export function localHostId(hostId: string, key: string): string {
  const qualified = splitHostId(key);
  if (!qualified) return key;
  if (qualified.hostId !== hostId) throw new Error('The identifier belongs to another host.');
  return qualified.localId;
}

export const qualifyHostKey = qualifyHostId;
export const parseHostKey = splitHostId;

let defaultHost: string | undefined;

/**
 * A shell whose only host is remote (a Po Worker's) names it here, so a session or workspace created without
 * a host lands in that host's namespace like the rail's entries. Undefined is the local hub.
 */
export function setDefaultHostId(hostId: string | undefined): void {
  defaultHost = hostId;
}

export function defaultHostId(): string | undefined {
  return defaultHost;
}

export type MutationTarget = Readonly<{
  scope: Readonly<
    { kind: 'local-hub' } | { kind: 'paired-host'; hostId: string } | { kind: 'cloud-host'; hostId: string }
  >;
  hostAuthOwnerEpoch: number;
  workspaceId?: string;
  sessionId?: string;
}>;

/** Return undefined when this exact scope is no longer trusted for writes. */
export type TrustedMutationEpoch = (scope: MutationTarget['scope']) => number | undefined;

export function captureMutationTarget(input: MutationTarget): MutationTarget {
  const { hostAuthOwnerEpoch, workspaceId, sessionId } = input;
  const scope = Object.freeze({ ...input.scope });
  const hostId = scope.kind === 'local-hub' ? undefined : scope.hostId;
  if (
    !Number.isSafeInteger(hostAuthOwnerEpoch) ||
    hostAuthOwnerEpoch < 0 ||
    (scope.kind === 'local-hub'
      ? 'hostId' in scope
      : !['paired-host', 'cloud-host'].includes(scope.kind) || !isHostId(scope.hostId)) ||
    (sessionId !== undefined && workspaceId === undefined)
  )
    throw new Error('Invalid mutation target.');
  for (const id of [workspaceId, sessionId]) {
    if (id === undefined) continue;
    const owner = splitHostId(id);
    const local = owner?.localId ?? id;
    if ((owner && owner.hostId !== hostId) || !local.trim() || local === '.' || local === '..' || splitHostId(local))
      throw new Error('Invalid mutation identifier.');
  }
  return Object.freeze({ scope, hostAuthOwnerEpoch, workspaceId, sessionId });
}

export function assertMutationCurrent(target: MutationTarget, trustedEpoch: TrustedMutationEpoch): void {
  if (trustedEpoch(target.scope) !== target.hostAuthOwnerEpoch)
    throw new Error('Mutation target is no longer trusted.');
}

/** Decode the same resource keys that the platform transport will strip at the host boundary. */
export function mutationAddress(path: string): { hostId?: string; workspaceId?: string; sessionId?: string } {
  const route = path.split('?')[0];
  if (
    ['/api/sessions', '/api/coordinators', '/api/coordinators/home', '/api/workspaces'].includes(route) ||
    /^\/api\/session-groups\/[^/]+$/u.test(route)
  )
    return {};
  const match = /^\/api\/workspaces\/([^/]+)(?:\/(?:sessions|removed)\/([^/]+))?(?:\/[a-z][a-z-]*)?$/u.exec(route);
  if (!match) throw new Error('Route does not match mutation target.');
  const resource = (segment: string) => {
    const id = decodeURIComponent(segment);
    if (encodeURIComponent(id) !== segment) throw new Error('Invalid mutation route.');
    return id;
  };
  const workspaceId = resource(match[1]);
  const sessionId = match[2] === undefined ? undefined : resource(match[2]);
  const hostId = splitHostId(workspaceId)?.hostId ?? (sessionId && splitHostId(sessionId)?.hostId);
  return { hostId, workspaceId, sessionId };
}

/** Only admit the captured workspace/session, never an independently addressed route. */
export function validateMutationPath(target: MutationTarget, path: string): void {
  const { workspaceId, sessionId } = mutationAddress(path);
  if (target.workspaceId !== workspaceId || target.sessionId !== sessionId)
    throw new Error('Route does not match mutation target.');
}

/** Bound by the relay transport from authenticated bootstrap and relay-computers, never from a host label. */
export interface AccountRelayIdentity {
  issuer: string;
  userId: string;
  orgId: string;
  generation: number;
  grantEpoch: string;
}

const relayPartitions = new Map<string, string | null>();
const relayChanges = new Set<(hostId: string) => void>();

/** Undefined is direct; null is an unverified relay and must never fall back to direct storage. */
export function accountRelayPartition(hostId: string) {
  return relayPartitions.get(hostId);
}

export function onAccountRelayChange(listener: (hostId: string) => void) {
  relayChanges.add(listener);
  return () => relayChanges.delete(listener);
}

export function bindAccountRelay(hostId: string, identity: AccountRelayIdentity | null): void {
  if (!isHostId(hostId)) throw new Error('Invalid host identity.');
  const key =
    identity &&
    [identity.issuer, identity.userId, identity.orgId, identity.grantEpoch].every(
      (value) => typeof value === 'string' && value.trim(),
    ) &&
    Number.isSafeInteger(identity.generation) &&
    identity.generation > 0
      ? JSON.stringify([
          'relay',
          identity.issuer,
          identity.userId,
          identity.orgId,
          hostId,
          identity.generation,
          identity.grantEpoch,
        ])
      : null;
  if (accountRelayPartition(hostId) === key) return;
  relayPartitions.set(hostId, key);
  for (const listener of relayChanges) listener(hostId);
}

let relayOwner = new AbortController();

/** Fence discovery too: an account change can happen before the first host has been bound. */
export function accountRelayOwnerSignal(): AbortSignal {
  return relayOwner.signal;
}

export function invalidateAccountRelays(): void {
  const previous = relayOwner;
  relayOwner = new AbortController();
  previous.abort();
  for (const hostId of relayPartitions.keys()) bindAccountRelay(hostId, null);
}
