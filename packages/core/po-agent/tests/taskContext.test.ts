import { AsyncLocalStorage } from 'node:async_hooks';

import { expect, it } from 'vitest';

import { Harness, MemoryStorage, createRegistry } from '../src/exports';
import { agent, answer, ctx, reply, scriptedModels } from './harnessFixture';

it('starts generation and tool tasks in the host task context without changing the submitter', async () => {
  const caller = new AsyncLocalStorage<string>();
  const steps: [string, string | undefined][] = [];
  const registry = createRegistry();
  registry.install({
    name: 'test.context',
    tools: [
      {
        name: 'note',
        description: 'Save a note.',
        parameters: { type: 'object', properties: {} },
        async execute() {
          steps.push(['tool', caller.getStore()]);
          return { output: [{ type: 'text', text: 'saved' }], details: {} };
        },
      },
    ],
  });
  const { models } = scriptedModels([
    answer(
      reply('', {
        content: [{ type: 'toolCall', id: 'call', name: 'note', arguments: {} }],
        stopReason: 'toolUse',
      }),
    ),
  ]);
  let task = 0;
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      runInTaskContext: (start) => caller.run(`task-${++task}`, start),
      awaitContextReady: async () => {
        steps.push(['generation', caller.getStore()]);
      },
    },
    ctx,
  );
  try {
    const lane = await harness.root(ctx, { agent });
    await caller.run('submitter', async () => {
      const input = await lane.submit({ type: 'input', content: 'go' }, ctx);
      expect((await input.wait(ctx)).status).toBe('done');
      expect(caller.getStore()).toBe('submitter');
    });
    expect(steps[0]?.[0]).toBe('generation');
    expect(steps.map(([kind]) => kind)).toContain('tool');
    expect(steps.at(-1)?.[0]).toBe('generation');
    const contexts = steps.map(([, context]) => context);
    for (const context of contexts) expect(context).toMatch(/^task-/);
    expect(new Set(contexts).size).toBe(steps.length);
  } finally {
    await harness.close(ctx);
  }
});
