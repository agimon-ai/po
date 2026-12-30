import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from '@agimon-ai/po-contract/context';
import { getOrThrow, type FileSystem } from '@agimon-ai/po-contract/env';
import ignore from 'ignore';

const EXCLUDED_DIRECTORIES = new Set(['.git', 'node_modules']);
const IGNORE_FILES = ['.gitignore', '.poignore'];
const FILE_QUERY_TIMEOUT_MS = 2000;
const MAX_FILE_RESULTS = 50;

/**
 * The project's ignore test, or nothing when it declares no rules.
 *
 * Only the session root's files are read. A nested .gitignore would need one
 * matcher per directory, and the cost of skipping it is a suggestion that
 * should not have been offered rather than a file that cannot be opened. An
 * unreadable or malformed file leaves completion listing everything, because
 * hiding the tree is the worse failure.
 */
async function readIgnoreRules(
  fs: FileSystem,
  cwd: string,
  context: Context,
): Promise<((relativePath: string) => boolean) | undefined> {
  const rules = (
    await Promise.all(
      IGNORE_FILES.map(async (name) => {
        try {
          const result = await fs.readTextFile(getOrThrow(await fs.joinPath([cwd, name], context)), context);
          return result.ok ? result.value : '';
        } catch {
          return '';
        }
      }),
    )
  ).join('\n');
  if (rules.trim().length === 0) return undefined;
  try {
    const matcher = ignore().add(rules);
    return (relativePath: string): boolean => matcher.ignores(relativePath);
  } catch {
    return undefined;
  }
}

/** Bounded, read-only file completion under `cwd`, honoring its root ignore files. */
export async function listSessionFiles(
  fs: FileSystem,
  cwd: string,
  query: string,
  signal: AbortSignal,
  { suffix, limit = MAX_FILE_RESULTS }: { suffix?: string; limit?: number } = {},
): Promise<string[]> {
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const isIgnored = await readIgnoreRules(fs, cwd, context);
  const deadline = Date.now() + FILE_QUERY_TIMEOUT_MS;
  const pending = [''];
  let next = 0;
  const matches: string[] = [];

  // Keep separators as required tokens while allowing gaps between path fragments.
  const queryParts = query.split(/(\/)/u);
  const matchesQuery = (file: string): boolean => {
    const lower = file.toLowerCase();
    let start = 0;
    return queryParts.every((part) => {
      const index = lower.indexOf(part, start);
      start = index + part.length;
      return index !== -1;
    });
  };
  const compareMatches = (left: string, right: string): number =>
    Number(right.toLowerCase().includes(query)) - Number(left.toLowerCase().includes(query)) ||
    left.localeCompare(right);
  while (next < pending.length && matches.length < limit) {
    if (signal.aborted) {
      throw signal.reason instanceof Error ? signal.reason : new Error('File completion was aborted.');
    }
    // ponytail: Return matches found so far on huge trees; a search index is the upgrade path.
    if (Date.now() > deadline && next > 0) break;
    const relativeDirectory = pending[next++];
    if (relativeDirectory === undefined) break;
    if (suffix === undefined && relativeDirectory !== '' && matchesQuery(`${relativeDirectory}/`)) {
      matches.push(`${relativeDirectory}/`);
    }
    if (matches.length === limit) break;
    const directory = relativeDirectory === '' ? cwd : getOrThrow(await fs.joinPath([cwd, relativeDirectory], context));
    const entries = getOrThrow(await fs.listDir(directory, context));
    const matchingDirectories: string[] = [];
    for (const entry of entries) {
      // Ignore rules are written in posix form, and so is every result.
      const file = relativeDirectory === '' ? entry.name : `${relativeDirectory}/${entry.name}`;
      if (entry.kind === 'directory') {
        // An ignored directory is pruned rather than filtered at its leaves:
        // walking a build cache is what exhausts the completion budget. The
        // trailing slash is what makes a directory-only rule such as
        // '.nx-cache/' match.
        if (EXCLUDED_DIRECTORIES.has(entry.name) || isIgnored?.(`${file}/`) === true) continue;
        // Explore a matching folder before its siblings so its files follow it.
        if (query && matchesQuery(`${file}/`)) matchingDirectories.push(file);
        else pending.push(file);
      } else if (
        entry.kind === 'file' &&
        (suffix === undefined || file.endsWith(suffix)) &&
        isIgnored?.(file) !== true &&
        matchesQuery(file)
      ) {
        matches.push(file);
      }
      if (matches.length === limit) break;
    }
    pending.splice(next, 0, ...matchingDirectories.sort(compareMatches));
  }

  return matches.sort(compareMatches);
}
