import type { HumanActor } from '../../schemas/humanIdentity';

type ReceiptPrincipal = Extract<HumanActor, { kind: 'member' }> | { kind: 'host_owner'; hostId: string };

/** Fixed field order. Legacy v1 keys remain readable but never authorize a match. */
export function deliveryActorKey(actor: ReceiptPrincipal): string | undefined {
  const valid = (value: unknown) => typeof value === 'string' && value.trim().length > 0;
  if (actor.kind === 'host_owner')
    return valid(actor.hostId) ? JSON.stringify({ kind: actor.kind, hostId: actor.hostId }) : undefined;
  const { kind, issuer, subject, org, orgIncarnation } = actor;
  if (
    kind !== 'member' ||
    !valid(issuer) ||
    !valid(subject) ||
    (org !== undefined && !valid(org)) ||
    orgIncarnation === undefined ||
    !Number.isSafeInteger(orgIncarnation) ||
    orgIncarnation < 1
  )
    return undefined;
  return JSON.stringify({ kind, issuer, subject, org, orgIncarnation });
}

export function requireDeliveryActorKey(key: string): void {
  if (key.startsWith('collaboration:') && key.length > 'collaboration:'.length) return;
  if (!key.startsWith('{') || deliveryActorKey(JSON.parse(key)) !== key) throw new Error('Invalid delivery actor');
}

export function boundDeliveryActorKey(actor: HumanActor | undefined, ownerHostId?: string): string | undefined {
  if (actor?.kind === 'member') return deliveryActorKey(actor);
  if ((actor === undefined || actor.kind === 'host') && ownerHostId !== undefined)
    return deliveryActorKey({ kind: 'host_owner', hostId: ownerHostId });
  return undefined;
}
