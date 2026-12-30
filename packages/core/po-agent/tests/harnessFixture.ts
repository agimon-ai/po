import { BACKGROUND_CONTEXT as ctx } from '@agimon-ai/po-contract/context';
import { copyJson } from '@agimon-ai/po-contract/json';
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Models,
  type SimpleStreamOptions,
} from '@earendil-works/pi-ai';
import { vi } from 'vitest';

import {
  type Conversation,
  type HarnessSettings,
  type InputLifecycleEvent,
  Harness,
  InboxDoc,
  LiveDoc,
  MemoryStorage,
  createRegistry,
  type SubmissionId,
  type TaskId,
} from '../src/exports';

export const provider = 'fixture-provider';
export const agent = { model: { provider, modelId: 'fixture' } };

export function usage(tokens = 2): AssistantMessage['usage'] {
  return {
    input: tokens / 2,
    output: tokens / 2,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: tokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function reply(text: string, extra: Partial<AssistantMessage> = {}): AssistantMessage {
  return {
    role: 'assistant',
    content: [{ type: 'text', text }],
    api: provider,
    provider,
    model: 'fixture',
    timestamp: 1,
    usage: usage(),
    stopReason: 'stop',
    ...extra,
  };
}

/** A message with a non-JSON value: committing it faults the generation task (spec §5.4). */
export function faulting(): AssistantMessage {
  return { ...reply('bad'), extra: 10n } as unknown as AssistantMessage;
}

export type Turn = (stream: AssistantMessageEventStream, options: SimpleStreamOptions | undefined) => void;

/** Scripted models: each request takes the next turn; once exhausted every request answers "ok". */
export function scriptedModels(turns: Turn[]) {
  const requests: string[][] = [];
  const models = {
    getAuth: vi.fn(),
    getModel: () => ({ id: 'fixture', provider, api: provider, contextWindow: 1_000_000, maxTokens: 256 }),
    streamSimple: (
      _model: unknown,
      request: { messages: { role: string; content: unknown }[] },
      options?: SimpleStreamOptions,
    ) => {
      requests.push(
        request.messages.flatMap((m) =>
          m.role === 'user' ? [typeof m.content === 'string' ? m.content : JSON.stringify(m.content)] : [],
        ),
      );
      const stream = createAssistantMessageEventStream();
      const turn = turns.shift();
      if (turn === undefined) stream.push({ type: 'done', reason: 'stop', message: reply('ok') });
      else turn(stream, options);
      return stream;
    },
  } as unknown as Models;
  return { models, requests };
}

export const answer =
  (message: AssistantMessage): Turn =>
  (stream) =>
    stream.push({ type: 'done', reason: 'stop', message });

export async function openHarness(
  turns: Turn[],
  settings?: HarnessSettings,
  storage = new MemoryStorage(),
  now?: () => number,
) {
  const reports: unknown[] = [];
  const lifecycle: InputLifecycleEvent[] = [];
  const { models, requests } = scriptedModels(turns);
  const harness = await Harness.open(
    storage,
    {
      models,
      onInputLifecycle: (event) => {
        lifecycle.push(event);
      },
      registry: createRegistry(),
      ...(settings === undefined ? {} : { settings }),
      ...(now === undefined ? {} : { now }),
      onReport: (report) => reports.push(report),
    },
    ctx,
  );
  const lane = await harness.root(ctx, { agent });
  return { harness, lane, storage, requests, reports, lifecycle };
}

/** Plain JSON copies of `pi.live` and `pi.inbox`. */
export async function docs(lane: Conversation) {
  return lane.commit(
    async (tx) => ({
      live: copyJson(await tx.doc(LiveDoc, lane.id)) as Record<string, unknown> & {
        run?: { runId?: string; inputs: SubmissionId[]; taskId: TaskId };
        runFailure?: { reason: string; runId?: string };
        pendingBoundary?: unknown;
      },
      inbox: copyJson(await tx.doc(InboxDoc, lane.id)) as { items: { id: number; mode: string }[] },
    }),
    ctx,
  );
}

/** The same storage across Harness instances: closing a Harness leaves it open, as a restarted host finds it. */
export function reopenable(storage: MemoryStorage): MemoryStorage {
  return new Proxy(storage, {
    get(target, key) {
      if (key === 'close') return async () => {};
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

export async function until(check: () => Promise<boolean> | boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!(await check())) {
    if (performance.now() > deadline) throw new Error('Timed out waiting for condition');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

export { ctx };
