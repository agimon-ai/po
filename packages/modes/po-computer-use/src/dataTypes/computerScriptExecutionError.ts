import { Data } from 'effect';

export class ComputerScriptExecutionError extends Data.TaggedError('ComputerScriptExecutionError')<{
  readonly message: string;
  readonly completedActions: number;
  readonly outcomeUncertain: boolean;
}> {}
