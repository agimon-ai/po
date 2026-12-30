import { describe, expect, it } from 'vitest';

import { CommandFailedError, isSparoError, SparoError } from '../../src/dataTypes/sparoErrors.js';

describe('SparoError', () => {
  it('carries a code, _tag, name, and cause', () => {
    const cause = new Error('root');
    const error = new SparoError({ code: 'PROFILE_NOT_FOUND', message: 'missing', cause });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(SparoError);
    expect(error._tag).toBe('SparoError');
    expect(error).toMatchObject({ name: 'SparoError', code: 'PROFILE_NOT_FOUND', message: 'missing', cause });
    expect(isSparoError(error)).toBe(true);
    expect(isSparoError(new Error('x'))).toBe(false);
    expect(JSON.parse(JSON.stringify(error))).toMatchObject({
      _tag: 'SparoError',
      code: 'PROFILE_NOT_FOUND',
      message: 'missing',
    });
  });

  it('CommandFailedError keeps the command details, git stderr, and parent instanceof', () => {
    const error = new CommandFailedError({
      command: 'git',
      args: ['worktree', 'add'],
      exitCode: 128,
      stderr: 'fatal: already exists\n',
    });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(SparoError);
    expect(error).toBeInstanceOf(CommandFailedError);
    expect(error._tag).toBe('CommandFailedError');
    expect(error.name).toBe('CommandFailedError');
    expect(error).toMatchObject({ code: 'COMMAND_FAILED', command: 'git', args: ['worktree', 'add'], exitCode: 128 });
    expect(error.message).toBe('git worktree add exited with 128: fatal: already exists');
    expect(isSparoError(error)).toBe(true);
    expect(JSON.parse(JSON.stringify(error))).toMatchObject({
      _tag: 'CommandFailedError',
      code: 'COMMAND_FAILED',
      command: 'git',
      args: ['worktree', 'add'],
      exitCode: 128,
    });
  });
});
