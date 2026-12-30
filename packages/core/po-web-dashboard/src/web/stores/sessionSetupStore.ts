import { Store } from '@tanstack/react-store';

/** Sessions their host refused to start because no usable model is connected. */
export const modelMissingSessions = new Store<ReadonlySet<string>>(new Set<string>());

export function setSessionModelMissing(sessionId: string, missing: boolean): void {
  if (modelMissingSessions.state.has(sessionId) === missing) return;
  modelMissingSessions.setState((state) => {
    const next = new Set(state);
    if (missing) next.add(sessionId);
    else next.delete(sessionId);
    return next;
  });
}
