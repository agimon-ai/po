import type { ToolMessageRenderProps, t as translate } from '@agimon-ai/po-core/web';

import { describeCronExpression } from '../../_lib/calendarEditor';

/**
 * A cron schedule as words: the server's label when the result carries one, else the editor's reading of a
 * common pattern. Undefined for a custom pattern, so the card keeps the literal expression.
 */
function cronWords(expr: string, label: unknown, locale: string, t: typeof translate): string | undefined {
  if (typeof label === 'string' && label.trim()) return label;
  const words = describeCronExpression(expr, locale, t);
  return words === t('calendar.cron.custom', 'Custom cron schedule (minute hour day month weekday).')
    ? undefined
    : words.replace(/\.$/, '');
}

/** The tones a Calendar card wears; a subset of the shared StatusTone on web and native. */
export type CalendarCardTone = 'neutral' | 'running' | 'ok' | 'error' | 'accent';

/** One event as a card shows it: every string already formatted in the event's own timezone. */
export interface CalendarCardEvent {
  title: string;
  /** "Fri 6 Nov 2026, 9:00 am", "Every 5 minutes", or the literal cron expression. */
  when: string;
  /** Set when `when` is a cron expression, so it renders as literal text. */
  cron?: boolean;
  /** The IANA zone the times are in; omitted for intervals. */
  zone?: string;
  /** "Mon 9 Nov, 9:00 am"; omitted when nothing is due. */
  next?: string;
  /** "Prompt in this session", "New session in po-studio", "Workflow review-pr". */
  runs: string;
  prompt?: string;
  /** A row badge in lists, such as Paused. */
  status?: { label: string; tone: CalendarCardTone };
}

/** One past or pending run of an event. */
export interface CalendarCardRun {
  when: string;
  label: string;
  tone: CalendarCardTone;
  note?: string;
}

export interface CalendarCardSummary {
  tone: CalendarCardTone;
  /** The header badge, such as Scheduled or Cancelled; undefined keeps the tone's own label. */
  outcome?: string;
  /** The line beside the tool name: an event title, or a count. */
  summary: string;
  event?: CalendarCardEvent;
  events?: CalendarCardEvent[];
  runs?: CalendarCardRun[];
  empty?: string;
  failure?: { heading: string; detail: string };
  note?: string;
  /** The raw result, shown on request. */
  details: string;
}

/** What a card receives, on web and native alike. */
export interface CalendarCardInput {
  toolName: string;
  args: Record<string, unknown>;
  result: { content: unknown[]; details: unknown } | null;
  output: string;
  running: boolean;
  isError: boolean;
  sessionId?: string | null;
}

/** Every tool name a Calendar card draws: the direct tools, and the namespace members that have no direct tool. */
export const CALENDAR_CARD_TOOLS = [
  'calendar_schedule',
  'calendar_list',
  'calendar_cancel',
  'calendar_update',
  'calendar_pause',
  'calendar_resume',
  'calendar_run_now',
  'calendar_history',
  'loop_start',
  'loop_list',
  'loop_stop',
] as const;

/** What a successful event-changing call reads as. */
function eventOutcomes(
  t: typeof translate,
): Record<string, { outcome: string; tone: CalendarCardTone; note?: string; quiet?: boolean }> {
  return {
    calendar_schedule: { outcome: t('calendar.tool.scheduled', 'Scheduled'), tone: 'ok' },
    calendar_update: { outcome: t('calendar.tool.updated', 'Updated'), tone: 'ok' },
    calendar_resume: { outcome: t('calendar.tool.resumed', 'Resumed'), tone: 'ok' },
    calendar_run_now: {
      outcome: t('calendar.tool.startedNow', 'Started now'),
      tone: 'ok',
      note: t('calendar.tool.thisRunDoesNotChangeTheSchedule', 'This run does not change the schedule.'),
    },
    calendar_cancel: {
      outcome: t('calendar.tool.cancelled', 'Cancelled'),
      tone: 'neutral',
      note: t('calendar.tool.itWillNotRunPastRunsStayInItsHistory', 'It will not run. Past runs stay in its history.'),
      quiet: true,
    },
    calendar_pause: {
      outcome: t('calendar.tool.paused', 'Paused'),
      tone: 'neutral',
      note: t('calendar.tool.nothingRunsUntilItIsResumed', 'Nothing runs until it is resumed.'),
      quiet: true,
    },
  };
}

