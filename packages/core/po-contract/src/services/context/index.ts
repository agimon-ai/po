import { Effect, Fiber, Option, Scope, type Tracer } from 'effect';

export { abortFrom, abortOrigin } from './abortOrigin';
export {
  type PoTraceContext,
  spanFromTraceContext,
  spanTraceContext,
  type TraceCarrier,
  validatedTraceContext,
} from './traceContext';

/** Typed identity for one value carried by a {@link Context}. */
export interface ContextKey<T> {
  readonly token: symbol;
  /** Type-only marker that prevents keys with different value types from being interchangeable. */
  readonly valueType?: (value: T) => T;
}

/** Immutable invocation-scoped values passed explicitly through operations. */
export interface Context {
  readonly abortSignal: AbortSignal | undefined;
  readonly span?: Tracer.AnySpan | undefined;
  value<T>(key: ContextKey<T>): T | undefined;
  toString(): string;
}

const ABORT_SIGNAL_CONTEXT_KEY: ContextKey<AbortSignal | undefined> = Object.freeze({
  token: Symbol.for('po/context/abortSignal'),
});

const SPAN_CONTEXT_KEY: ContextKey<Tracer.AnySpan> = Object.freeze({
  token: Symbol.for('po/context/span'),
});

abstract class BaseContext implements Context {
  abstract value<T>(key: ContextKey<T>): T | undefined;
  abstract toString(): string;

  get abortSignal(): AbortSignal | undefined {
    return this.value(ABORT_SIGNAL_CONTEXT_KEY);
  }

  get span(): Tracer.AnySpan | undefined {
    return this.value(SPAN_CONTEXT_KEY);
  }
}

class EmptyContext extends BaseContext {
  readonly #name: string;

  constructor(name: string) {
    super();
    this.#name = name;
  }

  value<T>(_key: ContextKey<T>): T | undefined {
    return undefined;
  }

  toString(): string {
    return this.#name;
  }
}

class ContextValue<T> extends BaseContext {
  readonly #parent: Context;
  readonly #key: ContextKey<T>;
  readonly #value: T;

  constructor(parent: Context, key: ContextKey<T>, value: T) {
    super();
    this.#parent = parent;
    this.#key = key;
    this.#value = value;
  }

  value<Value>(key: ContextKey<Value>): Value | undefined {
    if (key.token === this.#key.token) return this.#value as unknown as Value;
    return this.#parent.value(key);
  }

  toString(): string {
    return `${String(this.#parent)}.WithValue(${this.#key.token.description ?? 'anonymous'})`;
  }
}

export const BACKGROUND_CONTEXT: Context = new EmptyContext('[Context BACKGROUND_CONTEXT]');
export const TODO_CONTEXT: Context = new EmptyContext('[Context TODO_CONTEXT]');

export function createContextKey<T>(description: string): ContextKey<T> {
  return Object.freeze({ token: Symbol.for(`po/context/key/${description}`) });
}

/** Derive a context containing one additional or replaced value. */
export function withContextValue<T>(key: ContextKey<T>, value: T, parent: Context): Context {
  return new ContextValue(parent, key, value);
}

/** Derive an explicit native parent without changing cancellation or application values. */
export function withSpan(span: Tracer.AnySpan, context: Context): Context {
  return withContextValue(SPAN_CONTEXT_KEY, span, context);
}

/**
 * Derive a context cancelled by either the parent signal or the supplied signal.
 * The parent context remains unchanged.
 */
export function withAbortSignal(signal: AbortSignal, context: Context): Context {
  const parentSignal = context.abortSignal;
  const combined = parentSignal === undefined ? signal : AbortSignal.any([parentSignal, signal]);
  return withContextValue(ABORT_SIGNAL_CONTEXT_KEY, combined, context);
}

/** Derive a context retaining all values except caller cancellation. Intended for mandatory cleanup only. */
export function withoutAbortSignal(context: Context): Context {
  return withContextValue(ABORT_SIGNAL_CONTEXT_KEY, undefined, context);
}

/** Derive an independently cancellable child context. */
export function withCancel(context: Context): {
  readonly context: Context;
  readonly cancel: (reason?: unknown) => void;
} {
  const controller = new AbortController();
  return {
    context: withAbortSignal(controller.signal, context),
    cancel: (reason?: unknown) => controller.abort(reason),
  };
}

/**
 * Observe a promise until it settles or the invocation is cancelled.
 * Cancellation rejects only this waiter; it does not cancel the underlying promise.
 */
export function awaitWithContext<T>(promise: Promise<T>, context: Context): Promise<T> {
  const signal = context.abortSignal;
  if (signal === undefined) return promise;
  if (signal.aborted) {
    // Its rejection is observed as on the other path: work abandoned before it settled crashes nothing.
    void promise.catch(() => {});
    return Promise.reject(abortError(signal));
  }
  return Effect.runPromise(
    Effect.callback<T, unknown>((resume) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        resume(Effect.fail(abortError(signal)));
      };
      signal.addEventListener('abort', onAbort, { once: true });
      void promise.then(
        (value) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resume(Effect.succeed(value));
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          signal.removeEventListener('abort', onAbort);
          resume(Effect.fail(error));
        },
      );
      return Effect.sync(() => {
        signal.removeEventListener('abort', onAbort);
      });
    }),
  );
}

/** Bridge an AbortSignal to an Effect fiber; returns a cleanup callback that detaches the listener. */
export function abortSignalToFiber(signal: AbortSignal | undefined, fiber: Fiber.Fiber<unknown, unknown>): () => void {
  if (signal === undefined) return () => {};
  const interrupt = (): void => {
    Effect.runFork(Fiber.interrupt(fiber));
  };
  if (signal.aborted) {
    interrupt();
    return () => {};
  }
  signal.addEventListener('abort', interrupt, { once: true });
  return () => {
    signal.removeEventListener('abort', interrupt);
  };
}

/** Create a Context whose abortSignal aborts automatically when the enclosing Effect Scope closes. */
export function contextFromScope(parent: Context = BACKGROUND_CONTEXT): Effect.Effect<Context, never, Scope.Scope> {
  return Effect.gen(function* () {
    const scope = yield* Scope.Scope;
    const span = Option.getOrUndefined(yield* Effect.option(Effect.currentParentSpan));
    const { context, cancel } = withCancel(span === undefined ? parent : withSpan(span, parent));
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => {
        cancel(new DOMException('The scope was closed', 'AbortError'));
      }),
    );
    return context;
  });
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new DOMException('The operation was aborted', 'AbortError');
}
