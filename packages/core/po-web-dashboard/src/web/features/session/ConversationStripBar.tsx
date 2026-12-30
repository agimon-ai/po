import type { ReactNode } from 'react';

/**
 * The row of plugin strips above a conversation, such as the workflow run a step belongs to and the
 * session's pinned environment. Strips wrap onto new lines with an 8px gap; it hides when empty.
 */
export function ConversationStripBar({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      data-testid="conversation-strip-bar"
      className={`flex shrink-0 flex-wrap items-center gap-2 empty:hidden ${className ?? ''}`}
    >
      {children}
    </div>
  );
}
