import { ModelGatewayPatchFailure } from '../../dataTypes/ModelGatewayPatchFailure';
import type { JsonValue } from '../../schemas/json';

type Json = JsonValue;

/** A change to one JSON value: set it, append to a string, patch some keys, or patch some items. */
export type JsonPatch =
  | { readonly s: Json }
  | { readonly a: string }
  | { readonly o: Readonly<Record<string, JsonPatch | null>> }
  | { readonly l: number; readonly i: Readonly<Record<string, JsonPatch>> };

/** The gateway's own terminal event: the host refused or gave the call up. */
export const MODEL_GATEWAY_ERROR_EVENT = 'gateway_error';

const NUMBER_OPTIONS = new Set([
  'temperature',
  'maxTokens',
  'timeoutMs',
  'maxRetries',
  'maxRetryDelayMs',
  'websocketConnectTimeoutMs',
]);
const STRING_OPTIONS = new Set([
  'sessionId',
  'cacheRetention',
  'serviceTier',
  'reasoning',
  'reasoningEffort',
  'transport',
]);
const NUMBER_RECORD_OPTIONS = new Set(['thinkingBudgets', 'samplingParams']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The request options that may cross the gateway, in either direction. An allowlist, so credentials (`apiKey`,
 * `env`, `headers`), transport hooks (`fetch`, `onPayload`, `onResponse`) and anything a later Pi adds stay out.
 * The host applies it again: it is the boundary, the container's copy only keeps the wire small.
 */
export function modelGatewayOptions(options: unknown): Record<string, Json> {
  const allowed: Record<string, Json> = {};
  if (!isRecord(options)) return allowed;
  for (const [key, value] of Object.entries(options)) {
    if (NUMBER_OPTIONS.has(key) && typeof value === 'number' && Number.isFinite(value)) allowed[key] = value;
    else if (STRING_OPTIONS.has(key) && typeof value === 'string' && value.length <= 256) allowed[key] = value;
    else if (key === 'toolChoice' && (typeof value === 'string' || isRecord(value)))
      allowed[key] = JSON.parse(JSON.stringify(value)) as Json;
    else if (
      NUMBER_RECORD_OPTIONS.has(key) &&
      isRecord(value) &&
      Object.values(value).every((item) => typeof item === 'number' && Number.isFinite(item))
    )
      allowed[key] = { ...(value as Record<string, number>) };
  }
  return allowed;
}

/** UTF-8 size of a value's JSON. */
export function jsonBytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value) ?? '').length;
}

function sameJson(previous: Json | undefined, next: Json): boolean {
  return previous === next;
}

/** The smallest patch this format can express from `previous` to `next`; undefined when they are equal. */
export function diffJson(previous: Json | undefined, next: Json): JsonPatch | undefined {
  if (sameJson(previous, next)) return undefined;
  if (typeof previous === 'string' && typeof next === 'string' && next.startsWith(previous))
    return { a: next.slice(previous.length) };
  if (Array.isArray(previous) && Array.isArray(next)) {
    const items: Record<string, JsonPatch> = {};
    next.forEach((item, index) => {
      const change = index < previous.length ? diffJson(previous[index], item) : { s: item };
      if (change !== undefined) items[index] = change;
    });
    return Object.keys(items).length === 0 && previous.length === next.length
      ? undefined
      : { l: next.length, i: items };
  }
  if (isRecord(previous) && isRecord(next)) {
    const keys: Record<string, JsonPatch | null> = {};
    for (const [key, item] of Object.entries(next)) {
      const change = Object.hasOwn(previous, key) ? diffJson(previous[key], item) : { s: item };
      if (change !== undefined) keys[key] = change;
    }
    for (const key of Object.keys(previous)) if (!Object.hasOwn(next, key)) keys[key] = null;
    return Object.keys(keys).length === 0 ? undefined : { o: keys };
  }
  return { s: next };
}

/** Applies a patch, changing objects and arrays in place, and returns the new value. */
export function applyJsonPatch(target: Json | undefined, patch: JsonPatch): Json {
  if ('s' in patch) return JSON.parse(JSON.stringify(patch.s)) as Json;
  if ('a' in patch) {
    if (typeof target !== 'string')
      throw new ModelGatewayPatchFailure({ message: 'Model gateway patch appends to a value that is not text.' });
    return target + patch.a;
  }
  if ('l' in patch) {
    if (!Array.isArray(target))
      throw new ModelGatewayPatchFailure({
        message: 'Model gateway patch changes items of a value that is not a list.',
      });
    target.length = Math.min(target.length, patch.l);
    for (const [key, change] of Object.entries(patch.i)) {
      const index = Number(key);
      if (!Number.isInteger(index) || index < 0 || index >= patch.l)
        throw new ModelGatewayPatchFailure({ message: 'Model gateway patch names an item outside its list.' });
      target[index] = applyJsonPatch(target[index], change);
    }
    if (target.length !== patch.l)
      throw new ModelGatewayPatchFailure({ message: 'Model gateway patch leaves a hole in its list.' });
    return target;
  }
  if (!isRecord(target))
    throw new ModelGatewayPatchFailure({
      message: 'Model gateway patch changes keys of a value that is not an object.',
    });
  for (const [key, change] of Object.entries(patch.o)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype')
      throw new ModelGatewayPatchFailure({ message: 'Model gateway patch names a reserved key.' });
    if (change === null) delete target[key];
    else target[key] = applyJsonPatch(target[key], change);
  }
  return target;
}
