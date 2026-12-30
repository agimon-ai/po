import { BACKGROUND_CONTEXT, withAbortSignal } from '@agimon-ai/po-core/platform';
import { PO_FS_CONTRACT, type PoServerHostService, type PoServerScopeService } from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKSPACE_REGISTRY_CONTRACT } from '@agimon-ai/po-core/workspaceRegistry';

import { GIT_ENGINE_CONTRACT } from '../../schemas/gitEngine';
import type { GitExtensionDependencies } from '../../types/extension';
import { DefaultGitExtensionService } from '../extensionService';
// @scaffold-generated
import { createWorktreeGit } from '../gitCli';
import type { GitInvocation } from '../gitEffect';
import { resolveGitHostFromScope, type GitHostPath } from '../gitHostCapabilities';
import { createWorktreeConfigReader } from '../worktreeConfig';
import { startWorktreeSetup } from '../worktreeEvents';
import type { WorktreeOperationsDeps } from '../worktreeOperations';
import { createWorktreeOperations } from '../worktreeOperations';

/** The installed Sparo setup CLI as a local path; undefined when it does not resolve to a file. */
function sparoCliPath(): string | undefined {
  const url = new URL(import.meta.resolve('@agimon-ai/po-sparo/bin/cli'));
  return url.protocol === 'file:' ? decodeURIComponent(url.pathname) : undefined;
}

export function createGitDependencies(
  overrides: Partial<GitExtensionDependencies> = {},
  deps: Pick<WorktreeOperationsDeps, 'host' | 'environment' | 'invocation' | 'signal'> = {},
): GitExtensionDependencies {
  return {
    service: overrides.service ?? new DefaultGitExtensionService(),
    operations:
      overrides.operations ??
      createWorktreeOperations({
        ...deps,
        git: createWorktreeGit(deps.environment, deps.invocation, deps.signal, deps.host),
      }),
  };
}

/** One admitted environment and config snapshot per session or API composition. */
export function createGitOperationDependencies(
  {
    scope,
    invocation,
    host,
    signal,
    path,
  }: {
    scope: Pick<PoServerScopeService, 'resolve'>;
    host: Pick<PoServerHostService, 'scope' | 'context'>;
    signal: AbortSignal;
    invocation?: GitInvocation;
    path?: GitHostPath;
  },
  workspace: { environment?: Readonly<Record<string, string | undefined>>; workspaceId?: string } = host.context,
): Pick<
  WorktreeOperationsDeps,
  | 'invocation'
  | 'gitEngine'
  | 'worktreeConfig'
  | 'environment'
  | 'homeDir'
  | 'signal'
  | 'startSetup'
  | 'sparoCliPath'
  | 'host'
> {
  // Read at use time: providers may come and go, and nothing is visible once the generation ends.
  const live = <T>(read: () => T | undefined): T | undefined => (signal.aborted ? undefined : read());
  const gitHost = path ? resolveGitHostFromScope(scope, path) : undefined;
  return {
    invocation,
    ...(gitHost ? { host: gitHost } : {}),
    // po/git-engine is a workspace service, so a host mount never sees one.
    gitEngine: () => (host.scope === 'host' ? undefined : live(() => scope.resolve(GIT_ENGINE_CONTRACT))),
    sparoCliPath: () => sparoCliPath(),
    startSetup: (sessionId, command, setupSignal) =>
      host.context.directEvents
        ? startWorktreeSetup(host.context.directEvents, sessionId, command, setupSignal, invocation)
        : Promise.resolve('unconfirmed'),
    environment: workspace.environment ?? {},
    homeDir: host.context.homeDirectory,
    signal,
    worktreeConfig: createWorktreeConfigReader({
      async readTextFile(file) {
        const files = live(() => scope.resolve(PO_FS_CONTRACT));
        if (!files) throw new Error('The Git host filesystem is unavailable.');
        const result = await files.readTextFile(file, withAbortSignal(signal, BACKGROUND_CONTEXT));
        if (!result.ok) throw result.error;
        return result.value;
      },
      async readMetadata() {
        const registry = live(() => scope.resolve(PO_WORKSPACE_REGISTRY_CONTRACT));
        if (!workspace.workspaceId || !registry) return undefined;
        const result = await registry.resolve({ id: workspace.workspaceId });
        return result.status === 'found' ? result.workspace.metadata : undefined;
      },
    }),
  };
}
