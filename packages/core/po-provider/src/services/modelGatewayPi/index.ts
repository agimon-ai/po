import type { AssistantMessage, AssistantMessageEvent } from '@earendil-works/pi-ai';

import type { JsonValue as Json } from '../../schemas/json';
import type { ModelGatewayWireEvent } from '../../schemas/modelGateway';
import { applyJsonPatch, diffJson, type JsonPatch } from '../modelGatewayJson';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const toJson = (value: unknown): Json => JSON.parse(JSON.stringify(value)) as Json;

/**
 * Turns Pi assistant events into wire events for one stream. Every Pi event repeats the whole message so far in
 * `partial`; sent as is, a long answer costs the square of its length. The wire carries a patch from the last
 * partial instead, which for a text delta is the delta itself.
 */
export function createModelGatewayEncoder(): (event: AssistantMessageEvent) => ModelGatewayWireEvent {
  let last: Json | undefined;
  return (event) => {
    if (!('partial' in event)) return toJson(event) as ModelGatewayWireEvent;
    const { partial, ...rest } = event;
    const next = toJson(partial);
    const patch = diffJson(last, next);
    last = next;
    return {
      ...(toJson(rest) as Record<string, Json>),
      type: event.type,
      ...(patch === undefined ? {} : { p: patch }),
    };
  };
}

/**
 * Rebuilds Pi assistant events from wire events. Like a Pi provider, it keeps one partial message and changes it in
 * place, so a consumer that copies `partial` when it reads it sees what it would see in process.
 */
export function createModelGatewayDecoder(): (event: ModelGatewayWireEvent) => AssistantMessageEvent {
  let partial: Json | undefined;
  return (wire) => {
    if (wire.type === 'done' || wire.type === 'error') return wire as unknown as AssistantMessageEvent;
    const { p, ...rest } = wire as ModelGatewayWireEvent & { p?: JsonPatch };
    if (p !== undefined) partial = applyJsonPatch(partial, p);
    if (!isRecord(partial)) throw new Error('Model gateway event arrived before its message.');
    return { ...rest, partial } as unknown as AssistantMessageEvent;
  };
}

/** An assistant message for a call that ended without one: refused, cancelled or cut off. */
export function failedAssistantMessage(
  base: Partial<AssistantMessage> & Pick<AssistantMessage, 'api' | 'provider' | 'model'>,
  stopReason: 'error' | 'aborted',
  errorMessage: string,
): AssistantMessage {
  return {
    role: 'assistant',
    content: [],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    timestamp: Date.now(),
    ...base,
    stopReason,
    errorMessage,
  };
}
