import type { SessionStore, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useSyncExternalStore } from 'react';

import {
  computerUseChannelType,
  type ComputerUseBrowserCommand,
  type CursorSpeed,
} from '../../../../../types/computerUseApi';
import { LIVE_COMMAND_TIMEOUT_MS, type ComputerUseSession } from './computerUseSession';

export function liveDesktopActions(
  sessionId: string,
  send: WebPluginSlotProps['sendSessionFrame'],
  store: SessionStore<ComputerUseSession>,
  session: ComputerUseSession,
) {
  const { state, pending } = session;
  const owner = session.owner === true;
  const { requestId, epoch, phase, expiresAt } = state;
  const stop = pending?.action === 'stop';
  const checked = () =>
    owner &&
    state.live?.control === true &&
    !session.busy &&
    !state.controlPending &&
    !stop &&
    (!pending || pending.failed === true) &&
    !!requestId &&
    Number.isSafeInteger(epoch) &&
    (epoch ?? 0) > 0 &&
    (expiresAt ?? 0) > Date.now();
  const paused = phase === 'paused_takeover' || phase === 'sealed';
  const dispatch = (
    command: Extract<ComputerUseBrowserCommand, { action: 'resume' | 'set_cursor_speed' }> | { action: 'stop' },
  ) => {
    const latest = store.select(store.store.state, sessionId);
    if (
      latest !== session &&
      (command.action !== 'stop' ||
        latest.state.requestId !== requestId ||
        latest.state.phase === 'inactive' ||
        (latest.pending?.action === 'stop' && !latest.pending.failed))
    )
      return;
    const attempt = {
      action: command.action,
      deadline: Date.now() + LIVE_COMMAND_TIMEOUT_MS,
      ...(command.action === 'set_cursor_speed' ? { speed: command.cursorSpeed } : {}),
    };
    store.update(sessionId, (current) => ({ ...current, pending: attempt }));
    try {
      send(sessionId, { type: computerUseChannelType, payload: command });
    } catch {
      store.update(sessionId, (current) =>
        current.pending === attempt
          ? { ...current, pending: { ...current.pending, failed: true, sendFailed: true } }
          : current,
      );
    }
  };
  return {
    session,
    state,
    owner,
    speed: state.live?.cursorSpeed,
    canResume: paused && checked(),
    canSetSpeed: phase === 'active' && checked(),
    resume: () => {
      if (paused && checked() && epoch && requestId)
        dispatch({ action: 'resume', expectedRequestId: requestId, expectedEpoch: epoch, expectedPhase: phase });
    },
    setSpeed: (cursorSpeed: CursorSpeed) => {
      if (phase === 'active' && checked() && epoch && requestId)
        dispatch({ action: 'set_cursor_speed', expectedEpoch: epoch, expectedRequestId: requestId, cursorSpeed });
    },
    stop: () => {
      if (phase !== 'inactive' && (!stop || pending.failed)) dispatch({ action: 'stop' });
    },
    stopPending: stop && !pending.failed,
    stopUnconfirmed: stop && pending.failed === true,
    stopFailed: stop && pending.sendFailed === true,
    stopConfirmed: session.stopConfirmed === true,
    resumeFailed: pending?.action === 'resume' && pending.failed === true,
    speedFailed: pending?.action === 'set_cursor_speed' && pending.failed === true,
  };
}

export function useLiveDesktop(
  sessionId: string,
  send: WebPluginSlotProps['sendSessionFrame'],
  store: SessionStore<ComputerUseSession>,
) {
  const subscribe = useCallback(
    (listener: () => void) => {
      const subscription = store.store.subscribe(listener);
      return () => subscription.unsubscribe();
    },
    [store],
  );
  const snapshot = () => store.select(store.store.state, sessionId);
  const session = useSyncExternalStore(subscribe, snapshot, snapshot);
  const { pending } = session;
  useEffect(() => {
    if (!pending || pending.failed) return;
    const timer = setTimeout(
      () =>
        store.update(sessionId, (current) =>
          current.pending === pending ? { ...current, pending: { ...pending, failed: true } } : current,
        ),
      Math.max(0, pending.deadline - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [pending, sessionId, store]);
  return liveDesktopActions(sessionId, send, store, session);
}
