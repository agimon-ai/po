import { useT } from '@agimon-ai/po-core/web';
import { useRef, useState, type ReactNode } from 'react';

import type { MarkdownMedia } from '../lib/markdownMedia';
import { Button } from './Button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from './Dialog';

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 8;

interface View {
  zoom: number;
  x: number;
  y: number;
}

const FIT: View = { zoom: 1, x: 0, y: 0 };

/** Pan by dragging, zoom with the wheel or the footer; the picture starts fitted to the view. */
export function PanZoom({ media, action }: { media: MarkdownMedia; action?: ReactNode }) {
  const t = useT();
  const [view, setView] = useState<View>(FIT);
  const host = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; from: View } | undefined>(undefined);
  // Keeps the point under `at` (client coordinates) fixed while the zoom changes.
  const zoomTo = (requested: number, at?: { x: number; y: number }) =>
    setView((current) => {
      const zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, requested));
      const bounds = host.current?.getBoundingClientRect();
      if (bounds === undefined || at === undefined) return { ...current, zoom };
      const px = at.x - (bounds.left + bounds.width / 2);
      const py = at.y - (bounds.top + bounds.height / 2);
      const ratio = zoom / current.zoom;
      return { zoom, x: px - (px - current.x) * ratio, y: py - (py - current.y) * ratio };
    });
  return (
    <>
      <div
        ref={host}
        data-testid="media-viewer-canvas"
        tabIndex={0}
        aria-label={t(
          'webComponents.mediaViewer.canvas',
          '{title}. Drag to pan, scroll or press plus and minus to zoom, 0 to fit.',
          { title: media.title },
        )}
        className="relative min-h-0 flex-1 cursor-grab touch-none overflow-hidden bg-po-deep outline-none focus-visible:ring-2 focus-visible:ring-po-green/70 active:cursor-grabbing"
        onWheel={(event) =>
          zoomTo(view.zoom * (event.deltaY < 0 ? 1.15 : 1 / 1.15), { x: event.clientX, y: event.clientY })
        }
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          drag.current = { x: event.clientX, y: event.clientY, from: view };
          event.currentTarget.setPointerCapture(event.pointerId);
        }}
        onPointerMove={(event) => {
          const start = drag.current;
          if (start === undefined) return;
          setView({
            ...start.from,
            x: start.from.x + event.clientX - start.x,
            y: start.from.y + event.clientY - start.y,
          });
        }}
        onPointerUp={() => (drag.current = undefined)}
        onPointerCancel={() => (drag.current = undefined)}
        onKeyDown={(event) => {
          if (event.key === '+' || event.key === '=') zoomTo(view.zoom * 1.5);
          else if (event.key === '-') zoomTo(view.zoom / 1.5);
          else if (event.key === '0') setView(FIT);
          else return;
          event.preventDefault();
        }}
      >
        {/* An inset frame keeps a fitted picture off the header and footer edges. */}
        <div className="pointer-events-none absolute inset-4">
          <img
            src={media.url}
            alt={media.title}
            draggable={false}
            className="absolute top-1/2 left-1/2 max-h-full max-w-full select-none"
            style={{
              transform: `translate(calc(-50% + ${String(view.x)}px), calc(-50% + ${String(view.y)}px)) scale(${String(view.zoom)})`,
            }}
          />
        </div>
      </div>
      <footer className="flex shrink-0 items-center gap-2 border-t border-po-border bg-po-bg px-3 py-1.5">
        <div
          role="group"
          aria-label={t('webComponents.mediaViewer.zoom', 'Zoom')}
          className="flex items-center rounded-md border border-po-border"
        >
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('webComponents.mediaViewer.zoomOut', 'Zoom out')}
            onClick={() => zoomTo(view.zoom / 1.5)}
          >
            −
          </Button>
          <output className="flex min-w-14 justify-center text-sm tabular-nums text-po-text">
            {Math.round(view.zoom * 100)}%
          </output>
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('webComponents.mediaViewer.zoomIn', 'Zoom in')}
            onClick={() => zoomTo(view.zoom * 1.5)}
          >
            +
          </Button>
        </div>
        <Button size="sm" variant="outline" onClick={() => setView(FIT)}>
          {t('webComponents.mediaViewer.fit', 'Fit')}
        </Button>
        <span className="ml-auto min-w-0 truncate font-mono text-sm text-po-dim">
          {media.sourcePath ?? media.documentPath ?? ''}
        </span>
        {action}
      </footer>
    </>
  );
}

/**
 * Opened media, full screen, as a pan and zoom viewer. `review` (the Author
 * mode's "Open in Author" button) sits in the footer; marking up happens in
 * Author's own tab, never inside this preview.
 */
export function MediaViewerDialog({
  media,
  onClose,
  review,
}: {
  media: MarkdownMedia | undefined;
  onClose: () => void;
  review?: ReactNode;
}) {
  const t = useT();
  return (
    <Dialog open={media !== undefined} onOpenChange={(open) => (open ? undefined : onClose())}>
      {media === undefined ? null : (
        <DialogContent data-testid="media-viewer" className="h-[calc(100dvh-24px)] w-[calc(100vw-24px)]">
          <DialogHeader dismissible closeLabel={t('webComponents.mediaViewer.close', 'Close viewer')}>
            <DialogTitle className="min-w-0 truncate text-base">{media.title}</DialogTitle>
            <DialogDescription className="sr-only">
              {media.kind === 'mermaid'
                ? t('webComponents.mediaViewer.mermaidOpened', 'Mermaid diagram opened full screen.')
                : t('webComponents.mediaViewer.imageOpened', 'Image opened full screen.')}
            </DialogDescription>
          </DialogHeader>
          <PanZoom key={media.url} media={media} action={review} />
        </DialogContent>
      )}
    </Dialog>
  );
}
