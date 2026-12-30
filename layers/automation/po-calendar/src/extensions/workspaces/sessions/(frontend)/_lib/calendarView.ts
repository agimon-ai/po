import type { t as translate } from '@agimon-ai/po-core/web';

export interface CalendarPanelData {
  timezone: string;
  workspace: string;
  session: string;
  days: readonly string[];
  /** Full readable headings matching `days`, such as "Today · Tuesday 24 November". */
  dayLabels?: readonly string[];
  range?: string;
  selectedDay?: number;
  events: readonly {
    id: string;
    time: string;
    title: string;
    prompt: string;
    source?: string;
    execution?: string;
    /** Untranslated workflow or action identity, independent of its displayed description. */
    executionId?: string;
    assignment?: string;
    /** The Po profile a fire runs as, when the event names one. */
    profile?: string;
    schedule: string;
    target: string;
    owner: string;
    compact?: { schedule: string; owner: string; target: string; workflow?: string };
    status: string;
    /** Why Po paused the event itself, such as `target-missing`; absent for manual pauses and active events. */
    pauseReason?: string;
    hostLabel?: string;
    readOnly?: boolean;
  }[];
}
export interface CalendarPanelActions {
  busy: boolean;
  scope(value: string): void;
  day(index: number): void;
  week(offset: number): void;
  today(): void;
  create(date?: string): void;
  retry(): void;
  event(action: string, id: string): void;
}

/** Localizes built-in display labels without changing stored values or option identities. */
export function calendarLabel(value: string, t: typeof translate): string {
  switch (value) {
    case 'Session':
      return t('calendar.label.session', 'Session');
    case 'Workspace':
      return t('calendar.label.workspace', 'Workspace');
    case 'Global':
      return t('calendar.label.global', 'Global');
    case 'Host':
      return t('calendar.label.host', 'Host');
    case 'Everything':
      return t('calendar.label.everything', 'All');
    case 'Scheduled':
      return t('calendar.label.scheduled', 'Scheduled');
    case 'paused':
    case 'Paused':
      return t('calendar.label.paused', 'Paused');
    case 'cancelled':
    case 'Cancelled':
      return t('calendar.label.cancelled', 'Cancelled');
    case 'done':
    case 'Done':
      return t('calendar.label.done', 'Finished');
    case 'failed':
    case 'Failed':
      return t('calendar.label.failed', 'Failed');
    case 'Handled':
      return t('calendar.label.handled', 'Handled');
    case 'active':
    case 'Active':
      return t('calendar.label.active', 'Active');
    case 'Month':
      return t('calendar.label.month', 'Month');
    case 'Week':
      return t('calendar.label.week', 'Week');
    case 'Agenda':
      return t('calendar.label.agenda', 'Agenda');
    case 'Once':
      return t('calendar.label.once', 'Once');
    case 'Interval':
      return t('calendar.label.interval', 'Interval');
    case 'Cron':
      return t('calendar.label.cron', 'Custom');
    case 'New session':
      return t('calendar.label.newsession', 'New session');
    case 'Existing session':
      return t('calendar.label.existingsession', 'Existing session');
    case 'Any schedule':
      return t('calendar.label.anyschedule', 'Any schedule');
    case 'Any status':
      return t('calendar.label.anystatus', 'Any status');
    case 'Active or paused':
      return t('calendar.label.activeorpaused', 'Active or paused');
    case 'Daily 09:00':
      return t('calendar.label.daily0900', 'Daily 09:00');
    case 'Weekdays 09:00':
      return t('calendar.label.weekdays0900', 'Weekdays 09:00');
    case 'Weekly Mon 09:00':
      return t('calendar.label.weeklyMon0900', 'Weekly Mon 09:00');
    case 'Every hour':
      return t('calendar.label.everyhour', 'Every hour');
    case '5m':
      return t('calendar.label.5m', '5m');
    case '15m':
      return t('calendar.label.15m', '15m');
    case '30m':
      return t('calendar.label.30m', '30m');
    case '1h':
      return t('calendar.label.1h', '1h');
    case 'All computers':
      return t('calendar.label.allcomputers', 'All computers');
    case 'Show events':
      return t('calendar.label.showevents', 'Show events');
    case 'queued':
    case 'Queued':
      return t('calendar.tool.queued', 'Queued');
    case 'running':
    case 'Running':
      return t('calendar.tool.running', 'Running');
    case 'succeeded':
    case 'Succeeded':
      return t('calendar.label.succeeded', 'Succeeded');
    case 'blocked':
    case 'Blocked':
      return t('calendar.tool.needsASession', 'Needs a session');
    case 'skipped':
    case 'Skipped':
      return t('calendar.tool.skipped', 'Skipped');
    case 'interrupted':
    case 'Interrupted':
      return t('calendar.tool.interrupted', 'Interrupted');
    default:
      return value;
  }
}

/**
 * Plain words for a stop Po made on its own, from an event's `pauseReason` or a run's error code, with the fix.
 * Undefined for manual pauses and codes it does not know, so callers fall back to their own text.
 */
export function calendarStopReason(code: string | undefined, t: typeof translate): string | undefined {
  switch (code) {
    case 'target-missing':
      return t(
        'calendar.reason.targetMissing',
        'Its session no longer exists. Edit the event to choose where it runs.',
      );
    case 'grant-expired':
      return t('calendar.reason.grantExpired', 'Its permission to run expired. Edit the event to approve it again.');
    // A queued run the store dropped because the event was edited, paused or cancelled first.
    case 'event-changed':
      return t('calendar.reason.eventChanged', 'The event changed before this run started.');
    default:
      return undefined;
  }
}

/**
 * Inline feedback for Run now: `before` holds the run ids listed when it was pressed, so the first run not
 * among them is the one it started. Undefined before a press, or when the request failed with nothing started.
 */
export function calendarRunNowStatus(
  before: ReadonlySet<string> | undefined,
  runs: readonly { id: string; state: string }[] | undefined,
  failed: boolean,
  t: typeof translate,
): string | undefined {
  if (!before) return undefined;
  const started = runs?.find((run) => !before.has(run.id));
  if (!started) return failed ? undefined : t('calendar.ui.runRequested', 'Run requested');
  if (started.state === 'queued' || started.state === 'running') return t('calendar.ui.runRunning', 'Running');
  if (started.state === 'succeeded') return t('calendar.ui.runDone', 'Done');
  if (started.state === 'failed') return t('calendar.ui.runFailed', 'Failed');
  return calendarLabel(started.state, t);
}
