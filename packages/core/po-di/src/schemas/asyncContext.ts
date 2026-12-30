export interface AsyncContextCarrier<T> {
  run<R>(value: T, fn: () => R): R;
  current(): T | undefined;
}
export type DiInvocationClassification = 'request' | 'lifecycle' | 'background' | 'electedHost';
export interface RequestBorrowScope {
  readonly signal: AbortSignal;
  readonly active: boolean;
  onRelease(cleanup: () => void): void;
}
