import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { assertToolContract } from '@agimon-ai/po-core/testing';
import { it } from 'vitest';

import { createImagegenTool } from '../../src/services/imagegenTool';
import { runEffect } from '../runEffect';

it('satisfies assertToolContract for "imagegen"', async () => {
  const tool = createImagegenTool('/tmp/po-image-gen-contract', undefined, undefined, undefined, runEffect);
  await assertToolContract(tool, {
    context: {
      sessionId: 'sess-1',
      session: {},
    } as unknown as PoHeadlessExecutionContext,
    boundedOutput: 'imagegen returns a single generated image block and a short artifact path confirmation',
    args: { prompt: 'a blue square' },
  });
});
