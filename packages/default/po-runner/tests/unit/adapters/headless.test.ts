import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { describe, expect, it, vi } from 'vitest';

import { createHeadlessBashTool } from '../../../src/services/headless';
import { createHeadlessRunnersCommand } from '../../../src/services/headless';
import { createTestRunnerPlatform } from '../../helpers/platform';

function execution(): PoHeadlessExecutionContext {
  return {
    cwd: '/repo/nested',
    repoRoot: '/repo',
    sessionId: 'owned-session',
    environment: {},
    selection: { preset: 'copilot', activeLayers: ['runner'], domains: [], state: {} },
    client: { notify: vi.fn(), request: vi.fn(), setStatus: vi.fn() },
    session: {
      entries: () => [],
      async *entriesNewestFirst() {},
      appendCustomEntry: vi.fn(),
      prompt: vi.fn(),
      abort: vi.fn(),
      compact: vi.fn(),
      activity: vi.fn(async () => ({ hasPendingMessages: false, isIdle: true })),
    },
    shutdown: vi.fn(),
  };
}
describe('headless bash adapter', () => {
  it.each([
    { command: ['echo finished'] },
    { command: ['prepare', 'prompt'], interactive: true, background: true, timeout: 2, name: 'example' },
  ])('delegates every array through guarded sequence execution: %j', async (params) => {
    const result = { content: [{ type: 'text' as const, text: 'finished' }] };
    const run = vi.fn(async () => result);
    const update = vi.fn();
    const controller = new AbortController();
    const context = execution();
    expect(await createHeadlessBashTool(run, {}).execute('call', params, controller.signal, update, context)).toBe(
      result,
    );
    expect(run).toHaveBeenCalledExactlyOnceWith(params, context, 'call', controller.signal, update);
  });

  it('refuses execution without supervised sequences rather than bypassing policy', async () => {
    await expect(
      createHeadlessBashTool(undefined, {}).execute('call', { command: ['true'] }, undefined, undefined, execution()),
    ).rejects.toThrow('supervised Bash command sequences');
  });
});

it('cancels active and queued sequences before stopping their processes', async () => {
  const calls: string[] = [];
  const context = execution();
  const sequences = {
    get: vi.fn(),
    list: vi.fn(async () => [
      { id: 'sequence-active', sessionId: context.sessionId },
      { id: 'sequence-queued', sessionId: context.sessionId },
    ]),
    stop: vi.fn(async (id: string) => {
      calls.push(id);
      return { id, requested: true };
    }),
  } as unknown as NonNullable<Parameters<typeof createHeadlessRunnersCommand>[1]>['sequences'];
  const dependencies = {
    platform: createTestRunnerPlatform(),
    runnerRegistry: {
      listBySession: vi.fn(async () => {
        calls.push('processes');
        return [];
      }),
    },
  } as unknown as Parameters<typeof createHeadlessRunnersCommand>[0];
  await createHeadlessRunnersCommand(dependencies, { sequences }).execute('stop --all', context);
  expect(calls).toEqual(['sequence-active', 'sequence-queued', 'processes']);
  expect(sequences?.stop).toHaveBeenCalledTimes(2);
});
