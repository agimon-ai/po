import {
  type PoChildSessionHooks,
  type PoChildSessionHookBinding,
  type PoChildSessionHookRegistry,
  type PoChildSessionRequest,
} from '../../../exports/childSession';
import { type DirectHarnessRuntime } from '../../../server/directHarnessRuntime';
import { assertPackageEntryType } from '../../../services/contextProjection';

/** What child hooks may do to their lane. */
export type ChildHookRuntime = Pick<DirectHarnessRuntime, 'sessionId' | 'submitInternalMessage' | 'appendCustomEntry'>;

/** Own the hook lifetime independently of the caller's startup signal. */
export function bindChildHooks(
  request: PoChildSessionRequest,
  hooks: PoChildSessionHooks | undefined,
  readRuntime: () => ChildHookRuntime | undefined,
  signal?: AbortSignal,
): { binding?: PoChildSessionHookBinding; detachStartupSignal(): void; dispose(): Promise<void> } {
  const lifetime = new AbortController();
  const abort = () => lifetime.abort(signal?.reason);
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  const admittedRuntime = () => {
    lifetime.signal.throwIfAborted();
    const runtime = readRuntime();
    if (!runtime) throw new Error('Child hook runtime is not available.');
    return runtime;
  };
  // Copy only data. The borrowed intercom retains its owner and is never frozen.
  const { intercom, ...data } = request;
  const freeze = (value: unknown): void => {
    if (typeof value !== 'object' || value === null) return;
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  };
  const snapshot = structuredClone(data);
  freeze(snapshot);
  let binding: PoChildSessionHookBinding | undefined;
  try {
    binding = hooks?.bind({
      request: Object.freeze({ ...snapshot, ...(intercom ? { intercom } : {}) }),
      sessionId: () => readRuntime()?.sessionId,
      signal: lifetime.signal,
      async sendMessage(text, delivery) {
        await admittedRuntime().submitInternalMessage(text, delivery);
      },
      async appendCustomEntry(type, data) {
        assertPackageEntryType(type);
        await admittedRuntime().appendCustomEntry(type, data);
      },
    });
  } catch (error) {
    lifetime.abort();
    signal?.removeEventListener('abort', abort);
    throw error;
  }
  let disposal: Promise<void> | undefined;
  return {
    ...(binding ? { binding } : {}),
    detachStartupSignal: () => signal?.removeEventListener('abort', abort),
    dispose: () =>
      (disposal ??= (async () => {
        lifetime.abort();
        signal?.removeEventListener('abort', abort);
        await binding?.dispose();
      })()),
  };
}

export function createPoChildSessionHookRegistry(): PoChildSessionHookRegistry {
  const entries = new Set<PoChildSessionHooks>();
  return {
    register(hooks) {
      entries.add(hooks);
      return { dispose: () => void entries.delete(hooks) };
    },
    list: () => [...entries],
  };
}

function isActiveCancellation(error: unknown, scopeSignal: AbortSignal, contextSignal?: AbortSignal): boolean {
  return [scopeSignal, contextSignal].some(
    (signal) => signal?.aborted && (error === signal.reason || (error instanceof Error && error.name === 'AbortError')),
  );
}

/**
 * Chains child hooks into one provider. The first is the legacy single provider: its errors
 * propagate as before. Later hooks see the patched result, and their errors are reported and skipped,
 * except for active cancellation, which must stop the tool call.
 */
export function composeChildSessionHooks(
  list: readonly (PoChildSessionHooks | undefined)[],
  onError?: (message: string) => void,
): PoChildSessionHooks | undefined {
  const hooks = list.filter((entry): entry is PoChildSessionHooks => entry !== undefined);
  if (hooks.length <= 1) return hooks[0];
  const report = (error: unknown): void =>
    onError?.(`Child session hook failed: ${error instanceof Error ? error.message : String(error)}`);
  return {
    bind(scope) {
      const bindings: PoChildSessionHookBinding[] = [];
      try {
        for (const entry of hooks) bindings.push(entry.bind(scope));
      } catch (error) {
        void Promise.allSettled(bindings.map((binding) => binding.dispose()));
        throw error;
      }
      return {
        async beforeTool(event, context) {
          let args = event.args;
          let changed = false;
          for (const [index, binding] of bindings.entries()) {
            let result: Awaited<ReturnType<PoChildSessionHookBinding['beforeTool']>>;
            try {
              result = await binding.beforeTool({ ...event, args }, context);
            } catch (error) {
              if (index === 0 || isActiveCancellation(error, scope.signal, context.abortSignal)) throw error;
              report(error);
              continue;
            }
            if (result?.block) return result;
            if (result?.args) {
              args = result.args;
              changed = true;
            }
          }
          return changed ? { args } : undefined;
        },
        async afterTool(event, context) {
          let current = event;
          let patch: NonNullable<Awaited<ReturnType<PoChildSessionHookBinding['afterTool']>>> | undefined;
          for (const [index, binding] of bindings.entries()) {
            let result: Awaited<ReturnType<PoChildSessionHookBinding['afterTool']>>;
            try {
              result = await binding.afterTool(current, context);
            } catch (error) {
              if (index === 0 || isActiveCancellation(error, scope.signal, context.abortSignal)) throw error;
              report(error);
              continue;
            }
            if (!result) continue;
            const terminate = patch?.terminate === true || result.terminate === true;
            patch = { ...patch, ...result, ...(terminate ? { terminate } : {}) };
            current = {
              ...current,
              ...(result.content === undefined ? {} : { content: result.content }),
              ...(result.details === undefined ? {} : { details: result.details }),
              ...(result.isError === undefined ? {} : { isError: result.isError }),
              ...(result.usage === undefined ? {} : { usage: result.usage }),
            };
          }
          return patch;
        },
        async dispose() {
          const results = await Promise.allSettled(bindings.map((binding) => binding.dispose()));
          const failure = results.find((result) => result.status === 'rejected');
          if (failure) throw failure.reason;
        },
      };
    },
  };
}
