import { FileTooLargeError, readBoundedFile, type FileSystem } from '@agimon-ai/po-core/platform';
import { Effect, Result } from 'effect';

import { compileGlobRule, type GlobRule } from '../globMatcher';
import { grepError, grepFileInfo, grepIo, runGrepEffect } from '../grepEffect';
import { addIgnoreDirectory, EMPTY_IGNORE, isIgnored, type IgnoreState } from '../ignoreRules';
import type { GrepSearchFailure, GrepSearchRequest, GrepSearchResult } from './type';

export type { GrepSearchFailure, GrepSearchRequest, GrepSearchResult } from './type';

const encoder = new TextEncoder();

export const DEFAULT_MAX_FILE_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
const REGEXP_SPECIAL = /[.*+?^${}()|[\]\\]/gu;

/**
 * Search the files below `target` the way ripgrep does by default, through a FileSystem rather than a process: it
 * walks in path order, skips hidden entries, symbolic links and binary files, honors `.ignore`, `.rgignore` and (inside
 * a git repository) `.gitignore`, and lets an include glob override all three. A file named as the target is searched
 * whatever those say. Anything it could not search is reported in the result, never dropped silently.
 */
export function grepSearch(request: GrepSearchRequest): Promise<GrepSearchResult> {
  return runGrepEffect(grepSearchEffect(request), request.signal);
}

