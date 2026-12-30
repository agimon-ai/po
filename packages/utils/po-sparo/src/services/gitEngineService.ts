import type { SparsePolicyType } from '../schemas/SparsePolicy.js';
import type { CreateWorktreeInput, WorktreeStatus } from '../types/index.js';
import { createSparoEngine, type SparoCapabilities } from './createSparoEngine.js';

export const PO_GIT_ENGINE_SERVICE = 'po/git-engine';

export interface GitEngineOperation {
  environment: Readonly<Record<string, string | undefined>>;
  signal: AbortSignal;
}

/** Narrow host service contract. The host owns policy, admitted execution environment and operation lifetime. */
export interface GitEngineService {
  profiles(repoRoot: string, policy: SparsePolicyType, operation: GitEngineOperation, ref?: string): Promise<string[]>;
  create(input: CreateWorktreeInput, policy: SparsePolicyType, operation: GitEngineOperation): Promise<WorktreeStatus>;
  expand(
    worktreePath: string,
    folders: readonly string[],
    policy: SparsePolicyType,
    operation: GitEngineOperation,
  ): Promise<WorktreeStatus>;
  reapply(worktreePath: string, policy: SparsePolicyType, operation: GitEngineOperation): Promise<WorktreeStatus>;
  install(worktreePath: string, policy: SparsePolicyType, operation: GitEngineOperation): Promise<void>;
}

/** No scope dependency: po-git provides this value under PO_GIT_ENGINE_SERVICE. */
export function createGitEngineService(
  capabilities: Omit<SparoCapabilities, 'exec'> & {
    exec: (operation: GitEngineOperation) => SparoCapabilities['exec'];
  },
): GitEngineService {
  const operation = (policy: SparsePolicyType, request: GitEngineOperation) =>
    createSparoEngine({ ...capabilities, exec: capabilities.exec(request), policy, signal: request.signal });
  return {
    profiles: (root, policy, request, ref) => operation(policy, request).profiles(root, ref),
    create: (input, policy, request) => operation(policy, request).create(input),
    expand: (root, folders, policy, request) => operation(policy, request).expand(root, folders),
    reapply: (root, policy, request) => operation(policy, request).reapply(root),
    install: (root, policy, request) => operation(policy, request).install(root),
  };
}
