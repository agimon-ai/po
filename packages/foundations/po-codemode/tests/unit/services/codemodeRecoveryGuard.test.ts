import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoIsolateService } from '@agimon-ai/po-core/platform';
import { describe, expect, it } from 'vitest';

import { createCodemodeRegistry } from '../../../src/services/codemodeRegistry';
import { createCodemodeTools } from '../../../src/services/codemodeTools';

const execution = { sessionId: 'session-1', cwd: '/repo' } as unknown as PoHeadlessExecutionContext;
const textOf = (result: { content: { type: string; text?: string }[] }) =>
  result.content.map((part) => part.text ?? '').join('\n');

describe('CodeMode failure diagnostics', () => {
  it('preserves the original diagnostic on repeated failures', async () => {
    const isolate: PoIsolateService = {
      abiVersion: 1,
      liveObjects: true,
      async run() {
        return { ok: false, error: { kind: 'error', name: 'TypeError', message: 'nope' } };
      },
    };
    const { exec } = createCodemodeTools({ registry: createCodemodeRegistry(), isolate: () => isolate });
    const run = () => exec.execute('call', { code: 'x' }, undefined, undefined, execution);
    for (let attempt = 0; attempt < 4; attempt++) {
      const result = await run();
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain('nope');
      expect(textOf(result)).not.toContain('[recovery-limit]');
      expect(result.details).toMatchObject({ failure: { reason: 'TypeError' } });
    }
  });
});
