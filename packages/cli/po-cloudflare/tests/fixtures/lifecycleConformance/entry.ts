// Runs the shared session lifecycle conformance (po-core tests/conformance) inside a Durable Object, on the real
// Durable Object platform, so the Node and Durable Object hosts are held to the same scenarios. workerd has no
// vitest, so this file supplies the few matchers the scenarios use and reports each scenario's outcome as JSON.
import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { createHeadlessSessionManager } from '@agimon-ai/po-core/headlessSessionManager';
import { createDirectHarnessRuntime } from '@agimon-ai/po-core/server';
import type { DurableObjectNamespace, DurableObjectState } from '@cloudflare/workers-types';
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
} from '@earendil-works/pi-ai';
import { Context, Effect, Exit } from 'effect';

import { defineEffectServerPlugin } from '../../../../../core/po-core/src/extensions/effectServerPlugin';
import { PoInvocation } from '../../../../../core/po-core/src/schemas/pluginAbi';
import {
  bindGenerationContext,
  generationContext,
  makeGenerationGate,
} from '../../../../../core/po-core/src/server/generationGate';
import { mountLevel } from '../../../../../core/po-core/src/server/pluginMount';
import { createPoServerHost } from '../../../../../core/po-core/src/services/serverHost';
import { defineSessionLifecycleConformance } from '../../../../../core/po-core/tests/conformance/sessionLifecycle.conformance';
import { createDurableObjectPlatform } from '../../../src/composition/platform';

const WAIT_TIMEOUT_MS = 5_000;
const WAIT_INTERVAL_MS = 20;

const model: Model<Api> = {
  id: 'conformance',
  name: 'Conformance',
  api: 'openai-completions',
  provider: 'conformance',
  baseUrl: 'http://127.0.0.1',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 100_000,
  maxTokens: 1_000,
};
const partial = (text: string): AssistantMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  api: model.api,
  provider: model.provider,
  model: model.id,
  usage: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  },
  stopReason: 'stop',
  timestamp: Date.now(),
});
// Turns stream until Stop, so every scenario observes a live run.
const models = {
  getModels: () => [model],
  getModel: (provider: string, id: string) => (provider === model.provider && id === model.id ? model : undefined),
  getAvailable: async () => [model],
  streamSimple: (_model: Model<Api>, _context: unknown, options?: { signal?: AbortSignal }) => {
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: partial('working') });
    options?.signal?.addEventListener(
      'abort',
      () => stream.push({ type: 'error', reason: 'aborted', error: { ...partial(''), stopReason: 'aborted' } }),
      { once: true },
    );
    return stream;
  },
  getAuth: async () => undefined,
} as unknown as Models;

const show = (value: unknown) => {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    // Values that do not serialize still need a readable failure message.
    return String(value);
  }
};

function check(pass: boolean, actual: unknown, expectation: string): void {
  if (!pass) throw new Error(`Expected ${show(actual)} ${expectation}.`);
}

/** The matchers the conformance scenarios use, with vitest's meaning. */
function expect(actual: unknown) {
  return {
    toBe: (expected: unknown) => check(Object.is(actual, expected), actual, `to be ${show(expected)}`),
    toBeNull: () => check(actual === null, actual, 'to be null'),
    toBeUndefined: () => check(actual === undefined, actual, 'to be undefined'),
    toBeGreaterThanOrEqual: (expected: number) =>
      check(typeof actual === 'number' && actual >= expected, actual, `to be >= ${expected}`),
  };
}

async function waitFor(callback: () => unknown, options?: { timeout?: number; interval?: number }): Promise<unknown> {
  const deadline = Date.now() + (options?.timeout ?? WAIT_TIMEOUT_MS);
  for (;;) {
    try {
      return await callback();
    } catch (error) {
      if (Date.now() >= deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, options?.interval ?? WAIT_INTERVAL_MS));
    }
  }
}

export class LifecycleConformanceProbe {
  readonly #platform;
  readonly #scenarios = new Map<string, () => Promise<void>>();

