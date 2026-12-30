import { Store } from '@tanstack/store';

import { dashboardLogger } from '../lib/dashboardLogger';
import { traceStore } from '../lib/uiTrace';

/** Dialogs can observe their target without taking focus or stealing another observer's subscription. */
export const heldSessionChannels = traceStore('sessionChannelHolds', new Store<ReadonlyMap<string, number>>(new Map()));

const observers = new Set<{ sessionId: string; receive: (frame: Record<string, unknown>) => void }>();

export function holdSessionChannels(sessionId: string, receive?: (frame: Record<string, unknown>) => void): () => void {
  const observer = receive === undefined ? undefined : { sessionId, receive };
  if (observer) observers.add(observer);
  heldSessionChannels.setState((current) => new Map(current).set(sessionId, (current.get(sessionId) ?? 0) + 1));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (observer) observers.delete(observer);
    heldSessionChannels.setState((current) => {
      const next = new Map(current);
      const remaining = (next.get(sessionId) ?? 1) - 1;
      if (remaining === 0) next.delete(sessionId);
      else next.set(sessionId, remaining);
      return next;
    });
  };
}

/** Deliver to the observing dialog's composition, even when the target has never been focused. */
export function dispatchHeldSessionChannel(frame: Record<string, unknown>): void {
  if (typeof frame.type !== 'string' || typeof frame.sessionId !== 'string') return;
  for (const observer of observers) {
    if (observer.sessionId !== frame.sessionId) continue;
    try {
      observer.receive(frame);
    } catch (error) {
      dashboardLogger.error('Session channel observer failed', { error });
    }
  }
}

/** Voice alone retains an already mounted composition and permits host background connectivity. */
export const heldVoiceSessions = traceStore('voiceSessionHolds', new Store<ReadonlyMap<string, number>>(new Map()));

export function holdVoiceSession(sessionId: string): () => void {
  const releaseChannels = holdSessionChannels(sessionId);
  heldVoiceSessions.setState((current) => new Map(current).set(sessionId, (current.get(sessionId) ?? 0) + 1));
  let released = false;
  return () => {
    if (released) return;
    released = true;
    heldVoiceSessions.setState((current) => {
      const next = new Map(current);
      const count = (next.get(sessionId) ?? 1) - 1;
      if (count === 0) next.delete(sessionId);
      else next.set(sessionId, count);
      return next;
    });
    releaseChannels();
  };
}

/** Detail Activity channel types gated on visible Activity panels via `po.channels.select@1`. */
export const ACTIVITY_DETAIL_CHANNEL_TYPES = ['browse_activity', 'ios_activity'] as const;

/** Per-session selective channel type holds: sessionId -> (frameType -> refCount). */
export const heldSessionChannelTypes = traceStore(
  'sessionChannelTypeHolds',
  new Store<ReadonlyMap<string, ReadonlyMap<string, number>>>(new Map()),
);

/** Holds viewer interest in specific channel types for `sessionId` while an Activity view is visible. */
export function holdSessionChannelTypes(sessionId: string, types: readonly string[]): () => void {
  const unique = [...new Set(types.filter((type) => type.length > 0))];
  if (!sessionId || unique.length === 0) return () => undefined;
  heldSessionChannelTypes.setState((current) => {
    const next = new Map(current);
    const counts = new Map(next.get(sessionId) ?? []);
    for (const type of unique) counts.set(type, (counts.get(type) ?? 0) + 1);
    next.set(sessionId, counts);
    return next;
  });
  let released = false;
  return () => {
    if (released) return;
    released = true;
    heldSessionChannelTypes.setState((current) => {
      const existing = current.get(sessionId);
      if (existing === undefined) return current;
      const counts = new Map(existing);
      for (const type of unique) {
        const remaining = (counts.get(type) ?? 1) - 1;
        if (remaining <= 0) counts.delete(type);
        else counts.set(type, remaining);
      }
      const next = new Map(current);
      if (counts.size === 0) next.delete(sessionId);
      else next.set(sessionId, counts);
      return next;
    });
  };
}
