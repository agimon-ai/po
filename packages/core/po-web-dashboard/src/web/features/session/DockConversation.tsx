import { useT } from '@agimon-ai/po-core/web';
import type { ComponentType, ReactNode } from 'react';

import { ComposerRailContext } from './ComposerRailContext';
import { Timeline, type TranscriptTurnRenderProps } from './Timeline';

/**
 * The conversation beside a file canvas: the dense transcript, what the next
 * message is about, then the template's composer. The same body fills the
 * dock's Conversation tab and the narrow-screen sheet.
 */
export function DockConversation({
  label,
  renderTurn,
  composer,
}: {
  /** The file the conversation sits beside; the message carries it when sent. */
  label: string;
  renderTurn?: ComponentType<TranscriptTurnRenderProps>;
  composer: ReactNode;
}) {
  const t = useT();
  return (
    <>
      <div className="relative flex min-h-0 flex-1 flex-col">
        <Timeline dense showThinking={false} renderTurn={renderTurn} />
      </div>
      <div className="flex shrink-0 flex-col gap-1 px-2 pt-1 pb-2">
        {/* Says what the message carries, since the composer no longer sits on the file it is about. */}
        <p data-testid="dock-conversation-about" className="flex min-w-0 items-center gap-1.5 px-1 text-sm text-po-dim">
          <span className="truncate">{t('webDashboard.session.aboutFile', 'About {label}', { label })}</span>
        </p>
        <ComposerRailContext.Provider value>{composer}</ComposerRailContext.Provider>
      </div>
    </>
  );
}
