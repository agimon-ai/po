import { useState, type ReactNode } from 'react';

import { Button } from './Button';

export interface StatusDisclosureProps {
  icon: ReactNode;
  label: string;
  context: string;
  status: string;
  detail: string;
}

export function StatusDisclosure({ icon, label, context, status, detail }: StatusDisclosureProps) {
  const [expanded, setExpanded] = useState(true);
  return (
    <div className="flex min-w-0 max-w-full flex-col items-center gap-2 break-words">
      {expanded && (
        <div className="w-80 max-w-full rounded-2xl border border-po-border bg-po-panel p-3">
          <p className="mb-1 text-xs text-po-dim">{context}</p>
          <p className="text-po-text">{detail}</p>
        </div>
      )}
      <div className="flex max-w-full items-center gap-1">
        <Button
          variant="ghost"
          className="size-12 shrink-0 rounded-full bg-po-panel p-0"
          aria-label={label}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {icon}
        </Button>
        <output className="min-w-0 rounded-full bg-po-panel px-2 py-1 text-sm text-po-hi">{status}</output>
      </div>
    </div>
  );
}
