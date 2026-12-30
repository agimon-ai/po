import { approvedGit } from '../gitHost';
import type { WorktreeOperations, WorktreeOperationsDeps } from './shared';

export {
  pruneIds,
  type SpawnOptions,
  type SpawnWorktreeRequest,
  type WorktreeClosePins,
  type WorktreeClosePreview,
  type WorktreeContext,
  type WorktreeOperations,
  type WorktreeOperationsDeps,
} from './shared';

export function createWorktreeOperations({ gitHost, signal }: WorktreeOperationsDeps): WorktreeOperations {
  const active = (request?: AbortSignal) =>
    signal && request ? AbortSignal.any([signal, request]) : (request ?? signal);
  return {
    workspaceHistory: approvedGit(gitHost, 'workspaceHistory', signal),
    workspaceStatus: approvedGit(gitHost, 'workspaceStatus', signal),
    profiles: (context, baseRef, options) =>
      approvedGit(gitHost, 'profiles', active(options?.signal))(context, baseRef, options),
    expand: (context, id, folders, options) =>
      approvedGit(gitHost, 'expand', active(options?.signal))(context, id, folders, options),
    reapply: (context, id, options) => approvedGit(gitHost, 'reapply', active(options?.signal))(context, id, options),
    spawn: (context, request, options) =>
      approvedGit(gitHost, 'spawn', active(options?.signal))(context, request, options),
    linkWorkflow: approvedGit(gitHost, 'linkWorkflow', signal),
    close: approvedGit(gitHost, 'close', signal),
    inspectClose: approvedGit(gitHost, 'inspectClose', signal),
    list: approvedGit(gitHost, 'list', signal),
    status: approvedGit(gitHost, 'status', signal),
    merge: approvedGit(gitHost, 'merge', signal),
    prune: approvedGit(gitHost, 'prune', signal),
    previewPrune: approvedGit(gitHost, 'previewPrune', signal),
    send: approvedGit(gitHost, 'send', signal),
    messages: approvedGit(gitHost, 'messages', signal),
  };
}