  constructor(state: DurableObjectState) {
    this.#platform = createDurableObjectPlatform({ storage: state.storage, objectId: state.id.toString() });
    if (!this.#platform.asyncContext) {
      throw new Error('Durable Object platform must provide asyncContext.');
    }
    bindGenerationContext(this.#platform.asyncContext);
    for (const workspaceId of [undefined, 'project']) {
      this.#scenarios.set(workspaceId ? 'workspace parent' : 'host parent', async () => {
        const boot = async () => {
          const hub = createHeadlessHub({ platform: this.#platform, manager: createHeadlessSessionManager() });
          try {
            const host = await hub.sessionParentScope(undefined);
            const parent = await hub.sessionParentScope(workspaceId);
            expect(parent === host).toBe(!workspaceId);
            expect((await hub.sessionParentScope(workspaceId)) === parent).toBe(true);
            return { host, parent, hub };
          } finally {
            await hub.close();
          }
        };
        const first = await boot();
        const second = await boot();
        expect(first.host === second.host).toBe(false);
        expect(first.parent === second.parent).toBe(false);
        expect(
          await first.hub.sessionParentScope(workspaceId).then(
            () => false,
            () => true,
          ),
        ).toBe(true);
      });
    }
    this.#scenarios.set('activation context', async () => {
      const gate = makeGenerationGate();
      const host = createPoServerHost({ scope: 'host', context: { scope: 'host', onNotice: () => {} } });
      const cleanups: (() => void | Promise<void>)[] = [];
      let invocation!: Context.Service.Shape<typeof PoInvocation>;
      try {
        await mountLevel({
          plugin: defineEffectServerPlugin({ name: 'activation-probe', host: { roots: [], contributions: {} } }),
          level: 'host',
          base: Context.empty(),
          host,
          gate,
          signal: gate.signal,
          agent: undefined,
          own: (cleanup) => cleanups.push(cleanup),
          provide: async () => {},
          onAbandonFailure: (error) => {
            throw error;
          },
          share: {
            outer: () => [],
            acquire: async () => {
              throw new Error('Unexpected acquire');
            },
            run: ({ context }) => {
              invocation = Context.getUnsafe(context, PoInvocation);
              return () => {};
            },
          },
        });
        const observe = Effect.sync(() => gate.classACount);
        const count = async (signal: AbortSignal) => {
          const exit = await invocation.runExit(observe, { signal });
          if (Exit.isFailure(exit)) throw new Error(show(exit));
          return exit.value;
        };
        let resume!: () => void;
        const released = new Promise<void>((resolve) => {
          resume = resolve;
        });
        const activation = gate.activate('owner', async () => {
          const signal = AbortSignal.any([gate.signal, new AbortController().signal]);
          await released;
          // Only the elected host runs without a class A lease. Nested calls are requests.
          const exit = await invocation.runExit(
            Effect.promise(async () => {
              expect(generationContext.current()).toBeUndefined();
              expect(gate.classACount).toBe(0);
              expect(await count(signal)).toBe(1);
            }),
            { signal },
          );
          expect(Exit.isSuccess(exit)).toBe(true);
          expect(await count(signal)).toBe(1);
        });
        expect(await count(gate.signal)).toBe(1);
        resume();
        await activation;
        expect(gate.classACount).toBe(0);
        await gate.drain(100);
        expect(Exit.isFailure(await invocation.runExit(observe))).toBe(true);
      } finally {
        for (const cleanup of cleanups.reverse()) await cleanup();
        host.dispose();
      }
    });
    defineSessionLifecycleConformance(
      {
        name: 'durable-object',
        open: (sessionId, options) =>
          createDirectHarnessRuntime({
            cwd: '/workspace',
            resolveHumanIdentity: async (actor) =>
              actor.kind === 'member' && actor.issuer === 'conformance' && actor.subject === 'author'
                ? { name: 'Author', profileId: 'u-111111111111' }
                : undefined,
            platform: this.#platform,
            sessionId,
            model,
            models,
            ...(options?.resume ? { resume: true } : {}),
          }),
      },
      {
        it: (name, run) => this.#scenarios.set(name, run),
        expect: expect as never,
        waitFor: waitFor as never,
      },
    );
  }

  async fetch(request: Request): Promise<Response> {
    const name = new URL(request.url).searchParams.get('scenario') ?? '';
    const run = this.#scenarios.get(name);
    if (!run) return Response.json({ ok: false, error: `Unknown scenario: ${name}` }, { status: 404 });
    try {
      await run();
      return Response.json({ ok: true });
    } catch (error) {
      return Response.json({ ok: false, error: error instanceof Error ? (error.stack ?? error.message) : show(error) });
    }
  }
}

interface Env {
  PROBE: DurableObjectNamespace;
}

export const worker = {
  async fetch(request: Request, env: Env): Promise<Response> {
    const object = new URL(request.url).searchParams.get('object') ?? 'conformance';
    const response = await env.PROBE.get(env.PROBE.idFromName(object)).fetch(request.url);
    return new Response(await response.text(), {
      status: response.status,
      headers: { 'content-type': 'application/json' },
    });
  },
};

// workerd requires the default entry.
export default worker;
