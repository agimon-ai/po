import { useT } from '@agimon-ai/po-core/web';
import { MediaPreview, Skeleton } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

export interface ImageTile {
  id: string;
  label: string;
  src?: string;
}
export interface ImageViewerViewProps {
  image: ImageTile;
  state: 'ready' | 'loading' | 'error';
  error?: string;
  feedback?: ReactNode;
}

export function ImageViewerView({ image, state, error, feedback }: ImageViewerViewProps) {
  const t = useT();
  return (
    <section className="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4">
      <h2 className="truncate text-lg font-semibold text-po-hi" title={image.label}>
        {image.label}
      </h2>
      {feedback ? (
        feedback
      ) : state === 'error' ? (
        <p role="alert" className="text-sm text-po-red">
          {error ?? t('imageGen.cannotLoad', 'This image could not be loaded.')}
        </p>
      ) : state === 'loading' || !image.src ? (
        <Skeleton className="h-64 w-full rounded-md" />
      ) : (
        <MediaPreview
          src={image.src}
          path={`${image.label}.png`}
          kind="image"
          contentType="image/png"
          className="min-h-0 flex-1 object-contain"
        />
      )}
      {!feedback ? <p className="text-sm text-po-dim">{t('imageGen.original', 'Original image, read only.')}</p> : null}
    </section>
  );
}
