import type { IntelligenceAuthorityContext } from '@agimon-ai/po-core/intelligence';
import type { PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { expect, it, vi } from 'vitest';

import { sessionGraph } from '../../../src/services/operationalGraph';

it('reports all owners unavailable without a bound graph and never asks for their records', async () => {
  const ask = vi.fn();
  const graph = sessionGraph(
    { resolve: () => undefined, ask } as unknown as PoServerScopeService,
    () => ({ trustedAssistant: true, workspaceId: 'w', sessionId: 's' }) as IntelligenceAuthorityContext,
  );
  const signal = new AbortController().signal;
  for (const limit of [0, 501, 1.5]) await expect(graph.query({ limit }, signal)).rejects.toThrow(RangeError);
  expect(await graph.query({ limit: 1 }, signal)).toEqual({
    records: [],
    coverage: ['po-network', 'po-profile', 'po-intelligence', 'po-routine', 'po-task', 'po-blocker', 'po-wake'].map(
      (sourceId) => ({ sourceId, state: 'unavailable', sourceRevision: null }),
    ),
  });
  expect(ask).not.toHaveBeenCalled();
});
