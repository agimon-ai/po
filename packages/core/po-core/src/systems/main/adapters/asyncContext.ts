import type { AsyncContextCarrier, PoAsyncContextService } from '@agimon-ai/po-contract';

/** Create an async-scoped context carrier backed by the host AsyncContext service. */
export function makeAsyncContext<T>(asyncContext: PoAsyncContextService | undefined): AsyncContextCarrier<T> {
  if (!asyncContext) throw new Error('This operation requires the host AsyncContext service.');
  return asyncContext.create<T>();
}
