import { createGitFs, requireGitHost, type GitHostCapabilities } from '../gitHostCapabilities';

const OWNER_ONLY_FILE = 0o600;

/**
 * Writes JSON so a reader never sees a half-written file.
 *
 * The registry is read by the same process that writes it, and by a later
 * process after a crash. A plain write can be interrupted between the truncate
 * and the last byte, which leaves a file that parses as nothing and loses every
 * record in it. Writing beside the target and renaming makes the swap atomic on
 * the same filesystem, so a reader sees either the old file or the new one.
 */
export async function writeJsonAtomic(
  file: string,
  value: unknown,
  host?: Pick<GitHostCapabilities, 'fs' | 'path' | 'hostProcess'>,
): Promise<void> {
  const { fs: rawFs, path, hostProcess } = requireGitHost(host as GitHostCapabilities | undefined);
  const fs = createGitFs(rawFs, hostProcess);
  const directory = path.dirname(file);
  await fs.mkdir(directory, { recursive: true });
  const temporary = path.join(directory, `.${path.basename(file)}.${crypto.randomUUID()}.tmp`);
  await fs.writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: OWNER_ONLY_FILE });
  await fs.rename(temporary, file);
}

/** Torn, missing and directory records have no JSON. Other I/O failures must stop registry updates. */
export async function readJson<T>(file: string, host?: Pick<GitHostCapabilities, 'fs'>): Promise<T | undefined> {
  const { fs: rawFs } = requireGitHost(host as GitHostCapabilities | undefined);
  const fs = createGitFs(rawFs);
  try {
    return JSON.parse(await fs.readTextFile(file)) as T;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    if (error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'EISDIR'))
      return undefined;
    throw error instanceof Error ? error : new Error('Registry read failed.', { cause: error });
  }
}
