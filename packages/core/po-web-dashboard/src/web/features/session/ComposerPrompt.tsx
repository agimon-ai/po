import { useStore } from '@tanstack/react-store';
import { useEffect } from 'react';

import { toolMessageProps } from '../../lib/toolMessageProps';
import type { ComposerPromptClaim } from '../../lib/toolPrompt';
import { ToolRendererBoundary } from '../../lib/ToolRendererBoundary';
import { answerDialogValue, cancelDialog, sessionStoreFor } from '../../stores/sessionStore';
import { markToolPromptFailed } from '../../stores/toolPromptStore';
import { usePluginSlotProps } from '../../stores/usePluginSlotProps';

/**
 * Hands the request back after a prompt threw. Rendered rather than called,
 * because the boundary reports the failure during a render and the store may
 * only be written after it, in an effect.
 */
function PromptSurrendered({ dialogId }: { dialogId: string }) {
  useEffect(() => markToolPromptFailed(dialogId), [dialogId]);
  return null;
}

/**
 * The composer's stand-in while a running tool holds the agent's question.
 *
 * The plugin owns everything inside; the host only binds the two ways to
 * settle the request and catches a throw. A renderer that fails gives the
 * request up rather than leaving the reader with the only surface that could
 * answer it showing nothing, and the host's dialog opens on the next frame.
 */
export function ComposerPrompt({ claim, sessionId }: { claim: ComposerPromptClaim; sessionId: string | null }) {
  const statuses = useStore(sessionStoreFor(sessionId), (state) => state.statuses);
  const slotProps = usePluginSlotProps(sessionId);
  const actions = {
    dialog: claim.dialog,
    answer: (value: string) => answerDialogValue(claim.dialog.id, value, sessionId),
    cancel: () => cancelDialog(claim.dialog.id, sessionId),
  };
  const prompt = claim.entry ? (
    <claim.prompt.component {...toolMessageProps(slotProps, claim.entry, statuses)} {...actions} />
  ) : (
    <claim.prompt.component {...slotProps} {...actions} />
  );
  return (
    <ToolRendererBoundary key={claim.dialog.id} toolName={claim.entry?.name ?? 'dialog'}>
      {(failed) =>
        failed ? (
          <PromptSurrendered dialogId={claim.dialog.id} />
        ) : (
          <div data-testid="composer-prompt" data-tool-name={claim.entry?.name} className="flex min-h-0 flex-col">
            {prompt}
          </div>
        )
      }
    </ToolRendererBoundary>
  );
}
