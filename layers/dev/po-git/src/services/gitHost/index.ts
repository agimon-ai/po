import type { BranchDiff } from '../branchDiff/type';
import type { GitSync, GitSyncContext, GitSyncOutcome } from '../gitSync/type';
import type { WorktreeOperations } from '../worktreeOperations/shared';

type Checkout = Pick<GitSyncContext, 'cwd' | 'recordedBaseRef' | 'signal'>;
type Operations = WorktreeOperations &
  BranchDiff & {
    [K in keyof GitSync]: (
      checkout: Checkout,
      ...args: K extends 'push' ? [force: boolean] : []
    ) => Promise<GitSyncOutcome>;
  };

/**
 * Composition-only capability, never request data. The supervisor must verify the
 * current authority, actor, orgId, workspaceId, sessionId, incarnation, revision,
 * expiry and exact operation (including cwd and every argument) on each call.
 * Bind run to that immutable snapshot and recheck the lease before side effects.
 * No raw CLI, project config, hooks, filters, helpers or setup scripts. Resolve
 * credentials only inside the approved host operation. Otherwise deny.
 */
export type GitHost = {
  [K in keyof Operations]?: (...args: Parameters<Operations[K]>) => Promise<
    | {
        approvedOperation: K;
        trustClass: 'trusted-session';
        run(): Promise<Awaited<ReturnType<Operations[K]>>>;
      }
    | undefined
  >;
};

export function approvedGit<K extends keyof Operations>(host: GitHost | undefined, operation: K, signal?: AbortSignal) {
  return async (...args: Parameters<Operations[K]>): Promise<Awaited<ReturnType<Operations[K]>>> => {
    signal?.throwIfAborted();
    const grant = await host?.[operation]?.(...args);
    signal?.throwIfAborted();
    if (grant?.trustClass !== 'trusted-session' || grant.approvedOperation !== operation) {
      throw Object.assign(new Error('Git operation requires host approval.'), { status: 403 });
    }
    return grant.run();
  };
}
