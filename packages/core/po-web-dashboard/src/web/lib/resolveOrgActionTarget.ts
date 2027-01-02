import type { AssistantActionRef } from '@agimon-ai/po-core/apiContracts';

import { localHomeRequest, type HomeRequestIntent } from './homeAttention';
import { isHostId, qualifyHostId, splitHostId } from './hostIdentity';

export type OrgDestination =
  | { kind: 'none' | 'unavailable' }
  | { kind: 'session'; sessionId: string }
  | { kind: 'home'; intent: HomeRequestIntent };

export function resolveOrgActionTarget(
  hostId: string,
  ref: AssistantActionRef,
  sessions: Parameters<typeof localHomeRequest>[1],
): OrgDestination {
  if (ref.kind === 'measurement_unavailable') return { kind: 'none' };
  if (!ref.sessionId || splitHostId(ref.sessionId) || (hostId !== 'local' && !isHostId(hostId)))
    return { kind: 'unavailable' };
  const sessionId = hostId === 'local' ? ref.sessionId : qualifyHostId(hostId, ref.sessionId);
  const entry = sessions[sessionId];
  if (entry?.summary.id !== sessionId || !entry.canInteract || entry.attach === 'offline' || entry.attach === 'refused')
    return { kind: 'unavailable' };
  if (ref.kind === 'delegation') return { kind: 'session', sessionId };
  const workspaceId = entry.summary.workspaceId;
  if (!workspaceId) return { kind: 'unavailable' };
  const intent = { kind: ref.kind, hostId, sessionId, workspaceId, requestId: ref.id, revision: ref.expectedRevision };
  return localHomeRequest(intent, sessions, hostId) ? { kind: 'home', intent } : { kind: 'unavailable' };
}
