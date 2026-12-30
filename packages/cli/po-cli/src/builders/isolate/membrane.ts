import { GUARD_NAME } from './names';

/** The context realm's own intrinsics, so values the script sees are its own kind. */
export interface ScriptRealm {
  readonly Error: ErrorConstructor;
  readonly Promise: PromiseConstructor;
  readonly Object: ObjectConstructor;
  readonly Array: ArrayConstructor;
  readonly Function: FunctionConstructor;
}

export interface Membrane {
  reportUncaught(error: unknown, report: (origin: 'script' | 'host', error: unknown) => void): void;
  /** A host value as the script may see it. */
  wrap(value: unknown): unknown;
  /** A script value as the host may keep it after the run: proxies become their targets. */
  exportValue(value: unknown): unknown;
  /** Removes tracked listeners and revokes every proxy. */
  end(): void;
}

type AnyFunction = (...args: unknown[]) => unknown;

const ALWAYS_HIDDEN: readonly PropertyKey[] = ['constructor', '__proto__', 'prototype'];
const REMOVER_FOR: Readonly<Record<string, string>> = {
  on: 'off',
  once: 'off',
  addListener: 'removeListener',
  prependListener: 'removeListener',
  prependOnceListener: 'removeListener',
  addEventListener: 'removeEventListener',
};
const GUARD_CALLS = new RegExp(`${GUARD_NAME}\\(\\)[;,]`, 'gu');
const EXPORT_DEPTH = 6;

