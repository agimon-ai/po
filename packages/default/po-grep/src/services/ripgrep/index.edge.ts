import { resolveInputPath } from '@agimon-ai/po-hashline/files';
import { formatSize } from '@agimon-ai/po-hashline/truncate';
import { Effect } from 'effect';

import { GrepFailure } from '../../dataTypes/grepErrors';
import { runGrepEffect } from '../grepEffect';
import {
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_OUTPUT_BYTES,
  grepSearchEffect,
  type GrepSearchResult,
} from '../grepSearch';
import { limitMatches } from '../matchLimit';
import type { RipgrepRequest, RipgrepResult } from './type';

// The edge form of ./index: the Worker cannot start a process, so the search walks the session filesystem in
// process. It returns the same rows as ripgrep, and says in the result what it did not search or left out.
export { argumentsFor } from './arguments';
export { limitMatches };

/** Most paths a notice names before it counts the rest. */
const NOTICE_PATHS = 5;

export function runRipgrep(request: RipgrepRequest): Promise<RipgrepResult> {
  return runGrepEffect(ripgrepEffect(request), request.signal);
}

export function ripgrepEffect(request: RipgrepRequest): Effect.Effect<RipgrepResult, Error> {
  return Effect.gen(function* () {
    const { params, cwd, filesystem } = request;
    if (!filesystem)
      return yield* Effect.fail(
        new GrepFailure({ message: 'Searching without ripgrep needs the session filesystem.' }),
      );
    const search = yield* grepSearchEffect({
      filesystem,
      paths: request.paths,
      pattern: params.pattern,
      target: resolveInputPath(params.path ?? '.', cwd, request.paths, request.hostRuntime),
      cwd,

      ignoreCase: params.ignoreCase,
      literal: params.literal,
      context: params.context,
      glob: params.glob,
      limit: params.limit,
    });
    const rows = search.lines.join('\n');
    const notices = noticesFor(search, params.limit);
    const text = `${rows === '' ? 'No matches found' : limitMatches(rows, params.limit)}${
      notices.length > 0 ? `\n\n${notices.map((notice) => `[${notice}]`).join('\n')}` : ''
    }`;
    const details = {
      ...(search.truncated ? { truncated: true } : {}),
      ...(search.limited ? { limited: true } : {}),
      ...(search.oversized.length > 0 ? { oversized: search.oversized } : {}),
      ...(search.failures.length > 0 ? { failures: search.failures } : {}),
    };
    return { content: [{ type: 'text' as const, text }], ...(Object.keys(details).length > 0 ? { details } : {}) };
  });
}

/** What the model must be told so a partial search is not read as a complete one. */
function noticesFor(search: GrepSearchResult, limit: number | undefined): string[] {
  const notices: string[] = [];
  if (search.limited) notices.push(`Match limit of ${limit} reached; narrow the pattern or raise the limit`);
  if (search.truncated) {
    notices.push(`Output stopped at ${formatSize(DEFAULT_MAX_OUTPUT_BYTES)}; narrow the search`);
  }
  if (search.oversized.length > 0) {
    notices.push(`Not searched, over ${formatSize(DEFAULT_MAX_FILE_BYTES)}: ${list(search.oversized)}`);
  }
  if (search.failures.length > 0) {
    notices.push(
      `Not searched: ${list(search.failures.map((failure) => `${failure.path} (${failure.message.replace(/\s+/gu, ' ')})`))}`,
    );
  }
  return notices;
}

function list(items: readonly string[]): string {
  const shown = items.slice(0, NOTICE_PATHS).join(', ');
  return items.length > NOTICE_PATHS ? `${shown}, and ${items.length - NOTICE_PATHS} more` : shown;
}
