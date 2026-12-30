import { Button, Panel } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

/**
 * A Home card for something the person may want to do, whenever they are ready: rose, never
 * red, and never more than one action.
 */
export function GentleAsk({
  icon,
  title,
  description,
  action,
  onAction,
  testId,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action: string;
  onAction: () => void;
  testId: string;
}) {
  return (
    <Panel
      data-testid={testId}
      aria-label={title}
      className="flex min-w-0 flex-col gap-3 border-po-edge-magenta bg-po-tint-magenta p-4"
    >
      <div className="flex flex-col gap-1">
        <div className="flex items-center gap-2 text-po-magenta">
          {icon}
          <h2 className="text-base font-semibold text-po-hi">{title}</h2>
        </div>
        <p className="text-sm text-po-dim">{description}</p>
      </div>
      <Button variant="secondary" size="md" className="self-start" onClick={onAction}>
        {action}
      </Button>
    </Panel>
  );
}
