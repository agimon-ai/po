import { useEffect, useState } from 'react';

import type { ComputerUseChannelPayload, ComputerUseSessionView } from '../../../../../types/computerUseApi';
import type { useLiveDesktop } from './useLiveDesktop';

type Live = NonNullable<ComputerUseSessionView['live']>;
export const speeds = ['slow', 'normal', 'fast', 'instant'] as const;
export interface LiveDesktopProps {
  session: ComputerUseChannelPayload;
  panel?: boolean;
  stopStatus?: 'pending' | 'warning' | 'stopped';
  now: number;
  canResume?: boolean;
  resumeFailed?: boolean;
  speedFailed?: boolean;
  stopFailed?: boolean;
  canSetSpeed?: boolean;
  onResume: () => void;
  onStop: () => void;
  onSpeed: (speed: Live['cursorSpeed']) => void;
}

export function liveDesktopView({ session, stopStatus, canResume, now }: LiveDesktopProps) {
  const { state, owner } = session;
  const { target, live, phase } = state;
  const app = typeof target?.applicationName === 'string' ? target.applicationName : '';
  const title = owner === true && typeof target?.windowTitle === 'string' ? target.windowTitle : '';
  const display = owner === true && typeof target?.displayName === 'string' ? target.displayName : '';
  const name = app || display || (target?.scope === 'desktop' ? 'Whole desktop' : 'Live Desktop');
  const paused = !stopStatus && (phase === 'paused_takeover' || phase === 'sealed');
  const seconds = state.expiresAt ? Math.max(0, Math.ceil((state.expiresAt - now) / 1000)) : 0;
  const remaining = seconds
    ? ' · ' + Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0') + ' left'
    : '';
  const status = {
    inactive: 'Inactive',
    awaiting_confirmation: 'Awaiting confirmation',
    activating: 'Starting',
    active: live?.control ? 'Po has control' : 'Viewing only',
    paused_takeover: 'Control paused',
    paused_approval: 'Waiting for approval',
    sealed: 'Capture sealed',
    resyncing: 'Reconnecting',
    stopping: 'Stopping…',
    failed: 'Connection failed',
  }[phase];
  return {
    name,
    title,
    paused,
    remaining,
    status,
    owner: owner === true,
    showResume: paused && owner === true && !!live?.control && !!canResume,
    showSpeed: !stopStatus && owner === true && !!live?.control && (paused || phase === 'active'),
    recording: live?.retention === 'record',
    latest: live?.latestAction,
    history: live?.feed?.slice(0, -1) ?? [],
  };
}

// Never use raw action text, arguments or outcomes as display copy.
export function actionLabel(action: NonNullable<Live['latestAction']>) {
  if (action.outcome === 'cancelled') return 'Action cancelled';
  if (action.outcome !== 'succeeded' && action.outcome !== 'uncertain') return 'Action not completed';
  switch (action.kind) {
    case 'press':
      return 'Pressed a button';
    case 'scroll':
      return 'Scrolled';
    case 'type':
      return 'Entered text · Content hidden';
    default:
      return 'Desktop action';
  }
}
export function actionTime(timestamp: number, seconds = false) {
  return new Date(timestamp).toISOString().slice(11, seconds ? 19 : 16);
}

export function useLiveDesktopView(
  control: ReturnType<typeof useLiveDesktop>,
  panel?: boolean,
): LiveDesktopProps | null {
  const [now, setNow] = useState(Date.now);
  const expiresAt = control.state.live && control.state.expiresAt;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  // Once sharing has stopped there is nothing left to control, so the card leaves the conversation.
  if (control.stopConfirmed || (!control.state.live && !control.stopPending && !control.stopUnconfirmed)) return null;
  return {
    session: control.session,
    panel,
    now,
    canResume: control.canResume,
    onResume: control.resume,
    onSpeed: control.setSpeed,
    onStop: control.stop,
    resumeFailed: control.resumeFailed,
    speedFailed: control.speedFailed,
    stopFailed: control.stopFailed,
    canSetSpeed: control.canSetSpeed,
    stopStatus: control.stopUnconfirmed ? 'warning' : control.stopPending ? 'pending' : undefined,
  };
}
