import { BACKGROUND_CONTEXT, type FileError, type FileSystem, type Result } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

export interface McpConfigFileStat {
  readonly mtimeMs: number;
  readonly size: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
  isFile(): boolean;
}

export interface McpConfigFiles {
  access(filePath: string): Promise<void>;
  readFile(filePath: string, encoding: 'utf8'): Promise<string>;
  readFile(filePath: string): Promise<Uint8Array>;
  realpath(filePath: string): Promise<string>;
  lstat(filePath: string): Promise<McpConfigFileStat>;
  stat(filePath: string): Promise<McpConfigFileStat>;
}

const POSIX_CODE_BY_FILE_ERROR: Partial<Record<FileError['code'], string>> = {
  not_found: 'ENOENT',
  permission_denied: 'EACCES',
  already_exists: 'EEXIST',
  not_directory: 'ENOTDIR',
  is_directory: 'EISDIR',
  not_empty: 'ENOTEMPTY',
  loop: 'ELOOP',
  invalid: 'EINVAL',
  not_supported: 'ENOTSUP',
};

function toNodeStyleError(error: FileError): Error & { code?: string } {
  const code = error.nativeCode ?? POSIX_CODE_BY_FILE_ERROR[error.code];
  const wrapped = new Error(error.message, { cause: error }) as Error & { code?: string };
  if (code) wrapped.code = code;
  return wrapped;
}

function enoentError(filePath: string): Error & { code: string } {
  const error = new Error(`ENOENT: no such file or directory, access '${filePath}'`) as Error & { code: string };
  error.code = 'ENOENT';
  return error;
}

function unwrap<T>(result: Result<T, FileError>): T {
  if (!result.ok) throw toNodeStyleError(result.error);
  return result.value;
}

function toStat(info: { kind: string; mtimeMs: number; size: number }): McpConfigFileStat {
  return {
    mtimeMs: info.mtimeMs,
    size: info.size,
    isDirectory: () => info.kind === 'directory',
    isSymbolicLink: () => info.kind === 'symlink',
    isFile: () => info.kind === 'file',
  };
}

function isConfigFiles(value: FileSystem | McpConfigFiles): value is McpConfigFiles {
  return 'realpath' in value && typeof value.realpath === 'function';
}

/** Local projection and settings adapter over the host Effect FileSystem. The Worker binds savedMcpState instead. */
export function createConfigFiles(fs: FileSystem): McpConfigFiles {
  const readFile = (async (filePath: string, encoding?: 'utf8'): Promise<string | Uint8Array> =>
    encoding === 'utf8'
      ? unwrap(await fs.readTextFile(filePath, BACKGROUND_CONTEXT))
      : unwrap(await fs.readBinaryFile(filePath, BACKGROUND_CONTEXT))) as McpConfigFiles['readFile'];

  return {
    async access(filePath: string): Promise<void> {
      if (fs.access) {
        unwrap(await fs.access(filePath, undefined, BACKGROUND_CONTEXT));
        return;
      }
      if (!unwrap(await fs.exists(filePath, BACKGROUND_CONTEXT))) throw enoentError(filePath);
    },
    readFile,
    async realpath(filePath: string): Promise<string> {
      return unwrap(await fs.canonicalPath(filePath, BACKGROUND_CONTEXT));
    },
    async lstat(filePath: string): Promise<McpConfigFileStat> {
      return toStat(unwrap(await fs.fileInfo(filePath, BACKGROUND_CONTEXT)));
    },
    async stat(filePath: string): Promise<McpConfigFileStat> {
      const info = fs.statInfo
        ? await fs.statInfo(filePath, BACKGROUND_CONTEXT)
        : await fs.fileInfo(filePath, BACKGROUND_CONTEXT);
      return toStat(unwrap(info));
    },
  };
}

export function toConfigFiles(fs: FileSystem | McpConfigFiles): McpConfigFiles {
  return isConfigFiles(fs) ? fs : createConfigFiles(fs);
}

