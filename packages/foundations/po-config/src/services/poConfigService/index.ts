import { Effect, Queue, Stream } from 'effect';

import type { DeepReadonly, PoConfigContext, IPoConfigService } from '../../types/config';

function deepFreeze<TValue>(value: TValue): DeepReadonly<TValue> {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) {
    return value as DeepReadonly<TValue>;
  }
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value) as DeepReadonly<TValue>;
}

/**
 * Po configuration bound as the session's `PO_CONFIG_CONTRACT`.
 *
 * Every extension resolves the same instance, so configuration stays one read per session instead of
 * one per consumer, and the binding is withdrawn with the root generation that bound it.
 */
export class PoConfigService implements IPoConfigService {
  readonly generation: string;
  private snapshot: PoConfigContext;
  private readonly listeners = new Set<(context: PoConfigContext) => void>();

  constructor(snapshot: PoConfigContext, generation = `po-config:${crypto.randomUUID()}`) {
    this.snapshot = deepFreeze(snapshot) as PoConfigContext;
    this.generation = generation;
  }

  getSnapshot(): PoConfigContext {
    return this.snapshot;
  }

  replaceSnapshot(context: PoConfigContext): PoConfigContext {
    this.snapshot = deepFreeze(context) as PoConfigContext;
    for (const listener of this.listeners) listener(this.snapshot);
    return this.snapshot;
  }

  /** Emits the current snapshot, then every replacement. A slow reader skips straight to the latest one. */
  changes(): Stream.Stream<PoConfigContext> {
    return Stream.callback<PoConfigContext>(
      (queue) =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const listener = (context: PoConfigContext) => void Queue.offerUnsafe(queue, context);
            this.listeners.add(listener);
            listener(this.snapshot);
            return listener;
          }),
          (listener) => Effect.sync(() => this.listeners.delete(listener)),
        ),
      { bufferSize: 1, strategy: 'sliding' },
    );
  }
}
