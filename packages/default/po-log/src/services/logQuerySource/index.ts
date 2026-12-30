import { createAsyncLogQueryReader, resolveGlobalLogQueryDbPath, type LogQueryReader } from '@agimon-ai/po-logsink';

import type { RetainedLogQueries } from '../../schemas/logQueryContract';
import type { LogsinkScope } from '../../schemas/logsink';

/** The host supplies its home; inspection must not run the sink's directory-creating resolver. */
export function createLogQuerySource(
  homeDirectory?: string,
  retained?: RetainedLogQueries,
  scope?: LogsinkScope,
): LogQueryReader {
  if (retained) {
    if (!scope) throw new Error('Retained log queries require a scope.');
    return retained.open(Object.freeze({ ...scope }));
  }
  if (!homeDirectory) throw new Error('Log queries require the host home directory.');
  return createAsyncLogQueryReader({ dbPath: resolveGlobalLogQueryDbPath(homeDirectory) });
}
