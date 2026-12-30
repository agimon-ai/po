import { t } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button, CheckIcon } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';

import { COMPUTER_USE_DEFAULT_DURATION_MS, computerUseChannelType } from '../../../../../../types/computerUseApi';
import { computerUse } from '../../_lib/computerUseStore';
import { LiveDesktopStrip } from './LiveDesktopStrip';

function targetLabel(target: Record<string, unknown> | undefined, translate: typeof t): string {
  if (target?.scope === 'desktop') return translate('computerUse.ui.yourWholeDesktop', 'your whole desktop');
  const app = typeof target?.applicationName === 'string' ? target.applicationName.trim() : '';
  const windowTitle = typeof target?.windowTitle === 'string' ? target.windowTitle.trim() : '';
  if (app && windowTitle) return `${app}: ${windowTitle}`;
  return app || translate('computerUse.ui.theChosenWindow', 'the chosen window');
}

function remaining(ms: number): string {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return t('computerUse.ui.remainingTime', '{time} left', {
    time: `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`,
  });
}

function isDesktopMac(): boolean {
  return (
    typeof window !== 'undefined' &&
    (window as Window & { poDesktop?: { platform?: string } }).poDesktop?.platform === 'desktop' &&
    /Macintosh/u.test(window.navigator.userAgent)
  );
}

export function ComputerUsePanel(props: WebPluginSlotProps) {
  return <SessionPanel key={props.sessionId ?? 'none'} {...props} />;
}

