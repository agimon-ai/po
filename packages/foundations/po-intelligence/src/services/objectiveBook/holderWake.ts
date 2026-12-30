import type { PoPositionsService } from '@agimon-ai/po-core/hubChannel';
import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';

import type { ObjectiveBook } from './type';

/** The one part of the wake root the book uses. */
export interface HolderWake {
  wakeSoon(owner: { readonly workspaceId: string; readonly sessionId: string }): Promise<void>;
}

export const HOLDER_WAKE_CONTRACT = defineServiceContract<HolderWake>()('po/wake-root', {
  scope: 'host',
  description: 'The part of the Wake host root that wakes a sleeping position holder (owned by po-wake).',
});

/**
 * The owner is waiting for an answer, so a new correction wakes a sleeping holder now, not at its next hourly check.
 * If this fails the correction stays open and that check still finds it.
 */
export function followCorrections(options: {
  readonly corrections: Pick<ObjectiveBook['corrections'], 'onChanged'>;
  readonly positions: () => Pick<PoPositionsService, 'list'> | undefined;
  readonly wake: () => HolderWake | undefined;
  readonly onError: (error: unknown) => void;
}): () => void {
  return options.corrections.onChanged(({ positionId, answer }) => {
    if (answer) return;
    const position = options
      .positions()
      ?.list()
      .find(({ id }) => id === positionId);
    if (!position?.holderSessionId || !position.tenureOpen) return;
    const owner = { workspaceId: position.workspaceId, sessionId: position.holderSessionId };
    void options.wake()?.wakeSoon(owner).catch(options.onError);
  });
}
