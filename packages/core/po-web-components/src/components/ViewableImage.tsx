import { useT } from '@agimon-ai/po-core/web';
import { useState, type ComponentProps } from 'react';

import type { MarkdownMedia, MarkdownMediaReview } from '../lib/markdownMedia';
import { MediaViewerDialog } from './MediaViewerDialog';

export interface ViewableImageProps extends Omit<ComponentProps<'img'>, 'src' | 'alt' | 'title'> {
  src: string;
  alt: string;
  /** The viewer's heading; defaults to `alt`. */
  title?: string;
  /** Footer action for the opened picture (Author's "Open in Author"); without it the viewer only pans and zooms. */
  renderReview?: MarkdownMediaReview;
}

/**
 * A picture outside Markdown (a tool result, an attachment) that opens the same full-screen viewer on click.
 * `data-viewable-image` lets a host that frames pictures itself, such as an outputs gallery, find it and take
 * the click first.
 */
export function ViewableImage({ src, alt, title, renderReview, ...image }: ViewableImageProps) {
  const [opened, setOpened] = useState<MarkdownMedia>();
  const close = () => setOpened(undefined);
  const t = useT();
  const name = title || alt || t('webComponents.media.image', 'Image');
  return (
    <>
      <button
        type="button"
        data-viewable-image
        aria-label={t('webComponents.media.openFullScreen', 'Open {name} full screen', { name })}
        onClick={() => setOpened({ kind: 'image', title: name, url: src })}
        className="max-w-full cursor-zoom-in self-start rounded focus-visible:ring-2 focus-visible:ring-po-green/70 focus-visible:outline-none"
      >
        <img {...image} src={src} alt={alt} />
      </button>
      <MediaViewerDialog
        media={opened}
        onClose={close}
        review={opened === undefined ? undefined : renderReview?.(opened, close)}
      />
    </>
  );
}