export const grepSearchEffect = Effect.fnUntraced(function* (request: Omit<GrepSearchRequest, 'signal'>) {
  const { filesystem, target, paths } = request;
  const matcher = yield* Effect.try({
    try: () => compileMatcher(request.pattern, request.literal === true, request.ignoreCase === true),
    catch: grepError,
  });
  const override = request.glob === undefined ? undefined : compileGlobRule(request.glob);
  const context = request.context !== undefined && request.context > 0 ? request.context : 0;
  const maxFileBytes = request.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxOutputBytes = request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const lines: string[] = [];
  const oversized: string[] = [];
  const failures: GrepSearchFailure[] = [];
  let outputBytes = 0;
  let matches = 0;
  let limited = false;
  let truncated = false;

  const done = (): boolean => limited || truncated;

  /** Append one row, or report that the byte cap was reached. */
  const emit = (row: string): boolean => {
    const bytes = encoder.encode(row).byteLength + 1;
    if (outputBytes + bytes > maxOutputBytes) {
      truncated = true;
      return false;
    }
    outputBytes += bytes;
    lines.push(row);
    return true;
  };

  const searchFile = Effect.fnUntraced(function* (path: string, explicit: boolean) {
    const read = yield* Effect.result(grepIo((context) => readBoundedFile(filesystem, path, maxFileBytes, context)));
    if (Result.isFailure(read)) {
      const error = read.failure;
      if (error.cause instanceof FileTooLargeError) oversized.push(path);
      else if (explicit) return yield* Effect.fail(error);
      else failures.push({ path, message: error.message });
      return;
    }
    const bytes = read.success;
    const text = new TextDecoder().decode(bytes);
    const nul = bytes.indexOf(0);
    if (nul !== -1) {
      // ripgrep skips binary files met while walking, but reports a match in one it was asked for by name.
      if (explicit && text.split(/[\n\0]/u).some((line) => matcher.test(line))) {
        matches += 1;
        emit(`${path}: binary file matches (found "\\0" byte around offset ${nul})`);
      }
      return;
    }
    const rows = text.split('\n');
    if (rows.at(-1) === '') rows.pop();
    const matching = new Set<number>();
    for (const [index, row] of rows.entries()) {
      if (index > 0 && index % 32768 === 0) {
        yield* Effect.yieldNow;
      }
      if (matcher.test(row)) matching.add(index);
    }
    if (matching.size === 0) return;

    let lastPrinted = -1;
    for (const index of matching) {
      const first = Math.max(index - context, lastPrinted + 1);
      const last = Math.min(index + context, rows.length - 1);
      // A new group starts at the file's first match or after a gap, and ripgrep separates it from the one before.
      const startsGroup = lastPrinted === -1 || first > lastPrinted + 1;
      if (context > 0 && startsGroup && lines.length > 0 && !emit('--')) return;
      for (let line = first; line <= last; line += 1) {
        const isMatch = matching.has(line);
        if (!emit(`${path}${isMatch ? ':' : '-'}${line + 1}${isMatch ? ':' : '-'}${rows[line] ?? ''}`)) return;
        if (isMatch) matches += 1;
        lastPrinted = line;
      }
    }
    if (request.limit !== undefined && matches > request.limit) limited = true;
  });

  const walk = Effect.fnUntraced(function* (
    directory: string,
    inherited: IgnoreState,
    root: boolean,
  ): Effect.fn.Return<void, Error> {
    const listing = yield* grepIo((context) => filesystem.listDir(directory, context));
    if (!listing.ok) {
      if (root) return yield* Effect.fail(listing.error);
      failures.push({ path: directory, message: listing.error.message });
      return;
    }
    const entries = [...listing.value].sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    const files = new Set(entries.filter((entry) => entry.kind === 'file').map((entry) => entry.name));
    const state = addIgnoreDirectory(
      inherited,
      directory,
      yield* readIgnoreFiles(filesystem, paths, directory, failures, files),
      entries.some((entry) => entry.name === '.git'),
    );
    for (const entry of entries) {
      if (done()) return;

      // ripgrep does not follow links met while walking.
      if (entry.kind === 'symlink') continue;
      const path = paths.join(directory, entry.name);
      const isDirectory = entry.kind === 'directory';
      if (!isIncluded(path, entry.name, isDirectory, state, override, request.cwd)) continue;
      if (isDirectory) yield* walk(path, state, false);
      else yield* searchFile(path, false);
    }
  });

  const info = yield* grepFileInfo(filesystem, target);
  if (info.kind === 'directory') {
    const ancestors: string[] = [];
    for (let directory = target; ;) {
      const parent = paths.dirname(directory);
      if (parent === directory) break;
      ancestors.unshift(parent);
      directory = parent;
    }
    let state = EMPTY_IGNORE;
    for (const directory of ancestors) {
      const git = yield* grepIo((context) => filesystem.fileInfo(paths.join(directory, '.git'), context));
      state = addIgnoreDirectory(
        state,
        directory,
        yield* readIgnoreFiles(filesystem, paths, directory, failures),
        git.ok,
      );
    }
    yield* walk(target, state, true);
  } else yield* searchFile(target, true);
  return { lines, matches, limited, truncated, oversized, failures } satisfies GrepSearchResult;
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function compileMatcher(pattern: string, literal: boolean, ignoreCase: boolean): RegExp {
  let source = literal ? pattern.replace(REGEXP_SPECIAL, '\\$&') : pattern;
  let insensitive = ignoreCase;
  if (!literal && source.startsWith('(?i)')) {
    source = source.slice(4);
    insensitive = true;
  }
  let failure: unknown;
  // Rust's regex is Unicode aware; fall back to the lenient mode for escapes only the lenient mode accepts.
  for (const unicode of [true, false]) {
    try {
      return new RegExp(source, `${unicode ? 'u' : ''}${insensitive ? 'i' : ''}`);
    } catch (error) {
      failure ??= error;
    }
  }
  throw new Error(`regex parse error:\n    ${pattern}\nerror: ${errorMessage(failure)}`);
}

/** A path relative to the working directory, which is what `--glob` patterns are matched against. */
function globPath(path: string, cwd: string): string {
  const prefix = cwd.endsWith('/') ? cwd : `${cwd}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path.replace(/^\/+/u, '');
}

function isIncluded(
  path: string,
  name: string,
  isDirectory: boolean,
  state: IgnoreState,
  override: GlobRule | undefined,
  cwd: string,
): boolean {
  if (override) {
    // A glob that matches decides alone, over ignore files and hidden names. `!glob` excludes; a plain glob includes.
    if (!(override.directoryOnly && !isDirectory) && override.matches(globPath(path, cwd))) return !override.negated;
    // With an include glob, a file it does not name is out; a directory still decides by the usual rules.
    if (!override.negated && !isDirectory) return false;
  }
  if (isIgnored(state, path, isDirectory)) return false;
  return !name.startsWith('.');
}

// Use listing evidence when available, and report failures in precedence order, not completion order.
const readIgnoreFiles = Effect.fnUntraced(function* (
  filesystem: FileSystem,
  paths: GrepSearchRequest['paths'],
  directory: string,
  failures: GrepSearchFailure[],
  known?: ReadonlySet<string>,
) {
  const results = yield* Effect.forEach(
    ['.gitignore', '.ignore', '.rgignore'],
    (name) => {
      if (known && !known.has(name)) return Effect.succeed(undefined);
      const path = paths.join(directory, name);
      return grepIo((context) => filesystem.readTextFile(path, context)).pipe(
        Effect.map((result) => ({ path, result })),
      );
    },
    { concurrency: 3 },
  );
  const [gitignore, ignore, rgignore] = results.map((entry) => {
    if (!entry) return undefined;
    const { path, result } = entry;
    if (result.ok) return result.value;
    if (result.error.code !== 'not_found') failures.push({ path, message: result.error.message });
    return undefined;
  });
  return { gitignore, ignore, rgignore };
});
