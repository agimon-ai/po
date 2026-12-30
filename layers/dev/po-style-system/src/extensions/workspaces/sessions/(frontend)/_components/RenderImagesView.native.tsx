import { useT } from '@agimon-ai/po-core/native';
import { Button, EmptyState, fontOf, ImageIcon, Spinner } from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import type { ReactNode } from 'react';
import { FlatList, Image, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

export interface RenderImageTile {
  id: string;
  label: string;
  src?: string;
  width?: number;
  height?: number;
}

export interface RenderImagesGridProps {
  reviewGallery?: ReactNode;
  reviewsLoading?: boolean;
  onRetryReviews?: () => void;
  images: readonly RenderImageTile[];
  state: 'ready' | 'loading' | 'error';
  error?: string;
  promoting?: boolean;
  onOpen: (id: string) => void;
  hasMore?: boolean;
  onMore?: () => void;
  onRetry?: () => void;
}

function NoRendersYet() {
  const t = useT();
  return (
    <EmptyState
      testID="render-gallery-empty"
      size="compact"
      icon={<ImageIcon size={16} />}
      title={t('styleSystem.ui.noSavedRendersYet', 'No saved renders yet')}
      description={t(
        'styleSystem.ui.aStoryScreenshotWillAppearHereAfter',
        'A story screenshot will appear here after it is rendered.',
      )}
    />
  );
}

function LoadFailed({ message, onRetry }: { message: string; onRetry?: () => void }) {
  const t = useT();
  return (
    <EmptyState
      size="compact"
      tone="error"
      title={message}
      action={onRetry ? { label: t('styleSystem.ui.tryAgain', 'Try again'), onAction: onRetry } : undefined}
    />
  );
}

/** Presentation only. The session container owns saved images and pagination. */
export function RenderImagesGrid({
  images,
  state,
  error,
  promoting = false,
  onOpen,
  hasMore,
  onMore,
  reviewGallery,
  reviewsLoading,
  onRetryReviews,
  onRetry,
}: RenderImagesGridProps) {
  const t = useT();
  if (state === 'ready' && images.length === 0 && !hasMore && !reviewGallery && !reviewsLoading && !onRetryReviews)
    return (
      <View style={styles.grid}>
        <NoRendersYet />
      </View>
    );
  return (
    <>
      {reviewGallery}
      {reviewsLoading ? <Spinner size="small" label={t('styleSystem.ui.loadingReviews', 'Loading reviews')} /> : null}
      {onRetryReviews ? (
        <LoadFailed message={t('styleSystem.ui.reviewsUnavailable', 'Reviews unavailable')} onRetry={onRetryReviews} />
      ) : null}
      <View
        style={styles.grid}
        accessibilityLabel={t('styleSystem.ui.renderedStories', 'Rendered stories')}
        accessibilityState={{ busy: state === 'loading' || promoting }}
      >
        {promoting ? <Spinner size="small" label={t('styleSystem.ui.openingInAuthor', 'Opening in Author')} /> : null}
        {state === 'error' ? (
          <LoadFailed
            message={error ?? t('styleSystem.ui.storyImagesCouldNotBeLoaded', 'Story images could not be loaded.')}
            onRetry={onRetry}
          />
        ) : null}
        <View style={styles.tiles}>
          {state === 'loading' && images.length === 0
            ? Array.from({ length: 6 }, (_, index) => <View key={index} style={[styles.tile, styles.placeholder]} />)
            : images.map((image) => (
                <Pressable
                  key={image.id}
                  testID={`render-thumbnail-${image.id}`}
                  accessibilityRole="button"
                  accessibilityLabel={t('styleSystem.ui.openImage', 'Open {label}', { label: image.label })}
                  disabled={promoting || state === 'loading'}
                  onPress={() => onOpen(image.id)}
                  style={({ pressed }) => [styles.tile, pressed && styles.pressed]}
                >
                  {image.src ? (
                    <Image source={{ uri: image.src }} resizeMode="contain" style={styles.thumbnail} />
                  ) : (
                    <Text style={[styles.sans, styles.dim, styles.unavailable]}>
                      {t('styleSystem.ui.imageUnavailable', 'Image unavailable')}
                    </Text>
                  )}
                </Pressable>
              ))}
        </View>
      </View>
      {hasMore && onMore ? (
        <View style={styles.previewMore}>
          <Button
            variant="outline"
            onPress={onMore}
            disabled={promoting || state === 'loading'}
            style={styles.galleryAction}
          >
            {t('styleSystem.ui.viewAllRenders', 'View all renders')}
          </Button>
        </View>
      ) : null}
    </>
  );
}

export function GalleryDesignView({
  images: tiles,
  state,
  error,
  promoting = false,
  onOpen,
  hasMore,
  onMore,
  reviewGallery,
  reviewsLoading,
  onRetryReviews,
  onRetry,
}: RenderImagesGridProps) {
  const t = useT();
  const loading = state === 'loading' && tiles.length === 0;
  const data: readonly RenderImageTile[] = loading
    ? Array.from({ length: 6 }, (_, index) => ({ id: `loading-${index}`, label: '' }))
    : tiles;
  return (
    <View style={styles.galleryContainer}>
      <FlatList
        style={styles.gallery}
        accessibilityState={{ busy: state === 'loading' || promoting }}
        data={data}
        numColumns={2}
        keyExtractor={(image) => image.id}
        initialNumToRender={6}
        maxToRenderPerBatch={6}
        windowSize={5}
        columnWrapperStyle={styles.galleryRow}
        ItemSeparatorComponent={() => <View style={styles.galleryGap} />}
        ListHeaderComponent={
          <View style={styles.galleryHead}>
            <Text accessibilityRole="header" style={styles.galleryTitle}>
              {t('styleSystem.ui.savedRenders', 'Saved renders')}
            </Text>
            <Text style={styles.galleryMeta}>
              {t('styleSystem.ui.savedScreenshotsFromThisSession', 'Saved screenshots from this session.')}
            </Text>
            {reviewGallery}
            {reviewsLoading ? (
              <Spinner size="small" label={t('styleSystem.ui.loadingReviews', 'Loading reviews')} />
            ) : null}
            {onRetryReviews ? (
              <LoadFailed
                message={t('styleSystem.ui.reviewsUnavailable', 'Reviews unavailable')}
                onRetry={onRetryReviews}
              />
            ) : null}
            {promoting ? (
              <Spinner size="small" label={t('styleSystem.ui.openingInAuthor', 'Opening in Author')} />
            ) : null}
            {state === 'error' ? (
              <LoadFailed
                message={
                  error || t('styleSystem.ui.savedRendersCouldNotBeLoaded', 'Saved renders could not be loaded.')
                }
                onRetry={onRetry}
              />
            ) : null}
            {state === 'loading' ? (
              <Spinner
                size="small"
                color="dim"
                label={t('styleSystem.ui.loadingSavedRenders', 'Loading saved renders')}
              />
            ) : null}
          </View>
        }
        ListEmptyComponent={
          state === 'ready' && !reviewGallery && !reviewsLoading && !onRetryReviews ? <NoRendersYet /> : undefined
        }
        ListFooterComponent={
          hasMore && onMore ? (
            <View style={styles.galleryMore}>
              <Button
                variant="outline"
                disabled={state !== 'ready' || promoting}
                onPress={onMore}
                style={styles.galleryAction}
              >
                {t('styleSystem.ui.loadMoreRenders', 'Load more renders')}
              </Button>
            </View>
          ) : undefined
        }
        renderItem={({ item }) =>
          loading ? (
            <View style={[styles.galleryTile, styles.galleryLoading]} />
          ) : (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t('styleSystem.ui.openImage', 'Open {label}', { label: item.label })}
              disabled={promoting || state === 'loading'}
              onPress={() => onOpen(item.id)}
              style={({ pressed }) => [styles.galleryTile, pressed && styles.galleryPressed]}
            >
              <View style={styles.galleryImage}>
                {item.src ? (
                  <Image source={{ uri: item.src }} resizeMode="contain" style={styles.galleryThumbnail} />
                ) : (
                  <Text style={styles.galleryMeta}>{t('styleSystem.ui.imageUnavailable', 'Image unavailable')}</Text>
                )}
              </View>
              <Text numberOfLines={2} style={styles.galleryLabel}>
                {item.label}
              </Text>
            </Pressable>
          )
        }
      />
    </View>
  );
}

