import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronRightIcon,
  CloseIcon,
  type MarkdownMedia,
  type MarkdownMediaReview,
  PanZoom,
} from '@agimon-ai/po-web-components';
import { Store, useStore } from '@tanstack/react-store';
import { type ReactNode, useEffect, useRef, useState } from 'react';

type Output = { id: string; title: string; content: ReactNode };

type PictureStore = Store<Readonly<Record<string, MarkdownMedia>>>;
/** Notes the picture an output shows (a ViewableImage), read from its slide when the person acts on it. */
function notePicture(outputPictures: PictureStore, slides: HTMLElement | null, item: Output | undefined): void {
  if (!slides || !item) return;
  const image = slides.querySelector<HTMLImageElement>(
    `[data-output-id="${CSS.escape(item.id)}"] [data-viewable-image] img`,
  );
  if (!image) return;
  const media: MarkdownMedia = { kind: 'image', title: item.title, url: image.src };
  outputPictures.setState((state) => (state[item.id]?.url === media.url ? state : { ...state, [item.id]: media }));
}

/** Author's footer action for a picture; collapsing the gallery first lets its tab take focus. */
function PictureAction({
  review,
  picture,
  onClose,
}: {
  review: MarkdownMediaReview;
  picture: MarkdownMedia;
  onClose: () => void;
}) {
  return review(picture, onClose);
}

