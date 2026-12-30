import { Data } from 'effect';

/** The engine stopped, so every workbook it held is gone; the caller reopens from disk. */
export class SpreadsheetEngineStopped extends Data.TaggedError('SpreadsheetEngineStopped')<{
  readonly message: string;
}> {}

/** One engine call failed; the engine itself keeps running. */
export class SpreadsheetEngineCallError extends Data.TaggedError('SpreadsheetEngineCallError')<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type SpreadsheetEngineFailure = SpreadsheetEngineStopped | SpreadsheetEngineCallError;
