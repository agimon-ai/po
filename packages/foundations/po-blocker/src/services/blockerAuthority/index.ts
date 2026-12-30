import type { PoBlockerOrigin, PoBlockerLink, PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import type { Static } from 'typebox';

import type { Link } from '../../schemas/blockerNamespace';
export function blockerPartition(workspaceId: string, sessionId: string): string {
  return JSON.stringify([workspaceId, sessionId]);
}

/** Re-read trust and tenure for every operation, not just when the session binds. */
export function blockerOrigin(
  workspaceId: string | undefined,
  sessionId: string | undefined,
  positions?: Pick<PoPositionsService, 'verifyCaller'>,
): PoBlockerOrigin {
  if (!workspaceId || !sessionId) throw new Error('Blockers require a workspace session');
  const origin = { workspaceId, sessionId, authorityPartition: blockerPartition(workspaceId, sessionId) };
  const check = positions?.verifyCaller({ sessionId, main: true });
  if (!check || (!check.ok && check.reason === 'not-assigned')) return origin;
  if (
    !check.ok ||
    check.position.workspaceId !== workspaceId ||
    !check.position.tenureOpen ||
    check.position.holderSessionId !== sessionId
  )
    throw new Error('Blocker position authority unavailable');
  return { ...origin, seat: { positionId: check.position.id, tenureId: String(check.position.tenure) } };
}

export function sessionLink({ authorityPartition, workspaceId, sessionId }: PoBlockerOrigin): PoBlockerLink {
  return {
    relation: 'blocks',
    entity: { kind: 'session', authorityPartition, ownerType: 'workspace', ownerId: workspaceId, id: sessionId },
  };
}

export type VerifyLink = (
  origin: PoBlockerOrigin,
  entity: Extract<PoBlockerLink['entity'], { kind: 'task' | 'objective' }>,
) => Promise<boolean | undefined>;
export async function blockerLink(
  origin: PoBlockerOrigin,
  ref: Static<typeof Link>,
  verify?: VerifyLink,
): Promise<PoBlockerLink> {
  if (ref === 'session') return sessionLink(origin);
  const { authorityPartition, workspaceId, sessionId } = origin;
  const entity =
    ref.kind === 'task' ? { ...ref, authorityPartition, workspaceId, sessionId } : { ...ref, authorityPartition };
  if ((await verify?.(origin, entity)) !== true) throw new Error('Blocker link authority unavailable');
  return { relation: 'blocks', entity };
}
