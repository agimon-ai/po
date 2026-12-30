import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
/**
 * Locating the project root that agent configuration hangs off.
 *
 * A project root is any ancestor of the working directory that carries a config
 * directory. There can be several: a package inside a monorepo and the monorepo
 * setting, because both answers are legitimate. Teams that keep one shared set
 * of agents at the repository root want `git-root`, teams that give each package
 * its own want `nearest`, and neither can be inferred from the tree alone.
 *
 * DESIGN PATTERNS:
 * - Candidates are collected once, nearest first, then a policy picks from them.
 *   Separating collection from policy is what lets `git-root` be answered
 *   without a second walk
 * - Path derivation uses injected directory settings, so a rebranded build
 *   that renames its config directory needs no change here
 *
 * AVOID:
 * - Hardcoding the config directory name; it is discovered, not assumed
 * - Treating the nearest candidate as the project root without reading the
 *   setting first
 */
import { getOrThrow, readTextIfExists, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

export interface DiscoveryIo {
  readonly path: Path.Path;
  readonly sha256Hex?: (text: string) => Promise<string>;
  readonly fs: FileSystem;
  readonly context: Parameters<FileSystem['readTextFile']>[1];
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory: string;
  readonly temporaryDirectory?: string;
  readonly configDirName: string;
}

export async function readSettingsFile(io: DiscoveryIo, filePath: string): Promise<Record<string, unknown>> {
  let raw: string | undefined;
  try {
    raw = await readTextIfExists(io.fs, filePath, io.context);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to read settings file '${filePath}': ${message}`, { cause: error });
  }
  if (raw === undefined) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse settings file '${filePath}': ${message}`, { cause: error });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Settings file '${filePath}' must contain a JSON object.`);
  }
  return parsed as Record<string, unknown>;
}

const SETTINGS_FILE_NAME = 'settings.json';
const GIT_DIR_NAME = '.git';
/** Bare `.agents` under the user home directory (`~/.agents`). */
const DOT_AGENTS_DIR_NAME = '.agents';
/** Agents inside a config directory, project-level or user-level. */
const AGENTS_DIR_NAME = 'agents';
const SUBAGENTS_SETTINGS_KEY = 'subagents';
const PROJECT_ROOT_RESOLUTION_KEY = 'projectRootResolution';

/**
 * Which candidate root wins when several ancestors qualify.
 *
 * `nearest` stops at the first one found walking up; `git-root` prefers the
 * candidate that is also the enclosing git repository root.
 */
export type ProjectRootResolution = 'nearest' | 'git-root';

/** Stable cache identity for equivalent absolute, relative, and symlinked cwd spellings. */
export async function canonicalizeDiscoveryCwd(io: DiscoveryIo, cwd: string): Promise<string> {
  const resolved = io.path.resolve(cwd);
  try {
    return getOrThrow(await io.fs.canonicalPath(resolved, io.context));
  } catch {
    // Missing or inaccessible paths still need a deterministic cache identity.
    return resolved;
  }
}

export type DiscoveryFileInfo = Extract<Awaited<ReturnType<FileSystem['fileInfo']>>, { ok: true }>['value'];

/** What a path names once symlinks are followed, or undefined when it cannot be resolved or read. */
export async function statFollowing(io: DiscoveryIo, filePath: string): Promise<DiscoveryFileInfo | undefined> {
  const canonical = await io.fs.canonicalPath(filePath, io.context);
  if (!canonical.ok) return undefined;
  const info = await io.fs.fileInfo(canonical.value, io.context);
  return info.ok ? info.value : undefined;
}

/** Whether a path exists and is a directory. Any failure reads as "no". */
export async function isDirectory(io: DiscoveryIo, dirPath: string): Promise<boolean> {
  // A missing path, a broken symlink, or a permission error all mean "not usable".
  return (await statFollowing(io, dirPath))?.kind === 'directory';
}

/** True when `dir` carries the config directory marker that makes it a project root. */
export async function isProjectRootCandidate(io: DiscoveryIo, dir: string): Promise<boolean> {
  return isDirectory(io, io.path.join(dir, io.configDirName));
}

/** Every project root above `cwd`, nearest first. */
export async function findProjectRootCandidates(io: DiscoveryIo, cwd: string): Promise<string[]> {
  const roots: string[] = [];
  let currentDir = cwd;
  while (true) {
    if (await isProjectRootCandidate(io, currentDir)) roots.push(currentDir);

    const parentDir = io.path.dirname(currentDir);
    if (parentDir === currentDir) return roots;
    currentDir = parentDir;
  }
}

/**
 * Nearest ancestor containing `.git`.
 *
 * Existence is enough: a worktree or submodule has a `.git` file rather than a
 * directory, and both are real repository roots.
 */
export async function findNearestGitRoot(io: DiscoveryIo, cwd: string): Promise<string | null> {
  let currentDir = cwd;
  while (true) {
    const gitMarker = await io.fs.exists(io.path.join(currentDir, GIT_DIR_NAME), io.context);
    // Match existsSync: an inaccessible marker is not a usable boundary.
    if (gitMarker.ok && gitMarker.value) return currentDir;

    const parentDir = io.path.dirname(currentDir);
    if (parentDir === currentDir) return null;
    currentDir = parentDir;
  }
}

/**
 * Read a candidate's declared resolution policy.
 *
 * Deliberately throws on an unrecognised value rather than falling back: a typo
 * here silently changes which agents the whole session sees.
 */
export async function readProjectRootResolution(
  io: DiscoveryIo,
  projectRoot: string,
): Promise<ProjectRootResolution | undefined> {
  const settingsPath = io.path.join(projectRoot, io.configDirName, SETTINGS_FILE_NAME);

  const settings = await readSettingsFile(io, settingsPath);
  const subagents = settings[SUBAGENTS_SETTINGS_KEY];
  if (!subagents || typeof subagents !== 'object' || Array.isArray(subagents)) return undefined;

  const value = (subagents as Record<string, unknown>)[PROJECT_ROOT_RESOLUTION_KEY];
  if (value === undefined) return undefined;
  if (value === 'nearest' || value === 'git-root') return value;
  throw new Error(
    `Subagent settings in '${settingsPath}' have invalid '${PROJECT_ROOT_RESOLUTION_KEY}'; expected 'nearest' or 'git-root'.`,
  );
}

/** The closest project root above `cwd`, ignoring any resolution policy. */
export async function findNearestProjectRoot(io: DiscoveryIo, cwd: string): Promise<string | null> {
  return (await findProjectRootCandidates(io, cwd))[0] ?? null;
}

/**
 * The project root to use, honouring the resolution policy.
 *
 * The policy is read from the nearest candidate first so a package can opt out
 * of its monorepo's shared agents, and from the git root second so a repository
 * can claim its packages without editing each one.
 */
export async function findConfiguredProjectRoot(io: DiscoveryIo, cwd: string): Promise<string | null> {
  const candidates = await findProjectRootCandidates(io, cwd);
  const nearestRoot = candidates[0];
  if (!nearestRoot) return null;

  const nearestMode = await readProjectRootResolution(io, nearestRoot);
  if (nearestMode === 'nearest') return nearestRoot;

  const gitRoot = await findNearestGitRoot(io, cwd);
  const gitProjectRoot = gitRoot
    ? candidates.find((candidate) => io.path.resolve(candidate) === io.path.resolve(gitRoot))
    : undefined;
  if (
    gitProjectRoot &&
    (nearestMode === 'git-root' || (await readProjectRootResolution(io, gitProjectRoot)) === 'git-root')
  ) {
    return gitProjectRoot;
  }

  return nearestRoot;
}

/**
 * User-level agent directories, in load order.
 *
 * Two locations, not one: agents used to live in the config directory and now
 * also live in `~/.agents`, and both are still read so an existing setup keeps
 * working after the move. Returned unfiltered because the caller reads each
 * directory anyway and a missing one costs nothing.
 */
export function userAgentDirs(io: DiscoveryIo): string[] {
  return [
    io.path.join(piAgentDirectory(io.environment, io.homeDirectory, io.path), AGENTS_DIR_NAME),
    io.path.join(io.homeDirectory, DOT_AGENTS_DIR_NAME),
  ];
}

/** The user-level settings file. Always resolvable, unlike the project one. */
export function getUserAgentSettingsPath(io: DiscoveryIo): string {
  return io.path.join(piAgentDirectory(io.environment, io.homeDirectory, io.path), SETTINGS_FILE_NAME);
}

/** The project settings file, or null when `cwd` sits under no project root. */
export async function getProjectAgentSettingsPath(io: DiscoveryIo, cwd: string): Promise<string | null> {
  const projectRoot = await findConfiguredProjectRoot(io, cwd);
  return projectRoot ? io.path.join(projectRoot, io.configDirName, SETTINGS_FILE_NAME) : null;
}

/**
 * Project agent directories for `cwd`.
 *
 * `readDirs` holds only directories that exist, so discovery never stats twice.
 * `preferredDir` is where a newly created agent should be written, and is
 * returned whether or not it exists yet.
 */
export async function resolveNearestProjectAgentDirs(
  io: DiscoveryIo,
  cwd: string,
): Promise<{ readDirs: string[]; preferredDir: string | null }> {
  const projectRoot = await findConfiguredProjectRoot(io, cwd);
  if (!projectRoot) return { readDirs: [], preferredDir: null };

  const preferredDir = io.path.join(projectRoot, io.configDirName, AGENTS_DIR_NAME);
  const readDirs: string[] = [];
  if (await isDirectory(io, preferredDir)) readDirs.push(preferredDir);

  return { readDirs, preferredDir };
}
