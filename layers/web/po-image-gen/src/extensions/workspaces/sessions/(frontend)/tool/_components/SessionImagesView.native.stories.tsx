/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * finding a bare `const meta`. The states and fixtures mirror the web story.
 * Dark only: the light scheme waits on approval of this one.
 */
import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import type { ReactNode } from 'react';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { ImageViewerView } from './SessionImagesView.native';
import { SESSION_IMAGES as images } from './storyImages';

function Phone({ children }: { children: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme('dark');
  return (
    <PoNativeProvider>
      <View style={styles.phone}>{children}</View>
    </PoNativeProvider>
  );
}

const meta = {
  title: 'Native/Imagegen/SessionImages',
  component: ImageViewerView,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = {
  render: () => (
    <Phone>
      <ImageViewerView image={images[0]!} />
    </Phone>
  ),
};
export const Viewer = {
  render: () => (
    <Phone>
      <ImageViewerView image={images[0]!} />
    </Phone>
  ),
};
export const Error = {
  render: () => (
    <Phone>
      <ImageViewerView image={{ id: 'missing', label: 'Image missing' }} />
    </Phone>
  ),
};

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  phone: { width: 402, gap: theme.spacing(2), padding: theme.spacing(4), backgroundColor: theme.colors.bg },
}));
