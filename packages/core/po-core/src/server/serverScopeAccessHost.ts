import { Data, Effect } from 'effect';

import type { PoServerScopeService } from '../schemas/serverScope';

class HostGrantExpired extends Data.TaggedError('HostGrantExpired')<{ message: string }> {}

// Native handles may use prototype methods and private state. Only expose their contract surface.
const handles = new Map<string, string[]>([
  ['localFile', ['stat', 'read', 'close']],
  ['open', ['stat', 'read', 'close', 'writeFile', 'truncate']],
  ['spawnProcess', ['stdout', 'stderr', 'kill', 'once']],
  [
    'spawnExtendedProcess',
    [
      'pid',
      'connected',
      'killed',
      'exitCode',
      'signalCode',
      'stdin',
      'stdout',
      'stderr',
      'kill',
      'unref',
      'unrefChannel',
      'disconnect',
      'send',
      'on',
      'once',
      'off',
    ],
  ],
  ['extendedStdin', ['write', 'end', 'on', 'once', 'off', 'destroy']],
  ['extendedStream', ['on', 'once', 'off', 'resume', 'destroy']],
  ['stdout', ['on']],
  ['stderr', ['on']],
  ['create', ['run', 'current']],
  ['ecdh', ['publicKey', 'computeSecret']],
  ['start', ['send', 'postMessage']],
  ['connectSocket', ['incoming', 'write']],
  ['http2Connect', ['request']],
  ['eventLoopDelay', ['max', 'mean', 'percentile', 'reset']],
  ['createCipheriv', ['update', 'final', 'getAuthTag']],
  ['createDecipheriv', ['setAuthTag', 'update', 'final']],
  ['createECDH', ['generateKeys', 'getPublicKey', 'computeSecret']],
  ['createHash', ['update', 'digest']],
  ['createPublicKey', ['type', 'asymmetricKeyType', 'asymmetricKeyDetails', 'export']],
]);
const effects = new Set(['start', 'createHttpServer', 'connectSocket', 'http2Connect', 'eventLoopDelay']);

