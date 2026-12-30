import { Cause, Effect } from 'effect';

import type { GitInvocation } from '../gitEffect';
import { approvedGit, type GitHost } from '../gitHost';
import type { GitHostCapabilities } from '../gitHostCapabilities';
import type { BranchDiff } from './type';

export { parseUnifiedDiff } from './parse';

/** Base resolution is part of the approved review or rebase, never standalone CLI access. */
export const resolveBaseRef: typeof import('./index').resolveBaseRef = () =>
  Effect.fail(
    new Cause.UnknownError(Object.assign(new Error('Standalone Git base resolution is unavailable.'), { status: 403 })),
  );

export function createBranchDiff(
  _env: Readonly<Record<string, string | undefined>> = {},
  _invocation?: GitInvocation,
  gitHost?: GitHost,
  _host?: Pick<GitHostCapabilities, 'fs' | 'path' | 'hostRuntime'>,
): BranchDiff {
  return {
    review: (cwd, options) => approvedGit(gitHost, 'review', options?.signal)(cwd, options),
    fileDiff: (review, path, signal) => approvedGit(gitHost, 'fileDiff', signal)(review, path, signal),
  };
}
