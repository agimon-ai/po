import { isPoHomeMarker } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type { PoHostProcessService } from '@agimon-ai/po-core/sessionProtocol';
import { Effect, Path } from 'effect';

import type { RepositoryIdentity } from '../../types/history';
import { goalIo, runGoal } from '../goalEffects';

const GIT_DIR = '.git';
const PROJECT_MARKERS = ['package.json', 'pnpm-workspace.yaml', 'po.json'];

export interface RepositoryIdentityOptions {
  readonly fileSystem: FileSystem;
  readonly hostProcess: PoHostProcessService;
  poRoot?: string;
  homeDirectory?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  realpath?: (value: string) => string | Promise<string>;
}

const defaultRealpath =
  (fileSystem: FileSystem) =>
  async (value: string): Promise<string> => {
    const result = await fileSystem.canonicalPath(value, BACKGROUND_CONTEXT);
    if (!result.ok) throw result.error;
    return result.value;
  };

const statFollowingLinks = (fileSystem: FileSystem, target: string) =>
  goalIo(() =>
    fileSystem.statInfo
      ? fileSystem.statInfo(target, BACKGROUND_CONTEXT)
      : fileSystem.fileInfo(target, BACKGROUND_CONTEXT),
  );

const canonicalPath = Effect.fnUntraced(function* (
  value: string,
  hostProcess: PoHostProcessService,
  realpath: (value: string) => string | Promise<string>,
) {
  const path = yield* Path.Path;
  const absolute = path.resolve(value);
  // Not-yet-created paths use their normalized absolute name.
  const resolved = yield* goalIo(async () => realpath(absolute)).pipe(Effect.orElseSucceed(() => absolute));
  const normalized = path.normalize(resolved);
  return hostProcess.platform === 'win32' ? normalized.toLowerCase() : normalized;
});

const existingDirectory = Effect.fnUntraced(
  function* (fileSystem: FileSystem, value: string | undefined) {
    if (!value) return null;
    const info = yield* statFollowingLinks(fileSystem, value);
    return info.ok && info.value.kind === 'directory' ? value : null;
  },
  Effect.orElseSucceed(() => null),
);

function ancestorDirectories(path: Path.Path, start: string): string[] {
  const result: string[] = [];
  let current = path.resolve(start);
  while (true) {
    result.push(current);
    const parent = path.dirname(current);
    if (parent === current) return result;
    current = parent;
  }
}

const readGitDirectory = Effect.fnUntraced(
  function* (fileSystem: FileSystem, root: string) {
    const path = yield* Path.Path;
    const gitPath = path.join(root, GIT_DIR);
    const info = yield* statFollowingLinks(fileSystem, gitPath);
    if (!info.ok) return null;
    if (info.value.kind === 'directory') return gitPath;
    if (info.value.kind !== 'file') return null;
    const content = yield* goalIo(() => fileSystem.readTextFile(gitPath, BACKGROUND_CONTEXT));
    if (!content.ok) return null;
    const match = /^gitdir:\s*(.+)$/im.exec(content.value.trim());
    return match ? path.resolve(root, match[1].trim()) : null;
  },
  Effect.orElseSucceed(() => null),
);

const resolveCommonDirectory = Effect.fnUntraced(function* (fileSystem: FileSystem, gitDirectory: string) {
  const path = yield* Path.Path;
  const content = yield* goalIo(() =>
    fileSystem.readTextFile(path.join(gitDirectory, 'commondir'), BACKGROUND_CONTEXT),
  ).pipe(Effect.orElseSucceed(() => ({ ok: false as const })));
  const relative = content.ok ? content.value.trim() : '';
  return relative ? path.resolve(gitDirectory, relative) : gitDirectory;
});

function makeIdentity(token: string, root: string): RepositoryIdentity {
  return { token, root, hash: sha256(token) };
}

const findGitIdentity = Effect.fnUntraced(function* (
  cwd: string,
  options: RepositoryIdentityOptions,
  realpath: (value: string) => string | Promise<string>,
) {
  const path = yield* Path.Path;
  for (const candidate of ancestorDirectories(path, cwd)) {
    const gitDirectory = yield* readGitDirectory(options.fileSystem, candidate);
    if (!gitDirectory) continue;
    const commonDirectory = yield* canonicalPath(
      yield* resolveCommonDirectory(options.fileSystem, gitDirectory),
      options.hostProcess,
      realpath,
    );
    return makeIdentity(`git:${commonDirectory}`, yield* canonicalPath(candidate, options.hostProcess, realpath));
  }
  return null;
});

const findMarkerRoot = Effect.fnUntraced(function* (
  cwd: string,
  realpath: (value: string) => string | Promise<string>,
  options: RepositoryIdentityOptions,
) {
  const path = yield* Path.Path;
  const { fileSystem, hostProcess } = options;
  for (const candidate of ancestorDirectories(path, cwd)) {
    const marker = path.join(candidate, '.po');
    const isHome =
      options.homeDirectory !== undefined &&
      isPoHomeMarker(marker, options.homeDirectory, options.environment ?? {}, path);
    if (!isHome && (yield* existingDirectory(fileSystem, marker)))
      return yield* canonicalPath(candidate, hostProcess, realpath);
    for (const markerName of PROJECT_MARKERS) {
      const markerPath = path.join(candidate, markerName);
      const accessible = yield* goalIo(() =>
        fileSystem.access
          ? fileSystem.access(markerPath, undefined, BACKGROUND_CONTEXT).then((result) => result.ok)
          : fileSystem.exists(markerPath, BACKGROUND_CONTEXT).then((result) => result.ok && result.value),
      );
      if (accessible) return yield* canonicalPath(candidate, hostProcess, realpath);
    }
  }
  return null;
});

/** Resolve canonical repository identity, sharing linked worktrees. */
export const repositoryIdentity = Effect.fnUntraced(function* (cwd: string, options: RepositoryIdentityOptions) {
  const realpath = options.realpath ?? defaultRealpath(options.fileSystem);
  const nearestGit = yield* findGitIdentity(cwd, options, realpath);
  if (nearestGit) return nearestGit;

  const configuredRoot = yield* existingDirectory(options.fileSystem, options.poRoot);
  if (configuredRoot) {
    const root = yield* canonicalPath(configuredRoot, options.hostProcess, realpath);
    return makeIdentity(`root:${root}`, root);
  }

  const markerRoot = yield* findMarkerRoot(cwd, realpath, options);
  if (markerRoot) return makeIdentity(`root:${markerRoot}`, markerRoot);
  const root = yield* canonicalPath(cwd, options.hostProcess, realpath);
  return makeIdentity(`cwd:${root}`, root);
});

export function resolveRepositoryIdentity(
  path: Path.Path,
  cwd: string,
  options: RepositoryIdentityOptions,
): Promise<RepositoryIdentity> {
  return runGoal(repositoryIdentity(cwd, options).pipe(Effect.provideService(Path.Path, path)));
}

export function historyKeyForRepository(
  path: Path.Path,
  cwd: string,
  options: RepositoryIdentityOptions,
): Promise<string> {
  return runGoal(
    Effect.map(
      repositoryIdentity(cwd, options).pipe(Effect.provideService(Path.Path, path)),
      (identity) => identity.hash,
    ),
  );
}

export function canonicalRepositoryPath(
  path: Path.Path,
  fileSystem: FileSystem,
  hostProcess: PoHostProcessService,
  value: string,
): Promise<string> {
  return runGoal(
    canonicalPath(value, hostProcess, defaultRealpath(fileSystem)).pipe(Effect.provideService(Path.Path, path)),
  );
}