export function guardHostCapability(
  raw: unknown,
  active: () => boolean,
  grants: WeakSet<object>,
  observeSpawn?: (handle: unknown) => void,
): unknown {
  const expired = () => new HostGrantExpired({ message: 'Service access expired.' });
  let listeners: WeakMap<object, Map<unknown, WeakMap<object, (...values: unknown[]) => void>>> | undefined;
  let rawHandles: WeakMap<object, unknown> | undefined;
  function check() {
    if (!active()) throw expired();
  }
  function protect<T extends object>(value: T): T {
    grants.add(value);
    return value;
  }
  function stream(source: AsyncIterable<unknown>) {
    return protect({
      [Symbol.asyncIterator]: protect(async function* () {
        check();
        for await (const item of source) {
          check();
          yield item;
          check();
        }
      }),
    });
  }
  function project(source: unknown, kind = ''): unknown {
    if (!source || typeof source !== 'object') return source;
    const service = source;
    const grant: Record<string, unknown> = {};
    // Bind each original method to this projection's dispatcher, never to a caller-supplied receiver.
    const invoke = (key: string, field: Function, ...args: unknown[]) => {
      // A saved Effect may run repeatedly, including after its generation retires.
      if (effects.has(key) || (kind === 'start' && key === 'send'))
        return protect(
          Effect.suspend(() => {
            if (!active()) return Effect.fail(expired());
            const effect = Reflect.apply(field, service, args) as Effect.Effect<unknown, Error>;
            return Effect.flatMap(effect, (value) =>
              active() ? Effect.succeed(deliver(key, value)) : Effect.fail(expired()),
            );
          }),
        );
      if (key === 'close' && !args.length) return Reflect.apply(field, service, []) as unknown;
      check();
      if (kind === 'spawnExtendedProcess' && key === 'send') {
        if (args.length > 1 && args[1] !== undefined && typeof args[1] !== 'function') {
          throw new TypeError('Extended process send callback must be a function.');
        }
        const sendCallback = typeof args[1] === 'function' ? args[1] : undefined;
        const sendArgs = sendCallback
          ? [
              args[0],
              (...values: unknown[]) => {
                if (active()) sendCallback(...values);
              },
            ]
          : args.length === 0
            ? []
            : [args[0]];
        return deliver(key, Reflect.apply(field, service, sendArgs));
      }
      // Never pass a native EventEmitter as the receiver of a package callback.
      const callback = args[1];
      if ((key === 'on' || key === 'once' || key === 'onSignal') && typeof callback === 'function') {
        const wrapped = (...values: unknown[]) => {
          if (active()) callback(...values);
        };
        if (key === 'on' || key === 'once') {
          listeners ??= new WeakMap();
          let byEvent = listeners.get(service);
          if (!byEvent) {
            byEvent = new Map();
            listeners.set(service, byEvent);
          }
          let byCallback = byEvent.get(args[0]);
          if (!byCallback) {
            byCallback = new WeakMap();
            byEvent.set(args[0], byCallback);
          }
          byCallback.set(callback, wrapped);
        }
        args[1] = wrapped;
      }
      if (key === 'off' && typeof callback === 'function') {
        const wrapped = listeners?.get(service)?.get(args[0])?.get(callback);
        if (wrapped) args[1] = wrapped;
      }
      if (key === 'importLocal' && typeof callback === 'function')
        args[1] = (exports: unknown) => {
          check();
          return callback(exports) as unknown;
        };
      if (key === 'verify' && args[2] && typeof args[2] === 'object' && rawHandles?.has(args[2]))
        args[2] = rawHandles.get(args[2]);
      if (key === 'signEnvelopeBytes' && args[0] && typeof args[0] === 'object' && rawHandles?.has(args[0]))
        args[0] = rawHandles.get(args[0]);
      const result: unknown = Reflect.apply(field, service, args);
      if (key === 'open' && result instanceof Promise)
        return result.then(async (handle: { close(): Promise<void> }) => {
          if (!active()) {
            await handle.close();
            throw expired();
          }
          return deliver(key, handle);
        });
      return result instanceof Promise ? result.then((value) => deliver(key, value)) : deliver(key, result);
    };
    for (const key of handles.get(kind) ?? Object.keys(service)) {
      if (!(key in service)) continue;
      if (
        key === 'max' ||
        key === 'mean' ||
        key === 'ppid' ||
        (kind === 'spawnExtendedProcess' &&
          (key === 'pid' || key === 'connected' || key === 'killed' || key === 'exitCode' || key === 'signalCode')) ||
        (kind === 'createPublicKey' &&
          (key === 'type' || key === 'asymmetricKeyType' || key === 'asymmetricKeyDetails'))
      ) {
        Object.defineProperty(grant, key, {
          enumerable: true,
          get: protect(() => {
            check();
            return Reflect.get(service, key) as unknown;
          }),
        });
        continue;
      }
      const field: unknown = Reflect.get(service, key);
      if (
        typeof field !== 'function' &&
        kind === 'spawnExtendedProcess' &&
        (key === 'unref' || key === 'unrefChannel' || key === 'disconnect' || key === 'send')
      )
        continue;
      if (
        typeof field !== 'function' &&
        key !== 'incoming' &&
        (!field || typeof field !== 'object' || key === 'environment' || key === 'versions' || Array.isArray(field))
      ) {
        grant[key] = field;
        continue;
      }
      // Methods are already guarded. A read-only value avoids a second closure and accessor per method.
      if (typeof field === 'function') {
        Object.defineProperty(grant, key, { enumerable: true, value: protect(invoke.bind(undefined, key, field)) });
        continue;
      }
      // Nested services stay lazy and private to this grant.
      let member: unknown;
      Object.defineProperty(grant, key, {
        enumerable: true,
        get: protect(() => {
          if (member !== undefined) return member;
          check();
          member =
            key === 'incoming'
              ? stream(field as AsyncIterable<unknown>)
              : project(
                  field,
                  kind === 'spawnExtendedProcess'
                    ? key === 'stdin'
                      ? 'extendedStdin'
                      : key === 'stdout' || key === 'stderr'
                        ? 'extendedStream'
                        : key
                    : key,
                );
          return member;
        }),
      });
    }
    if (kind === 'createPublicKey') (rawHandles ??= new WeakMap()).set(grant, service);
    return protect(grant);

    // Share result handling within this grant, never across owners.
    function deliver(key: string, result: unknown): unknown {
      check();
      if (service === raw && (key === 'spawnProcess' || key === 'spawnExtendedProcess')) observeSpawn?.(result);
      if (key === 'readLines') return stream(result as AsyncIterable<unknown>);
      if (key === 'createRequire' && typeof result === 'function') {
        return protect((...args: unknown[]) => {
          check();
          return Reflect.apply(result, undefined, args) as unknown;
        });
      }
      if (result === service) return grant;
      const surface =
        key === 'open' && kind === 'localFiles'
          ? 'localFile'
          : key === 'update' && kind === 'createHash'
            ? 'createHash'
            : key === 'setAuthTag' && kind === 'createDecipheriv'
              ? 'createDecipheriv'
              : key;
      return handles.has(surface) ? project(result, surface) : result;
    }
  }
  return project(raw);
}

export function ownUntilWithdrawal(
  scope: PoServerScopeService,
  name: string,
  active: () => boolean,
  own: PoServerScopeService['own'],
): PoServerScopeService['own'] {
  return (dispose) => {
    // Drain on withdrawal even without an unload. Generation cleanup awaits the same result.
    let draining: Promise<void> | undefined;
    const close = () => (draining ??= Promise.resolve(dispose()));
    own(close);
    own(
      scope.follow({ name, scope: 'host' }, () => {
        return active() ? () => void close().catch(() => undefined) : undefined;
      }),
    );
  };
}

// Host Voice manages multiple sessions. Session Voice can only act for the served session,
// including any Desktop target retained for later host-owned retries. Check the dispatched copy.
export function sessionMediaTarget(input: unknown, sessionId: string | null): unknown {
  if (sessionId && input === sessionId) return input;
  if (sessionId && input && typeof input === 'object') {
    const target = { ...input };
    if ('sessionId' in target && target.sessionId === sessionId) {
      if (!('desktopTarget' in target) || target.desktopTarget === undefined) return target;
      if (target.desktopTarget && typeof target.desktopTarget === 'object') {
        const desktopTarget = { ...target.desktopTarget };
        if ('sessionId' in desktopTarget && desktopTarget.sessionId === sessionId) return { ...target, desktopTarget };
      }
    }
  }
  throw new Error('Unauthorized media session.');
}
