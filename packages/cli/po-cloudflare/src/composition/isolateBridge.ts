import type { PoIsolateErrorKind, PoIsolateRequest, PoIsolateResult } from '@agimon-ai/po-core/platform';

/** Cap on each JSON crossing: call arguments, call results and the script result. */
export const MAX_JSON_BYTES = 1024 * 1024;
export const byteLength = (text: string) => new TextEncoder().encode(text).length;

/** A global's shape as the guest rebuilds it: a host function id, or an object of shapes. */
export type Shape = number | { readonly [key: string]: Shape };
type HostFunction = (...args: unknown[]) => unknown;

export interface GuestError {
  readonly name: string;
  readonly message: string;
  readonly stack?: string;
  /** Bounded JSON for own enumerable data properties, never live host values. */
  readonly metadata?: string;
}

export function failure(
  kind: PoIsolateErrorKind,
  name: string,
  message: string,
  extra?: { line?: number; stack?: string },
) {
  return { ok: false, error: { kind, name, message, ...extra } } as const satisfies PoIsolateResult;
}

export const UNAVAILABLE = failure(
  'error',
  'Unavailable',
  'The JavaScript sandbox could not start. No script ran. Try a direct tool if available or retry once.',
);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

/** Flattens the globals into host functions plus the shapes the guest rebuilds, or names the first refused one. */
function describeGlobals(globals: PoIsolateRequest['globals']) {
  const functions: HostFunction[] = [];
  const shapeOf = (value: unknown): Shape | undefined => {
    if (typeof value === 'function') return functions.push(value as HostFunction) - 1;
    if (!isPlainObject(value)) return undefined;
    const shape: Record<string, Shape> = {};
    for (const [key, member] of Object.entries(value)) {
      const memberShape = shapeOf(member);
      if (memberShape === undefined) return undefined;
      shape[key] = memberShape;
    }
    return shape;
  };
  const shapes: Record<string, Shape> = {};
  for (const [name, value] of Object.entries(globals)) {
    const shape = shapeOf(value);
    if (shape === undefined)
      return failure(
        'error',
        'TypeError',
        `Global "${name}" is not a JSON function; live objects are not available on this host`,
      );
    shapes[name] = shape;
  }
  return { functions, shapes } as const;
}

export function toHostError(error: unknown): GuestError {
  if (!(error instanceof Error)) return { name: 'Error', message: String(error) };
  try {
    const properties = Object.entries(Object.getOwnPropertyDescriptors(error))
      .filter(
        ([key, descriptor]) =>
          descriptor.enumerable &&
          'value' in descriptor &&
          !['name', 'message', 'stack', 'constructor', '__proto__', 'prototype'].includes(key),
      )
      .map(([key, descriptor]) => [key, descriptor.value]);
    const metadata = JSON.stringify(Object.fromEntries(properties), hostReplacer);
    if (byteLength(metadata) > MAX_JSON_BYTES)
      return { name: 'RangeError', message: 'Host error metadata exceeds 1 MiB as JSON' };
    return { name: error.name, message: error.message, metadata };
  } catch (metadataError) {
    return { name: 'TypeError', message: `Host error metadata is not JSON-serializable: ${String(metadataError)}` };
  }
}

function hostReplacer(_key: string, value: unknown): unknown {
  const type = typeof value;
  if (type === 'function' || type === 'symbol' || type === 'bigint')
    throw new TypeError(`A ${type} is not JSON-serializable`);
  return value;
}

export interface IsolateBridge {
  readonly shapes: Record<string, Shape>;
  invoke(
    id: number,
    args: string,
  ): Promise<{ json?: string; error?: never } | { error: GuestError; original: unknown }>;
}

/** Only run-local function indexes and bounded JSON cross the sandbox boundary. */
export function bindGlobals(request: PoIsolateRequest) {
  const globals = describeGlobals(request.globals);
  if ('ok' in globals) return globals;
  const bridge: IsolateBridge = {
    shapes: globals.shapes,
    async invoke(id, args) {
      try {
        if (!Number.isSafeInteger(id) || id < 0 || id >= globals.functions.length)
          throw new TypeError('Unknown host function');
        if (byteLength(args) > MAX_JSON_BYTES) throw new RangeError('Host call arguments exceed 1 MiB as JSON');
        const fn = globals.functions[id]!;
        const value = await fn(...(JSON.parse(args) as unknown[]));
        const json = value === undefined ? undefined : JSON.stringify(value, hostReplacer);
        if (json !== undefined && byteLength(json) > MAX_JSON_BYTES)
          throw new RangeError('Host call result exceeds 1 MiB as JSON');
        return { json };
      } catch (original) {
        return { error: toHostError(original), original };
      }
    },
  };
  return bridge;
}
