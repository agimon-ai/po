import type { AsyncContextCarrier } from '@agimon-ai/po-di/lifecycle';
import { AsyncLocalStorage } from 'virtual:po-worker-async-context';

export function makeAsyncContext<T>(): AsyncContextCarrier<T> {
  const storage = new AsyncLocalStorage<T>();
  return {
    run: (value, fn) => storage.run(value, fn),
    current: () => storage.getStore(),
  };
}
