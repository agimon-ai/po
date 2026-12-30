import { useT } from '@agimon-ai/po-core/web';
import { ArrowRightIcon, Button, EmptyState, MediaPreview, Skeleton } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

export interface RenderImageTile {
  id: string;
  label: string;
  src?: string;
  width?: number;
  height?: number;
}

export interface RenderImagesGridProps {
  onBrowse?: () => void;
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

/** Presentation only. The session container owns saved images and pagination. */
export function RenderImagesGrid({
  images,
  onBrowse,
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
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm">
        <span className="text-po-dim">{t('styleSystem.ui.noRendersYet', 'No renders yet')}</span>
        {onBrowse && (
          <Button
            variant="ghost"
            className="h-auto gap-1 px-0 text-sm text-po-green"
            data-testid="browse-stories"
            onClick={onBrowse}
          >
            {t('styleSystem.ui.browseStories', 'Browse stories')}
            <ArrowRightIcon aria-hidden className="size-3.5" />
          </Button>
        )}
      </div>
    );
  return (
    <div
      className={`flex flex-col gap-3 ${images.length || state === 'loading' || reviewGallery ? 'p-3' : ''}`}
      aria-label={t('styleSystem.ui.renderedStories', 'Rendered stories')}
      aria-busy={state === 'loading' || promoting}
    >
      {reviewGallery}
      {reviewsLoading ? <p role="status">{t('styleSystem.ui.loadingReviews', 'Loading reviews')}</p> : null}
      {onRetryReviews ? (
        <EmptyState
          size="inline"
          tone="error"
          title={t('styleSystem.ui.reviewsUnavailable', 'Reviews unavailable')}
          action={{ label: t('styleSystem.ui.tryAgain', 'Try again'), onAction: onRetryReviews }}
        />
      ) : null}
      {promoting ? (
        <p role="status" className="text-sm text-po-dim">
          {t('styleSystem.ui.openingInAuthor', 'Opening in Author')}
        </p>
      ) : null}
      {state === 'error' ? (
        <EmptyState
          size="inline"
          tone="error"
          title={error ?? t('styleSystem.ui.storyImagesCouldNotBeLoaded', 'Story images could not be loaded.')}
          action={onRetry ? { label: t('styleSystem.ui.tryAgain', 'Try again'), onAction: onRetry } : undefined}
        />
      ) : null}
      <div className="grid grid-cols-3 gap-2 empty:hidden">
        {state === 'loading' && images.length === 0
          ? Array.from({ length: 6 }, (_, index) => <Skeleton key={index} className="aspect-square rounded-md" />)
          : images.map((image) => (
              <button
                key={image.id}
                data-testid={`render-thumbnail-${image.id}`}
                type="button"
                title={image.label}
                aria-label={t('styleSystem.ui.openImage', 'Open {label}', { label: image.label })}
                disabled={promoting || state === 'loading'}
                onClick={() => onOpen(image.id)}
                className="flex aspect-square min-w-0 items-center justify-center overflow-hidden rounded-md border border-po-border bg-po-deep focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-po-selected"
              >
                {image.src ? (
                  <img src={image.src} alt={image.label} className="h-full w-full object-contain" />
                ) : (
                  <span className="p-2 text-sm text-po-dim">
                    {t('styleSystem.ui.imageUnavailable', 'Image unavailable')}
                  </span>
                )}
              </button>
            ))}
      </div>
      {hasMore && onMore ? (
        <Button variant="outline" onClick={onMore} disabled={state === 'loading' || promoting}>
          {t('styleSystem.ui.loadMore', 'Load more')}
        </Button>
      ) : null}
    </div>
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
  return (
    <section
      className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4"
      aria-busy={state === 'loading' || promoting}
    >
      <h2 className="truncate text-lg font-semibold text-po-hi" title={image.label}>
        {image.label}
      </h2>
      {state === 'loading' ? <Skeleton className="h-64 w-full rounded-md" /> : null}
      {state === 'error' || (state === 'ready' && (error || !image.src)) ? (
        <EmptyState
          size="compact"
          tone="error"
          title={
            error ?? t('styleSystem.ui.thisStoryImageIsNoLongerAvailable', 'This story image is no longer available.')
          }
          action={onRetry ? { label: t('styleSystem.ui.tryAgain', 'Try again'), onAction: onRetry } : undefined}
        />
      ) : null}
      {state === 'ready' && image.src ? (
        <MediaPreview
          src={image.src}
          path={`${image.id}.png`}
          kind="image"
          contentType="image/png"
          className="min-h-0 flex-1 object-contain"
        />
      ) : null}
      {onOpenInAuthor ? (
        <Button variant="outline" onClick={onOpenInAuthor} loading={promoting} className="self-start">
          {t('styleSystem.ui.openInAuthor', 'Open in Author')}
        </Button>
      ) : (
        <p className="text-sm text-po-dim">
          {t('styleSystem.ui.savedStoryRenderReadOnly', 'Saved story render, read only.')}
        </p>
      )}
    </section>
  );
}
