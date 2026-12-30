import { useT } from '@agimon-ai/po-core/web';
import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from 'react';

import {
  AlertIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  FileIcon,
  GlobeIcon,
  GridIcon,
  ImageIcon,
  PuzzleIcon,
  QuoteIcon,
  RefreshIcon,
} from '../icons/icons';
import { cn } from '../lib/cn';
import { Skeleton } from './Skeleton';

/** What a card in the stack stands for. Mentions carry their own target kind. */
export type AttachmentCardKind = 'image' | 'file' | 'pasted-text' | 'mention' | 'context';

/** What an `@mention` card points at. */
export type AttachmentMentionTarget = 'file' | 'artifact' | 'space';

/** Where a card's content stands. `expired` means the host dropped it (kept 7 days) and cannot retry. */
export type AttachmentCardStatus = 'loading' | 'ready' | 'error' | 'expired';

export interface AttachmentCard {
  id: string;
  kind: AttachmentCardKind;
  title: string;
  subtitle?: string;
  /** Image preview for `image` cards (or any card that has one). */
  thumbnailUrl?: string;
  /** Target of a `mention` card; picks the icon. */
  mentionTarget?: AttachmentMentionTarget;
  /** Defaults to `ready`. */
  status?: AttachmentCardStatus;
  onOpen?: () => void;
  /** Offered only for `error`; never for `expired`. */
  onRetry?: () => void;
  /** Body for `context` cards (plugin/annotation cards). Rendered inside the same fixed frame. */
  render?: () => ReactNode;
}

export interface AttachmentCardStackProps {
  cards: readonly AttachmentCard[];
  /** Accessible name of the stack region. */
  label?: string;
  /** Controlled index; uncontrolled when omitted. */
  index?: number;
  onIndexChange?: (index: number) => void;
  className?: string;
}

/** Frame height for every state, so virtualized rows never jump after measurement. */
export const ATTACHMENT_CARD_STACK_HEIGHT = { desktop: 196, phone: 168 } as const;

/** Horizontal travel, in px, a touch/pen drag needs before it changes the card. */
export const ATTACHMENT_CARD_SWIPE_THRESHOLD = 48;

const FOCUS_RING = 'focus-visible:ring-2 focus-visible:ring-po-green/70 focus-visible:outline-none';

function CardIcon({ card, className }: { card: AttachmentCard; className?: string }) {
  if (card.kind === 'image') return <ImageIcon aria-hidden className={className} />;
  if (card.kind === 'pasted-text') return <QuoteIcon aria-hidden className={className} />;
  if (card.kind === 'context') return <PuzzleIcon aria-hidden className={className} />;
  if (card.kind === 'mention' && card.mentionTarget === 'space') return <GlobeIcon aria-hidden className={className} />;
  if (card.kind === 'mention' && card.mentionTarget === 'artifact')
    return <GridIcon aria-hidden className={className} />;
  return <FileIcon aria-hidden className={className} />;
}

/** Clamp an index into the stack. */
export function clampCardIndex(index: number, count: number): number {
  if (count <= 0) return 0;
  return Math.min(Math.max(0, index), count - 1);
}

/** Pure swipe resolution: which index a released drag of `dx` px lands on. */
export function swipeTarget(index: number, dx: number, count: number): number {
  if (Math.abs(dx) < ATTACHMENT_CARD_SWIPE_THRESHOLD) return index;
  return clampCardIndex(index + (dx < 0 ? 1 : -1), count);
}

function CardBody({ card }: { card: AttachmentCard }) {
  const t = useT();
  const status = card.status ?? 'ready';
  if (status === 'loading') {
    return (
      <div data-state="loading" className="flex h-full flex-col gap-2 p-3" aria-busy="true">
        <Skeleton className="min-h-0 flex-1" />
        <Skeleton className="h-3 w-2/3" />
        <span className="sr-only">
          {t('webComponents.attachmentStack.loading', 'Loading {name}', { name: card.title })}
        </span>
      </div>
    );
  }
  if (status === 'error' || status === 'expired') {
    return (
      <div data-state={status} className="flex h-full flex-col items-center justify-center gap-2 p-3 text-center">
        <AlertIcon aria-hidden className="size-5 text-po-dim" />
        <span className="max-w-full truncate text-sm text-po-hi">{card.title}</span>
        <span className="text-xs text-po-dim">
          {status === 'expired'
            ? t('webComponents.attachmentStack.expired', 'No longer available (kept 7 days)')
            : t('webComponents.attachmentStack.error', "Couldn't load this attachment")}
        </span>
        {status === 'error' && card.onRetry ? (
          <button
            type="button"
            data-slot="attachment-card-retry"
            onClick={card.onRetry}
            className={cn(
              'inline-flex min-h-8 items-center gap-1.5 rounded border border-po-border px-2.5 text-xs text-po-text hover:text-po-hi [@media(hover:none)]:min-h-11',
              FOCUS_RING,
            )}
          >
            <RefreshIcon aria-hidden className="size-3.5" />
            {t('webComponents.attachmentStack.retry', 'Try again')}
          </button>
        ) : null}
      </div>
    );
  }
  if (card.kind === 'context' && card.render) {
    return (
      <div data-state="ready" className="h-full overflow-hidden p-3">
        {card.render()}
      </div>
    );
  }
  const content = (
    <>
      {card.thumbnailUrl ? (
        <img
          src={card.thumbnailUrl}
          alt=""
          draggable={false}
          className="min-h-0 w-full flex-1 rounded object-contain"
        />
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <CardIcon card={card} className="size-8 text-po-dim" />
        </div>
      )}
      <span className="flex min-w-0 items-center gap-1.5">
        <CardIcon card={card} className="size-3.5 shrink-0 text-po-dim" />
        <span className="truncate text-sm text-po-hi">{card.title}</span>
      </span>
      {card.subtitle ? <span className="truncate text-xs text-po-dim">{card.subtitle}</span> : null}
    </>
  );
  if (!card.onOpen) {
    return (
      <div data-state="ready" className="flex h-full flex-col gap-1.5 p-3 text-left">
        {content}
      </div>
    );
  }
  return (
    <button
      type="button"
      data-state="ready"
      data-slot="attachment-card-open"
      onClick={card.onOpen}
      aria-label={t('webComponents.attachmentStack.open', 'Open {name}', { name: card.title })}
      className={cn('flex h-full w-full cursor-pointer flex-col gap-1.5 rounded-md p-3 text-left', FOCUS_RING)}
    >
      {content}
    </button>
  );
}

