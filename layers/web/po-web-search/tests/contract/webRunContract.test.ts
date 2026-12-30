import type { PoHeadlessExecutionContext, PoWebSearchService } from '@agimon-ai/po-core/headless';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { Effect } from 'effect';
import { it } from 'vitest';

import { createWebRunTool } from '../../src/services/webRunTool';

it('satisfies assertToolContract for "webRun"', async () => {
  const bigOutput = 'result line\n'.repeat(4_000) + 'WEB_RUN_TAIL_MARKER';
  const webSearch: PoWebSearchService = {
    available: Effect.succeed(true),
    search: () => Effect.succeed({ output: bigOutput, results: [{ url: 'https://example.com', title: 'Example' }] }),
  };
  const tool = createWebRunTool(
    () => webSearch,
    (effect, signal) => Effect.runPromise(effect, { signal }),
  );
  await assertToolContract(tool, {
    context: {
      environment: {},
      model: { provider: 'anthropic' },
      session: {},
    } as unknown as PoHeadlessExecutionContext,
    oversized: {
      args: { search_query: [{ q: 'test query' }] },
      modelBudgetChars: 32_000,
      fullMarker: 'WEB_RUN_TAIL_MARKER',
    },
  });
});
