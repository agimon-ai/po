import { useT } from '@agimon-ai/po-core/native';
import {
  Back10Icon,
  Button,
  FitIcon,
  Forward10Icon,
  fontOf,
  PauseIcon,
  PlayIcon,
  SeekBar,
  StepBackIcon,
  StepForwardIcon,
} from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export interface AuthorVideoTransportProps {
  ready: boolean;
  playing: boolean;
  timeSeconds: number;
  durationSeconds: number;
  /** False when the video reports no frame rate. */
  canStepFrames: boolean;
  capturing: boolean;
  onTogglePlay: () => void;
  onSkip: (seconds: -10 | 10) => void;
  onStep: (direction: -1 | 1) => void;
  onSeek: (seconds: number) => void;
  /** Absent when the host cannot mark frames. */
  onCapture?: () => void;
}

const clock = (seconds: number) => {
  const tenths = Math.round((Number.isFinite(seconds) ? Math.max(0, seconds) : 0) * 10);
  return `${String(Math.floor(tenths / 600))}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`;
};

/** Playback controls under a native author video: scrubber, one transport row, and the one primary action. */
export function AuthorVideoTransport(props: AuthorVideoTransportProps) {
  const t = useT();
  const { ready, capturing } = props;
  const stepping = ready && !capturing && props.canStepFrames;
  return (
    <View style={styles.root}>
      <View style={styles.timeline}>
        <Text style={styles.time}>{clock(props.timeSeconds)}</Text>
        <SeekBar
          style={styles.grow}
          accessibilityLabel={t('native.video.position', 'Playback position')}
          valueText={t('native.video.positionValue', '{time} of {duration}', {
            time: clock(props.timeSeconds),
            duration: clock(props.durationSeconds),
          })}
          value={props.timeSeconds}
          max={props.durationSeconds}
          disabled={!ready || capturing}
          onSeek={props.onSeek}
        />
        <Text style={styles.time}>{clock(props.durationSeconds)}</Text>
      </View>
      <View style={styles.transport}>
        <Button
          variant="ghost"
          style={styles.icon}
          accessibilityLabel={t('native.video.back10', 'Back 10 seconds')}
          disabled={!ready}
          onPress={() => props.onSkip(-10)}
        >
          <Back10Icon size={22} />
        </Button>
        <Button
          variant="ghost"
          style={styles.icon}
          accessibilityLabel={t('native.video.previousFrame', 'Previous frame')}
          disabled={!stepping}
          onPress={() => props.onStep(-1)}
        >
          <StepBackIcon size={22} />
        </Button>
        <Button
          variant="subtle"
          style={styles.play}
          accessibilityLabel={props.playing ? t('native.video.pause', 'Pause') : t('native.video.play', 'Play')}
          disabled={!ready}
          onPress={props.onTogglePlay}
        >
          {props.playing ? <PauseIcon size={26} color="hi" /> : <PlayIcon size={26} color="hi" />}
        </Button>
        <Button
          variant="ghost"
          style={styles.icon}
          accessibilityLabel={t('native.video.nextFrame', 'Next frame')}
          disabled={!stepping}
          onPress={() => props.onStep(1)}
        >
          <StepForwardIcon size={22} />
        </Button>
        <Button
          variant="ghost"
          style={styles.icon}
          accessibilityLabel={t('native.video.forward10', 'Forward 10 seconds')}
          disabled={!ready}
          onPress={() => props.onSkip(10)}
        >
          <Forward10Icon size={22} />
        </Button>
      </View>
      {props.onCapture ? (
        <Button
          variant="success"
          size="card"
          style={styles.capture}
          disabled={!ready}
          loading={capturing}
          loadingLabel={t('native.video.capturing', 'Capturing frame')}
          onPress={props.onCapture}
        >
          {capturing ? null : <FitIcon size={18} />}
          {t('native.video.markFrame', 'Mark this frame')}
        </Button>
      ) : null}
      {ready && !props.canStepFrames ? (
        <Text style={styles.hint}>
          {t(
            'native.video.noFrameRate',
            'Frame stepping is unavailable because this video has no reported frame rate.',
          )}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { gap: theme.spacing(3), paddingTop: theme.spacing(2) },
  timeline: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
  grow: { flex: 1 },
  time: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.mono),
    fontSize: theme.fontSize.sm,
    fontVariant: ['tabular-nums'],
  },
  transport: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  icon: { width: 44, height: 44, borderRadius: theme.borderRadius.full },
  play: { width: 56, height: 56, borderRadius: theme.borderRadius.full },
  capture: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center' },
  hint: {
    color: theme.colors.dim,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
