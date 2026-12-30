import { useT } from '@agimon-ai/po-core/native';
import { Button, fontOf } from '@agimon-ai/po-native-components';
import { type SettingsChange, switchCue, switchDismissLabel } from '@agimon-ai/po-web-dashboard/core';
import { useRef, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

interface NoticeProps {
  change?: SettingsChange;
  heldCount?: number;
  pending?: boolean;
  error?: string;
  remote?: string;
  preview?: string;
  onRetry?: () => void | Promise<unknown>;
  onDismiss?: () => Promise<boolean>;
  onSend?: () => Promise<unknown>;
}

/** Key by receipt or queued message so late acknowledgements cannot affect the next decision. */
export function SwitchNotice({
  change,
  heldCount,
  pending,
  error,
  remote,
  preview,
  onRetry,
  onDismiss,
  onSend,
}: NoticeProps) {
  const t = useT();
  const inFlight = useRef(false);
  const [state, setState] = useState<'ready' | 'sending' | 'waiting' | 'error'>('ready');
  const disabled = pending || state === 'sending';
  const act = async (action: () => unknown) => {
    if (disabled || inFlight.current) return;
    inFlight.current = true;
    setState('sending');
    try {
      const result = await action();
      setState(result === false ? 'error' : 'ready');
    } catch {
      setState('error');
    } finally {
      inFlight.current = false;
    }
  };
  const resolved = change?.resolution === 'dismissed';
  const failed = change?.phase === 'failed' && !resolved;
  return (
    <View style={styles.panel}>
      {preview ? (
        <Text style={styles.text} numberOfLines={2}>
          {preview}
        </Text>
      ) : null}
      <Text style={styles.text} accessibilityLiveRegion="polite">
        {resolved
          ? t('sessionSwitch.resolved', 'Already resolved')
          : change
            ? switchCue(change, t, heldCount)
            : remote
              ? t('sessionSwitch.remoteWaiting', 'Your waiting message will run with {value}, set on another device', {
                  value: remote,
                })
              : null}
      </Text>
      {error || state === 'error' ? (
        <Text accessibilityRole="alert" style={styles.text}>
          {error || t('sessionSwitch.ackError', 'Couldn’t confirm the action. Check the session before trying again.')}
        </Text>
      ) : null}
      {failed && change.retryable && onRetry ? (
        <Button variant="outline" size="md" disabled={disabled} onPress={() => void act(onRetry)}>
          {t('sessionSwitch.retry', 'Retry')}
        </Button>
      ) : null}
      {failed && change.held && onDismiss ? (
        <Button variant="primary" size="md" disabled={disabled} onPress={() => void act(onDismiss)}>
          {heldCount === 0 ? t('sessionSwitch.keepCurrent', 'Keep current settings') : switchDismissLabel(change, t)}
        </Button>
      ) : null}
      {remote && onSend ? (
        <>
          <Button variant="primary" size="md" disabled={disabled} onPress={() => void act(onSend)}>
            {t('sessionSwitch.remoteSend', 'Send with {value}', { value: remote })}
          </Button>
          {state === 'waiting' ? (
            <Text style={styles.text}>{t('sessionSwitch.kept', 'Message still waiting.')}</Text>
          ) : (
            <Button variant="outline" size="md" disabled={disabled} onPress={() => setState('waiting')}>
              {t('sessionSwitch.keepWaiting', 'Keep it waiting')}
            </Button>
          )}
        </>
      ) : null}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  panel: {
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(2),
  },
  text: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.text,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
