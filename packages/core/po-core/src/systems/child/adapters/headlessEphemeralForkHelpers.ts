import type { ContextView, Conversation, Cursor, EntryId, EntryRecord, ToolRegistration } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT, type Context } from '@agimon-ai/po-contract/context';
import type { JsonValue } from '@agimon-ai/po-contract/json';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';
import type { AssistantMessage, Message, Model, Models, ThinkingLevel, Usage } from '@earendil-works/pi-ai';

import type { DirectHarnessRuntime } from '../../../types/server/directHarnessRuntime';
import type { EphemeralForkModelSelection, EphemeralForkOptions } from '../types/ephemeralFork';

export type DirectHarnessTool = Parameters<DirectHarnessRuntime['replaceTools']>[0][number];
export type DirectHarnessBeforeTool = NonNullable<EphemeralForkOptions['beforeTool']>;

const ESTIMATED_CHARS_PER_TOKEN = 4;
const ENTRY_PAGE_SIZE = 500;

export function detachMessage<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return JSON.parse(JSON.stringify(value)) as T;
  }
}

export function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (
      block &&
      typeof block === 'object' &&
      (block as { type?: unknown }).type === 'text' &&
      typeof (block as { text?: unknown }).text === 'string'
    ) {
      parts.push((block as { text: string }).text);
    }
  }
  return parts.join('');
}

export function extractSystemPromptPrefix(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role !== 'system') continue;
    const record = message as { content?: unknown; sections?: Record<string, unknown> };
    const text = extractTextFromContent(record.content);
    if (text.trim().length > 0) parts.push(text);
    if (record.sections && typeof record.sections === 'object') {
      for (const value of Object.values(record.sections)) {
        if (typeof value === 'string' && value.trim().length > 0) parts.push(value);
      }
    }
  }
  return parts.join('\n\n');
}

export function hasToolCalls(message: AssistantMessage): boolean {
  return Array.isArray(message.content) && message.content.some((block) => block.type === 'toolCall');
}

export function estimateMessageTokens(messages: readonly Message[], systemPrompt: string): number {
  let chars = systemPrompt.length;
  for (const message of messages) {
    try {
      chars += JSON.stringify(message).length;
    } catch {
      chars += 256;
    }
  }
  return Math.ceil(chars / ESTIMATED_CHARS_PER_TOKEN);
}

export function hasZeroUsage(usage: Usage | undefined): boolean {
  if (!usage) return true;
  return usage.totalTokens === 0 && usage.input === 0 && usage.output === 0 && usage.cost.total === 0;
}

export function lookupModel(models: Models, provider: string, modelId: string): Model<string> | undefined {
  const registry = models as Models & { getModel?: (p: string, id: string) => Model<string> | undefined };
  if (typeof registry.getModel === 'function') return registry.getModel(provider, modelId);
  return undefined;
}

export function toThinkingLevel(value: string | undefined): ThinkingLevel | undefined {
  switch (value) {
    case 'minimal':
    case 'low':
    case 'medium':
    case 'high':
    case 'xhigh':
    case 'max':
      return value;
    default:
      return undefined;
  }
}

export async function resolveParentModel(
  runtime: DirectHarnessRuntime,
  override: EphemeralForkModelSelection | undefined,
): Promise<{ provider: string; modelId: string; thinkingLevel?: ThinkingLevel }> {
  if (override) {
    const thinkingLevel = toThinkingLevel(override.thinkingLevel);
    return {
      provider: override.provider,
      modelId: override.id,
      ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    };
  }
  const state = await runtime.readState();
  const model = state.model as { provider?: unknown; id?: unknown; modelId?: unknown } | undefined;
  const provider = typeof model?.provider === 'string' ? model.provider : undefined;
  const modelId =
    typeof model?.id === 'string' ? model.id : typeof model?.modelId === 'string' ? model.modelId : undefined;
  if (!provider || !modelId) {
    throw new Error('Cannot open ephemeral fork: parent session has no active model');
  }
  const thinkingLevel = toThinkingLevel(typeof state.thinkingLevel === 'string' ? state.thinkingLevel : undefined);
  return { provider, modelId, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) };
}

export async function latestEntryId(lane: Conversation): Promise<EntryId> {
  const page = await lane.entries({ order: 'descending' }, 1, undefined, BACKGROUND_CONTEXT);
  return page.items[0]?.id ?? (0 as EntryId);
}

