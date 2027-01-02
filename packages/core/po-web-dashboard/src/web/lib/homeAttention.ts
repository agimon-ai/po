import type { HomeTarget } from './homeActivity';
import { isHostId, qualifyHostId, splitHostId } from './hostIdentity';

type AttentionTarget = Extract<HomeTarget, { requestId: string }>;

interface AttentionSession {
  readonly sessionId: string;
  readonly authorized: boolean;
  /** Only supply a complete, current pending set. Undefined while loading or unavailable. */
  readonly pendingRequestIds?: readonly string[];
}

export type HomeAttentionResolution =
  | { status: 'pending'; sessionId: string; requestId: string }
  | { status: 'resolved-elsewhere' }
  | { status: 'unavailable' };

/** Compare the Home pointer with independent session authority before checking request membership. */
export function resolveHomeAttentionTarget(
  target: AttentionTarget,
  session: AttentionSession | undefined,
): HomeAttentionResolution {
  const { hostId, sessionId, requestId } = target;
  if (
    !hostId ||
    !sessionId ||
    (splitHostId(sessionId)?.hostId ?? 'local') !== hostId ||
    !requestId ||
    session?.sessionId !== sessionId ||
    session.authorized !== true
  )
    return { status: 'unavailable' };

  const pending = session.pendingRequestIds;
  if (!pending) return { status: 'unavailable' };
  return pending.includes(requestId) ? { status: 'pending', sessionId, requestId } : { status: 'resolved-elsewhere' };
}

/** Web fills use host-local keys. The phone's combined fill already has qualified keys. */
export function homeRequestFocus(
  sessions: Readonly<
    Record<string, { canInteract?: boolean; attach: string; summary: { id: string; workspaceId?: string } }>
  >,
  fillHost?: string,
) {
  return (key: string, requestId: string, pendingRequestIds?: readonly string[], workspaceId?: string) => {
    const hostId = fillHost ?? splitHostId(key)?.hostId;
    if (!key || !hostId || (hostId !== 'local' && !isHostId(hostId))) return 'unavailable';
    if (fillHost && splitHostId(key)) return 'unavailable';
    const sessionId = fillHost && hostId !== 'local' ? qualifyHostId(hostId, key) : key;
    const entry = sessions[sessionId];
    if (
      !entry ||
      (workspaceId !== undefined &&
        (splitHostId(workspaceId) ||
          entry.summary.workspaceId !== (hostId === 'local' ? workspaceId : qualifyHostId(hostId, workspaceId))))
    )
      return 'unavailable';
    return resolveHomeAttentionTarget(
      { hostId, sessionId, requestId },
      {
        sessionId: entry.summary.id,
        authorized: entry.canInteract === true && entry.attach !== 'refused' && entry.attach !== 'offline',
        ...(pendingRequestIds ? { pendingRequestIds } : {}),
      },
    ).status;
  };
}

export type HomeRequestIntent = AttentionTarget & {
  workspaceId: string;
  revision: number;
  kind?: 'approval' | 'user_feedback' | 'blocker';
};

/** Strip qualification only after checking both owners against current session authority. */
export function localHomeRequest(
  target: HomeRequestIntent,
  sessions: Parameters<typeof homeRequestFocus>[0],
  fillHost: string,
) {
  const { hostId, sessionId, workspaceId, requestId, revision } = target;
  if (
    hostId !== fillHost ||
    !workspaceId ||
    !requestId ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    (splitHostId(sessionId)?.hostId ?? 'local') !== hostId ||
    (splitHostId(workspaceId)?.hostId ?? 'local') !== hostId
  )
    return;
  const key = splitHostId(sessionId)?.localId ?? sessionId;
  const workspace = splitHostId(workspaceId)?.localId ?? workspaceId;
  const entry = sessions[sessionId];
  if (
    !key ||
    splitHostId(key) ||
    splitHostId(workspace) ||
    entry?.summary.id !== sessionId ||
    entry.summary.workspaceId !== workspaceId ||
    entry.canInteract !== true ||
    entry.attach === 'offline' ||
    entry.attach === 'refused'
  )
    return;
  return { sessionId: key, workspaceId: workspace, requestId, revision };
}
