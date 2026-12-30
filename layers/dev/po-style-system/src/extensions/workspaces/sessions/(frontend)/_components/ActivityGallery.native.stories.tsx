import { PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState } from 'react';
import { View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { ActivityGallery } from './ActivityGallery.native';
import { RENDER_IMAGES } from './renderImageFixtures';
import { RenderImagesGrid } from './RenderImagesView.native';
const renders = [
  ['Invite members', '2 findings'],
  ['Role picker', 'Reviewing'],
  ['Workspace list', 'Advisory pass'],
  ['Profile menu', 'Incomplete'],
  ['Add account', 'Uncertain'],
  ['Access request', 'Unavailable'],
  ['Remove member', 'Stale'],
] as const;
function Gallery({
  dark = false,
  state = 'ready',
}: {
  dark?: boolean;
  state?: 'ready' | 'empty' | 'error' | 'loading';
}) {
  const [active, select] = useState(0);
  const preview = RENDER_IMAGES[dark ? 1 : 0]!;
  const [frameId, setFrame] = useState('Focus');
  const gallery = (
    <ActivityGallery
      rows={renders.map(([name, status]) => ({
        id: name,
        name,
        status,
        scheme: dark ? 'Dark' : 'Light',
        subsystem: 'Members',
        src: preview.src,
        frames: ['Focus', 'Pressed', 'Rest'].map((label) => ({
          id: label,
          label,
          pressed: label === 'Pressed',
          src: preview.src,
        })),
      }))}
      activeId={renders[active]?.[0]}
      frameId={frameId}
      loaded={{}}
      onToggle={(id) => {
        select(renders.findIndex(([name], index) => name === id && index !== active));
        setFrame('Focus');
      }}
      onSelect={setFrame}
      onRetry={() => undefined}
      onOpen={() => undefined}
    />
  );
  const fallback = (
    <RenderImagesGrid
      images={[]}
      state={state === 'empty' ? 'ready' : state}
      onOpen={() => undefined}
      onRetry={() => undefined}
    />
  );
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme((dark ? 'dark' : 'light') as never);
  return (
    <PoNativeProvider>
      <View style={styles.screen}>{state === 'ready' ? gallery : fallback}</View>
    </PoNativeProvider>
  );
}
const styles = StyleSheet.create((t: PoNativeTheme) => ({
  screen: { width: 393, minHeight: 852, padding: t.spacing(4), backgroundColor: t.colors.bg },
}));
const meta = {
  title: 'StyleSystem/Design/Activity gallery (native)',
  component: Gallery,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Gallery /> };
export const Dark = { render: () => <Gallery dark /> };
export const Loading = { render: () => <Gallery state="loading" /> };
export const LoadingDark = { render: () => <Gallery state="loading" dark /> };
export const Empty = { render: () => <Gallery state="empty" /> };
export const EmptyDark = { render: () => <Gallery state="empty" dark /> };
export const Error = { render: () => <Gallery state="error" /> };
export const ErrorDark = { render: () => <Gallery state="error" dark /> };
