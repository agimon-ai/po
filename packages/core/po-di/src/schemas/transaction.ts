export { DI_RUNTIME_INSTANCE_ID, DI_RUNTIME_INSTANCE_ID as diRuntimeInstanceId } from './identity';
export const DI_TX_PARTICIPANT_SYMBOL = Symbol.for('@agimon-ai/po-di/transaction-participant/v1');
export interface AtomicSnapshotCell<S> {
  read(): S;
}
declare const prepared: unique symbol;
export interface PreparedCellSwap {
  readonly [prepared]: true;
}
export interface CellSwapDescriptor<S = unknown> {
  readonly cell: AtomicSnapshotCell<S>;
  readonly expected: S;
  readonly next: S;
}
export interface DiCellFactory {
  createCell<S>(initial: S): AtomicSnapshotCell<S>;
  replace<S>(cell: AtomicSnapshotCell<S>, expected: S, next: S): boolean;
  createSwap<S>(cell: AtomicSnapshotCell<S>, expected: S, next: S): PreparedCellSwap;
}
export interface DiTransactionStage<T> {
  readonly view: T;
  prepareCommit(): readonly (PreparedCellSwap | CellSwapDescriptor)[];
  abort(): void | Promise<void>;
  afterCommit?(): void | Promise<void>;
}
export interface DiTransactionParticipant<T = unknown> {
  readonly diRuntimeInstanceId: symbol;
  readonly cells: readonly AtomicSnapshotCell<unknown>[];
  [DI_TX_PARTICIPANT_SYMBOL](transactionId: symbol): DiTransactionStage<T>;
}
