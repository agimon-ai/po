import { Data } from 'effect';

export type SparoErrorCode =
  | 'BRANCH_IN_USE'
  | 'COMMAND_FAILED'
  | 'DIRTY_WORKTREE'
  | 'INVALID_LOCKFILE'
  | 'INVALID_PROFILE'
  | 'INVALID_STATE'
  | 'LOCK_TIMEOUT'
  | 'LOCKFILE_UNRESOLVED'
  | 'NOT_A_SPARO_WORKTREE'
  | 'EXCLUDED_FOLDER'
  | 'PROFILE_NOT_FOUND'
  | 'WORKTREE_CONFIG_DISABLED';

export class SparoError extends Data.Error<{
  readonly code: SparoErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}> {
  readonly _tag: 'SparoError' | 'CommandFailedError' = 'SparoError';
  override get name(): string {
    return this._tag;
  }
}

/** A git or pnpm process exited non-zero. stderr is kept verbatim so git's own message reaches the user. */
export class CommandFailedError extends SparoError {
  override readonly _tag = 'CommandFailedError' as const;
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number;
  readonly stderr: string;

  constructor(props: {
    readonly command: string;
    readonly args: readonly string[];
    readonly exitCode: number;
    readonly stderr: string;
  }) {
    super({
      code: 'COMMAND_FAILED',
      message: `${props.command} ${props.args.join(' ')} exited with ${props.exitCode}: ${props.stderr.trim()}`,
    });
    this.command = props.command;
    this.args = props.args;
    this.exitCode = props.exitCode;
    this.stderr = props.stderr;
  }
}

export function isSparoError(error: unknown): error is SparoError {
  return error instanceof SparoError;
}
