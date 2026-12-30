import { Effect, Stream } from 'effect';

import type { ProviderError } from '../../dataTypes/ProviderError';
import type {
  SharedModelCall,
  SharedModelEntry,
  SharedModelEvent,
  SharedModelProvider,
} from '../../schemas/sharedModels';

export interface PoProviderDefinition {
  readonly id: string;
  readonly name: string;
  readonly models: readonly SharedModelEntry[];
  /** Wire events up to a terminal `done` or `error`; a failure ends the call as one `error` event. */
  stream(call: SharedModelCall): Stream.Stream<SharedModelEvent, ProviderError>;
}

const isTerminal = (event: SharedModelEvent): boolean => event.type === 'done' || event.type === 'error';

/** Completes once `signal` aborts, removing its listener when interrupted first. */
const abortOf = (signal: AbortSignal): Effect.Effect<void> =>
  Effect.callback<void>((resume) => {
    const onAbort = () => resume(Effect.void);
    if (signal.aborted) return onAbort();
    signal.addEventListener('abort', onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener('abort', onAbort));
  });

/** A shared provider from an Effect stream. Nothing is read after the first terminal event. */
export function definePoProvider(definition: PoProviderDefinition): SharedModelProvider {
  const { id, name, models } = definition;
  return {
    id,
    name,
    models,
    async *stream(call) {
      const source = definition.stream(call);
      // An abort interrupts the stream; the host then reports the call as `aborted`.
      const events = call.signal ? source.pipe(Stream.interruptWhen(abortOf(call.signal))) : source;
      // Leaving the loop early closes the iterator, which interrupts the stream.
      for await (const event of Stream.toAsyncIterable(events)) {
        yield event;
        if (isTerminal(event)) return;
      }
    },
  };
}
