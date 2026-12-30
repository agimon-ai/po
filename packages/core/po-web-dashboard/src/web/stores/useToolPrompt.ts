import { useStore } from '@tanstack/react-store';
import { useMemo } from 'react';

import { type ComposerPromptClaim, toolPromptClaim } from '../lib/toolPrompt';
import { menuStore } from './menuStore';
import { sessionsStore } from './sessionsStore';
import { useActiveSession } from './sessionStore';
import { toolPromptStore } from './toolPromptStore';
import { useWebPluginRegistry } from './useWebPluginRegistry';

/** Stands in for the transcript facts while no dialog is open, so a streamed entry wakes no reader. */
const NO_ENTRIES: never[] = [];
const NO_STATUSES = {};
/**
 * The running tool standing in for the composer, or null while none is.
 *
 * The composer and the host's dialog both read this, so the request has
 * exactly one owner on any given frame. The facts are selected apart and
 * the verdict memoized on them, including the session's plugin registry revision:
 * a claim is a fresh object each time it is
 * computed, and selecting it directly would make every unrelated frame look
 * like a change.
 */
export function useToolPrompt(): ComposerPromptClaim | null {
  const sessionId = useStore(sessionsStore, (state) => state.activeId);
  const registryRevision = useWebPluginRegistry();
  const dialog = useActiveSession((state) => state.dialog);
  // Without a dialog there is nothing to claim, so the transcript is not read at all.
  const entries = useActiveSession((state) => (state.dialog === null ? NO_ENTRIES : state.entries));
  const activeTools = useActiveSession((state) => (state.dialog === null ? NO_ENTRIES : state.activeTools));
  const statuses = useActiveSession((state) => (state.dialog === null ? NO_STATUSES : state.statuses));
  const claimedMenu = useStore(menuStore, (state) => state.claimed?.dialogId ?? null);
  const failed = useStore(toolPromptStore, (state) => state.failedDialogId);
  // Both ids can be stale, so neither speaks for the open request unless it
  // names it: a claim left over from an earlier turn must not wave this one through.
  const open = dialog?.id ?? null;
  const spokenFor = open !== null && (open === claimedMenu || open === failed) ? open : null;
  return useMemo(() => {
    return toolPromptClaim({ dialog, entries, activeTools, statuses }, spokenFor, sessionId ?? undefined);
  }, [dialog, entries, activeTools, statuses, spokenFor, sessionId, registryRevision]);
}
