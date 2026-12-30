import { cva, type VariantProps } from 'class-variance-authority';
import { Slot } from 'radix-ui';
import type { ComponentProps } from 'react';

import { cn } from '../lib/cn';
import type { ChipTone } from '../types/tone';

export const badgeVariants = cva('inline-flex items-center gap-1.5 whitespace-nowrap rounded border', {
  variants: {
    tone: {
      neutral: 'border-po-border text-po-dim',
      blue: 'border-po-blue/40 text-po-blue',
      green: 'border-po-green/40 text-po-green',
      yellow: 'border-po-yellow/40 text-po-yellow',
      red: 'border-po-red/40 text-po-red',
      magenta: 'border-po-magenta/40 text-po-magenta',
      violet: 'border-po-violet/40 text-po-violet',
      cyan: 'border-po-cyan/40 text-po-cyan',
      orange: 'border-po-orange/40 text-po-orange',
      teal: 'border-po-teal/40 text-po-teal',
    } satisfies Record<ChipTone, string>,
    /** The same rungs Button names, so a chip can sit beside a button of any size. */
    size: {
      xs: 'px-1.5 py-px text-sm font-semibold',
      sm: 'px-2 py-0.5 text-sm',
      md: 'px-2.5 py-1 text-sm',
      lg: 'px-3 py-1.5 text-base',
    },
  },
  defaultVariants: { tone: 'neutral', size: 'sm' },
});

export type BadgeTone = ChipTone;

export interface BadgeProps extends ComponentProps<'span'>, VariantProps<typeof badgeVariants> {
  /** Render the child element instead of a <span>, so a link can look like a chip. */
  asChild?: boolean;
}

/** An outlined chip in one of the accent tones; the Chip the cockpit mockup draws. */
export function Badge({ className, tone, size, asChild = false, ...props }: BadgeProps) {
  const Component = asChild ? Slot.Root : 'span';
  return <Component data-slot="badge" className={cn(badgeVariants({ tone, size }), className)} {...props} />;
}
