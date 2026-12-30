import { approvedGit } from '../gitHost';
import type { GitSync, GitSyncContext, GitSyncOptions } from './type';

function checkout({ cwd, recordedBaseRef, signal }: GitSyncContext) {
  return { cwd, recordedBaseRef, signal };
}

export function createGitSync({ gitHost }: GitSyncOptions): GitSync {
  return {
    pull: (ctx) => approvedGit(gitHost, 'pull', ctx.signal)(checkout(ctx)),
    push: (ctx, force) => approvedGit(gitHost, 'push', ctx.signal)(checkout(ctx), force),
    rebase: (ctx) => approvedGit(gitHost, 'rebase', ctx.signal)(checkout(ctx)),
    abortRebase: (ctx) => approvedGit(gitHost, 'abortRebase', ctx.signal)(checkout(ctx)),
  };
}
