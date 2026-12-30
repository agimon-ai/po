import type { ComponentProps } from 'react';

import { cn } from '../lib/cn';

/** A key or key path, drawn as the leader hints draw them. */
export function Kbd({ className, ...props }: ComponentProps<'kbd'>) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        'inline-flex items-center rounded bg-po-deep px-1.5 py-0.5 font-mono text-xs font-medium text-po-dim',
        className,
      )}
      {...props}
    />
  );
}