/** A single mounted tree per output, including while expanded or on another slide. */
export function ResponseOutputs({
  items,
  review,
  initialOutput = 0,
  initiallyExpanded = false,
}: {
  items: readonly Output[];
  /** Author's "Open in Author" for a picture, the same action the image preview offers. */
  review?: MarkdownMediaReview;
  initialOutput?: number;
  initiallyExpanded?: boolean;
}) {
  const t = useT();
  // Until the person picks one, the slider follows the newest output, which comes first.
  const [selectedId, setSelectedId] = useState(initialOutput > 0 ? items[initialOutput]?.id : undefined);
  const [expanded, setExpanded] = useState(initiallyExpanded);
  const dialog = useRef<HTMLDialogElement>(null);
  const slides = useRef<HTMLDivElement>(null);
  const selected = Math.max(
    0,
    items.findIndex((item) => item.id === selectedId),
  );
  const active = items[selected];
  // Tool call ids are only unique within a transcript. Never reuse media across surfaces.
  const [outputPictures] = useState(() => new Store<Readonly<Record<string, MarkdownMedia>>>({}));
  const picture = useStore(outputPictures, (state) => (active === undefined ? undefined : state[active.id]));

  useEffect(() => {
    const element = dialog.current;
    if (initiallyExpanded && element) {
      notePicture(outputPictures, slides.current, items[initialOutput]);
      element.close();
      element.showModal();
    }
    // Only the first expansion; later ones note their picture in the handlers below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initiallyExpanded]);

  if (!active) return null;

  const expand = () => {
    const element = dialog.current;
    if (!element || expanded) return;
    notePicture(outputPictures, slides.current, active);
    element.close();
    // Native top-layer promotion preserves the subtree and its live iframe.
    element.showModal();
    setExpanded(true);
  };
  const step = (index: number) => {
    const next = items[index]!;
    if (expanded) notePicture(outputPictures, slides.current, next);
    setSelectedId(next.id);
  };
  // onClose below puts the dialog back inline.
  const collapse = () => dialog.current?.close();

  return (
    <section
      aria-label={t('webDashboard.quiet.outputs.responseOutputs', 'Response outputs')}
      aria-roledescription={t('webDashboard.quiet.outputs.carousel', 'carousel')}
      className="mt-5 overflow-hidden rounded-lg border border-po-border-soft bg-po-panel"
    >
      <dialog
        ref={dialog}
        open
        role={expanded ? 'dialog' : 'group'}
        aria-label={
          expanded
            ? t('webDashboard.quiet.outputs.responseOutputs', 'Response outputs')
            : t('webDashboard.quiet.outputs.previews', 'Output previews')
        }
        aria-modal={expanded}
        className={
          expanded
            ? 'fixed inset-3 m-0 flex h-[calc(100dvh-24px)] w-[calc(100vw-24px)] max-h-none max-w-none flex-col overflow-hidden rounded-lg border border-po-border bg-po-panel p-0 text-po-text shadow-2xl backdrop:bg-po-deep/70'
            : 'static m-0 w-full max-w-none border-0 bg-po-panel p-0 text-po-text'
        }
        onClose={(event) => {
          // Closing the inline dialog before showModal also queues a close event.
          if (event.currentTarget.open) return;
          event.currentTarget.show();
          if (slides.current) slides.current.scrollTop = 0;
          setExpanded(false);
        }}
      >
        <div className="flex items-center justify-between gap-2 border-b border-po-border-soft px-4 py-2">
          <h2 className="text-base font-semibold text-po-hi">
            {expanded
              ? t('webDashboard.quiet.outputs.responseOutputs', 'Response outputs')
              : t('webDashboard.quiet.outputs.outputs', 'Outputs')}
          </h2>
          <Button
            variant="ghost"
            size="sm"
            aria-label={
              expanded
                ? t('webDashboard.quiet.outputs.close', 'Close outputs')
                : t('webDashboard.quiet.outputs.expand', 'Expand outputs')
            }
            onClick={expanded ? collapse : expand}
          >
            {expanded ? (
              <CloseIcon aria-hidden className="size-4" />
            ) : (
              t('webDashboard.quiet.outputs.expand', 'Expand outputs')
            )}
          </Button>
        </div>
        {/* An expanded picture opens like the image preview: pan, zoom, and Open in Author in its footer. */}
        {expanded && picture ? (
          <div className="flex min-h-0 flex-1 flex-col">
            <PanZoom
              key={picture.url}
              media={picture}
              action={review ? <PictureAction review={review} picture={picture} onClose={collapse} /> : undefined}
            />
          </div>
        ) : null}
        <div
          ref={slides}
          className={
            expanded && picture
              ? 'hidden'
              : expanded
                ? 'min-h-0 flex-1 overflow-auto'
                : 'max-h-64 min-h-32 overflow-x-auto overflow-y-hidden'
          }
        >
          {items.map((item, index) => (
            // Each output sits in the middle of the slide, the way a slideshow frames its picture.
            <div
              key={item.id}
              data-output-id={item.id}
              hidden={index !== selected}
              className={
                index === selected ? 'flex min-h-full flex-col items-center justify-center p-3 *:self-center' : 'hidden'
              }
              // As on the phone, a picture opens the expanded view instead of a second viewer.
              onClickCapture={
                expanded
                  ? undefined
                  : (event) => {
                      if (!(event.target as Element).closest('[data-viewable-image]')) return;
                      event.stopPropagation();
                      expand();
                    }
              }
            >
              {item.content}
            </div>
          ))}
        </div>
        <div
          role="group"
          aria-label={t('webDashboard.quiet.outputs.navigation', 'Output navigation')}
          className="flex items-center gap-2 border-t border-po-border-soft px-3 py-2"
        >
          <Button
            variant="ghost"
            size="icon-md"
            aria-label={t('webDashboard.quiet.outputs.previous', 'Previous output')}
            disabled={selected === 0}
            onClick={() => step(selected - 1)}
          >
            <ChevronRightIcon aria-hidden className="size-4 rotate-180" />
          </Button>
          <output aria-live="polite" className="min-w-0 flex-1 truncate text-center text-sm text-po-dim">
            {t('webDashboard.quiet.outputs.position', '{index} of {total} · {title}', {
              index: selected + 1,
              total: items.length,
              title: active.title,
            })}
          </output>
          <Button
            variant="ghost"
            size="icon-md"
            aria-label={t('webDashboard.quiet.outputs.next', 'Next output')}
            disabled={selected === items.length - 1}
            onClick={() => step(selected + 1)}
          >
            <ChevronRightIcon aria-hidden className="size-4" />
          </Button>
        </div>
      </dialog>
    </section>
  );
}
