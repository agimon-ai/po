import { type WorkspaceConfigService, writePoConfigValuesAsync } from '@agimon-ai/po-config';
import type { Path } from 'effect';

import { ArtifactAccessError } from '../../dataTypes/artifactAccessErrors';
import { validateArtifactParent } from '../artifactFiles/artifactPaths';
import { type CustomRootFileSystem, resolveWorkspaceArtifactRoot } from '../artifactFiles/customRoot';
import type { ManagedArtifactAdmission } from '../artifactFiles/managedRoot';
import type { ArtifactAdminOptions, ArtifactAdminSettings } from './type';

const PARENT_KEY = ['artifacts', 'parent'] as const;

/**
 * The folder a NEW session uses, or undefined for the default location. Only the workspace's own
 * config.yaml (at workspaceRoot) counts; host and global values are never inherited. The folder is
 * resolved under checkoutRoot (the worktree the session runs in) without creating it.
 * A symlink escape throws ArtifactAccessError.
 */
export async function resolveWorkspaceArtifactDirectory(
  path: Path.Path,
  options: {
    readonly workspaceConfig: Pick<WorkspaceConfigService, 'read'>;
    readonly workspaceRoot: string;
    readonly checkoutRoot: string;
    readonly managedArtifactAdmission?: ManagedArtifactAdmission;
    readonly sessionId: string;
    readonly homeDirectory: string;
    readonly fs?: CustomRootFileSystem;
  },
): Promise<string | undefined> {
  if (path.resolve(options.workspaceRoot) === path.resolve(options.homeDirectory)) return undefined;
  const parent = (await options.workspaceConfig.read()).settings.artifacts?.parent;
  return parent === undefined
    ? undefined
    : resolveWorkspaceArtifactRoot(
        path,
        options.checkoutRoot,
        parent,
        options.sessionId,
        options.managedArtifactAdmission,
        options.fs,
      );
}

/** Reads and changes the workspace's artifact parent. Callers gate writes behind person approval. */
export function createArtifactAdmin(path: Path.Path, options: ArtifactAdminOptions) {
  const source = () => {
    if (path.resolve(options.workspaceRoot) === path.resolve(options.homeDirectory))
      throw new ArtifactAccessError({
        message: 'This session has no workspace config.yaml apart from the host one.',
        status: 400,
      });
    const config = options.workspaceConfig();
    if (!config) throw new ArtifactAccessError({ message: 'Workspace config is unavailable.', status: 503 });
    return config;
  };
  const read = async (): Promise<ArtifactAdminSettings> => {
    const { settings, path: target } = await source().read();
    const parent = settings.artifacts?.parent;
    return { ...(parent === undefined ? {} : { parent }), file: target, appliesTo: 'new sessions' };
  };
  /** Checked before approval and again before the write, so a symlink added in between is still refused. */
  const check = async (input: unknown): Promise<string> => {
    const parent =
      typeof input === 'object' && input !== null && 'parent' in input ? (input as { parent: unknown }).parent : input;
    const valid = validateArtifactParent(parent);
    await resolveWorkspaceArtifactRoot(path, options.workspaceRoot, valid, 'preview', 'preview', options.fs);
    return valid;
  };
  const write = async (parent: string | undefined): Promise<ArtifactAdminSettings> => {
    // The admitted workspace config's own path, so a named environment writes its .po/<name>/config.yaml.
    const { path: target } = await source().read();
    await writePoConfigValuesAsync(
      options.fs,
      target,
      [{ keyPath: PARENT_KEY, ...(parent === undefined ? {} : { value: parent }) }],
      options.context,
      { path, scope: 'repository' },
    );
    return read();
  };
  return {
    settings: read,
    check,
    async setParent(input: unknown) {
      return write(await check(input));
    },
    clearParent: () => write(undefined),
  };
}
