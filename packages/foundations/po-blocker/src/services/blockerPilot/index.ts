import { parseStoredAssistant, type PoHubSessionService } from '@agimon-ai/po-core/hubChannel';
import type { RecoveryOwner } from '@agimon-ai/po-wake';

import type { RecoveryOptions, RecoveryRuntime } from '../blockerRecovery/type';

/** Bind only for an explicitly approved cohort. Approval is read again at each gate. */
export function createBlockerPilot(
  sessions: Pick<PoHubSessionService, 'scopes' | 'dormant' | 'removed' | 'directoryReady'>,
  approved: (owner: RecoveryOwner) => boolean,
  lifecycle: (owner: RecoveryOwner) => Promise<Omit<RecoveryRuntime, 'trusted' | 'removed'> | undefined>,
): Pick<RecoveryOptions, 'enabled' | 'runtime'> {
  return {
    enabled: approved,
    async runtime(owner) {
      if (
        !approved(owner) ||
        !sessions.directoryReady?.(owner.workspaceId) ||
        !sessions.removed ||
        !sessions.scopes ||
        !sessions.dormant
      )
        return;
      const removed = await sessions.removed(owner.workspaceId);
      const state = await lifecycle(owner);
      if (!state || !approved(owner)) return;
      const live = sessions.scopes().find((entry) => entry.sessionId === owner.sessionId);
      const target = live ?? sessions.dormant().find((entry) => entry.sessionId === owner.sessionId);
      if (!target || target.workspaceId !== owner.workspaceId) return;
      // po-assistant-terminology: ignore - host session marker
      return {
        ...state,
        trusted: !!parseStoredAssistant(target.bot),
        removed: removed.some((entry) => entry.sessionId === owner.sessionId),
      };
    },
  };
}
