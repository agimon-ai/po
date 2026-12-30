import { bindFileLinkModes, resolveModes } from '../lib/composition';
import { sessionStoreFor, streamedSessions } from './sessionStore';

/** A background session's store stops hearing mode changes, so only a streamed one is trusted. */
function isStreamed(sessionId: string | null): boolean {
  return sessionId === null || streamedSessions.state.has(sessionId);
}

/** Live mode facts shared by file routing and browser plugin runtimes; an unstreamed session reports none. */
export const sessionModes = {
  active(sessionId: string | null): readonly string[] {
    if (!isStreamed(sessionId)) return [];
    const state = sessionStoreFor(sessionId).state;
    return resolveModes(state.statuses, state.widgets, state.modes)
      .filter((mode) => mode.availability === 'on')
      .map((mode) => mode.name);
  },
  subscribe(sessionId: string | null, listener: () => void): () => void {
    const subscription = sessionStoreFor(sessionId).subscribe(listener);
    let streamed = isStreamed(sessionId);
    const freshness = streamedSessions.subscribe(() => {
      if (isStreamed(sessionId) === streamed) return;
      streamed = !streamed;
      listener();
    });
    return () => {
      subscription.unsubscribe();
      freshness.unsubscribe();
    };
  },
};

/** Supplies live mode facts to file routing, including already-rendered links. */
export function bindSessionFileLinkModes(): () => void {
  return bindFileLinkModes(sessionModes);
}
