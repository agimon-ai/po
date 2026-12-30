import { useEffect, useState } from 'react';

import type { StoryReviewDetail } from '../../../../../types/storyReviewApi';

type Translate = (key: string, fallback: string, values?: Record<string, string | number>) => string;
export interface GalleryRow {
  id: string;
  name: string;
  status: string;
  subsystem?: string;
  scheme: string;
  src?: string;
  frames: { id: string; label: string; pressed?: boolean; src?: string }[];
}
export function reviewBadge(review: StoryReviewDetail, t: Translate) {
  if (review.stale) return t('styleSystem.ui.stale', 'Stale');
  switch (review.status) {
    case 'queued':
    case 'dispatched':
    case 'unsent':
    case 'failed-retryable':
      return t('styleSystem.ui.reviewing', 'Reviewing');
    case 'uncertain':
      return t('styleSystem.ui.uncertain', 'Uncertain');
    case 'completed': {
      const count = review.findings.length;
      if (count === 1) return t('styleSystem.ui.oneFinding', '1 finding');
      if (count) return t('styleSystem.ui.findingsCount', '{count} findings', { count });
      if (
        !review.provenance.incompleteEvidence.length &&
        review.evaluations.length &&
        review.evaluations.every((e) => e.outcome === 'pass')
      )
        return t('styleSystem.ui.advisoryPass', 'Advisory pass');
      return t('styleSystem.ui.incomplete', 'Incomplete');
    }
    case 'rendered':
      return t('styleSystem.ui.notReviewed', 'Not reviewed');
    default:
      return t('styleSystem.ui.unavailable', 'Unavailable');
  }
}
export function galleryRows<T extends { id: string; label: string; src?: string }>(
  images: T[],
  items: readonly StoryReviewDetail[],
  t: Translate,
) {
  const reviews = new Map(items.map((review) => [review.artifactId, review]));
  const rows: GalleryRow[] = [];
  const standalone = images.filter((image) => {
    const review = reviews.get(image.id);
    // Keep the lookup intact so a stale capture cannot reappear as a standalone image.
    if (review?.stale) return false;
    if (
      !review ||
      review.status === 'disabled' ||
      (review.status === 'rendered' && review.targetApprovalStatus === 'none')
    )
      return true;
    addRow(review, image.label, image.src);
    reviews.delete(image.id);
    return false;
  });
  // The render list intentionally omits parents whose PNG no longer verifies.
  for (const review of reviews.values()) {
    if (!review.stale && review.status === 'evidence-missing')
      addRow(review, review.provenance.componentTitle + ' / ' + review.provenance.storyExport);
  }
  return { rows, standalone };
  function addRow(review: StoryReviewDetail, name: string, src?: string) {
    const p = review.provenance;
    rows.push({
      id: review.reviewId,
      name,
      status: reviewBadge(review, t),
      src,
      subsystem: p.subsystemId,
      scheme:
        p.resolvedColorScheme === 'dark'
          ? t('styleSystem.ui.dark', 'Dark')
          : p.resolvedColorScheme === 'light'
            ? t('styleSystem.ui.light', 'Light')
            : p.resolvedColorScheme,
      frames: p.frameManifest.map((frame) => ({
        id: frame.frameId,
        pressed: frame.label === 'Pressed' || frame.label === 'pressed',
        label: typeof frame.label === 'string' ? frame.label : frame.frameId,
      })),
    });
  }
}

type FrameReader = (
  sessionId: string,
  id: string,
  frameId: string,
) => Promise<{ ok: true; data: string } | { ok: false }>;
export function useActivityGallery(
  rows: GalleryRow[],
  sessionId: string,
  read: FrameReader,
  open: (sessionId: string, id: string, frameId?: string) => void,
) {
  const [selection, select] = useState<{ id?: string; frame?: string }>();
  const active = selection === undefined ? rows[0] : rows.find((row) => row.id === selection.id);
  const [attempt, retry] = useState(0);
  const [cache, setCache] = useState<{ key: string; images: Record<string, string | null> }>();
  const id = active?.id;
  const key = JSON.stringify([sessionId, id, active?.frames.map((frame) => frame.id), attempt]);
  useEffect(() => {
    let cancelled = false;
    if (!id) setCache(undefined);
    if (id)
      for (const { id: frameId } of active?.frames ?? []) {
        void read(sessionId, id, frameId)
          .catch(() => ({ ok: false as const }))
          .then((result) => {
            if (!cancelled)
              setCache((previous) => ({
                key,
                images: {
                  ...(previous?.key === key ? previous.images : {}),
                  [frameId]: result.ok ? result.data : null,
                },
              }));
          });
      }
    return () => {
      cancelled = true;
    };
  }, [key, read]);
  const frameId = active?.frames.find((frame) => frame.id === selection?.frame)?.id ?? active?.frames[0]?.id;
  return {
    rows,
    activeId: id,
    frameId,
    loaded: cache?.key === key ? cache.images : {},
    onToggle: (next: string) => {
      select({ id: id === next ? undefined : next });
    },
    onSelect: (frame: string) => select({ id, frame }),
    onRetry: () => retry((value) => value + 1),
    onOpen: () => {
      if (id) open(sessionId, id, frameId);
    },
  };
}
export type GalleryProps = ReturnType<typeof useActivityGallery>;
