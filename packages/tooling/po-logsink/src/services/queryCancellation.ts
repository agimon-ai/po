import type { SqliteDatabase } from './LogStorageService.js';

const stopBound = new Error('PO_STOP_BOUND');
export function isFtsStopBound(error: unknown): boolean {
  return error === stopBound;
}

interface QueryState {
  check(): void;
  lo: number;
  hi: number;
  candidates: number;
  rows: number;
}
const stateKey = Symbol('logQueryState');
function connectionState(db: SqliteDatabase) {
  return (db as SqliteDatabase & { [stateKey]?: QueryState })[stateKey];
}

export function checkQueryAbort(sqlite: SqliteDatabase): void {
  connectionState(sqlite)?.check();
}

export function setFtsBounds(sqlite: SqliteDatabase, lo = -Infinity, hi = Infinity): void {
  const state = connectionState(sqlite);
  if (!state) throw new Error('Missing SQLite query functions.');
  state.lo = lo;
  state.hi = hi;
}

export function queryFunctions(sqlite: SqliteDatabase, check: () => void) {
  const state = { check, lo: -Infinity, hi: Infinity, candidates: 0, rows: 0 };
  Object.defineProperty(sqlite, stateKey, { value: state, configurable: true });
  return {
    reset() {
      setFtsBounds(sqlite);
      state.rows = state.candidates = 0;
    },
    step(this: void, rowid: unknown) {
      if ((state.candidates++ & 63) === 0) check();
      if (typeof rowid !== 'number') throw new Error('Expected SQLite rowid.');
      if (rowid < state.lo || rowid > state.hi) throw stopBound;
      return 1;
    },
    scan(this: void) {
      if ((state.rows++ & 1023) === 0) check();
      return 1;
    },
  };
}
