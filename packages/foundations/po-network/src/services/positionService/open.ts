import type { PoOrgChartProjectionService } from '@agimon-ai/po-core/hubChannel';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import type { ScopedPoDbNamespace } from '@agimon-ai/po-db';

import { createPositionService } from '.';
import type { PositionService } from './type';

/** Opens host positions on the admitted network namespace. */
export async function openPositionService(options: {
  readonly connection: ScopedPoDbNamespace;
  readonly context: PoServerHostService['context'];
  readonly structure: () => PoOrgChartProjectionService | undefined;
}): Promise<PositionService> {
  const { connection, context, structure } = options;
  return createPositionService({
    connection,
    // Read per call: sessions, trust and reporting lines change while the host runs.
    session(sessionId) {
      const sessions = context.sessionService;
      const live = sessions?.scopes?.().find((row) => row.sessionId === sessionId);
      const row = live ?? sessions?.dormant?.().find((entry) => entry.sessionId === sessionId);
      if (!row) return undefined;
      return {
        state: live ? 'live' : 'dormant',
        // po-assistant-terminology: ignore - persisted session field
        trusted: row.bot !== undefined,
        ...(row.workspaceId === undefined ? {} : { workspaceId: row.workspaceId }),
        ...(row.name === undefined ? {} : { name: row.name }),
      };
    },
    workspaces: () => structure()?.workspaceStructure?.() ?? [],
    onError: (error) =>
      context.onNotice(`Org chart positions failed: ${error instanceof Error ? error.name : 'Error'}`),
  });
}
