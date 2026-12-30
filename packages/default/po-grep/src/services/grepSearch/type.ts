import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

/** One search through a FileSystem, with the options ripgrep would be given. */
export interface GrepSearchRequest {
  readonly paths: Pick<Path.Path, 'dirname' | 'join'>;
  readonly filesystem: FileSystem;
  readonly pattern: string;
  /** The absolute file or directory to search. */
  readonly target: string;
  /** Where relative `glob` patterns are anchored, as ripgrep anchors them at its working directory. */
  readonly cwd: string;
  readonly signal: AbortSignal | undefined;
  readonly ignoreCase?: boolean | undefined;
  readonly literal?: boolean | undefined;
  /** Context lines around every match. Zero prints none and no separators. */
  readonly context?: number | undefined;
  readonly glob?: string | undefined;
  /** Stop once more than this many matches were found. */
  readonly limit?: number | undefined;
  /** Files larger than this are named instead of searched. Defaults to 8 MiB. */
  readonly maxFileBytes?: number | undefined;
  /** Stop once the rows reach this size. Defaults to 8 MiB. */
  readonly maxOutputBytes?: number | undefined;
}

/** A path the search could not read, and why. */
export interface GrepSearchFailure {
  readonly path: string;
  readonly message: string;
}

export interface GrepSearchResult {
  /** Rows in ripgrep's `path:line:text` / `path-line-text` / `--` form, in path order. */
  readonly lines: string[];
  /** Matching lines found, including any after `limit` was passed. */
  readonly matches: number;
  /** More matches than `limit` exist. */
  readonly limited: boolean;
  /** The rows hit `maxOutputBytes`, so later matches are missing. */
  readonly truncated: boolean;
  /** Files over `maxFileBytes`, which were not searched. */
  readonly oversized: string[];
  /** Files and directories that could not be read, which were not searched. */
  readonly failures: GrepSearchFailure[];
}
