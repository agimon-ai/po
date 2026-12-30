import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type Models,
  type ToolCall,
  type Context,
} from '@earendil-works/pi-ai';
import { Type } from 'typebox';

/**
 * Adapter-neutral durable-turn scenarios (migration plan Phase 0 step 4). A scenario is a prompt, a model script
 * and the transcript and tool calls it must produce. Local, sandbox and cloud adapters run the same list.
 */
export const SCENARIO_MODEL: Model<Api> = {
  id: 'scenario-model',
  name: 'Scenario model',
  api: 'test-api',
  provider: 'test-provider',
  baseUrl: 'http://localhost',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 65_536,
  maxTokens: 256,
};

export type ScenarioStep = { text: string } | { toolCall: Omit<ToolCall, 'type'> };

export interface SharedScenario {
  readonly name: string;
  readonly prompt: string;
  /** One model reply per request, in order. */
  readonly script: readonly ScenarioStep[];
  readonly expected: {
    /** Arguments the recording tool saw, in order. */
    readonly calls: readonly Record<string, unknown>[];
    /** Journaled conversation roles, in order (system prompt deltas excluded). */
    readonly roles: readonly string[];
    readonly finalText: string;
  };
}

export const SHARED_SCENARIOS: readonly SharedScenario[] = [
  {
    name: 'plain turn',
    prompt: 'Say hello.',
    script: [{ text: 'hello' }],
    expected: { calls: [], roles: ['user', 'assistant'], finalText: 'hello' },
  },
  {
    name: 'one tool round',
    prompt: 'Record x.',
    script: [{ toolCall: { id: 'call-1', name: 'recording_tool', arguments: { value: 'x' } } }, { text: 'recorded' }],
    expected: {
      calls: [{ value: 'x' }],
      roles: ['user', 'assistant', 'toolResult', 'assistant'],
      finalText: 'recorded',
    },
  },
];

function reply(step: ScenarioStep): AssistantMessage {
  const toolUse = 'toolCall' in step;
  return {
    role: 'assistant',
    content: toolUse ? [{ type: 'toolCall', ...step.toolCall }] : [{ type: 'text', text: step.text }],
    api: SCENARIO_MODEL.api,
    provider: SCENARIO_MODEL.provider,
    model: SCENARIO_MODEL.id,
    timestamp: 0,
    stopReason: toolUse ? 'toolUse' : 'stop',
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

/** A model registry whose single model answers each request with the next scripted step, keeping what each request sent. */
export function scriptedModels(script: readonly ScenarioStep[]): {
  models: Models;
  requests: () => number;
  contexts: Context[];
} {
  let next = 0;
  const contexts: Context[] = [];
  const streamSimple = ((_model: Model<Api>, context: Context) => {
    contexts.push(structuredClone(context));
    const step = script[next++];
    if (step === undefined) throw new Error(`The scenario script has only ${script.length} replies.`);
    const message = reply(step);
    const stream = createAssistantMessageEventStream();
    stream.push({ type: 'start', partial: message });
    stream.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message });
    stream.end();
    return stream;
  }) as Models['streamSimple'];
  const models = {
    getModels: () => [SCENARIO_MODEL],
    getModel: (provider: string, id: string) =>
      provider === SCENARIO_MODEL.provider && id === SCENARIO_MODEL.id ? SCENARIO_MODEL : undefined,
    getAvailable: async () => [SCENARIO_MODEL],
    streamSimple,
    getAuth: async () => undefined,
  } as unknown as Models;
  return { models, requests: () => next, contexts };
}

type ToolUpdate = (partial: { content: { type: 'text'; text: string }[] }) => void;

/** A harmless Po harness tool that records each call's arguments, then runs `body` (to block, steer or fail) before answering. */
export function recordingTool(
  body?: (signal: AbortSignal | undefined, update: ToolUpdate | undefined) => Promise<unknown>,
) {
  const calls: Record<string, unknown>[] = [];
  const tool = {
    name: 'recording_tool',
    description: 'Records its input.',
    parameters: Type.Object({ value: Type.String() }),
    execute: async (
      _id: string,
      args: Record<string, unknown>,
      update?: ToolUpdate,
      _toolContext?: unknown,
      _extra?: unknown,
      context?: { abortSignal?: AbortSignal },
    ) => {
      calls.push(args);
      await body?.(context?.abortSignal, update);
      return { content: [{ type: 'text' as const, text: `recorded ${String(args.value)}` }] };
    },
  };
  return { tool, calls };
}
