import { useEffect, useState } from 'react';

import type { LiveDesktopProps } from '../../_lib/liveDesktopView';

export interface StripFixture {
  initial?: 'active' | 'paused' | 'takeover' | 'late' | 'warning' | 'pending' | 'stopped';
  owner?: boolean;
  recording?: boolean;
  panel?: boolean;
  delayed?: boolean;
}
const now = Date.UTC(2026, 0, 1, 14, 34);
export function useStripFixture(
  { initial = 'active', owner = true, recording = false, panel, delayed }: StripFixture,
  native: boolean,
): LiveDesktopProps {
  const [phase, setPhase] = useState(initial);
  const [speed, setSpeed] = useState<'normal' | 'slow' | 'fast' | 'instant'>('normal');
  const [retry, setRetry] = useState(false);
  const waiting = delayed && !retry;
  useEffect(() => {
    if (phase !== 'pending' || initial === 'pending') return;
    const timer = setTimeout(() => setPhase(waiting ? 'warning' : 'stopped'), waiting ? 10000 : 600);
    return () => clearTimeout(timer);
  }, [phase, waiting, initial]);
  const latestAction = {
    operation: 'act' as const,
    kind: 'press',
    outcome: 'uncertain' as const,
    timestamp: now - (native ? 122000 : 60000),
  };
  const paused = phase === 'paused' || phase === 'takeover';
  const warning = phase === 'late' || phase === 'warning';
  return {
    session: {
      owner: owner ? true : undefined,
      targets: [],
      state: {
        sessionId: 'fixture',
        wake: 0,
        revision: 1,
        phase: paused ? 'paused_takeover' : phase === 'stopped' ? 'inactive' : 'active',
        expiresAt: now + 222000,
        target: native
          ? { applicationName: 'Reports', windowTitle: 'Acme' }
          : { applicationName: 'Safari', windowTitle: 'May sales report' },
        live: {
          control: true,
          cursorSpeed: speed,
          retention: recording ? 'record' : 'ephemeral',
          latestAction,
          feed: [
            {
              ...latestAction,
              kind: 'scroll',
              outcome: 'succeeded' as const,
              timestamp: now - (native ? 128000 : 180000),
            },
            ...(native
              ? []
              : [{ ...latestAction, kind: 'type', outcome: 'succeeded' as const, timestamp: now - 120000 }]),
            latestAction,
          ],
        },
      },
    },
    canResume: owner && paused,
    panel,
    now,
    onStop() {
      setRetry(warning);
      setPhase('pending');
    },
    onResume() {
      setPhase('active');
    },
    onSpeed: setSpeed,
    stopStatus: warning ? 'warning' : phase === 'pending' || phase === 'stopped' ? phase : undefined,
  };
}
