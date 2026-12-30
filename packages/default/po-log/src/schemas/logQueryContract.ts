import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import type { LogQueryReader } from '@agimon-ai/po-logsink';

import type { LogsinkScope } from './logsink';

/** Bound per session. The host owns tenant isolation, history visibility and physical expiry.
 * Open must constrain all reads (including status and aggregates) before pagination. */
export interface RetainedLogQueries {
  readonly sessionId: string;
  readonly history?: boolean;
  readonly retentionMs: number;
  open(scope: Readonly<LogsinkScope>): LogQueryReader;
}

export const PO_RETAINED_LOG_QUERIES = defineServiceContract<RetainedLogQueries>('po/retained-log-queries', {
  scope: 'session',
  description: 'Opens a reader for retained logs visible to this session within its tenant.',
});
