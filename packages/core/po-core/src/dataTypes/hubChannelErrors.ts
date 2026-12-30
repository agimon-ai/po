import { Data } from 'effect';

/** A Desktop refusal that keeps its typed result code, such as `busy_in_another_session`. */
export class PoComputerUseHostError extends Data.TaggedError('PoComputerUseHostError')<{
  readonly code: string;
  readonly message: string;
  readonly details?:
    | { readonly sequence: number; readonly authoritativeNextSequence: number; readonly preExecution?: never }
    | { readonly sequence?: never; readonly preExecution: true; readonly authoritativeNextSequence?: number };
}> {}

/** The verified parent was unavailable before any child was created. */
export class PoHubParentUnavailableError extends Data.TaggedError('PoHubParentUnavailableError')<{}> {
  override get message(): string {
    return 'The parent session is no longer in the expected workspace.';
  }
}
