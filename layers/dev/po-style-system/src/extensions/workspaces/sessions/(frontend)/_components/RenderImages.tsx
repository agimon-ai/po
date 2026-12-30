import { isReadAuthorized, useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { useEffect, useRef, useState } from 'react';

import { styleSystemPreview as api } from '../../../../../../generated/client';
import type { RenderImageMetadata } from '../../../../../types/renderImages';
import {
  type AuthorSourceAction,
  authorSourceActionSlot,
  promoteRenderImage,
  readRenderImage,
  readRenderImagesPage,
} from '../_lib/renderImages';
import { openStoryReview } from '../_lib/storyReviewOverlay';
import { readStoryFrame, useStoryReviews } from '../_lib/storyReviewStore';
import { ActivityGallery } from './ActivityGallery';
import { galleryRows, useActivityGallery } from './galleryRows';
import { RenderImagesGrid, RenderImageViewer, type RenderImageTile } from './RenderImagesView';
import { styleSystemTab } from './StyleSystemBrowser';

function pngUrl(data: string): string {
  const bytes = Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
  return URL.createObjectURL(new Blob([bytes], { type: 'image/png' }));
}

export function renderImageViewerTab(sessionId: string, image: RenderImageMetadata): TransientTab {
  return {
    id: `style-system-render-${encodeURIComponent(sessionId)}-${image.id}`,
    label: image.label,
    panel: (props) =>
      props.sessionId === sessionId && (!props.ownerLiveStatus || isReadAuthorized(props.ownerLiveStatus)) ? (
        <SavedRenderViewer
          key={`${sessionId}:${props.ownerLiveStatus?.authGeneration ?? ''}:${image.id}`}
          sessionId={sessionId}
          image={image}
          author={props.slotData?.(authorSourceActionSlot)?.[0]?.data}
          openTransientTab={props.openTransientTab}
        />
      ) : null,
  };
}

export function RenderImagesActivity(props: WebPluginSlotProps) {
  return props.sessionId === null ? null : (
    <RenderImagesPage
      key={`${props.sessionId}:${props.ownerLiveStatus?.authGeneration ?? ''}:${props.statuses['style-system.renders'] ?? ''}`}
      {...props}
      sessionId={props.sessionId}
    />
  );
}

export function RenderImagesPage(props: WebPluginSlotProps & { sessionId: string }) {
  const t = useT();
  const [images, setImages] = useState<(RenderImageMetadata & RenderImageTile)[]>([]);
  const denied = props.ownerLiveStatus && !isReadAuthorized(props.ownerLiveStatus);
  const reviews = useStoryReviews(props.sessionId, props.ownerLiveStatus);
  const { rows, standalone } = galleryRows(denied ? [] : images, denied ? [] : reviews.items, t);
  const gallery = useActivityGallery(rows, props.sessionId, readStoryFrame, openStoryReview);
  const reviewGallery = rows.length ? <ActivityGallery {...gallery} /> : undefined;
  const [cursor, setCursor] = useState('0');
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [state, setState] = useState<'ready' | 'loading' | 'error'>('loading');
  // `promote` names the image whose copy to Author failed, so Try again repeats that copy.
  const [failure, setFailure] = useState<{ message: string; promote?: string }>();
  const [attempt, setAttempt] = useState(0);
  const urls = useRef<string[]>([]);
  const opening = useRef<AbortController | null>(null);
  const [promoting, setPromoting] = useState(false);
  useEffect(
    () => () => {
      opening.current?.abort();
      for (const url of urls.current) URL.revokeObjectURL(url);
    },
    [],
  );
  useEffect(() => {
    if (denied) return;
    const controller = new AbortController();
    setState('loading');
    setFailure(undefined);
    void readRenderImagesPage(api.session(props.sessionId), props.sessionId, cursor, controller.signal, false, t)
      .then((page) => {
        if (controller.signal.aborted) return;
        const created: string[] = [];
        let tiles: (RenderImageMetadata & RenderImageTile)[];
        try {
          tiles = page.images.map(({ data, ...metadata }) => {
            const src = data === undefined ? undefined : pngUrl(data);
            if (src) created.push(src);
            return { ...metadata, src };
          });
        } catch {
          for (const url of created) URL.revokeObjectURL(url);
          throw new Error(t('styleSystem.ui.storyImagesCouldNotBeLoaded', 'Story images could not be loaded.'));
        }
        urls.current.push(...created);
        setImages((previous) =>
          cursor === '0'
            ? tiles
            : [
                ...previous.map((image) => tiles.find(({ id }) => id === image.id) ?? image),
                ...tiles.filter((tile) => !previous.some(({ id }) => id === tile.id)),
              ],
        );
        setNextCursor(page.nextCursor);
        setFailure(page.error ? { message: page.error } : undefined);
        setState(page.error ? 'error' : 'ready');
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setFailure({
          message:
            reason instanceof Error
              ? reason.message
              : t('styleSystem.ui.storyImagesCouldNotBeLoaded', 'Story images could not be loaded.'),
        });
        setState('error');
      });
    return () => controller.abort();
  }, [props.sessionId, cursor, attempt, denied]);
  if (denied)
    return (
      <RenderImagesGrid
        images={[]}
        state="error"
        error={t('styleSystem.ui.reviewsUnavailable', 'Reviews unavailable')}
        onOpen={() => undefined}
      />
    );
  const onOpen = (id: string) => {
    const image = images.find((item) => item.id === id);
    if (!image) return;
    const author = props.slotData?.(authorSourceActionSlot)?.[0]?.data;
    if (!author) {
      props.openTransientTab(renderImageViewerTab(props.sessionId, image));
      return;
    }
    if (opening.current) return;
    const controller = new AbortController();
    opening.current = controller;
    setPromoting(true);
    setFailure(undefined);
    const failed = t(
      'styleSystem.ui.thisStoryImageCouldNotBeOpenedInAuthor',
      "This story image couldn't be opened in Author.",
    );
    void promoteRenderImage(api.session(props.sessionId), props.sessionId, id, controller.signal, t)
      .then((source) => {
        if (controller.signal.aborted) return;
        try {
          props.openTransientTab(author.createTab(source));
        } catch {
          throw new Error(failed);
        }
        setState('ready');
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setFailure({ message: reason instanceof Error ? reason.message : failed, promote: id });
        setState('error');
      })
      .finally(() => {
        if (controller.signal.aborted) return;
        opening.current = null;
        setPromoting(false);
      });
  };
  return (
    <RenderImagesGrid
      images={standalone}
      onBrowse={() => props.openTransientTab(styleSystemTab())}
      reviewGallery={reviewGallery}
      reviewsLoading={reviews.loading}
      onRetryReviews={reviews.error ? () => void reviews.refresh() : undefined}
      state={state}
      error={failure?.message}
      hasMore={nextCursor !== null}
      onMore={() => {
        if (nextCursor !== null && state !== 'loading' && !opening.current) setCursor(nextCursor);
      }}
      onRetry={() => {
        if (failure?.promote) onOpen(failure.promote);
        else setAttempt((value) => value + 1);
      }}
      promoting={promoting}
      onOpen={onOpen}
    />
  );
}

export function SavedRenderViewer({
  sessionId,
  image,
  author,
  openTransientTab,
}: {
  sessionId: string;
  image: RenderImageMetadata;
  author?: AuthorSourceAction;
  openTransientTab?: (tab: TransientTab) => void;
}) {
  const t = useT();
  const [saved, setSaved] = useState<RenderImageTile>(image);
  const [state, setState] = useState<'ready' | 'loading' | 'error'>('loading');
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  // Set when the copy to Author failed, so Try again repeats the copy instead of reloading.
  const [promoteFailed, setPromoteFailed] = useState(false);
  const opening = useRef<AbortController | null>(null);
  const [promoting, setPromoting] = useState(false);
  const openInAuthor = () => {
    if (!author || !openTransientTab) return;
    if (opening.current) return;
    const controller = new AbortController();
    opening.current = controller;
    setPromoting(true);
    setError(undefined);
    setPromoteFailed(false);
    const failed = t(
      'styleSystem.ui.thisStoryImageCouldNotBeOpenedInAuthor',
      "This story image couldn't be opened in Author.",
    );
    void promoteRenderImage(api.session(sessionId), sessionId, image.id, controller.signal, t)
      .then((source) => {
        if (controller.signal.aborted) return;
        try {
          openTransientTab(author.createTab(source));
        } catch {
          throw new Error(failed);
        }
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setError(reason instanceof Error ? reason.message : failed);
        setPromoteFailed(true);
      })
      .finally(() => {
        if (controller.signal.aborted) return;
        opening.current = null;
        setPromoting(false);
      });
  };
  useEffect(() => {
    const controller = new AbortController();
    let url: string | undefined;
    setState('loading');
    setError(undefined);
    setPromoteFailed(false);
    void readRenderImage(api.session(sessionId), sessionId, image.id, controller.signal, false, t)
      .then((result) => {
        if (controller.signal.aborted) return;
        if (!result)
          throw new Error(
            t('styleSystem.ui.thisStoryImageIsNoLongerAvailable', 'This story image is no longer available.'),
          );
        try {
          url = pngUrl(result.data);
        } catch {
          throw new Error(t('styleSystem.ui.thisStoryImageCouldNotBeLoaded', 'This story image could not be loaded.'));
        }
        setSaved({ id: result.id, label: result.label, width: result.width, height: result.height, src: url });
        setState('ready');
      })
      .catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        setError(
          reason instanceof Error
            ? reason.message
            : t('styleSystem.ui.thisStoryImageCouldNotBeLoaded', 'This story image could not be loaded.'),
        );
        setState('error');
      });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [sessionId, image.id, attempt]);
  useEffect(() => () => opening.current?.abort(), []);
  return (
    <RenderImageViewer
      image={saved}
      state={state}
      error={error}
      onRetry={promoteFailed ? openInAuthor : () => setAttempt((value) => value + 1)}
      promoting={promoting}
      onOpenInAuthor={author && openTransientTab ? openInAuthor : undefined}
    />
  );
}
