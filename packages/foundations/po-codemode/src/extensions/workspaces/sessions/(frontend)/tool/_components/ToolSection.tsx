import type { ReactNode } from 'react';

/** A labelled part of an expanded card body. */
export function ToolSection({ label, children }: { label: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-1.5">
      <h4 className="text-sm font-medium text-po-dim">{label}</h4>
      {children}
    </section>
  );
}