/**
 * A fixed-height swipe stack of message attachments and context cards. The
 * frame is 196px on desktop and 168px on phones in every state. Touch and pen
 * drag between cards; a mouse keeps text selection and uses the buttons or the
 * arrow keys. Under reduced motion cards swap instantly.
 */
export function AttachmentCardStack({ cards, label, index, onIndexChange, className }: AttachmentCardStackProps) {
  const t = useT();
  const [ownIndex, setOwnIndex] = useState(0);
  const [dragX, setDragX] = useState(0);
  const drag = useRef<{ id: number; x: number } | null>(null);
  const count = cards.length;
  const active = clampCardIndex(index ?? ownIndex, count);

  const go = useCallback(
    (next: number) => {
      const target = clampCardIndex(next, count);
      if (target === active) return;
      if (index === undefined) setOwnIndex(target);
      onIndexChange?.(target);
    },
    [active, count, index, onIndexChange],
  );

  if (count === 0) return null;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowRight') go(active + 1);
    else if (event.key === 'ArrowLeft') go(active - 1);
    else return;
    event.preventDefault();
  };
  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' || count < 2) return;
    drag.current = { id: event.pointerId, x: event.clientX };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== event.pointerId) return;
    setDragX(event.clientX - drag.current.x);
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (drag.current?.id !== event.pointerId) return;
    const dx = event.clientX - drag.current.x;
    drag.current = null;
    setDragX(0);
    go(swipeTarget(active, dx, count));
  };

  const card = cards[active]!;
  const behind = Math.min(2, count - 1 - active);
  const navButton = cn(
    'inline-flex size-7 items-center justify-center rounded text-po-dim hover:text-po-hi disabled:opacity-40 [@media(hover:none)]:size-11',
    FOCUS_RING,
  );

  return (
    <section
      aria-roledescription={t('webComponents.attachmentStack.roledescription', 'card stack')}
      aria-label={label ?? t('webComponents.attachmentStack.label', 'Attachments')}
      tabIndex={0}
      onKeyDown={onKeyDown}
      data-slot="attachment-card-stack"
      className={cn('flex h-[196px] max-sm:h-[168px] w-full max-w-sm flex-col gap-1 rounded-md', FOCUS_RING, className)}
    >
      <div
        className="relative min-h-0 flex-1 touch-pan-y select-none"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        {Array.from({ length: behind }, (_, i) => (
          <div
            key={cards[active + i + 1]!.id}
            aria-hidden
            className="absolute inset-0 rounded-md border border-po-border-soft bg-po-panel"
            style={{ transform: `translate(${(i + 1) * 6}px, ${(i + 1) * 4}px)`, zIndex: 0 - i }}
          />
        ))}
        <div
          key={card.id}
          data-slot="attachment-card"
          data-kind={card.kind}
          aria-live="polite"
          className={cn(
            'absolute inset-0 z-10 overflow-hidden rounded-md border border-po-border bg-po-panel motion-reduce:transition-none',
            dragX === 0 && 'transition-transform duration-200',
          )}
          style={dragX === 0 ? undefined : { transform: `translateX(${dragX}px)` }}
        >
          <CardBody card={card} />
        </div>
      </div>
      {count > 1 ? (
        <div className="flex h-7 shrink-0 items-center justify-end gap-1 text-xs text-po-dim">
          <button
            type="button"
            data-slot="attachment-card-prev"
            disabled={active === 0}
            onClick={() => go(active - 1)}
            aria-label={t('webComponents.attachmentStack.previous', 'Previous card')}
            className={navButton}
          >
            <ChevronLeftIcon aria-hidden className="size-3.5" />
          </button>
          <span data-slot="attachment-card-count" className="tabular-nums">
            {active + 1} / {count}
          </span>
          <button
            type="button"
            data-slot="attachment-card-next"
            disabled={active === count - 1}
            onClick={() => go(active + 1)}
            aria-label={t('webComponents.attachmentStack.next', 'Next card')}
            className={navButton}
          >
            <ChevronRightIcon aria-hidden className="size-3.5" />
          </button>
        </div>
      ) : null}
    </section>
  );
}
