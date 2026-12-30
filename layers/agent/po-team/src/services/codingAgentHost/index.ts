/**
 * Facts about the host the coding agent runs on: its installation and the
 * executables it can launch.
 *
 * The config directory is normally `.pi`, but a rebranded build of the coding
 * agent can rename it, so the real name is discovered from the running
 * installation rather than assumed. Discovery order runs from most to least
 * authoritative: the loaded module's own export, then an explicitly configured
 * package root, then a walk upward from the process entry point, then the
 * default.
 *
 * Node-only: an installation and its executables are files on this host. The
 * edge build swaps in `index.edge.ts`, where neither exists.
 *
 * DESIGN PATTERNS:
 * - Every discovery step is best-effort. A detached runner must still start
 *   when package metadata is unreadable, so failures fall through to the default
 *
 * PERFORMANCE:
 * Discovery is memoized per package root because the uncached path walks from
 * the entry point to the filesystem root, reading and parsing a package.json
 * per level.
 */

import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

const DEFAULT_CONFIG_DIR_NAME = '.pi';
const PI_CODING_AGENT_PACKAGE_NAME = '@earendil-works/pi-coding-agent';
const ACCESS_MODE_EXECUTE = 1;

type FileContext = Parameters<FileSystem['readTextFile']>[1];

/** Whether this host may execute the file, by the operating system's own rule. */
export async function canExecute(
  filePath: string,
  fs: FileSystem,
  context: FileContext = BACKGROUND_CONTEXT,
): Promise<boolean> {
  if (!fs.access) return false;
  try {
    return (await fs.access(filePath, ACCESS_MODE_EXECUTE, context)).ok;
  } catch {
    return false;
  }
}

/**
 * Resolve a path through symlinks for use with a filesystem watcher.
 *
 * libuv's Windows watcher cannot mix an 8.3 short path used at registration
 * with the long paths it reports in events, so watchers register the real path.
 * An unresolvable path is returned unchanged; watching it may still work.
 */
export async function resolveWatchPath(
  watchPath: string,
  nativeRealpath?: (filePath: string) => Promise<string>,
): Promise<string> {
  if (!nativeRealpath) return watchPath;
  try {
    return await nativeRealpath(watchPath);
  } catch {
    // The path may not exist yet, or realpath may be unsupported here.
    return watchPath;
  }
}

function validConfigDirName(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Read the config dir name from a directory, if it is the coding agent's package root. */
async function readConfigDirNameFromPackageRoot(
  path: Path.Path,
  packageRoot: string | undefined,
  fs: FileSystem,
  context: FileContext,
): Promise<string | undefined> {
  if (!packageRoot) return undefined;
  try {
    const read = await fs.readTextFile(path.join(packageRoot, 'package.json'), context);
    if (!read.ok) return undefined;
    const manifest: unknown = JSON.parse(read.value);
    if (typeof manifest !== 'object' || manifest === null) return undefined;

    const record = manifest as { name?: unknown; piConfig?: unknown };
    if (record.name !== PI_CODING_AGENT_PACKAGE_NAME) return undefined;

    const piConfig =
      typeof record.piConfig === 'object' && record.piConfig !== null
        ? (record.piConfig as { configDir?: unknown })
        : undefined;
    return validConfigDirName(piConfig?.configDir);
  } catch {
    // Absent or malformed metadata simply means this is not the package root.
    return undefined;
  }
}

async function resolveConfigDirNameFromPackageJson(
  path: Path.Path,
  entryPoint: string | undefined,
  packageRoot: string | undefined,
  fs: FileSystem,
  context: FileContext,
): Promise<string | undefined> {
  const configuredRootValue = await readConfigDirNameFromPackageRoot(path, packageRoot, fs, context);
  if (configuredRootValue) return configuredRootValue;
  if (!entryPoint) return undefined;

  try {
    const canonical = await fs.canonicalPath(entryPoint, context);
    if (!canonical.ok) return undefined;
    let dir = path.dirname(canonical.value);
    while (dir !== path.dirname(dir)) {
      const value = await readConfigDirNameFromPackageRoot(path, dir, fs, context);
      if (value) return value;
      dir = path.dirname(dir);
    }
  } catch {
    // Package metadata lookup is best-effort; a detached runner must not fail here.
  }
  return undefined;
}

/** Resolve the config directory name from explicit inputs. Pure with respect to its arguments. */
export async function resolveConfigDirName(
  path: Path.Path,
  codingAgentModule?: unknown,
  entryPoint?: string,
  packageRoot?: string,
  fs?: FileSystem,
  context: FileContext = BACKGROUND_CONTEXT,
): Promise<string> {
  const moduleValue =
    codingAgentModule && typeof codingAgentModule === 'object'
      ? validConfigDirName((codingAgentModule as { CONFIG_DIR_NAME?: unknown }).CONFIG_DIR_NAME)
      : undefined;
  if (moduleValue) return moduleValue;
  if (!fs) return DEFAULT_CONFIG_DIR_NAME;
  return (
    (await resolveConfigDirNameFromPackageJson(path, entryPoint, packageRoot, fs, context)) ?? DEFAULT_CONFIG_DIR_NAME
  );
}

let discovered = new WeakMap<object, Map<string, Promise<string>>>();

/** This installation's config directory name, walking up from the entry point. Memoized per root. */
export function discoverConfigDirName(
  path: Path.Path,
  packageRoot: string | undefined,
  owner: object,
  fs?: FileSystem,
  context: FileContext = BACKGROUND_CONTEXT,
  entryPoint?: string,
): Promise<string> {
  let names = discovered.get(owner);
  if (!names) {
    names = new Map();
    discovered.set(owner, names);
  }
  const key = packageRoot ?? '';
  let name = names.get(key);
  if (!name) {
    name = resolveConfigDirName(path, undefined, entryPoint, packageRoot, fs, context);
    names.set(key, name);
  }
  return name;
}

/**
 * Drop the memoized names.
 *
 * The installation cannot change under a running process, so this exists for
 * tests that vary the environment between cases.
 */
export function resetConfigDirNameCache(): void {
  discovered = new WeakMap();
}