function failureHeadings(t: typeof translate): Record<string, string> {
  return {
    calendar_schedule: t('calendar.tool.notScheduled', 'Not scheduled'),
    calendar_update: t('calendar.tool.notUpdated', 'Not updated'),
    calendar_cancel: t('calendar.tool.notCancelled', 'Not cancelled'),
    calendar_pause: t('calendar.tool.notPaused', 'Not paused'),
    calendar_resume: t('calendar.tool.notResumed', 'Not resumed'),
    calendar_run_now: t('calendar.tool.didNotStart', 'Did not start'),
    calendar_list: t('calendar.tool.couldNotListEvents', 'Could not list events'),
    calendar_history: t('calendar.tool.couldNotReadItsHistory', 'Could not read its history'),
    loop_start: t('calendar.tool.notScheduled', 'Not scheduled'),
    loop_list: t('calendar.tool.couldNotListEvents', 'Could not list events'),
    loop_stop: t('calendar.tool.notStopped', 'Not stopped'),
  };
}

function runStates(t: typeof translate): Record<string, { label: string; tone: CalendarCardTone }> {
  return {
    succeeded: { label: t('calendar.tool.done', 'Done'), tone: 'ok' },
    failed: { label: t('calendar.tool.failed', 'Failed'), tone: 'error' },
    skipped: { label: t('calendar.tool.skipped', 'Skipped'), tone: 'neutral' },
    blocked: { label: t('calendar.tool.needsASession', 'Needs a session'), tone: 'accent' },
    queued: { label: t('calendar.tool.queued', 'Queued'), tone: 'neutral' },
    running: { label: t('calendar.tool.running', 'Running'), tone: 'running' },
    interrupted: { label: t('calendar.tool.interrupted', 'Interrupted'), tone: 'neutral' },
  };
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

function time(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function zoned(locale: string, timeZone: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  try {
    return new Intl.DateTimeFormat(locale, { ...options, ...(timeZone ? { timeZone } : {}) });
  } catch {
    // An unknown zone name still deserves a readable time: the viewer's own zone, labelled by the caller.
    return new Intl.DateTimeFormat(locale, options);
  }
}

/** "Fri 6 Nov 2026, 9:00 am" in the event's own zone, in the viewer's locale. */
export function calendarDateTime(at: number, timeZone?: string, locale = 'en'): string {
  return zoned(locale, timeZone, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  }).format(at);
}

/** "Fri 6 Nov, 9:00 am": the next run, close enough that the year adds nothing. */
export function calendarShortDateTime(at: number, timeZone?: string, locale = 'en'): string {
  return zoned(locale, timeZone, {
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  }).format(at);
}

/** "Every 15 minutes", "Every hour", "Every 45 seconds". */
export function calendarInterval(seconds: number, locale: string, t: typeof translate): string {
  const count = new Intl.NumberFormat(locale).format(
    seconds % 3600 === 0 ? seconds / 3600 : seconds % 60 === 0 ? seconds / 60 : seconds,
  );
  if (seconds % 3600 === 0)
    return seconds === 3600
      ? t('calendar.interval.hour', 'Every hour')
      : t('calendar.interval.hours', 'Every {count} hours', { count });
  if (seconds % 60 === 0)
    return seconds === 60
      ? t('calendar.interval.minute', 'Every minute')
      : t('calendar.interval.minutes', 'Every {count} minutes', { count });
  return seconds === 1
    ? t('calendar.interval.second', 'Every second')
    : t('calendar.interval.seconds', 'Every {count} seconds', { count });
}

function folder(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function runsLabel(event: Record<string, unknown>, sessionId: string | null | undefined, t: typeof translate): string {
  const target = record(event.target);
  const workflow = text(record(event.workflow)?.key);
  const action = text(record(event.action)?.launcherId);
  const cwd = text(target?.cwd);
  const fresh = target?.kind === 'newSession';
  const other = Boolean(sessionId && text(target?.sessionId) && target?.sessionId !== sessionId);
  if (workflow) {
    if (fresh)
      return cwd
        ? t('calendar.runs.workflowNewFolder', 'Workflow {workflow} in a new session in {folder}', {
            workflow,
            folder: folder(cwd),
          })
        : t('calendar.runs.workflowNew', 'Workflow {workflow} in a new session', { workflow });
    return other
      ? t('calendar.runs.workflowOther', 'Workflow {workflow} in another session', { workflow })
      : t('calendar.runs.workflowHere', 'Workflow {workflow} in this session', { workflow });
  }
  if (action) {
    if (fresh)
      return cwd
        ? t('calendar.runs.actionNewFolder', 'Action {action} in a new session in {folder}', {
            action,
            folder: folder(cwd),
          })
        : t('calendar.runs.actionNew', 'Action {action} in a new session', { action });
    return other
      ? t('calendar.runs.actionOther', 'Action {action} in another session', { action })
      : t('calendar.runs.actionHere', 'Action {action} in this session', { action });
  }
  if (fresh)
    return cwd
      ? t('calendar.runs.newFolder', 'New session in {folder}', { folder: folder(cwd) })
      : t('calendar.runs.new', 'New session');
  return other
    ? t('calendar.runs.promptOther', 'Prompt in another session')
    : t('calendar.runs.promptHere', 'Prompt in this session');
}

/** A stored Calendar event as card rows, or undefined when the value is not one. */
export function calendarCardEvent(
  value: unknown,
  sessionId: string | null | undefined,
  options: { next?: boolean; prompt?: boolean; locale: string; t: typeof translate },
): CalendarCardEvent | undefined {
  const { locale, t } = options;
  const event = record(value);
  const schedule = record(event?.schedule);
  const title = text(event?.title);
  if (!event || !schedule || !title) return undefined;
  const zone = text(schedule.tz);
  const nextAt = time(event.nextDueAt);
  let when: string;
  let cron = false;
  if (schedule.kind === 'once' && time(schedule.at) !== undefined)
    when = calendarDateTime(schedule.at as number, zone, locale);
  else if (schedule.kind === 'interval' && time(schedule.seconds) !== undefined)
    when = calendarInterval(schedule.seconds as number, locale, t);
  else if (schedule.kind === 'cron' && text(schedule.expr)) {
    const words = cronWords(schedule.expr as string, event.cronLabel, locale, t);
    when = words ?? (schedule.expr as string);
    cron = words === undefined;
  } else return undefined;
  const status =
    event.status === 'paused'
      ? { label: t('calendar.tool.paused', 'Paused'), tone: 'neutral' as const }
      : event.status === 'cancelled'
        ? { label: t('calendar.tool.cancelled', 'Cancelled'), tone: 'neutral' as const }
        : event.status === 'done'
          ? { label: t('calendar.tool.done', 'Done'), tone: 'ok' as const }
          : undefined;
  return {
    title,
    when,
    ...(cron ? { cron } : {}),
    ...(zone && schedule.kind !== 'interval' ? { zone } : {}),
    ...(options.next !== false && schedule.kind !== 'once' && nextAt !== undefined && event.status === 'active'
      ? { next: calendarShortDateTime(nextAt, zone, locale) }
      : {}),
    runs: runsLabel(event, sessionId, t),
    ...(options.prompt !== false && text(event.prompt) ? { prompt: event.prompt as string } : {}),
    ...(status ? { status } : {}),
  };
}

function details(input: CalendarCardInput): string {
  const value = input.result?.details;
  if (value === undefined || value === null) return input.output;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return input.output;
  }
}

function count(n: number, noun: 'event' | 'run' | 'recurring event', locale: string, t: typeof translate): string {
  const count = new Intl.NumberFormat(locale).format(n);
  if (noun === 'event')
    return n === 0
      ? t('calendar.count.events.none', 'No events')
      : n === 1
        ? t('calendar.count.events.one', '{count} event', { count })
        : t('calendar.count.events.many', '{count} events', { count });
  if (noun === 'run')
    return n === 0
      ? t('calendar.count.runs.none', 'No runs')
      : n === 1
        ? t('calendar.count.runs.one', '{count} run', { count })
        : t('calendar.count.runs.many', '{count} runs', { count });
  return n === 0
    ? t('calendar.count.recurring.none', 'No recurring events')
    : n === 1
      ? t('calendar.count.recurring.one', '{count} recurring event', { count })
      : t('calendar.count.recurring.many', '{count} recurring events', { count });
}

/** Turns one Calendar call into what its card shows. Pure: no clock, no store, no fetch. */
export function calendarCardSummary(
  input: CalendarCardInput,
  locale: string,
  t: typeof translate,
): CalendarCardSummary {
  const { toolName, args, sessionId } = input;
  const value = input.result?.details;
  const raw = details(input);
  const argTitle = text(args.title) ?? text(record(args.patch)?.title) ?? text(record(args.input)?.prompt) ?? '';
  if (input.running) return { tone: 'running', summary: argTitle, details: '' };
  if (input.isError)
    return {
      tone: 'error',
      summary: argTitle,
      failure: {
        heading: failureHeadings(t)[toolName] ?? t('calendar.tool.calendarCallFailed', 'Calendar call failed'),
        detail: text(input.output) ?? t('calendar.tool.calendarGaveNoReason', 'Calendar gave no reason.'),
      },
      ...(toolName.endsWith('_list') || toolName === 'calendar_history'
        ? {}
        : { note: t('calendar.tool.nothingWasSaved', 'Nothing was saved.') }),
      details: '',
    };
  const unreadable: CalendarCardSummary = {
    tone: 'ok',
    summary: argTitle,
    note: t(
      'calendar.tool.thisResultHasNoSummaryTheDetailsBelowAreWhatCalendarReturned',
      'This result has no summary. The details below are what Calendar returned.',
    ),
    details: raw,
  };
  const known = eventOutcomes(t)[toolName];
  if (known) {
    const event = calendarCardEvent(value, sessionId, { next: !known.quiet, prompt: !known.quiet, locale, t });
    if (!event) return unreadable;
    const { status: _status, ...shown } = event;
    return {
      tone: known.tone,
      outcome: known.outcome,
      summary: event.title,
      event: shown,
      ...(known.note ? { note: known.note } : {}),
      details: raw,
    };
  }
  switch (toolName) {
    case 'calendar_list': {
      const page = record(value);
      const rows = Array.isArray(value) ? value : page?.events;
      if (!Array.isArray(rows)) return unreadable;
      const events = rows.flatMap((entry): CalendarCardEvent[] => {
        const event = record(entry);
        if (event?.view === 'busy') {
          const title = text(event.title);
          const when = text(event.schedule);
          const name = text(record(event.owner)?.name);
          return title && when && name ? [{ title, when, runs: name }] : [];
        }
        const card = calendarCardEvent(event, sessionId, { prompt: false, locale, t });
        return card ? [card] : [];
      });
      return {
        tone: 'ok',
        summary: count(events.length, 'event', locale, t),
        ...(events.length
          ? { events }
          : {
              empty: page
                ? t('calendar.tool.noEventsMatchThisPage', 'No events match this page.')
                : t('calendar.tool.nothingScheduledInThisSessionYet', 'Nothing scheduled in this session yet.'),
            }),
        details: raw,
      };
    }
    case 'calendar_history': {
      const occurrences = record(value)?.occurrences;
      if (!Array.isArray(occurrences)) return unreadable;
      const runs = occurrences.flatMap((entry): CalendarCardRun[] => {
        const run = record(entry);
        const dueAt = time(run?.dueAt);
        if (!run || dueAt === undefined) return [];
        const state = runStates(t)[String(run.state)] ?? { label: String(run.state), tone: 'neutral' as const };
        const note = text(run.summary) ?? text(run.error);
        return [{ when: calendarShortDateTime(dueAt, undefined, locale), ...state, ...(note ? { note } : {}) }];
      });
      return {
        tone: 'ok',
        summary: count(runs.length, 'run', locale, t),
        ...(runs.length ? { runs } : { empty: t('calendar.tool.itHasNotRunYet', 'It has not run yet.') }),
        ...(text(record(value)?.cursor)
          ? { note: t('calendar.tool.olderRunsAreOnTheNextPage', 'Older runs are on the next page.') }
          : {}),
        details: raw,
      };
    }
    case 'loop_start': {
      const loop = record(args.input);
      const snapshot = record(value);
      const cron = text(loop?.cron);
      const seconds = time(loop?.intervalSeconds);
      const zone = text(loop?.timezone);
      const title = text(snapshot?.label) ?? text(loop?.prompt) ?? t('calendar.tool.recurringEvent', 'Recurring event');
      if (!cron && seconds === undefined)
        return { ...unreadable, outcome: t('calendar.tool.started', 'Started'), summary: title };
      return {
        tone: 'ok',
        outcome: t('calendar.tool.scheduled', 'Scheduled'),
        summary: title,
        event: {
          title,
          when: cron ? (cronWords(cron, undefined, locale, t) ?? cron) : calendarInterval(seconds as number, locale, t),
          ...(cron && cronWords(cron, undefined, locale, t) === undefined ? { cron: true } : {}),
          ...(cron && zone ? { zone } : {}),
          runs: t('calendar.tool.promptInThisSession', 'Prompt in this session'),
          ...(text(loop?.prompt) ? { prompt: loop?.prompt as string } : {}),
        },
        details: raw,
      };
    }
    case 'loop_list': {
      const instances = record(value)?.instances;
      if (!Array.isArray(instances)) return unreadable;
      const events = instances.flatMap((entry): CalendarCardEvent[] => {
        const instance = record(entry);
        const title = text(instance?.label) ?? text(instance?.launcherLabel);
        if (!instance || !title) return [];
        return [
          {
            title,
            when: text(instance.launcherLabel) ?? t('calendar.tool.recurring', 'Recurring'),
            runs: t('calendar.tool.thisSession', 'This session'),
            ...(instance.state === 'running'
              ? {}
              : { status: { label: t('calendar.tool.stopping', 'Stopping'), tone: 'neutral' as const } }),
          },
        ];
      });
      return {
        tone: 'ok',
        summary: count(events.length, 'recurring event', locale, t),
        ...(events.length
          ? { events }
          : { empty: t('calendar.tool.nothingRecurringInThisSession', 'Nothing recurring in this session.') }),
        details: raw,
      };
    }
    case 'loop_stop': {
      const stopped = record(value)?.stopped;
      if (typeof stopped !== 'boolean') return unreadable;
      return {
        tone: 'neutral',
        outcome: stopped ? t('calendar.tool.stopped', 'Stopped') : t('calendar.tool.notFound', 'Not found'),
        summary: text(args.instanceId) ?? '',
        note: stopped
          ? t('calendar.tool.itWillNotRunAgain', 'It will not run again.')
          : t('calendar.tool.nothingWasRunningUnderThatId', 'Nothing was running under that id.'),
        details: raw,
      };
    }
    default:
      return unreadable;
  }
}

/** The calls that change what is scheduled. Listing and history are lookups, so they stay compact. */
const CALENDAR_CHANGES: ReadonlySet<string> = new Set([
  'calendar_schedule',
  'calendar_update',
  'calendar_resume',
  'calendar_run_now',
  'calendar_cancel',
  'calendar_pause',
  'loop_start',
  'loop_stop',
]);

/** What a settled scheduling change leaves in the conversation: the event, what happened to it, and when. */
export function calendarActivity(
  props: Pick<ToolMessageRenderProps, 'toolName' | 'args' | 'result' | 'output' | 'running' | 'isError'>,
  locale: string,
  t: typeof translate,
): string[] {
  if (props.running || props.isError || !CALENDAR_CHANGES.has(props.toolName)) return [];
  const card = calendarCardSummary(props, locale, t);
  if (!card.outcome) return [];
  const title = card.summary ? ` "${card.summary}"` : '';
  return [`${card.outcome}${title}${card.event ? ` · ${card.event.when}` : ''}`];
}
