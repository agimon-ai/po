import type { ReactNode } from 'react';

/** A calm one-line notice below the top bar while voice moves to another session. */
export function TransferNotice({ children }: { children: ReactNode }) {
  return (
    <output
      data-testid="voice-transfer-transition"
      className="block shrink-0 border-b border-po-cyan/30 bg-po-cyan/10 px-4 py-2 text-center text-base font-medium text-po-cyan"
    >
      {children}
    </output>
  );
}