export async function collectEntriesAfter(
  lane: Conversation,
  afterEntryId: EntryId,
  context: Context,
): Promise<EntryRecord[]> {
  const collected: EntryRecord[] = [];
  const minEntryId = (afterEntryId + 1) as EntryId;
  let cursor: Cursor | undefined;
  do {
    const page = await lane.entries({ order: 'ascending', minEntryId }, ENTRY_PAGE_SIZE, cursor, context);
    for (const entry of page.items) {
      if (entry.id > afterEntryId) collected.push(entry);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return collected;
}

export function makeTurnLimitErrorStream(model: Model<string>, maxTurns: number) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = {
    role: 'assistant',
    content: [],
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
    stopReason: 'error',
    errorMessage: `Ephemeral fork exceeded maxTurns (${maxTurns})`,
    timestamp: Date.now(),
  };
  queueMicrotask(() => {
    stream.push({ type: 'error', reason: 'error', error: message });
  });
  return stream;
}

export function wrapPrivateModels(
  base: Models,
  options: {
    readonly maxTurns: number;
    readonly getTurnsUsed: () => number;
    readonly onProviderTurn: () => void;
    readonly onCompactionUsage: (usage: Usage) => Promise<void>;
  },
): Models {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'streamSimple' && typeof target.streamSimple === 'function') {
        return (model: Model<string>, context: unknown, callOptions?: unknown) => {
          if (options.getTurnsUsed() >= options.maxTurns) {
            return makeTurnLimitErrorStream(model, options.maxTurns);
          }
          options.onProviderTurn();
          return (target.streamSimple as (...args: unknown[]) => unknown).call(target, model, context, callOptions);
        };
      }
      if (prop === 'completeSimple' && typeof target.completeSimple === 'function') {
        return async (model: Model<string>, context: unknown, callOptions?: unknown) => {
          const message = (await (target.completeSimple as (...args: unknown[]) => Promise<AssistantMessage>).call(
            target,
            model,
            context,
            callOptions,
          )) as AssistantMessage;
          if (message?.usage && !hasZeroUsage(message.usage)) {
            await options.onCompactionUsage(message.usage).catch(() => undefined);
          }
          return message;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

export function collectSeedableEntries(view: ContextView): { kind: string; model: Message[] }[] {
  const seeded: { kind: string; model: Message[] }[] = [];
  for (let i = 0; i < view.entries.length; i++) {
    const entry = view.entries[i] as EntryRecord;
    const contributed = view.contributions[i];
    if (!contributed || contributed.length === 0) continue;
    // Skip raw pi.system entries; the parent committed system prompt prefix is registered as the fork's section.
    const nonSystem = contributed.filter((message) => message.role !== 'system');
    if (nonSystem.length === 0) continue;
    seeded.push({
      kind: entry.kind,
      model: nonSystem.map((message) => detachMessage(message)),
    });
  }
  return seeded;
}

export function wrapTool(
  tool: DirectHarnessTool,
  beforeTool: DirectHarnessBeforeTool | undefined,
  isAuthorized: () => boolean | Promise<boolean>,
): ToolRegistration {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters as object,
    async execute(args: Record<string, unknown>, api: { readonly callId?: string }, ctx?: Context) {
      const callContext = ctx ?? BACKGROUND_CONTEXT;
      if (!(await isAuthorized())) {
        throw new Error('Ephemeral fork authority revoked before tool execution');
      }
      const callId = api?.callId ?? '';
      let effectiveArgs = args;
      if (beforeTool) {
        const decision = await beforeTool(
          {
            toolCallId: callId,
            toolName: tool.name,
            args: args as Record<string, JsonValue>,
          },
          callContext,
        );
        if (decision?.block) {
          throw new Error(decision.block.reason || `Tool ${tool.name} is blocked in ephemeral fork`);
        }
        if (decision?.args !== undefined) effectiveArgs = decision.args;
      }
      const memos = new Map<string, JsonValue | undefined>();
      const result = await tool.execute(
        callId,
        effectiveArgs,
        () => undefined,
        undefined as never,
        {
          invocationId: callId,
          operationId: callId,
          turnId: callId,
          getMemo: async (name) => memos.get(name),
          setMemo: async (name, value) => {
            memos.set(name, value);
          },
        },
        callContext,
      );
      return {
        output: result.content,
        ...(result.isError === undefined ? {} : { isError: result.isError }),
        ...(result.details === undefined ? {} : { details: result.details as JsonValue }),
      };
    },
  } as ToolRegistration;
}