function isObjectLike(value: unknown): value is object {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function messageOf(error: unknown): string {
  if (isObjectLike(error) && 'message' in error) return String((error as { message: unknown }).message);
  return String(error);
}

/**
 * Wraps live host objects for a script so callbacks cannot crash the process, listeners and
 * proxies end with the run, and the obvious prototype climbs are hidden. Hardening, not a boundary.
 */
export function createMembrane(
  realm: ScriptRealm,
  options: { readonly deny?: readonly string[]; readonly onDiagnostic?: (message: string) => void } = {},
): Membrane {
  const hidden = new Set<PropertyKey>([...ALWAYS_HIDDEN, ...(options.deny ?? [])]);
  const proxyOf = new WeakMap<object, object>();
  const targetOf = new WeakMap<object, object>();
  const callbackOf = new WeakMap<object, AnyFunction>();
  const revokers: (() => void)[] = [];
  const subscriptions: { target: object; remover: string; event: unknown; listener: unknown }[] = [];
  let ended = false;

  const report = (message: string): void => options.onDiagnostic?.(message);
  const isScriptValue = (value: object): boolean => value instanceof realm.Object;

  const hostErrors = new WeakMap<object, unknown>();
  const reportUncaught: Membrane['reportUncaught'] = (error, report) => {
    if (isObjectLike(error) && hostErrors.has(error)) report('host', hostErrors.get(error));
    else if (error instanceof realm.Error) report('script', error);
  };
  const toScriptError = (error: unknown): Error => {
    const scriptError = new realm.Error(messageOf(error));
    if (isObjectLike(error)) {
      if ('name' in error && typeof error.name === 'string') scriptError.name = error.name;
      for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(error))) {
        if (hidden.has(key) || key === 'name' || key === 'message' || key === 'stack') continue;
        if (descriptor.enumerable && 'value' in descriptor) {
          Object.defineProperty(scriptError, key, {
            value: wrap(descriptor.value),
            enumerable: true,
            configurable: true,
            writable: true,
          });
        }
      }
    }
    hostErrors.set(scriptError, error);
    return scriptError;
  };

  const safeCallback = (callback: AnyFunction): AnyFunction => {
    const existing = callbackOf.get(callback);
    if (existing) return existing;
    const safe = function (this: unknown, ...args: unknown[]): unknown {
      if (ended) return undefined;
      try {
        const result = Reflect.apply(callback, wrap(this), args.map(wrap));
        if (isObjectLike(result) && typeof (result as { then?: unknown }).then === 'function') {
          return Promise.resolve(result).then(unwrap, (error: unknown) => {
            report(`A callback passed to a live object rejected: ${messageOf(error)}`);
            return undefined;
          });
        }
        return unwrap(result);
      } catch (error) {
        report(`A callback passed to a live object threw: ${messageOf(error)}`);
        return undefined;
      }
    };
    // Playwright serialises functions for the page; send the script's source without guard calls.
    Object.defineProperty(safe, 'toString', {
      value: () => Function.prototype.toString.call(callback).replace(GUARD_CALLS, ''),
    });
    callbackOf.set(callback, safe);
    return safe;
  };

  function unwrap(value: unknown, depth = 0): unknown {
    if (!isObjectLike(value)) return value;
    const target = targetOf.get(value);
    if (target) return target;
    if (typeof value === 'function') return isScriptValue(value) ? safeCallback(value as AnyFunction) : value;
    if (depth > 2 || !isScriptValue(value)) return value;
    if (Array.isArray(value)) return value.map((item) => unwrap(item, depth + 1));
    if (Object.getPrototypeOf(value) !== realm.Object.prototype) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unwrap(item, depth + 1)]));
  }

  const subscriber = (target: object, method: AnyFunction, remover: string): AnyFunction => {
    return (...args: unknown[]) => {
      const hostArgs = args.map((argument) => unwrap(argument));
      const result = Reflect.apply(method, target, hostArgs);
      const listener = hostArgs.find((argument) => typeof argument === 'function');
      if (listener) subscriptions.push({ target, remover, event: hostArgs[0], listener });
      return result;
    };
  };

  function makeProxy(target: object): object {
    // A bound constructor has no nonconfigurable prototype, so hidden prototype properties stay hidden.
    const shadow = typeof target === 'function' ? function () {}.bind(undefined) : Object.create(null);
    const { proxy, revoke } = Proxy.revocable(shadow as object, {
      get: (_shadow, key) => {
        if (hidden.has(key)) return undefined;
        let value: unknown;
        try {
          value = Reflect.get(target, key, target);
        } catch (error) {
          throw toScriptError(error);
        }
        if (typeof value === 'function' && typeof key === 'string' && key in REMOVER_FOR) {
          return wrap(subscriber(target, value as AnyFunction, REMOVER_FOR[key] as string));
        }
        return wrap(value);
      },
      set: (_shadow, key, value) => !hidden.has(key) && Reflect.set(target, key, unwrap(value), target),
      has: (_shadow, key) => !hidden.has(key) && Reflect.has(target, key),
      ownKeys: () => Reflect.ownKeys(target).filter((key) => !hidden.has(key)),
      getOwnPropertyDescriptor: (_shadow, key) => {
        if (hidden.has(key)) return undefined;
        const descriptor = Reflect.getOwnPropertyDescriptor(target, key);
        if (!descriptor) return undefined;
        return {
          configurable: true,
          enumerable: descriptor.enumerable ?? false,
          writable: true,
          value: wrap(Reflect.get(target, key, target)),
        };
      },
      defineProperty: () => false,
      deleteProperty: (_shadow, key) => !hidden.has(key) && Reflect.deleteProperty(target, key),
      getPrototypeOf: () => null,
      setPrototypeOf: () => false,
      preventExtensions: () => false,
      construct: (_shadow, args: unknown[]) => {
        if (ended) throw new realm.Error('This object is no longer available; the exec run ended.');
        try {
          // ponytail: subclassing and cross-realm instanceof are unsupported; preserve the host constructor.
          return wrap(
            Reflect.construct(
              target as AnyFunction,
              args.map((argument) => unwrap(argument)),
            ),
          ) as object;
        } catch (error) {
          throw toScriptError(error);
        }
      },
      apply: (_shadow, thisArg, args: unknown[]) => {
        if (ended) throw new realm.Error('This object is no longer available; the exec run ended.');
        try {
          return wrap(
            Reflect.apply(
              target as AnyFunction,
              unwrap(thisArg),
              args.map((argument) => unwrap(argument)),
            ),
          );
        } catch (error) {
          throw toScriptError(error);
        }
      },
    });
    revokers.push(revoke);
    proxyOf.set(target, proxy);
    targetOf.set(proxy, target);
    return proxy;
  }

  function wrap(value: unknown): unknown {
    if (!isObjectLike(value)) return value;
    if (targetOf.has(value) || isScriptValue(value)) return value;
    const existing = proxyOf.get(value);
    if (existing) return existing;
    if (value instanceof Promise) {
      const scriptPromise = new realm.Promise((resolve, reject) => {
        value.then(
          (settled: unknown) => resolve(wrap(settled)),
          (error: unknown) => reject(toScriptError(error)),
        );
      });
      // An unawaited rejection stays visible to `await`, but never reaches the process handler.
      scriptPromise.catch(() => undefined);
      return scriptPromise;
    }
    if (Array.isArray(value)) return realm.Array.from(value, (item: unknown) => wrap(item));
    return makeProxy(value);
  }

  const exportValue = (value: unknown, depth = 0): unknown => {
    if (!isObjectLike(value)) return value;
    const target = targetOf.get(value);
    if (target) return target;
    if (depth >= EXPORT_DEPTH || !isScriptValue(value)) return value;
    if (Array.isArray(value)) return value.map((item) => exportValue(item, depth + 1));
    if (value instanceof realm.Error) return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, exportValue(item, depth + 1)]));
  };

  const end = (): void => {
    if (ended) return;
    ended = true;
    for (const { target, remover, event, listener } of subscriptions.reverse()) {
      try {
        const remove = Reflect.get(target, remover, target);
        if (typeof remove === 'function') Reflect.apply(remove, target, [event, listener]);
      } catch (error) {
        report(`Could not remove a listener the script added: ${messageOf(error)}`);
      }
    }
    for (const revoke of revokers) revoke();
  };

  return { wrap, exportValue, reportUncaught, end };
}
