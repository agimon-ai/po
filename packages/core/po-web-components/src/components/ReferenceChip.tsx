import type { ReactNode } from 'react';

import { Button } from './Button';

/**
 * An `@scheme:value` reference drawn inline in prose: an icon and a short label that opens what it
 * names. The full reference stays in the tooltip and is the default accessible name.
 */
export function ReferenceChip({
  icon,
  label,
  reference,
  accessibleLabel = reference,
  onOpen,
  testId = 'reference-chip',
}: {
  icon: ReactNode;
  label: string;
  /** The reference as written, with its `@`, for the tooltip. */
  reference: string;
  accessibleLabel?: string;
  onOpen: () => void;
  testId?: string;
}) {
  return (
    <Button
      variant="subtle"
      size="xs"
      data-testid={testId}
      title={reference}
      aria-label={accessibleLabel}
      onClick={onOpen}
      className="mx-0.5 inline-flex h-auto max-w-full translate-y-px items-center gap-1 rounded-md border border-po-border px-1.5 py-px align-baseline font-medium text-po-hi hover:border-po-blue/50 hover:bg-po-panel [&_svg]:size-3 [&_svg]:text-po-dim"
    >
      {icon}
      <span className="truncate">{label}</span>
    </Button>
  );
}
