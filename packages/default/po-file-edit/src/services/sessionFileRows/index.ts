import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { Effect, type Path } from 'effect';

import type { FilesItemView } from '../../types/webFiles';
import { confirmedChanges, foldEntries, foldVersions, isDiffable, parseTimeline } from '../fileChanges';
import { runFileEdit, fileIo } from '../fileEditIo';
import { filterPoIgnoredFiles } from '../poIgnore';

export interface SessionFileRowsInput {
  readonly path: Path.Path;
  invocation?: PoInvocation['Service'];
  /** The timeline file's text. */
  readonly content: string;
  readonly cwd: string;
  /** Whether the file is still there to be opened. */
  readonly exists: (filePath: string) => Promise<boolean>;
  /** The project's `.poignore` text. Throws when it cannot be read, which leaves every row in. */
  readonly readIgnoreFile: () => Promise<string>;
}

/**
 * Presents a session's timeline as the rows the dock lists.
 *
 * A file the session changed and then removed is left out, and so is a path a
 * bash call only touched: a command that moves a modification time without
 * changing a byte is not an edit, and listing it buries the ones that are. The
 * dock is a list of things to open, and a row that can only ever answer "this
 * is gone" is a dead end; the timeline still holds the change, so a tab already
 * open on the file keeps working and says so.
 */
export async function sessionFileRows({
  path,
  invocation,
  content,
  cwd,
  exists,
  readIgnoreFile,
}: SessionFileRowsInput): Promise<FilesItemView[]> {
  const events = confirmedChanges(parseTimeline(content));
  const entries = foldEntries(events);
  const present = await runFileEdit(
    invocation,
    Effect.forEach(entries, (entry) => fileIo(() => exists(entry.path)), { concurrency: 8 }),
  );
  const items = entries
    .filter((_entry, index) => present[index])
    .map((entry) => ({
      path: entry.path,
      relPath: path.relative(cwd, entry.path) || entry.path,
      tool: entry.tool,
      at: entry.at,
      count: entry.count,
      diffable: isDiffable(foldVersions(events, entry.path)),
    }));

  try {
    return filterPoIgnoredFiles(items, await readIgnoreFile());
  } catch {
    return items;
  }
}
