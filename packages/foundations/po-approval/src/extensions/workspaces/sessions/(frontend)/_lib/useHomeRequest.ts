import { useCallback, useEffect, useRef, useState } from 'react';

import type { HomeApproval } from './approvalActivityModel';

type Status = 'pending' | 'resolved-elsewhere' | 'unavailable';
export interface HomeRequestProps {
  requestIntent?: { sessionId: string; requestId: string; revision: number; workspaceId?: string };
  onRequestConsumed?: () => void;
  resolveHomeRequest?: (
    sessionId: string,
    requestId: string,
    pending?: readonly string[],
    workspaceId?: string,
  ) => Status;
}

interface Pointer {
  sessionId: string;
  requestId: string;
  confirmed: boolean;
  loading?: boolean;
  revision?: number;
  workspaceId?: string;
}

/** Only the selected session's complete snapshot can confirm absence. Never use queue position. */
export function focusedApproval(
  pointer: Pointer,
  approvals: readonly HomeApproval[],
  resolve: HomeRequestProps['resolveHomeRequest'],
) {
  const { sessionId, requestId } = pointer;
  const pending = approvals.filter(({ sessionId: id, card }) => id === sessionId && card.state === 'pending');
  const current = pending.find(({ card }) => card.id === requestId);
  if (
    !pointer.confirmed ||
    !resolve ||
    current?.card.canDecide === false ||
    current?.card.sessionGone ||
    (current && pointer.workspaceId !== undefined && current.card.workspaceId !== pointer.workspaceId) ||
    (current && pointer.revision !== undefined && current.card.revision !== pointer.revision)
  ) {
    return { status: 'unavailable' as const, cards: [] };
  }
  const status = resolve(
    sessionId,
    requestId,
    pending.map(({ card }) => card.id),
    pointer.workspaceId,
  );
  return { status, cards: status === 'pending' && current ? [current] : [] };
}

export function useHomeRequest(
  approvals: readonly HomeApproval[],
  resolve: HomeRequestProps['resolveHomeRequest'],
  refresh: (sessionId: string) => Promise<boolean>,
  unavailable: boolean,
  intent?: HomeRequestProps['requestIntent'],
  consume?: () => void,
) {
  const [pointer, setPointer] = useState<Pointer>();
  const consumed = useRef<HomeRequestProps['requestIntent']>(undefined);
  const open = useCallback(
    (target: Omit<Pointer, 'confirmed'>) => {
      const next = { ...target, confirmed: false, loading: true };
      setPointer(next);
      void refresh(next.sessionId)
        .catch(() => false)
        .then((confirmed) => {
          setPointer((current) => (current === next ? { ...next, confirmed, loading: false } : current));
        });
    },
    [refresh],
  );
  useEffect(() => {
    if (!intent || consumed.current === intent) return;
    consumed.current = intent;
    open(intent);
    consume?.();
  }, [intent, consume, open]);
  const review = ({ sessionId, card }: HomeApproval) =>
    open({
      sessionId,
      requestId: card.id,
      revision: card.revision,
      ...(card.workspaceId ? { workspaceId: card.workspaceId } : {}),
    });
  if (pointer) {
    const { status, cards } = focusedApproval(pointer, approvals, unavailable ? undefined : resolve);
    const changed = approvals.some(
      ({ sessionId, card }) =>
        sessionId === pointer.sessionId &&
        card.id === pointer.requestId &&
        card.state === 'pending' &&
        (pointer.workspaceId === undefined || card.workspaceId === pointer.workspaceId) &&
        card.revision !== pointer.revision &&
        card.canDecide !== false,
    );
    return {
      approvals: cards,
      focus: {
        status,
        requestKey: JSON.stringify([pointer.sessionId, pointer.requestId]),
        loading: pointer.loading === true,
        changed: !unavailable && pointer.confirmed && changed,
        back: () => setPointer(undefined),
        retry: () => open(pointer),
      },
    };
  }
  if (!resolve) return { approvals };
  const rows = approvals.filter(
    ({ card }) => card.state === 'pending' && !card.sessionGone && card.canDecide !== false,
  );
  return { approvals: approvals.filter((item) => !rows.includes(item)), attention: { rows, review } };
}
