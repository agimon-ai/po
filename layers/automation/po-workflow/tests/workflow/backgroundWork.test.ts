import {
  PO_BACKGROUND_WORK_CONTRACT,
  type BackgroundWorkProvider,
  type PoBackgroundWorkService,
} from '@agimon-ai/po-core/backgroundWork';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it } from 'vitest';

import { registerRunProvider } from '../../src/services/backgroundWork';

const roots: PoServerScope[] = [];

function service(generation: string): {
  readonly value: PoBackgroundWorkService;
  readonly providers: Map<string, BackgroundWorkProvider>;
} {
  const providers = new Map<string, BackgroundWorkProvider>();
  return {
    providers,
    value: {
      generation,
      register(provider) {
        providers.set(provider.provider, provider);
        let disposed = false;
        return {
          provider: provider.provider,
          generation: `${generation}:${provider.provider}`,
          update: () => undefined,
          dispose() {
            if (disposed) return;
            disposed = true;
            if (providers.get(provider.provider) === provider) providers.delete(provider.provider);
          },
        };
      },
      snapshot(sessionId) {
        return {
          items: [...providers.values()].flatMap((provider) =>
            provider
              .listActiveWork()
              .filter((item) => sessionId === undefined || item.sessionId === sessionId)
              .map((item) => ({ provider: provider.provider, ...item })),
          ),
          errors: [],
        };
      },
    },
  };
}

afterEach(async () => {
  await Promise.allSettled(roots.splice(0).map((root) => root.dispose()));
});

describe('Workflow background-work binding', () => {
  it('rebinds the current snapshot when the Team provider unloads and returns', async () => {
    const root = await PoServerScope.open('session');
    roots.push(root);
    const handle = registerRunProvider(root);
    handle.update([{ id: 'run-1', sessionId: 'session-1' }]);

    const first = service('first');
    const releaseFirst = await root.bind(PO_BACKGROUND_WORK_CONTRACT, first.value);
    expect(first.value.snapshot('session-1').items).toEqual([
      { provider: 'workflow-mcp', id: 'run-1', sessionId: 'session-1' },
    ]);

    await releaseFirst();
    expect(first.providers.size).toBe(0);

    const second = service('second');
    await root.bind(PO_BACKGROUND_WORK_CONTRACT, second.value);
    expect(second.value.snapshot('session-1').items).toEqual([
      { provider: 'workflow-mcp', id: 'run-1', sessionId: 'session-1' },
    ]);

    handle.dispose();
    expect(second.providers.size).toBe(0);
  });
});
