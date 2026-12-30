import type { HTMLAttributes, ReactNode } from 'react';

import { AlertIcon, ArrowRightIcon } from '../icons/icons';
import { cn } from '../lib/cn';
import { Button } from './Button';

/** One button an empty state offers: the next step that fills the surface. */
export interface EmptyStateAction {
  label: string;
  onAction: () => void;
  loading?: boolean;
  disabled?: boolean;
  testId?: string;
}

export type EmptyStateSize = 'page' | 'panel' | 'compact' | 'inline';

export interface EmptyStateProps extends Omit<HTMLAttributes<HTMLElement>, 'title'> {
  title: ReactNode;
  /** Guidance: why the surface is empty and what fills it. */
  description?: ReactNode;
  /** A glyph from the icon set, drawn in a quiet badge above the title (beside it when compact). Defaults to an alert glyph when `tone` is `error`. */
  icon?: ReactNode;
  /** The one primary step. Filled jade on page and panel, outline when compact. */
  action?: EmptyStateAction;
  /** A quieter second step, such as clearing a filter or retrying. */
  secondaryAction?: EmptyStateAction;
  /**
   * page: a whole screen (welcome, workspace). panel: a dock or tab (the default).
   * compact: a rail line or list row; left-aligned and never stretches.
   * inline: one quiet line under a header that already names the surface, such as an activity card.
   * Drops the icon and frame; `surface` does not apply.
   */
  size?: EmptyStateSize;
  /** `card` is a quiet dashed outline with no fill; `plain` drops it when the empty state already sits inside a card. */
  surface?: 'card' | 'plain';
  /** `error` announces the state as an alert and tints only the icon red. */
  tone?: 'neutral' | 'error';
  /** Anything under the actions: a keyboard hint, a status line, starter prompts. */
  children?: ReactNode;
  /** Render the frame as an <li> so an empty row inside a list keeps the list's semantics. */
  as?: 'div' | 'li';
}

type CardSize = Exclude<EmptyStateSize, 'inline'>;

const FRAME: Record<CardSize, string> = {
  page: 'flex w-full min-w-0 flex-1 items-center justify-center px-3 py-6 sm:px-6',
  panel: 'flex w-full min-w-0 flex-1 items-center justify-center px-3 py-4 sm:px-4',
  compact: 'flex w-full min-w-0',
};

const CARD: Record<CardSize, string> = {
  page: 'w-full max-w-[520px] flex-col items-center gap-3 p-5 text-center sm:p-8',
  panel: 'w-full max-w-[520px] flex-col items-center gap-3 p-5 text-center',
  compact: 'w-full items-start gap-2.5 p-3 text-left',
};

const ICON: Record<CardSize, string> = {
  page: 'size-12 rounded-full border bg-po-deep [&_svg]:size-6',
  panel: 'size-10 rounded-full border bg-po-deep [&_svg]:size-5',
  compact: 'size-5 [&_svg]:size-4',
};

const TITLE: Record<CardSize, string> = {
  page: 'text-balance text-xl font-semibold text-po-hi',
  panel: 'text-balance text-lg font-semibold text-po-hi',
  compact: 'text-base font-semibold text-po-hi',
};

const BUTTON_SIZE = { page: 'lg', panel: 'md', compact: 'sm' } as const;

/** The card every empty surface shares: icon, title, guidance and, when the person can act, the next step. */
export function EmptyState({
  title,
  description,
  icon,
  action,
  secondaryAction,
  size = 'panel',
  surface = 'card',
  tone = 'neutral',
  children,
  className,
  as: Frame = 'div',
  ...props
}: EmptyStateProps) {
  const compact = size === 'compact';
  const error = tone === 'error';
  if (size === 'inline') {
    return (
      <Frame
        data-slot="empty-state"
        data-size={size}
        role={error ? 'alert' : undefined}
        className={cn(
          'flex min-w-0',
          error ? 'flex-wrap items-center justify-between gap-x-4 gap-y-1' : 'flex-col items-start gap-2',
          className,
        )}
        {...props}
      >
        <p className={cn('text-sm text-po-dim', error && 'min-w-0 flex-[1_1_8rem] [overflow-wrap:anywhere]')}>
          {error ? title : <span className="font-medium">{title}</span>}
          {description ? <> · {description}</> : null}
        </p>
        {action || secondaryAction ? (
          <div className={cn('flex flex-wrap items-center gap-2', error && 'ml-auto max-w-full justify-end')}>
            {action ? (
              <Button
                variant={error ? 'ghost' : 'outline'}
                className={error ? 'h-auto gap-1 whitespace-normal px-0 text-sm text-po-green' : undefined}
                size="sm"
                loading={action.loading}
                disabled={action.disabled}
                data-testid={action.testId}
                onClick={action.onAction}
              >
                {action.label}
                {error ? <ArrowRightIcon aria-hidden className="size-3.5 shrink-0" /> : null}
              </Button>
            ) : null}
            {secondaryAction ? (
              <Button
                variant="ghost"
                size="sm"
                loading={secondaryAction.loading}
                disabled={secondaryAction.disabled}
                data-testid={secondaryAction.testId}
                onClick={secondaryAction.onAction}
              >
                {secondaryAction.label}
              </Button>
            ) : null}
          </div>
        ) : null}
        {children}
      </Frame>
    );
  }
  const glyph = icon ?? (error ? <AlertIcon /> : null);
  return (
    <Frame
      data-slot="empty-state"
      data-size={size}
      role={error ? 'alert' : undefined}
      className={cn(FRAME[size], className)}
      {...props}
    >
      <div
        data-slot="empty-state-card"
        className={cn(
          'flex min-w-0',
          CARD[size],
          surface === 'card' && 'rounded-md border border-dashed border-po-border',
        )}
      >
        {glyph ? (
          <span
            aria-hidden="true"
            className={cn(
              'flex shrink-0 items-center justify-center',
              ICON[size],
              error ? 'border-po-edge-red text-po-red' : 'border-po-border-soft text-po-dim',
            )}
          >
            {glyph}
          </span>
        ) : null}
        <div className={cn('flex min-w-0 flex-col', compact ? 'flex-1 items-start gap-2' : 'items-center gap-4')}>
          <div className={cn('flex min-w-0 flex-col', compact ? 'gap-0.5' : 'items-center gap-1.5')}>
            <p role="heading" aria-level={size === 'page' ? 2 : 3} className={TITLE[size]}>
              {title}
            </p>
            {description ? (
              <p
                className={cn(
                  'text-po-dim',
                  compact ? 'text-sm' : 'max-w-[38ch] text-balance text-base leading-relaxed',
                )}
              >
                {description}
              </p>
            ) : null}
          </div>
          {action || secondaryAction ? (
            <div className={cn('flex flex-wrap items-center gap-2', compact ? 'justify-start' : 'justify-center')}>
              {action ? (
                <Button
                  variant={compact ? 'outline' : 'primary'}
                  size={BUTTON_SIZE[size]}
                  loading={action.loading}
                  disabled={action.disabled}
                  data-testid={action.testId}
                  onClick={action.onAction}
                >
                  {action.label}
                </Button>
              ) : null}
              {secondaryAction ? (
                <Button
                  variant={compact ? 'ghost' : 'outline'}
                  size={BUTTON_SIZE[size]}
                  loading={secondaryAction.loading}
                  disabled={secondaryAction.disabled}
                  data-testid={secondaryAction.testId}
                  onClick={secondaryAction.onAction}
                >
                  {secondaryAction.label}
                </Button>
              ) : null}
            </div>
          ) : null}
          {children}
        </div>
      </div>
    </Frame>
  );
}
