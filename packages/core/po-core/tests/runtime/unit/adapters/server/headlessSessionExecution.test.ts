import { expect, it } from 'vitest';

import { createExecutionContext } from '../../../../../src/systems/main/adapters/headlessSessionExecution';
import { sessionLifecycle } from '../../../../../src/systems/main/adapters/headlessSessionLifecycle';
import type { SessionServices } from '../../../../../src/systems/main/adapters/headlessSessionServices';
import type { HeadlessSessionState } from '../../../../../src/systems/main/adapters/headlessSessionState';

it('shares execution methods across selections without caching model availability or authority', async () => {
  let authorized = false;
  const shared = {
    options: {},
    platform: { asyncContext: { create: () => ({}) } },
    runtime: {},
    client: {},
    admissionLifecycle: new AbortController(),
    admissionListeners: new Set(),
    modelRuntime: {
      getAvailable: async () => [{ provider: 'test', id: 'model', input: ['text'], maxTokens: 100 }],
      hasConfiguredAuth: () => authorized,
    },
  } as unknown as HeadlessSessionState;
  const snapshot = createExecutionContext(shared, {} as SessionServices, sessionLifecycle(shared));
  const contexts = Array.from({ length: 20 }, (_, i) => snapshot({ preset: String(i), activeLayers: [], domains: [] }));
  expect(new Set(contexts.map((c) => c.selection.preset)).size).toBe(20);
  expect(new Set(contexts.map((c) => c.getAvailableModels)).size).toBe(1);
  expect(new Set(contexts.map((c) => c.textCompletion?.summarize)).size).toBe(1);
  expect(shared.admissionListeners.size).toBe(1);
  const available = contexts[0]!.getAvailableModels!;
  expect(await available()).toEqual([]);
  authorized = true;
  expect(await available()).toHaveLength(1);
  shared.disposed = true;
  await expect(available()).rejects.toThrow('closed');
});
