import type { ComponentProps, ReactNode } from 'react';

import { cn } from '../lib/cn';
import { Button } from './Button';
import { Panel } from './Panel';

export interface CtaCardProps extends Omit<ComponentProps<'section'>, 'title'> {
  title: string;
  description: ReactNode;
  /** The one action's label. */
  action: string;
  onAction: () => void;
  /** Decorative art beside the copy, such as Po doing the card's job. */
  artwork?: string;
  loading?: boolean;
}

/** A card asking the person to do one thing: heading, a line of why, one primary action, optional art. */
export function CtaCard({
  title,
  description,
  action,
  onAction,
  artwork,
  loading = false,
  className,
  ...props
}: CtaCardProps) {
  return (
    <Panel asChild className={cn('flex min-w-0 items-center gap-4 p-5', className)}>
      <section aria-label={title} {...props}>
        <div className="flex min-w-0 flex-1 flex-col items-start gap-3">
          <div className="flex flex-col gap-1">
            <h2 className="text-lg font-semibold text-po-hi">{title}</h2>
            <p className="text-base text-po-dim">{description}</p>
          </div>
          <Button variant="primary" size="lg" loading={loading} onClick={onAction}>
            {action}
          </Button>
        </div>
        {artwork ? (
          <img
            src={artwork}
            alt=""
            aria-hidden="true"
            draggable={false}
            className="size-20 shrink-0 object-contain sm:size-28"
          />
        ) : null}
      </section>
    </Panel>
  );
}
