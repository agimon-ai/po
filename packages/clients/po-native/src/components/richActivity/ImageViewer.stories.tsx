import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PhoneFrame, type DesignScheme } from '../../screens/designFrame';
import { ImageViewer } from './ImageViewer';

/** A 16 by 10 jade to terracotta gradient: the viewer scales it smoothly, so the story stays tiny and deterministic. */
const SAMPLE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAKCAIAAAAy3EnLAAABCElEQVR42oXO3SoFQQAA4HkyF0qKSETM/8wREZGInJ3dnZ2d3ZmddUQiIiIREZGIknLjrTzCfE/wAVNSZ2hryF5BDjU50eQ8x1c5vs3wQ4qeU/Sm0GcCvxP424V/XQi6luUltSX1hvYM2S/IkSanGl/k+DrDdxl+TNGLQu8KfSXwJ4FgvWJblilLdUmrkgZDdwtyUJBjTc5yfJnjmwzfZ+gpRa8KfSgElmq+WrONim1blloaHYJZxxccX67ZWsU2KxYdAuyF8HzO8cWar9QsOgSTjZhpBPW84/i849EhGAlyPIipRiAvmOfRIRho5VArR4OYCGK6EdEh6Ot1+nfkYCuHWzkWRHT4Dz6Y3y0xWUEeAAAAAElFTkSuQmCC';

function Screen({ scheme }: { scheme?: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.screen}>
        <View style={styles.bar}>
          <Text style={styles.name}>sample.png</Text>
          <Text style={styles.meta}>Image · 1 KB · 16 × 10</Text>
        </View>
        <ImageViewer uri={SAMPLE} label="sample.png" />
      </View>
    </PhoneFrame>
  );
}

const meta = {
  title: 'Native/Rich Activity/Image viewer',
  component: ImageViewer,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;

export const Playground = { render: () => <Screen scheme="light" /> };
export const Dark = { render: () => <Screen scheme="dark" /> };

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  // Story-only stand-in for the native stack bar the app draws above a tab panel.
  bar: {
    alignItems: 'center',
    paddingTop: theme.spacing(16),
    paddingBottom: theme.spacing(3),
    borderBottomWidth: 1,
    borderBottomColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.panel,
  },
  name: { fontSize: theme.fontSize.lg, fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
  meta: { fontSize: theme.fontSize.sm, color: theme.colors.dim },
}));
