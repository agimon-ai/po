import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import type { ComponentProps } from 'react';

import { cn } from '../lib/cn';
import type { StatusTone as Tone } from '../types/tone';

export const statusBadgeVariants = cva(
  'inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-sm font-semibold',
  {
    variants: {
      tone: {
        neutral: 'bg-po-panel text-po-faint',
        running: 'bg-po-tint-yellow text-po-yellow',
        ok: 'bg-po-tint-green text-po-green',
        error: 'bg-po-tint-red text-po-red',
        info: 'bg-po-tint-blue text-po-blue',
        accent: 'bg-po-tint-magenta text-po-magenta',
      } satisfies Record<Tone, string>,
      size: {
        xs: 'px-1.5 py-px text-sm',
        sm: 'px-[7px] py-[3px] text-sm',
        md: 'h-[21px] px-2 text-sm normal-case',
        lg: 'h-6 px-2.5 text-base normal-case',
      },
    },
    defaultVariants: { tone: 'neutral', size: 'sm' },
  },
);

export type StatusTone = Tone;

/**
 * The border a card wears for a status, the same tint family as the badge.
 * MessageItem builds its frame variants from this table, so a tone's edge is
 * named once and a card and its badge can never disagree about it.
 */
export const STATUS_EDGE: Readonly<Record<StatusTone, string>> = {
  neutral: 'border-po-border',
  running: 'border-po-edge-yellow',
  ok: 'border-po-edge-green',
  error: 'border-po-edge-red',
  info: 'border-po-edge-blue',
  accent: 'border-po-edge-magenta',
};

export interface StatusBadgeProps extends ComponentProps<'span'>, VariantProps<typeof statusBadgeVariants> {
  /** Render the child element instead of a <span>, so a link can look like a pill. */
  asChild?: boolean;
}

/** The tinted outcome pill: RUNNING, OK, ERROR and their kin, as every run card draws it. */
export function StatusBadge({ className, tone, size, asChild = false, ...props }: StatusBadgeProps) {
  const Component = asChild ? Slot.Root : 'span';
  return (
    <Component data-slot="status-badge" className={cn(statusBadgeVariants({ tone, size }), className)} {...props} />
  );
}
