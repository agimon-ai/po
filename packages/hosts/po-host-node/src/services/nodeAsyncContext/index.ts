import { AsyncLocalStorage } from 'node:async_hooks';

import type { AsyncContextCarrier, PoAsyncContextService } from '@agimon-ai/po-contract';

export const nodeAsyncContext: PoAsyncContextService = {
  bind: (fn) => AsyncLocalStorage.bind(fn),
  create<T>(): AsyncContextCarrier<T> {
    const storage = new AsyncLocalStorage<T>();
    return { run: (value, fn) => storage.run(value, fn), current: () => storage.getStore() };
  },
};
