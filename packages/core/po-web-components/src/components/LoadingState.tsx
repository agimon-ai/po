import type { HTMLAttributes } from 'react';

import { cn } from '../lib/cn';
import { Skeleton } from './Skeleton';

export type LoadingStateSize = 'page' | 'panel' | 'compact' | 'inline';

export interface LoadingStateProps extends HTMLAttributes<HTMLElement> {
  /** What the wait is for, said once by screen readers: "Loading tasks". */
  label: string;
  /** Placeholder rows shaped like the content that will arrive. Defaults to 3 (1 when inline). */
  rows?: number;
  /** Matches the EmptyState this stands in for, so the surface keeps its place when data lands. */
  size?: LoadingStateSize;
  /** Render as an <li> so a loading row inside a list keeps the list's semantics. */
  as?: 'div' | 'li';
}

const FRAME: Record<LoadingStateSize, string> = {
  page: 'mx-auto w-full max-w-[520px] gap-4 px-3 py-6 sm:px-6',
  panel: 'w-full gap-3 px-3 py-4 sm:px-4',
  compact: 'w-full gap-2.5 p-3',
  inline: 'w-full gap-2',
};

/** What a surface shows until its data arrives: quiet rows where the content will be, never the empty state. */
export function LoadingState({
  label,
  rows,
  size = 'panel',
  as: Frame = 'div',
  className,
  ...props
}: LoadingStateProps) {
  const count = Math.max(1, rows ?? (size === 'inline' ? 1 : 3));
  const lead = size === 'page' || size === 'panel';
  return (
    <Frame
      data-slot="loading-state"
      data-size={size}
      role="status"
      aria-live="polite"
      aria-busy="true"
      className={cn('flex min-w-0 flex-col', FRAME[size], className)}
      {...props}
    >
      <span className="sr-only">{label}</span>
      {Array.from({ length: count }, (_, index) => (
        <div key={index} className="flex min-w-0 items-center gap-3">
          {lead ? <Skeleton className="size-8 shrink-0 rounded-full" /> : null}
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            {/* Varied widths read as text, not as a progress bar. */}
            <Skeleton className={cn('h-3.5', index % 2 === 0 ? 'w-3/5' : 'w-2/5')} />
            {size === 'inline' ? null : <Skeleton className="h-3 w-4/5" />}
          </div>
        </div>
      ))}
    </Frame>
  );
}