export function requireConfigFiles(fs: FileSystem | McpConfigFiles | undefined): McpConfigFiles {
  if (!fs) throw new Error('MCP configuration access requires the host filesystem.');
  return toConfigFiles(fs);
}

export async function stageConfig(fs: FileSystem, directory: string, file: string, contents: string): Promise<void> {
  unwrap(await fs.createDir(directory, { mode: 0o700, recursive: true }, BACKGROUND_CONTEXT));
  if (fs.writeFileWithOptions) {
    unwrap(await fs.writeFileWithOptions(file, contents, { mode: 0o600 }, BACKGROUND_CONTEXT));
    return;
  }
  unwrap(await fs.writeFile(file, contents, BACKGROUND_CONTEXT));
  if (fs.setMode) unwrap(await fs.setMode(file, 0o600, BACKGROUND_CONTEXT));
}

export async function createStagingDirectory(
  fs: FileSystem,
  path: Path.Path,
  temporaryDirectory?: string,
): Promise<string> {
  const directory =
    temporaryDirectory !== undefined
      ? await (async () => {
          const candidate = path.join(temporaryDirectory, `po-mcp-settings-${crypto.randomUUID()}`);
          unwrap(await fs.createDir(candidate, { recursive: false, mode: 0o700 }, BACKGROUND_CONTEXT));
          return candidate;
        })()
      : unwrap(await fs.createTempDir('po-mcp-settings-', BACKGROUND_CONTEXT));
  try {
    if (fs.setMode) unwrap(await fs.setMode(directory, 0o700, BACKGROUND_CONTEXT));
    return directory;
  } catch (error) {
    await removeStagingDirectory(fs, directory);
    throw error;
  }
}

export async function removeStagingDirectory(fs: FileSystem, directory: string): Promise<void> {
  unwrap(await fs.remove(directory, { recursive: true, force: true }, BACKGROUND_CONTEXT));
}

const NEW_CONFIG_FILE_MODE = 0o600;
const CONFIG_DIRECTORY_MODE = 0o700;

/** The parsed file, `undefined` when it does not exist, or `null` when it is not JSON. */
export async function readJsonDocument(fs: FileSystem, filePath: string): Promise<{ document: unknown } | null> {
  const result = await fs.readTextFile(filePath, BACKGROUND_CONTEXT);
  if (!result.ok) {
    if (result.error.code === 'not_found') return { document: undefined };
    throw toNodeStyleError(result.error);
  }
  try {
    return { document: JSON.parse(result.value) as unknown };
  } catch {
    return null;
  }
}

/** Writes beside the target and renames over it, keeping the file's own permissions when supplied. */
export async function writeJsonAtomically(
  fs: FileSystem,
  path: Path.Path,
  filePath: string,
  value: unknown,
  existingMode?: () => Promise<number | undefined>,
): Promise<void> {
  let mode = NEW_CONFIG_FILE_MODE;
  if (existingMode) {
    try {
      const current = await existingMode();
      if (current !== undefined) mode = current & 0o777;
    } catch (error) {
      if ((error as { code?: string }).code !== 'ENOENT') throw error;
    }
  }
  unwrap(
    await fs.createDir(path.dirname(filePath), { recursive: true, mode: CONFIG_DIRECTORY_MODE }, BACKGROUND_CONTEXT),
  );
  const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
  const payload = `${JSON.stringify(value, null, 2)}\n`;
  try {
    if (fs.writeFileWithOptions) {
      unwrap(await fs.writeFileWithOptions(temporary, payload, { mode }, BACKGROUND_CONTEXT));
    } else {
      unwrap(await fs.writeFile(temporary, payload, BACKGROUND_CONTEXT));
      if (fs.setMode) unwrap(await fs.setMode(temporary, mode, BACKGROUND_CONTEXT));
    }
    unwrap(await fs.renameFile(temporary, filePath, BACKGROUND_CONTEXT));
  } catch (error) {
    await fs.remove(temporary, { force: true }, BACKGROUND_CONTEXT);
    throw error;
  }
}
