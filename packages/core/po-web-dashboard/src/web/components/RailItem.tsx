import { Button } from '@agimon-ai/po-web-components';
import type { ComponentType, ReactNode } from 'react';

/**
 * A rail row the host owns, such as Plugins or Team, so it stays when optional plugins are off. It copies the
 * plugin rows beside it (Artifacts, Calendar), which pick their look from `data-rail` on the rail's
 * `group/rail`: `elegant` (compact row), `desktop` (icon tile), or none (Advanced's row).
 */
export function RailItem({
  active,
  onOpen,
  icon: Icon,
  label,
  testId,
  expanded,
  trailing,
}: {
  active: boolean;
  onOpen: () => void;
  icon: ComponentType<{ 'aria-hidden'?: boolean | 'true'; className?: string }>;
  label: string;
  testId: string;
  expanded?: boolean;
  /** Quiet status after the label, such as the Organization row's review count. */
  trailing?: ReactNode;
}) {
  return (
    <div className="px-3 pt-1 group-data-[rail=desktop]/rail:p-0 group-data-[rail=elegant]/rail:p-0">
      <Button
        variant="ghost"
        size="lg"
        data-testid={testId}
        aria-expanded={expanded}
        aria-current={active ? 'page' : undefined}
        onClick={onOpen}
        className={
          active
            ? 'w-full justify-start gap-2.5 border border-po-edge-green bg-po-tint-green px-2 text-po-hi group-data-[rail=elegant]/rail:h-9 group-data-[rail=elegant]/rail:border-0 group-data-[rail=elegant]/rail:gap-3 group-data-[rail=elegant]/rail:text-base group-data-[rail=elegant]/rail:rounded-lg group-data-[rail=elegant]/rail:bg-po-panel group-data-[rail=elegant]/rail:px-2.5 group-data-[rail=elegant]/rail:font-medium group-data-[rail=desktop]/rail:h-auto group-data-[rail=desktop]/rail:gap-3 group-data-[rail=desktop]/rail:rounded-xl group-data-[rail=desktop]/rail:border-0 group-data-[rail=desktop]/rail:px-3 group-data-[rail=desktop]/rail:py-2 group-data-[rail=desktop]/rail:text-base group-data-[rail=desktop]/rail:font-medium group-data-[rail=desktop]/rail:text-po-hi group-data-[rail=desktop]/rail:bg-po-rail'
            : 'w-full justify-start gap-2.5 border border-transparent px-2 text-po-text group-data-[rail=elegant]/rail:h-9 group-data-[rail=elegant]/rail:border-0 group-data-[rail=elegant]/rail:gap-3 group-data-[rail=elegant]/rail:text-base group-data-[rail=elegant]/rail:rounded-lg group-data-[rail=elegant]/rail:px-2.5 group-data-[rail=elegant]/rail:font-medium group-data-[rail=elegant]/rail:hover:bg-po-panel/50 group-data-[rail=desktop]/rail:h-auto group-data-[rail=desktop]/rail:gap-3 group-data-[rail=desktop]/rail:rounded-xl group-data-[rail=desktop]/rail:border-0 group-data-[rail=desktop]/rail:px-3 group-data-[rail=desktop]/rail:py-2 group-data-[rail=desktop]/rail:text-base group-data-[rail=desktop]/rail:font-medium group-data-[rail=desktop]/rail:text-po-hi group-data-[rail=desktop]/rail:hover:bg-po-rail'
        }
      >
        <span className="contents group-data-[rail=desktop]/rail:grid group-data-[rail=desktop]/rail:size-8 group-data-[rail=desktop]/rail:shrink-0 group-data-[rail=desktop]/rail:place-items-center group-data-[rail=desktop]/rail:rounded-lg group-data-[rail=desktop]/rail:bg-po-rail">
          <Icon
            aria-hidden="true"
            className={
              active
                ? 'size-5 text-po-green group-data-[rail=elegant]/rail:size-4 group-data-[rail=desktop]/rail:size-4'
                : 'size-5 text-po-dim group-data-[rail=elegant]/rail:size-4 group-data-[rail=desktop]/rail:size-4'
            }
          />
        </span>
        <span className="min-w-0 truncate">{label}</span>
        {trailing}
      </Button>
    </div>
  );
}
