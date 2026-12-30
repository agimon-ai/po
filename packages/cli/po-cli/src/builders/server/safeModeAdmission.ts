import { createReadOnlySession } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { findNewestDurableEntry } from '@agimon-ai/po-core/piExtensionSupport';
import type { PoSessionStorageService } from '@agimon-ai/po-core/platform';
import { restoreModeSelection } from '@agimon-ai/po-mode/projection';
import { DurableNavigationDoc } from '@agimon-ai/po-persist';

import { SafeModeRestrictionError } from '../../dataTypes/runtimeErrors';

/** The modes a stored session reopens with, read without opening it for writing. Undefined when it never saved any. */
async function readSavedModes(sessions: PoSessionStorageService, sessionId: string): Promise<string[] | undefined> {
  const storage = await sessions.openReadOnly(sessionId, BACKGROUND_CONTEXT);
  const session = createReadOnlySession(storage);
  try {
    const conversationId = (await session.snapshot(DurableNavigationDoc, BACKGROUND_CONTEXT))?.activeConversationId;
    if (conversationId === null || conversationId === undefined) return undefined;
    const saved = await findNewestDurableEntry(
      (query, limit, cursor, context) => storage.scanEntries({ conversationId, ...query }, limit, cursor, context),
      BACKGROUND_CONTEXT,
      (entry) => restoreModeSelection([entry]) !== undefined,
    );
    return restoreModeSelection([saved]);
  } finally {
    await session.close(BACKGROUND_CONTEXT);
  }
}

/**
 * Refuses a session that would open with an active mode. Only optional packages provide modes, and a package does not
 * declare which of its modes restrict the session, so in Safe Mode any active mode counts as a missing restriction.
 * Saved modes win over requested ones, as they do when po-mode restores the session.
 */
export async function assertModesLoadInSafeMode(
  sessions: PoSessionStorageService,
  storedSessionId: string | undefined,
  requested: readonly string[],
): Promise<void> {
  const saved = storedSessionId === undefined ? undefined : await readSavedModes(sessions, storedSessionId);
  const modes = saved ?? requested;
  if (modes.length > 0) throw new SafeModeRestrictionError({ modes });
}
