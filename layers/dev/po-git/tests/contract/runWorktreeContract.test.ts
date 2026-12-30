import type { PoHeadlessExecutionContext, PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { forModel, trimToolText } from '@agimon-ai/po-core/toolOutput';
import { it } from 'vitest';

import { RunWorktreeToolSchema } from '../../src/schemas/runWorktreeTool';
import {
  executeRunWorktreeTool,
  RUN_WORKTREE_DESCRIPTION,
  RUN_WORKTREE_TOOL_NAME,
  validateParams,
} from '../../src/services/runWorktree';
import type { WorktreeOperations } from '../../src/services/worktreeOperations';

it('satisfies assertToolContract for "runWorktree"', async () => {
  const largeMessage = 'line '.repeat(10_000) + 'TAIL_MARKER';
  const operations = {
    messages: async () => [{ from: 'child', text: largeMessage, sentAt: '2026-01-01T00:00:00Z' }],
  } as unknown as WorktreeOperations;

  const tool: PoHeadlessTool<typeof RunWorktreeToolSchema> = {
    name: RUN_WORKTREE_TOOL_NAME,
    label: 'Worktree',
    description: RUN_WORKTREE_DESCRIPTION,
    parameters: RunWorktreeToolSchema,
    async execute(_toolCallId, parameters, signal, _onUpdate, execution) {
      signal?.throwIfAborted();
      const params = validateParams(parameters);
      const result = await executeRunWorktreeTool(
        params,
        operations,
        execution,
        signal === undefined ? {} : { signal },
      );
      if (!forModel(execution)) return result;
      const trimmed = trimToolText({ text: result.content[0].text, maxChars: 32_000, retain: 'head' });
      if (!trimmed.truncated) return result;
      return {
        content: [{ type: 'text', text: trimmed.text }],
        details: { ...result.details, truncated: true },
      };
    },
  };

  await assertToolContract(tool, {
    context: { cwd: '/tmp/repo', sessionId: 'sess-1' } as unknown as PoHeadlessExecutionContext,
    oversized: {
      args: { action: 'messages', id: 'wt-1' },
      modelBudgetChars: 32_000,
      fullMarker: 'TAIL_MARKER',
    },
  });
});
