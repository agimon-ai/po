import { CALENDAR_REQUEST_SQL } from '../../constants/calendar';

/** Keep SQLite query and expression-index syntax identical. */
export const CALENDAR_SQLITE_FIELDS = {
  field: (path: string, column = 'data') => `json_extract(${column},'$.${path}')`,
};
const { field } = CALENDAR_SQLITE_FIELDS;

export const CALENDAR_HOST_INDEX_SQL = [
  ...CALENDAR_REQUEST_SQL,
  'ALTER TABLE calendar_outbox ADD COLUMN eligible_retry_at BIGINT',
  'CREATE TABLE calendar_index_state (name TEXT PRIMARY KEY, cursor TEXT NOT NULL)',
  'CREATE TABLE calendar_actionable_deadlines (occurrence_id TEXT PRIMARY KEY, phase TEXT NOT NULL, deadline_ms INTEGER NOT NULL)',
  'CREATE TABLE calendar_event_lanes(event_id TEXT PRIMARY KEY, setup TEXT NOT NULL, host TEXT NOT NULL, session_id TEXT NOT NULL)',
  `CREATE TABLE calendar_pending_jobs(occurrence_id TEXT PRIMARY KEY,event_id TEXT NOT NULL,lane TEXT NOT NULL,sequence INTEGER NOT NULL,workspace TEXT NOT NULL,principal TEXT NOT NULL,external_eligible INTEGER NOT NULL,local_wake_eligible INTEGER NOT NULL, local_pinned_session_id TEXT NOT NULL,local_unclaimable INTEGER NOT NULL)`,
  'CREATE TABLE calendar_pending_wakes(occurrence_id TEXT PRIMARY KEY,wake_due_at INTEGER NOT NULL,retry_attempts INTEGER NOT NULL)',
  `CREATE TABLE calendar_lane_worker_scopes(session_id TEXT NOT NULL,setup TEXT NOT NULL,host TEXT NOT NULL,security_scope TEXT NOT NULL,workspace TEXT NOT NULL,principal TEXT NOT NULL,next_retry_at_ms INTEGER NOT NULL, PRIMARY KEY(setup,host,security_scope,session_id))`,
  ...calendarIndexSupport('calendar'),
];
export function calendarIndexSupport(prefix: string) {
  return [
    'CREATE INDEX calendar_outbox_retry ON calendar_outbox(eligible_retry_at,occurrence_id) WHERE eligible_retry_at IS NOT NULL',
    `CREATE INDEX calendar_outbox_event ON calendar_outbox(${field('request.record.recordId')})`,
    `CREATE INDEX calendar_active_due ON calendar_events(CAST(${field('nextDueAt')} AS BIGINT),id) WHERE ${field('status')}='active'`,
    `CREATE INDEX calendar_owner ON calendar_events(${field('owner.sessionId')})`,
    `CREATE INDEX calendar_source ON calendar_events(${field('source.packageName')},${field('source.externalId')})`,
    `CREATE INDEX calendar_global ON calendar_events(id) WHERE ${field('owner.level')}='global' AND ${field('owner.principal')} IS NULL`,
    `CREATE INDEX calendar_occ_local ON calendar_occurrences(${field('state')},event_id) WHERE ${field('centralJob')} IS NULL`,
    `CREATE INDEX calendar_occ_live ON calendar_occurrences(event_id,${field('state')}) WHERE ${field('state')} IN ('queued','running')`,
    `CREATE INDEX calendar_occ_central_lane_seq ON calendar_occurrences(${field('centralJob.lane.setupDigest')},${field('centralJob.lane.securityScope')},${field('centralJob.lane.targetHostId')},${field('centralJob.sequence')}) WHERE ${field('centralJob.phase')}='pending'`,
    'CREATE INDEX calendar_deadline ON calendar_actionable_deadlines(deadline_ms,occurrence_id)',
    'CREATE INDEX calendar_event_lane_lookup ON calendar_event_lanes(setup,host,session_id,event_id)',
    'CREATE INDEX calendar_pending_event ON calendar_pending_jobs(event_id,sequence)',
    ...['internal', 'external'].flatMap((kind) =>
      ['shared', 'private'].map(
        (visibility) =>
          `CREATE INDEX calendar_pending_${kind}_${visibility} ON calendar_pending_jobs(lane,workspace,${visibility === 'private' ? 'principal,' : ''}${kind === 'internal' ? 'local_pinned_session_id,' : ''}sequence) WHERE ${kind === 'internal' ? 'local_unclaimable=0 AND local_wake_eligible=1' : 'external_eligible=1'} AND principal${visibility === 'private' ? '<>' : '='}''`,
      ),
    ),
    'CREATE INDEX calendar_wake_due ON calendar_pending_wakes(wake_due_at,occurrence_id)',
    'CREATE INDEX calendar_worker_session ON calendar_lane_worker_scopes(session_id)',
    ...['', 'workspace,', 'principal,', 'workspace,principal,'].map(
      (scope, i) =>
        `CREATE INDEX calendar_worker_scope_${i} ON calendar_lane_worker_scopes(setup,host,security_scope,${scope}next_retry_at_ms,session_id)`,
    ),
  ].map((statement) => statement.replaceAll('calendar_', prefix + '_'));
}
