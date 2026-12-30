import { Button, fontOf, PaletteIcon, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import { RENDER_IMAGES as images } from './renderImageFixtures';
import {
  RenderImagesGrid,
  GalleryDesignView,
  RenderImageViewer,
  type RenderImageTile,
} from './RenderImagesView.native';

const noop = () => undefined;

function Phone({
  children,
  scheme = 'dark',
  gallery = false,
}: {
  children: ReactNode;
  scheme?: 'dark' | 'light';
  gallery?: boolean;
}) {
  UnistylesRuntime.setAdaptiveThemes(false);
  // ponytail: oxlint misses the package's Unistyles theme augmentation; remove once its type pass includes it.
  UnistylesRuntime.setTheme(scheme as never);
  return (
    <PoNativeProvider>
      <View style={[styles.screen, gallery && styles.galleryScreen]}>{children}</View>
    </PoNativeProvider>
  );
}

function ActivityCard({ children }: { children: ReactNode }) {
  return (
    <View style={styles.card}>
      <View style={styles.heading}>
        <PaletteIcon color="hi" />
        <Text accessibilityRole="header" style={styles.title}>
          Style system
        </Text>
      </View>
      {children}
    </View>
  );
}

function InteractiveTarget() {
  const [selected, setSelected] = useState<RenderImageTile | null>(null);
  return (
    <Phone>
      {selected ? (
        <>
          <Button variant="ghost" onPress={() => setSelected(null)}>
            Back to renders
          </Button>
          <RenderImageViewer image={selected} state="ready" />
        </>
      ) : (
        <ActivityCard>
          <RenderImagesGrid
            images={images}
            state="ready"
            onOpen={(id) => setSelected(images.find((image) => image.id === id) ?? null)}
          />
        </ActivityCard>
      )}
    </Phone>
  );
}

// Deterministic approved gallery fixtures, shared with the runtime presentation.
const GALLERY_IMAGES: readonly RenderImageTile[] = Array.from({ length: 60 }, (_, index) => ({
  ...images[index % images.length]!,
  id: `saved-render-${index}`,
}));

function FullGalleryTarget({
  scheme = 'dark',
  initial = 'gallery',
  state: initialState = 'ready',
  expanded = false,
  missing = false,
}: {
  scheme?: 'light' | 'dark';
  initial?: 'gallery' | 'activity';
  state?: 'ready' | 'loading' | 'error' | 'empty';
  expanded?: boolean;
  missing?: boolean;
}) {
  const [screen, setScreen] = useState(initial);
  const [state, setState] = useState(initialState);
  const [count, setCount] = useState(expanded ? 12 : 6);
  const [selected, setSelected] = useState<RenderImageTile>();
  const visible =
    state === 'loading' || state === 'error' || state === 'empty'
      ? []
      : GALLERY_IMAGES.slice(0, count).map((image, index) =>
          missing && index === 0 ? { ...image, src: undefined } : image,
        );
  return (
    <Phone scheme={scheme} gallery>
      <View style={[styles.galleryFrame, (selected || screen === 'activity') && styles.galleryInset]}>
        {selected ? (
          <RenderImageViewer image={selected} state="ready" />
        ) : screen === 'activity' ? (
          <ActivityCard>
            <RenderImagesGrid
              images={GALLERY_IMAGES.slice(0, 6)}
              state="ready"
              onOpen={(id) => setSelected(GALLERY_IMAGES.find((image) => image.id === id))}
            />
            <View style={styles.previewMore}>
              <Button variant="outline" onPress={() => setScreen('gallery')} style={styles.galleryAction}>
                View all renders
              </Button>
            </View>
          </ActivityCard>
        ) : (
          <GalleryDesignView
            images={visible}
            state={state === 'empty' ? 'ready' : state}
            error={state === 'error' ? 'Saved renders could not be loaded.' : undefined}
            hasMore={state === 'ready' && count < GALLERY_IMAGES.length}
            onMore={() => setCount((value) => Math.min(value + 6, GALLERY_IMAGES.length))}
            onOpen={(id) => setSelected(visible.find((image) => image.id === id))}
            onRetry={() => setState('loading')}
          />
        )}
      </View>
    </Phone>
  );
}

const meta = {
  title: 'StyleSystem/Render images (native)',
  component: RenderImagesGrid,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = {
  render: () => (
    <Phone>
      <ActivityCard>
        <RenderImagesGrid images={images} state="ready" onOpen={noop} />
      </ActivityCard>
    </Phone>
  ),
};
export const Light = {
  render: () => (
    <Phone scheme="light">
      <ActivityCard>
        <RenderImagesGrid images={images} state="ready" onOpen={noop} />
      </ActivityCard>
    </Phone>
  ),
};
export const More = {
  render: () => (
    <Phone>
      <ActivityCard>
        <RenderImagesGrid images={images} state="ready" onOpen={noop} hasMore onMore={noop} />
      </ActivityCard>
    </Phone>
  ),
};
export const Interactive = { render: () => <InteractiveTarget /> };
export const Empty = {
  render: () => (
    <Phone>
      <ActivityCard>
        <RenderImagesGrid images={[]} state="ready" onOpen={noop} />
      </ActivityCard>
    </Phone>
  ),
};
export const Loading = {
  render: () => (
    <Phone>
      <ActivityCard>
        <RenderImagesGrid images={[]} state="loading" onOpen={noop} />
      </ActivityCard>
    </Phone>
  ),
};
export const Error = {
  render: () => (
    <Phone>
      <ActivityCard>
        <RenderImagesGrid images={images.slice(0, 3)} state="error" onOpen={noop} onRetry={noop} />
      </ActivityCard>
    </Phone>
  ),
};
export const Missing = {
  render: () => (
    <Phone>
      <ActivityCard>
        <RenderImagesGrid
          images={[images[0]!, { id: 'removed', label: 'Components/Dialog · Open' }, ...images.slice(2)]}
          state="ready"
          onOpen={noop}
        />
      </ActivityCard>
    </Phone>
  ),
};
export const Viewer = {
  render: () => (
    <Phone>
      <RenderImageViewer image={images[0]!} state="ready" />
    </Phone>
  ),
};
export const ViewerWithAuthor = {
  render: () => (
    <Phone>
      <RenderImageViewer image={images[0]!} state="ready" onOpenInAuthor={noop} />
    </Phone>
  ),
};
export const ViewerLight = {
  render: () => (
    <Phone scheme="light">
      <RenderImageViewer image={images[0]!} state="ready" />
    </Phone>
  ),
};
export const ViewerLoading = {
  render: () => (
    <Phone>
      <RenderImageViewer image={images[0]!} state="loading" />
    </Phone>
  ),
};
export const ViewerError = {
  render: () => (
    <Phone>
      <RenderImageViewer image={{ id: 'removed', label: 'Components/Dialog · Open' }} state="error" onRetry={noop} />
    </Phone>
  ),
};

export const FullGallery = { render: () => <FullGalleryTarget /> };
export const FullGalleryLight = { render: () => <FullGalleryTarget scheme="light" /> };
export const FullGalleryMore = { render: () => <FullGalleryTarget expanded /> };
export const FullGalleryLoading = { render: () => <FullGalleryTarget state="loading" /> };
export const FullGalleryEmpty = { render: () => <FullGalleryTarget state="empty" /> };
export const FullGalleryError = { render: () => <FullGalleryTarget state="error" /> };
export const FullGalleryMissing = { render: () => <FullGalleryTarget missing /> };
export const ActivityGalleryFlow = { render: () => <FullGalleryTarget initial="activity" /> };
export const ActivityGalleryFlowLight = { render: () => <FullGalleryTarget initial="activity" scheme="light" /> };
const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  screen: { width: 402, minHeight: 852, padding: theme.spacing(4), backgroundColor: theme.colors.bg },
  galleryScreen: { padding: 0 },
  galleryFrame: { height: 852 },
  galleryInset: { padding: theme.spacing(4) },
  previewMore: { paddingHorizontal: theme.spacing(3), paddingBottom: theme.spacing(3) },
  galleryAction: { minHeight: 44 },
  card: {
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  heading: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), padding: theme.spacing(3) },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
}));
