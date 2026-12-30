import type { ComponentProps } from 'react';

import { cn } from '../lib/cn';

/** The quiet sentence-case heading over a cockpit section (Sessions, Activity, Modes). */
export function SectionLabel({ className, ...props }: ComponentProps<'span'>) {
  return (
    <span
      data-slot="section-label"
      className={cn('inline-block text-sm font-semibold text-po-dim first-letter:uppercase', className)}
      {...props}
    />
  );
}
