import {
  VAULT_LAYER_DIGEST_LENGTH,
  VAULT_LAYER_KINDS,
  VAULT_MASK_FIELD,
  VAULT_NAMESPACE_PATTERN,
} from '../../constants/vault';
import { VaultError } from '../../dataTypes/VaultError';
import type {
  VaultChainLayer,
  VaultChainScope,
  VaultLayerOwner,
  VaultLayerSelector,
  VaultLayerSource,
} from '../../types/vaultLayers';
import type { VaultValue } from '../vault/type';

const DEFAULT = 'default';
const SCOPED = /^@([A-Za-z0-9_-]{1,128}):([a-z][a-z0-9.-]{0,63})$/u;
const OWNER_SEGMENT = /^([puw])-([0-9a-f]{32})(?:_([A-Za-z0-9-]{1,93}))?$/u;
const KIND_OWNER: Record<string, Exclude<VaultLayerOwner, 'host'>> = { p: 'profile', u: 'user', w: 'workspace' };
const ORDER: readonly Exclude<VaultLayerOwner, 'host'>[] = ['profile', 'user', 'workspace'];

/** The reserved mask value. Only `mask()` may store it. */
export const VAULT_MASK: VaultValue = Object.freeze({ [VAULT_MASK_FIELD]: 1 }) as VaultValue;

export function isVaultMask(value: VaultValue | undefined): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 1 && keys[0] === VAULT_MASK_FIELD && value[VAULT_MASK_FIELD] === 1;
}

/** Plain writes may never store the mask value, so a mask is always an explicit decision. */
export function assertNotMask(value: VaultValue): void {
  if (value && typeof value === 'object' && !Array.isArray(value) && VAULT_MASK_FIELD in value)
    throw new VaultError({ code: 'invalid' });
}

function hex(bytes: Uint8Array) {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

/** First 32 hex chars of sha256(kind NUL ownerId). Owner ids never appear in storage. */
export async function ownerDigest(owner: Exclude<VaultLayerOwner, 'host'>, ownerId: string): Promise<string> {
  if (typeof ownerId !== 'string' || !ownerId) throw new VaultError({ code: 'invalid' });
  const data = new TextEncoder().encode(owner + '\0' + ownerId);
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
  return hex(digest).slice(0, VAULT_LAYER_DIGEST_LENGTH);
}

/** The user owner id: issuer and subject, NUL separated, matching the proven identity exactly. */
export function userOwnerId(user: { issuer: string; subject: string }): string {
  if (!user.issuer || !user.subject) throw new VaultError({ code: 'invalid' });
  return user.issuer + '\0' + user.subject;
}

/** The segment `vaultAddress` takes for a layer. Host layers keep today's bytes exactly. */
export function layerSegment(owner: VaultLayerOwner, digest: string | undefined, environment: string): string {
  if (!/^[A-Za-z0-9-]{1,93}$/u.test(environment) && environment !== DEFAULT) throw new VaultError({ code: 'invalid' });
  if (owner === 'host') return environment;
  if (!digest || !/^[0-9a-f]{32}$/u.test(digest)) throw new VaultError({ code: 'invalid' });
  const base = VAULT_LAYER_KINDS[owner] + '-' + digest;
  return environment === DEFAULT ? base : base + '_' + environment;
}

/**
 * The read chain for a scope, highest first. Owners without an id drop out; with Default selected the
 * current-environment layers drop out. Profile and workspace use the host env id, the user its stable key.
 */
export async function vaultChain(scope: VaultChainScope): Promise<VaultChainLayer[]> {
  const { id, key } = scope.environment;
  if (typeof id !== 'string' || !id || typeof key !== 'string' || !key) throw new VaultError({ code: 'invalid' });
  const selected = id !== DEFAULT;
  const ids: Record<(typeof ORDER)[number], string | undefined> = {
    profile: scope.profile,
    user: scope.user ? userOwnerId(scope.user) : undefined,
    workspace: scope.workspace,
  };
  const layers: VaultChainLayer[] = [];
  let rank = 0;
  for (const owner of [...ORDER, 'host' as const]) {
    const ownerId = owner === 'host' ? undefined : ids[owner];
    const digest =
      ownerId === undefined ? undefined : await ownerDigest(owner as Exclude<VaultLayerOwner, 'host'>, ownerId);
    const env = owner === 'user' ? key : id;
    for (const environment of ['current', 'default'] as const) {
      rank++;
      if (owner !== 'host' && ownerId === undefined) continue;
      if (environment === 'current' && !selected) continue;
      layers.push({
        rank,
        owner,
        environment,
        segment: layerSegment(owner, digest, environment === 'current' ? env : DEFAULT),
      });
    }
  }
  return layers;
}

/** The chain entry for an explicit write target; throws `unavailable` when the scope cannot reach it. */
export function chainLayer(layers: readonly VaultChainLayer[], selector: VaultLayerSelector): VaultChainLayer {
  const layer = layers.find((entry) => entry.owner === selector.owner && entry.environment === selector.environment);
  if (!layer) throw new VaultError({ code: 'unavailable' });
  return layer;
}

/** Parses a physical namespace into its layer. Legacy host forms parse exactly as before. */
export function layerSource(physical: string): VaultLayerSource {
  if (VAULT_NAMESPACE_PATTERN.test(physical)) return { owner: 'host', environment: DEFAULT, namespace: physical };
  const match = SCOPED.exec(physical);
  if (!match || match[1] === DEFAULT) throw new VaultError({ code: 'invalid' });
  const segment = match[1]!;
  const namespace = match[2]!;
  const owner = OWNER_SEGMENT.exec(segment);
  if (!owner) return { owner: 'host', environment: segment, namespace };
  return { owner: KIND_OWNER[owner[1]!]!, ownerDigest: owner[2]!, environment: owner[3] ?? DEFAULT, namespace };
}
