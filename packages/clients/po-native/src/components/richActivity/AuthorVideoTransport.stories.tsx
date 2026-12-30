import { fontOf } from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Image, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PhoneFrame, type DesignScheme } from '../../screens/designFrame';
import { AuthorVideoTransport, type AuthorVideoTransportProps } from './AuthorVideoTransport';

// Runtime code never imports this file. The image stands in for the native VideoView, which the web render cannot draw.
const FRAME =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAKCAIAAAAy3EnLAAABCElEQVR42oXO3SoFQQAA4HkyF0qKSETM/8wREZGInJ3dnZ2d3ZmddUQiIiIREZGIknLjrTzCfE/wAVNSZ2hryF5BDjU50eQ8x1c5vs3wQ4qeU/Sm0GcCvxP424V/XQi6luUltSX1hvYM2S/IkSanGl/k+DrDdxl+TNGLQu8KfSXwJ4FgvWJblilLdUmrkgZDdwtyUJBjTc5yfJnjmwzfZ+gpRa8KfSgElmq+WrONim1blloaHYJZxxccX67ZWsU2KxYdAuyF8HzO8cWar9QsOgSTjZhpBPW84/i849EhGAlyPIipRiAvmOfRIRho5VArR4OYCGK6EdEh6Ot1+nfkYCuHWzkWRHT4Dz6Y3y0xWUEeAAAAAElFTkSuQmCC';

type State = 'paused' | 'playing' | 'loading' | 'capturing' | 'no-frame-rate';

function Screen({ scheme, state = 'paused' }: { scheme?: DesignScheme; state?: State }) {
  const [time, setTime] = useState(12.5);
  const [playing, setPlaying] = useState(state === 'playing');
  const props: AuthorVideoTransportProps = {
    ready: state !== 'loading',
    playing,
    timeSeconds: state === 'loading' ? 0 : time,
    durationSeconds: state === 'loading' ? 0 : 45,
    canStepFrames: state !== 'no-frame-rate',
    capturing: state === 'capturing',
    onTogglePlay: () => setPlaying((value) => !value),
    onSkip: (seconds) => setTime((value) => Math.min(45, Math.max(0, value + seconds))),
    onStep: (direction) => setTime((value) => Math.min(45, Math.max(0, value + direction / 30))),
    onSeek: setTime,
    onCapture: () => undefined,
  };
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <View style={styles.bar}>
          <Text style={styles.name} numberOfLines={1}>
            ai-sprint-planning-linkedin-short.mp4
          </Text>
          <Text style={styles.meta}>Video</Text>
        </View>
        <View style={styles.content}>
          <View style={styles.video}>
            <Image source={{ uri: FRAME }} style={styles.frame} resizeMode="cover" />
          </View>
          <AuthorVideoTransport {...props} />
          <Text style={styles.meta}>Pause on a moment, then mark this frame.</Text>
        </View>
      </View>
    </PhoneFrame>
  );
}

const meta = {
  title: 'Native/Rich Activity/Author video transport',
  component: AuthorVideoTransport,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = { render: () => <Screen scheme="dark" /> };
export const Light = { render: () => <Screen scheme="light" /> };
export const Playing = { render: () => <Screen scheme="dark" state="playing" /> };
export const Loading = { render: () => <Screen scheme="dark" state="loading" /> };
export const Capturing = { render: () => <Screen scheme="dark" state="capturing" /> };
export const NoFrameRate = { render: () => <Screen scheme="dark" state="no-frame-rate" /> };

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  // Story-only stand-in for the native stack bar the app draws above a tab panel.
  bar: {
    alignItems: 'center',
    paddingTop: theme.spacing(16),
    paddingHorizontal: theme.spacing(16),
    paddingBottom: theme.spacing(3),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.panel,
  },
  name: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.dim },
  content: { gap: theme.spacing(3), padding: theme.spacing(4) },
  video: {
    alignItems: 'center',
    height: 420,
    borderRadius: theme.borderRadius.md,
    overflow: 'hidden',
    backgroundColor: theme.colors.deep,
  },
  frame: { height: '100%', aspectRatio: 9 / 16 },
}));
