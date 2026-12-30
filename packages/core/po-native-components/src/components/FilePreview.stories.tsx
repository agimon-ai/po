import { ScrollView, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { FilePreview } from './FilePreview';
import { FileViewerHeader } from './FileViewer';
import { PoNativeProvider } from './PoNativeProvider';

const meta = {
  title: 'Native/ArtifactPreview',
  component: FilePreview,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <FilePreview
          scopeKey="story-session"
          preview={{
            path: 'brief.md',
            content:
              '# Project brief\n\nPo keeps the deliverable here, ready whenever you need it.\n\n- A calm artifact rail\n- A complete session library',
            mimeType: 'text/markdown',
          }}
          onOpen={() => {}}
        />
      </ScrollView>
    </PoNativeProvider>
  ),
};
export const Code = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <FilePreview
          scopeKey="story-session"
          preview={{ path: 'example.ts', content: 'export const message = "Po handles it.";', mimeType: 'text/plain' }}
          onOpen={() => {}}
        />
      </ScrollView>
    </PoNativeProvider>
  ),
};
function ScreenStory({ scheme = 'dark' }: { scheme?: 'light' | 'dark' }) {
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider style={styles.frame}>
      <View style={[styles.device, styles.content, styles.stack]}>
        <FileViewerHeader
          path="native-acceptance/notes/item-16.md"
          size={2400}
          saving={false}
          canSave
          disabled={false}
          onDownload={() => {}}
          onCancel={() => {}}
        />
        <FilePreview
          scopeKey="story-session"
          preview={{
            path: 'native-acceptance/notes/item-16.md',
            content:
              '# Project brief\n\nPo keeps the deliverable here, ready whenever you need it.\n\n- A calm artifact rail\n- A complete session library',
            mimeType: 'text/markdown',
          }}
          onOpen={() => {}}
        />
      </View>
    </PoNativeProvider>
  );
}
export const Screen = { render: () => <ScreenStory /> };
export const LightScreen = { render: () => <ScreenStory scheme="light" /> };
export const Unavailable = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <FilePreview
          scopeKey="story-session"
          preview={{
            path: 'data.bin',
            content: '',
            mimeType: 'application/octet-stream',
            unavailable: true,
            reason: 'This artifact is binary. Download it to open it.',
          }}
          onOpen={() => {}}
        />
      </ScrollView>
    </PoNativeProvider>
  ),
};
export const MissingMediaHost = {
  render: () => (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <FilePreview
          scopeKey="story-session"
          preview={{ path: 'proposal.png', content: '', mimeType: 'image/png', unavailable: true }}
          onOpen={() => {}}
        />
      </ScrollView>
    </PoNativeProvider>
  ),
};

const styles = StyleSheet.create((theme) => ({
  // A device-height screen, so the theme background fills it as it does in the app.
  frame: { flex: 0, height: 852 },
  device: { height: 852, backgroundColor: theme.colors.bg },
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  content: { padding: theme.spacing(4) },
  stack: { gap: theme.spacing(3) },
}));
