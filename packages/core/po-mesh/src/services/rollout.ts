export const MESH_FEATURES = [
  'mixedRosterTrust',
  'sealedRelayRpc',
  'crossPersonChat',
  'callerFilteredDiscovery',
  'sameOwnerExecution',
  'crossPersonExecution',
] as const;

export type MeshFeature = (typeof MESH_FEATURES)[number];
export type MeshRollout = Readonly<Partial<Record<MeshFeature, boolean>>>;

/** Check current host policy at new admission only, never instead of consent or authorization.
 * Receipt reconciliation, revocation, nonce retention and authorized observation stay active.
 */
export function meshRolloutEnabled(flags: MeshRollout | undefined, feature: MeshFeature): boolean {
  return MESH_FEATURES.includes(feature) && flags != null && Object.hasOwn(flags, feature) && flags[feature] === true;
}

/** Match the remote request against the destination's operation table before dispatch.
 * Local operations need no negotiation. Never retry unsupported requests as local or legacy calls.
 */
export function negotiateMeshOperation(
  supported: ReadonlyMap<string, number>,
  operation: string,
  version: unknown,
): { ok: true; version: number } | { ok: false; error: 'unsupported' } {
  if (
    typeof version !== 'number' ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    supported.get(operation) !== version
  ) {
    return { ok: false, error: 'unsupported' };
  }
  return { ok: true, version };
}
