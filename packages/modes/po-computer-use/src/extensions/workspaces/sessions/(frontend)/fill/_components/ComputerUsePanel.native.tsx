import { t } from '@agimon-ai/po-core/native';
import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Button, CheckIcon, fontOf } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { COMPUTER_USE_DEFAULT_DURATION_MS, computerUseChannelType } from '../../../../../../types/computerUseApi';
import type { ComputerUseSessionView } from '../../../../../../types/computerUseApi';
import { computerUse } from '../../_lib/computerUseStore.native';
import { LiveDesktopStrip } from './LiveDesktopStrip.native';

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

export function ComputerUseView({
  state,
  error,
  onCancel,
  onStop,
}: {
  state: ComputerUseSessionView;
  error?: string;
  onCancel: () => void;
  onStop: () => void;
}) {
  const t = useT();
  const pending = state.phase === 'awaiting_confirmation' || state.phase === 'activating';
  const active = state.phase === 'active' || state.phase === 'stopping';
  const failure =
    error ?? (state.failure ? t('computerUse.ui.controlFailed', 'Computer control could not continue.') : undefined);
  const expiresAt = state.phase === 'active' ? state.expiresAt : undefined;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [expiresAt]);
  const left = expiresAt === undefined ? undefined : expiresAt - now;
  const total = state.durationMs ?? COMPUTER_USE_DEFAULT_DURATION_MS;
  const controlled = targetLabel(state.target, t);
  if (state.phase === 'inactive' && !state.artifact) return null;
  return (
    <View style={styles.panel}>
      {failure ? (
        <View style={styles.failure}>
          <Text style={styles.error} accessibilityRole="alert">
            {failure}
          </Text>
          <Text style={styles.detail}>
            {t('computerUse.ui.askPoToRequestControlAgain', 'To try again, ask Po to request control again.')}
          </Text>
        </View>
      ) : null}
      {state.artifact?.status === 'ready' && !state.artifact.failure ? (
        <View style={styles.row}>
          <View style={styles.check}>
            <CheckIcon size={12} color="rail" />
          </View>
          <Text style={styles.text}>{t('computerUse.ui.recordingFinished', 'Recording finished.')}</Text>
        </View>
      ) : null}
      {state.artifact?.status === 'failed' || state.artifact?.failure ? (
        <Text style={styles.error}>{t('computerUse.ui.recordingUnavailable', 'The recording is unavailable.')}</Text>
      ) : null}
      {pending ? (
        <>
          <Text style={styles.text}>
            {t('computerUse.ui.approvedWaitingForDesktop', 'Approved. Waiting for Po Desktop to start.')}
          </Text>
          {state.durationMs === undefined ? null : (
            <Text style={styles.detail}>
              {t('computerUse.ui.willControlForMinutes', 'Po will control {target} for {minutes} minutes.', {
                target: controlled,
                minutes: Math.round(state.durationMs / 60_000),
              })}
            </Text>
          )}
          <Button variant="outline" onPress={onCancel}>
            {t('computerUse.ui.cancel', 'Cancel')}
          </Button>
        </>
      ) : active ? (
        <>
          <View style={styles.row} accessibilityLiveRegion="polite">
            <View style={styles.dot} />
            <Text style={styles.live}>
              {state.phase === 'stopping'
                ? t('computerUse.ui.poIsHandingControlBack', 'Po is handing control back')
                : state.access !== undefined && !state.access.includes('control')
                  ? t('computerUse.ui.seeing', 'Po can see {target}', { target: controlled })
                  : t('computerUse.ui.controlling', 'Po is controlling {target}', { target: controlled })}
            </Text>
          </View>
          {left === undefined ? null : (
            <View style={styles.row}>
              <View
                style={styles.track}
                accessibilityRole="progressbar"
                accessibilityLabel={t('computerUse.ui.timeLeft', 'Time left')}
                accessibilityValue={{
                  min: 0,
                  max: total,
                  now: Math.max(0, left),
                }}
              >
                <View
                  style={[
                    styles.fill,
                    {
                      width: `${Math.min(100, Math.max(0, (left / total) * 100))}%`,
                    },
                  ]}
                />
              </View>
              <Text style={styles.detail}>{remaining(left)}</Text>
            </View>
          )}
          <Button variant="outline" disabled={state.phase === 'stopping'} onPress={onStop}>
            {t('computerUse.ui.stopComputerUse', 'Stop computer use')}
          </Button>
        </>
      ) : null}
    </View>
  );
}

function SessionPanel(props: WebPluginSlotProps & { sessionId: string }) {
  const { sessionId, sendSessionFrame } = props;
  const t = useT();
  const subscribe = useCallback((listener: () => void) => {
    const subscription = computerUse.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  // Native plugins may not import @tanstack/react-store; it is not a native host module.
  const session = useSyncExternalStore(subscribe, () => computerUse.select(computerUse.store.state, sessionId));
  const [error, setError] = useState<string>();

  useEffect(() => {
    sendSessionFrame(sessionId, {
      type: computerUseChannelType,
      payload: { action: 'status' },
    });
  }, [sessionId, sendSessionFrame]);

  const stop = (message: string) => {
    setError(undefined);
    try {
      sendSessionFrame(sessionId, {
        type: computerUseChannelType,
        payload: { action: 'stop' },
      });
    } catch {
      setError(message);
    }
  };

  if (session.state.live && session.state.phase !== 'inactive' && session.state.phase !== 'failed')
    return <LiveDesktopStrip {...props} panel />;
  return (
    <ComputerUseView
      state={session.state}
      error={error}
      onCancel={() =>
        stop(t('computerUse.ui.theActivationCouldNotBeCancelled', 'The activation could not be cancelled.'))
      }
      onStop={() => stop(t('computerUse.ui.theStopRequestIsUnavailable', 'The stop request is unavailable.'))}
    />
  );
}

export function ComputerUsePanel(props: WebPluginSlotProps) {
  const t = useT();
  return props.sessionId === null ? (
    <Text style={styles.detail}>{t('computerUse.ui.selectASession', 'Select a session.')}</Text>
  ) : (
    <SessionPanel key={props.sessionId} {...props} sessionId={props.sessionId} />
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  panel: { gap: theme.spacing(3) },
  failure: { gap: theme.spacing(1) },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: theme.colors.green,
  },
  live: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.green,
  },
  track: {
    flex: 1,
    height: 6,
    borderRadius: 3,
    overflow: 'hidden',
    backgroundColor: theme.colors['border-soft'],
  },
  fill: {
    height: '100%',
    borderRadius: 3,
    backgroundColor: theme.colors.green,
  },
  check: {
    width: 20,
    height: 20,
    borderRadius: 10,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.green,
  },
  text: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.text,
  },
  detail: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.red,
  },
}));
