import type { SessionSetupActionContribution } from '@agimon-ai/po-core/web';

import { removeSetup } from './sessionMcpWire';

/** Removes a reserved Session MCP conversation through the host's transport, which knows the owning computer. */
export const sessionSetupAction: SessionSetupActionContribution = {
  // ponytail: Session MCP conversations are the only pending setups a host reserves today; claim by kind once another package reserves them.
  claims: () => true,
  async remove({ workspaceId, sessionId, setupId }, request) {
    const result = await removeSetup(request, workspaceId, sessionId, setupId);
    return 'error' in result ? { error: result.error } : undefined;
  },
};
