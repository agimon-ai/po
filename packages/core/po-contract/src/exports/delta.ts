export { PathError, UnsafePathError } from '../dataTypes/deltaErrors';
export * from '../services/delta';
export type { Draft } from '../services/delta/draft';
export {
  appendText,
  type Change,
  type Prepared,
  type StringKeys,
  type Tracker,
  track,
} from '../services/delta/tracker';
export { PendingOps, type PendingTake } from '../services/delta/pending';
