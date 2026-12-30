import { cva, type VariantProps } from 'class-variance-authority';
import type { ComponentProps } from 'react';

import { cn } from '../lib/cn';
import type { DotTone as Tone } from '../types/tone';

export const dotVariants = cva('inline-block shrink-0 rounded-full', {
  variants: {
    tone: {
      neutral: 'bg-po-faint',
      muted: 'bg-po-faint/40',
      blue: 'bg-po-blue',
      green: 'bg-po-green',
      yellow: 'bg-po-yellow',
      red: 'bg-po-red',
      magenta: 'bg-po-magenta',
      violet: 'bg-po-violet',
      cyan: 'bg-po-cyan',
      orange: 'bg-po-orange',
      teal: 'bg-po-teal',
    } satisfies Record<Tone, string>,
    size: {
      xs: 'h-1 w-1',
      sm: 'h-1.5 w-1.5',
      md: 'h-2 w-2',
      lg: 'h-2.5 w-2.5',
    },
    pulse: {
      true: 'animate-pulse',
      false: '',
    },
  },
  defaultVariants: { tone: 'neutral', size: 'sm', pulse: false },
});

export type DotTone = Tone;

export interface DotProps extends ComponentProps<'span'>, VariantProps<typeof dotVariants> {}

/** The status dot: a colour and, while something is live, a pulse. */
export function Dot({ className, tone, size, pulse, ...props }: DotProps) {
  return <span data-slot="dot" aria-hidden className={cn(dotVariants({ tone, size, pulse }), className)} {...props} />;
}
