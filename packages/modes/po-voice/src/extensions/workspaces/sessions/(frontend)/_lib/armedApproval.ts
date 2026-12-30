import type { defineHostStore } from '@agimon-ai/po-core/web';

import type { GlobalLiveStatusView } from '../../../../../types/apiRoutes';

type ArmedApproval = NonNullable<GlobalLiveStatusView['armedApproval']>;
type ApprovalCard = Omit<ArmedApproval, 'expiresAt'>;

/** Presentation only. A media invalidation never carries authority or the approval identity. */
export function createArmedApproval(createStore: typeof defineHostStore) {
  const state = createStore<ArmedApproval | undefined>(undefined);
  let generation = 0;
  let expiry: ReturnType<typeof setTimeout> | undefined;
  function clear(): void {
    generation++;
    clearTimeout(expiry);
    state.update(() => undefined);
  }
  return {
    clear,
    async refresh(read: () => Promise<{ ok: false } | { ok: true; data: GlobalLiveStatusView }>): Promise<void> {
      clear();
      const current = generation;
      const result = await read().catch(() => undefined);
      if (current !== generation || !result?.ok) return;
      const status = result.data;
      const armed = status?.armedApproval;
      if (
        !armed ||
        status.version !== 1 ||
        status.state !== 'active' ||
        status.activeSessionId !== armed.sessionId ||
        status.media?.client !== true ||
        status.media.realtime !== true
      )
        return;
      const { hostId, sessionId, approvalId, revision, expiresAt } = armed;
      const remaining = expiresAt - Date.now();
      if (
        ![hostId, sessionId, approvalId].every((id) => typeof id === 'string' && id.trim()) ||
        !Number.isSafeInteger(revision) ||
        revision < 1 ||
        !Number.isSafeInteger(expiresAt) ||
        remaining <= 0 ||
        remaining > 30_000
      )
        return;
      expiry = setTimeout(clear, remaining);
      state.update(() => ({ hostId, sessionId, approvalId, revision, expiresAt }));
    },
    source: {
      subscribe(listener: () => void): () => void {
        const subscription = state.store.subscribe(listener);
        return () => subscription.unsubscribe();
      },
      isActive(card: ApprovalCard): boolean {
        const armed = state.store.state;
        return (
          !!armed &&
          armed.expiresAt > Date.now() &&
          armed.hostId === card.hostId &&
          armed.sessionId === card.sessionId &&
          armed.approvalId === card.approvalId &&
          armed.revision === card.revision
        );
      },
    },
  };
}
