import type { PoAsyncContextService } from '@agimon-ai/po-contract';
import { AsyncLocalStorage } from 'virtual:po-worker-async-context';

export interface AsyncContext<T> {
  getStore(): T | undefined;
  run<R>(store: T, callback: () => R): R;
}

export function createAsyncContext<T>(service?: PoAsyncContextService): AsyncContext<T> {
  if (service !== undefined) {
    const carrier = service.create<T>();
    return {
      getStore: () => carrier.current(),
      run: (store, callback) => carrier.run(store, callback),
    };
  }
  const storage = new AsyncLocalStorage<T>();
  return {
    getStore: () => storage.getStore(),
    run: (store, callback) => storage.run(store, callback),
  };
}

export function snapshotAsyncContext(
  service?: PoAsyncContextService,
): <R, TArgs extends unknown[]>(fn: (...args: TArgs) => R, ...args: TArgs) => R {
  if (service?.bind) {
    const invoke = <R, TArgs extends unknown[]>(fn: (...args: TArgs) => R, ...args: TArgs): R => fn(...args);
    return service.bind(invoke);
  }
  return AsyncLocalStorage.snapshot();
}
