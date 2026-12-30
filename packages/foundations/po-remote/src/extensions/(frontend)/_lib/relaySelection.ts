import type { AccountRelayScope } from '@agimon-ai/po-core/protocol';

import type { RelayReview } from './relayGrant';

export const emptyScope: AccountRelayScope = {
  workspaces: [],
  view: false,
  send: false,
  start: false,
  reviewApprovals: false,
};
export const actionKeys = ['view', 'send', 'start', 'reviewApprovals'] as const;

export function selectSessions(
  scope: AccountRelayScope,
  workspaceId: string,
  sessionIds: readonly string[],
): AccountRelayScope {
  return {
    ...scope,
    workspaces: [
      ...scope.workspaces.filter((w) => w.workspaceId !== workspaceId),
      ...(sessionIds.length ? [{ workspaceId, sessionIds }] : []),
    ],
  };
}

/** Closed sessions cannot silently remain in an edited grant. Keep them in the original for the removal diff. */
export function startReview(scope: AccountRelayScope, review: RelayReview): AccountRelayScope {
  return {
    ...scope,
    workspaces: review.workspaces.flatMap((w) => {
      const selected = scope.workspaces.find((s) => s.workspaceId === w.workspaceId);
      const sessionIds = w.sessions.filter((s) => selected?.sessionIds.includes(s.sessionId)).map((s) => s.sessionId);
      return sessionIds.length ? [{ workspaceId: w.workspaceId, sessionIds }] : [];
    }),
  };
}

export function additions(next: AccountRelayScope, previous: AccountRelayScope) {
  return {
    actions: actionKeys.filter((key) => next[key] && !previous[key]),
    workspaces: next.workspaces.flatMap((w) => {
      const old = previous.workspaces.find((s) => s.workspaceId === w.workspaceId);
      const sessionIds = w.sessionIds.filter((id) => !old?.sessionIds.includes(id));
      return !old || sessionIds.length ? [{ workspaceId: w.workspaceId, sessionIds }] : [];
    }),
  };
}
