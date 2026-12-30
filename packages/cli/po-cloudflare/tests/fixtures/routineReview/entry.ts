import { PO_REVIEW_CONFIG_CONTRACT } from '@agimon-ai/po-config';
import { createModelPromptService } from '@agimon-ai/po-config/modelPrompts';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_MODEL_PROMPTS_CONTRACT } from '@agimon-ai/po-core/modelPrompts';
import { PO_REVIEW_CONTRACT } from '@agimon-ai/po-core/review';
import { PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createGuardCheckpointStore } from '@agimon-ai/po-review';
import { serverPlugin } from '@agimon-ai/po-review/extensions/server';
import type { DurableObjectNamespace, DurableObjectState } from '@cloudflare/workers-types';
import { Effect } from 'effect';

import { mountRoutine } from '../../../../../../layers/agent/po-routine/src/services/routine';
import { taskProgress } from '../../../../../../layers/agent/po-task/src/models/task';
import { createTaskService } from '../../../../../../layers/agent/po-task/src/services/taskService';
import { TaskStore } from '../../../../../../layers/agent/po-task/src/services/taskStore';
import { createHeadlessTaskTool } from '../../../../../../layers/agent/po-task/src/services/taskTool';
import { DO_HOME, DO_WORKSPACE as cwd } from '../../../src/composition/doFileSystem';
import { createDurableObjectPlatform } from '../../../src/composition/platform';

async function* entries(timestamp: number) {
  yield {
    type: 'message',
    timestamp,
    message: { role: 'toolResult', toolCallId: 'sent', toolName: 'send', isError: false, content: 'Delivered #123' },
  };
  yield {
    type: 'message',
    timestamp,
    message: { role: 'assistant', content: [{ type: 'toolCall', id: 'sent', name: 'send', arguments: {} }] },
  };
}

export class RoutineProbe {
  readonly #platform;
  constructor(state: DurableObjectState) {
    this.#platform = createDurableObjectPlatform({ storage: state.storage, objectId: state.id.toString() });
  }
  async fetch(request: Request) {
    const { pathname, searchParams } = new URL(request.url);
    const sessionId = searchParams.get('session') ?? 'session';
    if (pathname === '/checkpoint') {
      const store = createGuardCheckpointStore({
        path: this.#platform.path!,
        fs: this.#platform.env(cwd),
        baseDirectory: DO_HOME + '/guards',
        sessionId,
      });
      const owner = searchParams.get('owner') ?? 'routine';
      const targetKey = searchParams.get('key')!;
      if (searchParams.has('write'))
        await store.upsertTarget(owner, { targetKey, state: 'held', policyRevision: 'r1', attempts: 1, updatedAt: 1 });
      return Response.json((await store.getTarget(owner, targetKey)) ?? null);
    }
    const scope = await PoServerScope.open('session');
    try {
      await scope.serve({
        host: {
          scope: 'session',
          context: { scope: 'session', cwd, homeDirectory: DO_HOME },
          registerApi: () => ({ mounted: true, dispose: () => undefined }),
          registerChannel: () => ({ mounted: true, dispose: () => undefined }),
        } as unknown as PoServerHostService,
        platform: this.#platform,
      });
      const context = {
        sessionId,
        cwd,
        environment: {},
        session: {},
        getAvailableModels: async () => [{ provider: 'fixture', id: 'catalog' }],
        textCompletion: { available: () => pathname !== '/unavailable' },
        toolCompletion: {
          complete: async () => {
            if (pathname === '/interrupted') throw new DOMException('Interrupted', 'AbortError');
            const findings =
              pathname === '/reject'
                ? [{ ruleId: 'routine.complete.evidence', message: 'Insufficient proof' }]
                : pathname === '/malformed'
                  ? null
                  : [];
            return {
              toolCalls: [{ id: 'result', name: 'return_result', arguments: { findings } }],
              usage: { totalTokens: 1 },
            };
          },
        },
      };
      await scope.bind(
        PoHeadlessHost,
        new Proxy(
          { context },
          { get: (target, key) => (key === 'context' ? target.context : () => ({ dispose: () => undefined })) },
        ) as unknown as PoHeadlessHostService,
      );
      // Bound the fixture model deadline: workerd waits for pending timers before eviction.
      await scope.bind(PO_REVIEW_CONFIG_CONTRACT, {
        resolveFeature: (_id, { defaultEnabled }) => ({
          enabled: defaultEnabled,
          models: [],
          enabledOrigin: 'default',
          modelsOrigin: 'default',
        }),
        resolve: async () => ({ identity: 'fixture', candidates: [{ model: 'fixture/catalog', timeoutMs: 1000 }] }),
        dispose: () => undefined,
      });
      await scope.bind(
        PO_MODEL_PROMPTS_CONTRACT,
        createModelPromptService({
          layers: { read: async () => ({}), write: async () => undefined },
          writable: false,
        }),
      );
      await scope.install([serverPlugin]);
      const reviewer = scope.resolve(PO_REVIEW_CONTRACT);
      if (!reviewer) throw new Error('Review contract not installed');
      const invocation = { runExit: Effect.runPromiseExit };
      const store = new TaskStore({
        path: this.#platform.path!,
        storePath: DO_HOME + '/tasks.json',
        fileSystem: this.#platform.env(cwd),
        invocation,
      });
      const tasks = createTaskService(store, 10, () => true);
      const snapshot = {
        profileName: 'fixture',
        generation: 1,
        signal: new AbortController().signal,
        settings: {
          routines: [
            {
              id: 'deliver',
              objective: 'Deliver',
              checks: ['receipt'],
              kpis: [{ id: 'send', action: 'Send', window: 'daily' as const, target: 2, timezone: 'UTC' }],
            },
          ],
        },
      };
      let timestamp = 0;
      const routine = mountRoutine(tasks, {
        taskProgress,
        invocation,
        applied: () => snapshot,
        reviewer: () => scope.resolve(PO_REVIEW_CONTRACT),
        entries: () => entries(timestamp),
        now: Date.now,
      });
      try {
        await routine.checkIn();
        const tool = createHeadlessTaskTool(store, undefined, 10);
        const update = (status: string) =>
          tool.execute(
            'call',
            {
              action: 'upsert',
              tasks: [
                {
                  id: 1,
                  status,
                  ...(status === 'completed' ? { evidence: [pathname === '/missing' ? 'absent' : 'sent'] } : {}),
                },
              ],
            } as never,
            undefined,
            undefined,
            { caller: 'main' } as never,
          );
        await update('in_progress');
        timestamp = Date.now();
        const result = await update('completed');
        const [task] = await tasks.inspect();
        return Response.json({ credits: task?.credits?.length ?? 0, status: task?.status, result: result.content });
      } finally {
        routine.dispose();
      }
    } finally {
      await scope.dispose();
    }
  }
}
export const worker = {
  fetch(request: Request, env: { PROBE: DurableObjectNamespace }) {
    return env.PROBE.get(env.PROBE.idFromName(new URL(request.url).pathname)).fetch(request.url);
  },
};
export default worker;
