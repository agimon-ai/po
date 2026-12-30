import type { ComponentProps, ReactNode } from 'react';

import { cn } from '../lib/cn';

export interface SetupRowProps extends Omit<ComponentProps<'div'>, 'title'> {
  /** A quiet line above the title, such as "Try it". */
  eyebrow?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  /** The status or action on the right; wraps under the text on a narrow screen. */
  children?: ReactNode;
}

/**
 * One thing a plugin's setup needs, or one prompt to try once it is ready: the text on the left and
 * its status or action on the right, on a quiet well inside a setup frame.
 */
export function SetupRow({ eyebrow, title, description, children, className, ...props }: SetupRowProps) {
  return (
    <div
      data-slot="setup-row"
      className={cn(
        'flex flex-wrap items-center gap-x-6 gap-y-3 rounded-lg border border-po-border bg-po-bg px-4 py-3',
        className,
      )}
      {...props}
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {eyebrow === undefined ? null : <span className="text-sm text-po-dim">{eyebrow}</span>}
        <span className="text-base font-medium text-po-hi">{title}</span>
        {description === undefined ? null : <span className="text-sm text-po-dim">{description}</span>}
      </div>
      {children}
    </div>
  );
}
