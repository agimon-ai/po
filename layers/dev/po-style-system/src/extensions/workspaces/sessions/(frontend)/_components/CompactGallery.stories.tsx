import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';
import {
  ArrowRightIcon,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  ChevronUpIcon,
  Dialog,
  DialogContent,
  DialogTitle,
  Dot,
  PaletteIcon,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { RENDER_IMAGES } from './renderImageFixtures';

const stories = [
  { name: 'SwitchTeams', group: 'Web / Account', path: 'Web/Account/AccountJourney', src: RENDER_IMAGES[1]!.src },
  {
    name: 'P22Ended',
    group: 'Native / Shared access',
    path: 'Native/Design/Shared access',
    src: RENDER_IMAGES[3]!.src,
  },
  { name: 'CloudShared', group: 'Web / Sessions', path: 'Web/Sessions/SessionInventory', src: RENDER_IMAGES[0]!.src },
];

function CompactGallery({ dark = true, narrow = false }: { dark?: boolean; narrow?: boolean }) {
  const [expanded, setExpanded] = useState(true);
  const [review, setReview] = useState<{ index: number; all: boolean }>();
  const current = review && stories[review.index];
  const Chevron = expanded ? ChevronUpIcon : ChevronDownIcon;
  return (
    <main className="flex min-h-screen w-screen justify-center bg-po-bg p-4 font-sans text-po-text">
      <style>{themeCssText(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!)}</style>
      <div className={narrow ? 'w-full max-w-56' : 'w-full max-w-sm'}>
        <section className="rounded-lg border border-po-border bg-po-panel text-sm">
          <h2>
            <button
              type="button"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
              className="flex min-h-11 w-full items-center gap-2 px-3 font-semibold text-po-hi hover:bg-po-rail"
            >
              <PaletteIcon aria-hidden className="size-5" />
              Style system
              <span className="rounded-md bg-po-rail px-2 py-0.5 text-xs">{stories.length}</span>
              <Chevron aria-hidden className="ml-auto size-4 text-po-dim" />
            </button>
          </h2>
          {expanded && (
            <>
              <div className="max-h-64 overflow-y-auto">
                {stories.map((story, index) => (
                  <button
                    key={story.path}
                    type="button"
                    title={story.path + ' / ' + story.name}
                    onClick={() => setReview({ index, all: false })}
                    className="flex min-h-11 w-full items-center gap-1.5 border-t border-po-border px-2 py-2 text-left hover:bg-po-rail"
                  >
                    <img src={story.src} alt="" className="h-10 w-1/5 max-w-20 rounded object-cover object-left-top" />
                    <span className="min-w-0 flex-1">
                      <strong className="block truncate font-semibold text-po-hi">{story.name}</strong>
                      <span className="block truncate text-xs text-po-dim">{story.group}</span>
                    </span>
                    <span className="flex items-center gap-1.5 text-xs text-po-dim">
                      <Dot tone="yellow" />
                      Stale
                    </span>
                    <ChevronRightIcon aria-hidden className="size-4 shrink-0 text-po-dim" />
                  </button>
                ))}
              </div>
              <footer className="flex flex-wrap items-center justify-between gap-1 border-t border-po-border px-3 py-2">
                <span className="text-xs text-po-dim">{stories.length} stale</span>
                <Button variant="primary" onClick={() => setReview({ index: 0, all: true })}>
                  Review all <ArrowRightIcon aria-hidden className="size-4" />
                </Button>
              </footer>
            </>
          )}
        </section>
      </div>
      {review && current && (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setReview(undefined);
          }}
        >
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>{current.name}</DialogTitle>
            <p className="break-words text-sm text-po-dim">{current.path}</p>
            <img src={current.src} className="w-full" alt={current.name} />
            {review.all && (
              <div className="flex items-center justify-between">
                <Button disabled={!review.index} onClick={() => setReview({ ...review, index: review.index - 1 })}>
                  Previous
                </Button>
                {review.index + 1} / {stories.length}
                <Button
                  disabled={review.index === stories.length - 1}
                  onClick={() => setReview({ ...review, index: review.index + 1 })}
                >
                  Next
                </Button>
              </div>
            )}
          </DialogContent>
        </Dialog>
      )}
    </main>
  );
}

export default {
  title: 'StyleSystem/Design/Compact gallery',
  component: CompactGallery,
  tags: ['style-system', 'mockup', 'web'],
};
export const Playground = { render: () => <CompactGallery /> };
export const Narrow = { render: () => <CompactGallery narrow /> };
export const Light = { render: () => <CompactGallery dark={false} /> };
