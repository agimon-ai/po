import { useT } from '@agimon-ai/po-core/web';
import { Button, CloseIcon, MessageIcon } from '@agimon-ai/po-web-components';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { focusPrompt } from '../lib/promptFocus';
import { useToolPrompt } from '../stores/useToolPrompt';

/**
 * Wraps a file canvas whose conversation sits beside it rather than below.
 * While the conversation is off screen an "Ask Po" cue floats at the canvas's
 * bottom right, rose while Po waits on a question. Wide, the cue asks the host
 * to show its rail; narrow, it opens a sheet over the lower canvas holding
 * `conversation`, which mounts only while the sheet is open so one prompt is
 * mounted at a time. Open state is local: key this on the tab id.
 */
export function ConversationAside({
  children,
  narrow,
  conversationShown,
  onOpenRail,
  conversation,
}: {
  children: ReactNode;
  narrow: boolean;
  /** The host is already showing the conversation, so the cue stays out of the way. */
  conversationShown: boolean;
  onOpenRail: () => void;
  conversation: ReactNode;
}) {
  const t = useT();
  const asking = useToolPrompt() !== null;
  const [open, setOpen] = useState(false);
  const sheetOpen = narrow && open;
  const cueRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);

  // The cue unmounts behind the sheet, so focus goes back to it once it returns.
  useEffect(() => {
    if (wasOpen.current && !sheetOpen) cueRef.current?.focus();
    wasOpen.current = sheetOpen;
  }, [sheetOpen]);

  const ask = () => {
    if (narrow) setOpen(true);
    else onOpenRail();
    // The prompt mounts with the rail or sheet, a frame after this click.
    requestAnimationFrame(() => focusPrompt());
  };

  return (
    <div data-conversation-aside="" className="relative flex min-h-0 flex-1 flex-col">
      {children}
      {!conversationShown && !sheetOpen ? (
        <Button
          ref={cueRef}
          data-testid="ask-po"
          variant={asking ? 'secondary' : 'outline'}
          size="md"
          aria-label={
            asking
              ? t('webDashboard.conversationAside.askingLabel', 'Po is asking you something. Open the conversation')
              : undefined
          }
          className={`absolute right-4 bottom-14 z-10 gap-2 rounded-full shadow-lg [[data-aside-footer]~&]:bottom-2 ${asking ? '' : 'bg-po-panel text-po-hi'}`}
          onClick={ask}
        >
          <MessageIcon aria-hidden className="size-4" />
          {asking
            ? t('webDashboard.conversationAside.asking', 'Po is asking')
            : t('webDashboard.conversationAside.ask', 'Ask Po')}
        </Button>
      ) : null}
      {sheetOpen ? (
        <section
          role="dialog"
          aria-modal="false"
          aria-label={t('webDashboard.conversationAside.conversation', 'Conversation')}
          data-testid="conversation-sheet"
          // Over a person's backdrop the content region clears every .bg-po-bg, which would let the canvas
          // show through; as its own region the sheet gets the backdrop wash and blur like the Activity overlay.
          data-po-region="activity"
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.defaultPrevented) return;
            event.preventDefault();
            setOpen(false);
          }}
          // ponytail: bg-po-bg/100 is the same colour under a class name the backdrop rule does not clear.
          className="absolute inset-x-0 bottom-0 z-20 flex h-[60%] flex-col overflow-hidden rounded-t-2xl border-t border-po-border-soft bg-po-bg/100 shadow-2xl"
        >
          <span aria-hidden className="mx-auto mt-2 h-1 w-10 shrink-0 rounded-full bg-po-border" />
          <header className="flex h-11 shrink-0 items-center gap-2 pr-2 pl-5">
            <span className="min-w-0 flex-1 truncate text-base font-semibold text-po-hi">
              {t('webDashboard.conversationAside.conversation', 'Conversation')}
            </span>
            <Button
              variant="ghost"
              size="icon-md"
              aria-label={t('webDashboard.conversationAside.close', 'Close conversation')}
              className="text-po-dim"
              onClick={() => setOpen(false)}
            >
              <CloseIcon aria-hidden className="size-4" />
            </Button>
          </header>
          {conversation}
        </section>
      ) : null}
    </div>
  );
}
