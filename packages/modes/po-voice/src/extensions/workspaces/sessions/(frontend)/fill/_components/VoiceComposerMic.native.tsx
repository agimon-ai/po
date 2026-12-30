import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Button, Dot, fontOf, LiveDuration, MicIcon, Spinner, StopIcon } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useCallback, useState, useSyncExternalStore } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { nativeVoice, startNativeVoice, stopNativeVoice } from '../../_lib/nativeVoiceController.native';
import { voiceActivityView } from '../_lib/voiceActivityView';

export type MicState = 'idle' | 'connecting' | 'recording' | 'unavailable';

function formatElapsed(seconds: number): string {
  return `${String(Math.floor(seconds / 60))}:${String(seconds % 60).padStart(2, '0')}`;
}

/** The recording clock ages on the UI thread; nothing renders each second. Connecting time is included. */
function RecordingElapsed({ startedAt }: { startedAt: number }) {
  const clock = useCallback(
    (now: number) => {
      const elapsed = Math.max(0, now - startedAt);
      return { text: formatElapsed(Math.floor(elapsed / 1000)), nextMs: 1000 - (elapsed % 1000) };
    },
    [startedAt],
  );
  return <LiveDuration clock={clock} style={styles.elapsed} />;
}

/** The composer's dictation action: a mic, then a timer and Stop while it records. */
export function VoiceMicView({
  state,
  elapsed = 0,
  startedAt,
  error,
  onStart,
  onStop,
}: {
  state: MicState;
  elapsed?: number;
  startedAt?: number;
  error?: string;
  onStart?: () => void;
  onStop?: () => void;
}) {
  const t = useT();
  if (state === 'connecting') return <Spinner label={t('voice.ui.connecting', 'Connecting')} />;
  if (state === 'recording')
    return (
      <View style={styles.recording}>
        <Dot tone="green" size="sm" pulse />
        {startedAt === undefined ? (
          <Text style={styles.elapsed}>{formatElapsed(elapsed)}</Text>
        ) : (
          <RecordingElapsed startedAt={startedAt} />
        )}
        <Button
          variant="outline"
          size="md"
          accessibilityLabel={t('voice.ui.stopAndTranscribe', 'Stop and transcribe')}
          onPress={onStop}
        >
          <StopIcon size={14} />
        </Button>
      </View>
    );
  const mic = (
    <Button
      variant="ghost"
      size="md"
      disabled={state === 'unavailable'}
      onPress={onStart}
      accessibilityLabel={
        error
          ? t('voice.ui.tryDictatingAgain', 'Try dictating again')
          : t('voice.ui.dictateAMessage', 'Dictate a message')
      }
      accessibilityHint={
        state === 'unavailable'
          ? t('voice.ui.audioIsUnavailableOnThisDevice', 'Audio is unavailable on this device.')
          : undefined
      }
    >
      <MicIcon size={18} />
    </Button>
  );
  if (!error || state === 'unavailable') return mic;
  // The last dictation failed: say why beside the mic, which tries again.
  return (
    <View style={styles.failed}>
      <Text style={styles.error} numberOfLines={2} accessibilityRole="alert">
        {error}
      </Text>
      {mic}
    </View>
  );
}

/** Dictation into this session's draft. Hidden while autonomous voice owns the session, here or elsewhere. */
export function VoiceComposerMic({
  sessionId,
  nativeAudio,
  statuses,
  holdVoiceSession,
  runNativeVoice,
}: WebPluginSlotProps) {
  const t = useT();
  const subscribe = useCallback((listener: () => void) => {
    const subscription = nativeVoice.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  const voice = useSyncExternalStore(subscribe, () => nativeVoice.select(nativeVoice.store.state, sessionId));
  const recording = voice.active && voice.mode === 'manual';
  const [startedAt, setStartedAt] = useState(0);
  const autonomous = ['auto', 'live'].includes(voiceActivityView(statuses['po-voice'], t).mode);
  if (autonomous || (voice.mode === 'auto' && (voice.active || voice.pending))) return null;
  const state: MicState =
    sessionId === null || nativeAudio === undefined
      ? 'unavailable'
      : voice.pending
        ? 'connecting'
        : recording
          ? 'recording'
          : 'idle';
  return (
    <VoiceMicView
      state={state}
      startedAt={startedAt}
      error={voice.error}
      onStart={() => {
        if (!sessionId || !nativeAudio) return;
        setStartedAt(Date.now());
        void startNativeVoice(sessionId, nativeAudio, 'manual', undefined, undefined, {
          holdVoiceSession,
          runNativeVoice,
        });
      }}
      onStop={() => {
        if (sessionId) void stopNativeVoice(sessionId);
      }}
    />
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  recording: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  failed: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1), flexShrink: 1 },
  error: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
  elapsed: {
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.hi,
  },
}));
