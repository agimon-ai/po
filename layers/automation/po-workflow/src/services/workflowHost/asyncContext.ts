import type { PoAsyncContextService } from '@agimon-ai/po-contract';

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
  let current: T | undefined;
  return {
    getStore: () => current,
    run: (store, callback) => {
      const previous = current;
      current = store;
      try {
        return callback();
      } finally {
        current = previous;
      }
    },
  };
}

export function snapshotAsyncContext(
  service?: PoAsyncContextService,
): <R, TArgs extends unknown[]>(fn: (...args: TArgs) => R, ...args: TArgs) => R {
  const invoke = <R, TArgs extends unknown[]>(fn: (...args: TArgs) => R, ...args: TArgs): R => fn(...args);
  return service?.bind ? service.bind(invoke) : invoke;
}