function SessionPanel(props: WebPluginSlotProps) {
  const { sessionId, sendSessionFrame } = props;
  const t = useT();
  const session = useStore(computerUse.store, (state) => computerUse.select(state, sessionId));
  const [now, setNow] = useState(Date.now);
  const expiresAt = !session.state.live && session.state.phase === 'active' ? session.state.expiresAt : undefined;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const phase = session.state.phase;
  const acknowledged = phase === 'stopping' || phase === 'inactive' || phase === 'failed';
  const busy = pending || session.busy === true || phase === 'stopping';
  const stop = (failure: string) => {
    if (sessionId === null || busy || inFlight.current) return;
    inFlight.current = true;
    setPending(true);
    setError(undefined);
    try {
      sendSessionFrame(sessionId, { type: computerUseChannelType, payload: { action: 'stop' } });
    } catch {
      inFlight.current = false;
      setPending(false);
      setError(failure);
    }
  };

  useEffect(() => {
    if (!pending) return;
    if (acknowledged) {
      inFlight.current = false;
      // The session has taken over the pending state.
      // oxlint-disable-next-line react/set-state-in-effect
      setPending(false);
      return;
    }
    const timer = setTimeout(() => {
      inFlight.current = false;
      setPending(false);
      setError(
        t('computerUse.ui.stopNotConfirmed', 'The request was not confirmed. Check whether Po still has control.'),
      );
    }, 10_000);
    return () => clearTimeout(timer);
  }, [pending, acknowledged, t]);

  useEffect(() => {
    if (sessionId === null) return;
    try {
      sendSessionFrame(sessionId, { type: computerUseChannelType, payload: { action: 'status' } });
    } catch {
      // Keep the last known status until the channel supplies a fresh one on reconnect.
      return undefined;
    }
  }, [sendSessionFrame, sessionId, t]);

  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);

  if (sessionId === null)
    return <p className="px-1 text-sm text-po-dim">{t('computerUse.ui.selectASession', 'Select a session.')}</p>;
  if (session.state.live && session.state.phase !== 'inactive' && session.state.phase !== 'failed')
    return <LiveDesktopStrip {...props} panel />;
  const state = session.state;
  const artifact = state.artifact;
  if (state.phase === 'inactive' && !state.artifact) return null;
  const controlled = targetLabel(state.target, t);
  const left = expiresAt === undefined ? undefined : expiresAt - now;
  const total = state.durationMs ?? COMPUTER_USE_DEFAULT_DURATION_MS;
  return (
    <div data-testid="computer-use-panel" className="flex flex-col gap-3 text-base text-po-text">
      {error ? (
        <p role="status" className="text-sm text-po-dim">
          {error}
        </p>
      ) : null}
      {state.failure ? (
        <div className="flex flex-col gap-1">
          <p className="text-po-red">{t('computerUse.ui.controlFailed', 'Computer control could not continue.')}</p>
          <p className="text-sm text-po-dim">
            {t('computerUse.ui.askPoToRequestControlAgain', 'To try again, ask Po to request control again.')}
          </p>
        </div>
      ) : null}
      {artifact?.status === 'ready' && !artifact.failure ? (
        <p data-testid="computer-use-artifact" className="flex items-center gap-2">
          <span aria-hidden className="flex size-5 items-center justify-center rounded-full bg-po-green text-po-rail">
            <CheckIcon className="size-3" />
          </span>
          {t('computerUse.ui.recordingFinished', 'Recording finished.')}
        </p>
      ) : null}
      {artifact?.status === 'failed' || artifact?.failure ? (
        <p className="text-po-red">{t('computerUse.ui.recordingUnavailable', 'The recording is unavailable.')}</p>
      ) : null}

      {state.phase === 'awaiting_confirmation' || state.phase === 'activating' ? (
        <div className="flex flex-col gap-2">
          <p>{t('computerUse.ui.approvedWaitingForDesktop', 'Approved. Waiting for Po Desktop to start.')}</p>
          {state.durationMs === undefined ? null : (
            <p className="text-sm text-po-dim">
              {t('computerUse.ui.willControlForMinutes', 'Po will control {target} for {minutes} minutes.', {
                target: controlled,
                minutes: Math.round(state.durationMs / 60_000),
              })}
            </p>
          )}
          <Button
            variant="outline"
            size="sm"
            type="button"
            disabled={busy}
            onClick={() =>
              stop(t('computerUse.ui.theActivationCouldNotBeCancelled', 'The activation could not be cancelled.'))
            }
          >
            {t('computerUse.ui.cancel', 'Cancel')}
          </Button>
        </div>
      ) : null}
      {state.phase === 'active' || state.phase === 'stopping' ? (
        <div className="flex flex-col gap-2">
          <p className="flex items-center gap-2 text-po-green">
            <span aria-hidden className="size-2 rounded-full bg-po-green" />
            {state.phase === 'stopping'
              ? t('computerUse.ui.poIsHandingControlBack', 'Po is handing control back')
              : state.access !== undefined && !state.access.includes('control')
                ? t('computerUse.ui.seeing', 'Po can see {target}', { target: controlled })
                : t('computerUse.ui.controlling', 'Po is controlling {target}', { target: controlled })}
          </p>
          {left === undefined ? null : (
            <div className="flex items-center gap-2">
              <div
                role="progressbar"
                aria-label={t('computerUse.ui.timeLeft', 'Time left')}
                aria-valuemin={0}
                aria-valuemax={total}
                aria-valuenow={Math.max(0, left)}
                className="h-1.5 flex-1 overflow-hidden rounded-full bg-po-border-soft"
              >
                <div
                  className="h-full rounded-full bg-po-green"
                  style={{
                    width: `${Math.min(100, Math.max(0, (left / total) * 100))}%`,
                  }}
                />
              </div>
              <span className="text-sm text-po-dim tabular-nums">{remaining(left)}</span>
            </div>
          )}
          <Button
            variant="outline"
            size="sm"
            type="button"
            disabled={busy}
            onClick={() => stop(t('computerUse.ui.theStopRequestIsUnavailable', 'The stop request is unavailable.'))}
          >
            {t('computerUse.ui.stopComputerUse', 'Stop computer use')}
          </Button>
          {state.phase === 'active' && isDesktopMac() ? (
            <p className="text-sm text-po-dim">
              {t('computerUse.ui.stopShortcutHint', 'On the Mac, you can also press Cmd+Shift+Esc.')}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