export interface RenderImageViewerProps {
  image: RenderImageTile;
  state: 'ready' | 'loading' | 'error';
  error?: string;
  promoting?: boolean;
  onRetry?: () => void;
  /** Set only when Author is installed and the image is a saved render. */
  onOpenInAuthor?: () => void;
}

/** Opens the frozen screenshot, never an interactive story or a fresh render. */
export function RenderImageViewer({
  image,
  state,
  error,
  promoting = false,
  onRetry,
  onOpenInAuthor,
}: RenderImageViewerProps) {
  const t = useT();
  const aspectRatio = image.width && image.height ? image.width / image.height : 1;
  return (
    <ScrollView contentContainerStyle={styles.viewer} accessibilityState={{ busy: state === 'loading' || promoting }}>
      <Text accessibilityRole="header" numberOfLines={1} style={[styles.sans, styles.heading]}>
        {image.label}
      </Text>
      {state === 'loading' ? <View style={[styles.viewerPlaceholder, styles.placeholder]} /> : null}
      {state === 'error' || (state === 'ready' && (error || !image.src)) ? (
        <LoadFailed
          message={
            error ?? t('styleSystem.ui.thisStoryImageIsNoLongerAvailable', 'This story image is no longer available.')
          }
          onRetry={onRetry}
        />
      ) : null}
      {state === 'ready' && image.src ? (
        <Image
          source={{ uri: image.src }}
          accessibilityLabel={image.label}
          resizeMode="contain"
          style={[styles.image, { aspectRatio }]}
        />
      ) : null}
      {onOpenInAuthor ? (
        <Button variant="outline" onPress={onOpenInAuthor} loading={promoting} style={styles.galleryAction}>
          {t('styleSystem.ui.openInAuthor', 'Open in Author')}
        </Button>
      ) : (
        <Text style={[styles.sans, styles.dim]}>
          {t('styleSystem.ui.savedStoryRenderReadOnly', 'Saved story render, read only.')}
        </Text>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  previewMore: { paddingHorizontal: theme.spacing(3), paddingBottom: theme.spacing(3) },
  galleryContainer: { flex: 1, padding: theme.spacing(4) },
  gallery: { flex: 1 },
  galleryHead: { gap: theme.spacing(3), paddingBottom: theme.spacing(3) },
  galleryTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  galleryMeta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  galleryLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.text,
    padding: theme.spacing(2),
  },
  galleryRow: { gap: theme.spacing(2) },
  galleryGap: { height: theme.spacing(2) },
  galleryTile: {
    width: '48%',
    overflow: 'hidden',
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.deep,
  },
  galleryLoading: { aspectRatio: 1, minHeight: 44 },
  galleryImage: { width: '100%', aspectRatio: 1, alignItems: 'center', justifyContent: 'center' },
  galleryThumbnail: { width: '100%', height: '100%' },
  galleryPressed: { opacity: 0.8 },
  galleryMore: { paddingTop: theme.spacing(3), paddingBottom: theme.spacing(4) },
  galleryAction: { minHeight: 44 },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
  grid: { padding: theme.spacing(3), gap: theme.spacing(3) },
  tiles: { flexDirection: 'row', flexWrap: 'wrap', gap: theme.spacing(2) },
  tile: {
    width: '31%',
    aspectRatio: 1,
    minWidth: 44,
    minHeight: 44,
    alignItems: 'center',
    justifyContent: 'center',
    overflow: 'hidden',
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.deep,
  },
  pressed: { opacity: 0.8 },
  thumbnail: { width: '100%', height: '100%' },
  placeholder: { borderRadius: theme.borderRadius.md, backgroundColor: theme.colors.deep },
  unavailable: { padding: theme.spacing(2), textAlign: 'center' },
  dim: { color: theme.colors.dim },
  viewer: { gap: theme.spacing(3), padding: theme.spacing(4) },
  viewerPlaceholder: { width: '100%', aspectRatio: 1 },
  heading: {
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  image: { width: '100%', borderRadius: theme.borderRadius.md },
}));
