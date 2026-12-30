import type { ApiClient, t as translate } from '@agimon-ai/po-core/web';
import { useEffect, useMemo, useRef, useState } from 'react';

import { CalendarReadError } from '../../../../../dataTypes/useCalendarErrors';
import type { routes } from '../../../../../types/apiRoutes';
import type {
  CalendarEvent,
  CalendarOwner,
  CalendarOccurrence,
  CalendarSchedule,
  CalendarTarget,
} from '../../../../../types/calendar';
import type { CalendarListFilters, CalendarListView, CalendarTargetsView } from '../../../../../types/calendarApi';
import { calendarInstant, calendarDayRange, calendarUpcomingRange } from './calendarDates';
import { describeIntervalSeconds, type CalendarFields, type CalendarEditor } from './calendarEditor';
import { calendarLabel, type CalendarPanelData, type CalendarPanelActions } from './calendarView';

type Client = ApiClient<'host' | 'workspace' | 'session', typeof routes>;
export function qualifyCalendarId(id: string, sessionId: string): string {
  const slash = sessionId.indexOf('/');
  return slash < 0 || id.startsWith(sessionId.slice(0, slash + 1)) ? id : sessionId.slice(0, slash + 1) + id;
}
export function calendarOwnerClient(api: Client, owner: CalendarOwner, sessionId: string) {
  return owner.level === 'global'
    ? api.host
    : owner.level === 'workspace'
      ? api.workspace(qualifyCalendarId(owner.workspaceId, sessionId))
      : api.session(qualifyCalendarId(owner.sessionId, sessionId));
}
export function calendarInput(
  fields: CalendarFields,
  targets: CalendarTargetsView,
  t: typeof translate,
  existing?: CalendarEvent,
) {
  const isNewWorkflow = !existing && fields.executionKind === 'Workflow';
  if (!fields.title.trim())
    throw new Error(
      isNewWorkflow
        ? t('calendar.event.addATitleAndWorkflowKey', 'Add a title and workflow key.')
        : t('calendar.event.addATitleAndPrompt', 'Add a title and prompt.'),
    );
  if (isNewWorkflow && !fields.workflowKey?.trim())
    throw new Error(t('calendar.event.addATitleAndWorkflowKey', 'Add a title and workflow key.'));
  // The server launches workflows only into a fresh session.
  if (isNewWorkflow && fields.targetKind !== 'New session')
    throw new Error(t('calendar.event.workflowsRunInANewSession', 'Workflows run in a new session.'));
  if (!isNewWorkflow && !existing?.workflow && !existing?.action && !fields.prompt.trim())
    throw new Error(t('calendar.event.addATitleAndPrompt', 'Add a title and prompt.'));
  const delayText = (fields.delay ?? '0').trim();
  const randomDelaySeconds = Number(delayText);
  if (delayText === '' || !Number.isInteger(randomDelaySeconds) || randomDelaySeconds < 0 || randomDelaySeconds > 3600)
    throw new Error(
      t('calendar.event.chooseARandomDelayFrom0To3600Seconds', 'Choose a random delay from 0 to 3,600 seconds.'),
    );
  let schedule: CalendarSchedule;
  if (fields.kind === 'Interval') {
    const seconds = Number(fields.seconds);
    if (!Number.isInteger(seconds) || seconds < 30 || seconds > 3600)
      throw new Error(
        t('calendar.event.chooseAnIntervalFrom30To3600Seconds', 'Choose an interval from 30 to 3,600 seconds.'),
      );
    if (randomDelaySeconds >= seconds)
      throw new Error(
        t(
          'calendar.event.theRandomDelayMustBeShorterThanTheInterval',
          'The random delay must be shorter than the interval.',
        ),
      );
    schedule = {
      kind: 'interval',
      seconds,
      ...(randomDelaySeconds > 0 ? { randomDelaySeconds } : {}),
    };
  } else if (fields.kind === 'Cron') {
    if (!fields.expr.trim()) throw new Error(t('calendar.event.addACronExpression', 'Add a cron expression.'));
    schedule = {
      kind: 'cron',
      expr: fields.expr,
      tz: fields.tz,
      ...(randomDelaySeconds > 0 ? { randomDelaySeconds } : {}),
    };
  } else {
    const at = calendarInstant(fields.date, fields.time, fields.tz, t);
    if (!Number.isFinite(at) || at <= Date.now())
      throw new Error(t('calendar.event.chooseATimeInTheFuture', 'Choose a time in the future.'));
    schedule = {
      kind: 'once',
      at,
      tz: fields.tz,
      ...(randomDelaySeconds > 0 ? { randomDelaySeconds } : {}),
    };
  }
  let target: CalendarTarget;
  if (fields.targetKind === 'New session') {
    const workspace = targets.workspaces.find((w) => w.id === fields.targetId && w.active);
    if (!workspace) throw new Error(t('calendar.event.chooseAnActiveWorkspace', 'Choose an active workspace.'));
    target = {
      kind: 'newSession',
      workspaceId: workspace.id,
      cwd: workspace.path,
    };
  } else {
    const session = targets.sessions.find((s) => s.sessionId === fields.targetId);
    if (!session) throw new Error(t('calendar.event.chooseAnAvailableSession', 'Choose an available session.'));
    target = { kind: 'existingSession', sessionId: session.sessionId };
  }
  if (
    existing?.target.kind === target.kind &&
    (existing.target.kind === 'newSession' ? existing.target.workspaceId : existing.target.sessionId) ===
      fields.targetId
  )
    target = existing.target;
  return {
    title: fields.title.trim(),
    schedule,
    target,
    ...(existing?.workflow
      ? { workflow: existing.workflow }
      : existing?.action
        ? { action: existing.action }
        : isNewWorkflow
          ? {
              workflow: {
                key: fields.workflowKey!.trim(),
                ...(fields.prompt.trim() ? { prompt: fields.prompt.trim() } : {}),
              },
            }
          : { prompt: fields.prompt.trim() }),
    ...(existing?.assignment ? { assignment: existing.assignment } : {}),
  };
}
function dateFields(at: number, timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(at));
  const part = (name: string) => parts.find((p) => p.type === name)?.value ?? '';
  return {
    date: `${part('year')}-${part('month')}-${part('day')}`,
    time: `${part('hour')}:${part('minute')}`,
  };
}
function startOfWeek(at: number) {
  const d = new Date(at);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return d.getTime();
}
/** An agent setup as readable words, such as "careful · fast · review"; `profile: false` leaves the profile to its own row. */
function assignmentText(a: CalendarEvent['assignment'], profile = true): string | undefined {
  if (!a) return undefined;
  return (
    [profile ? a.profile : undefined, a.preset, ...(a.domains ?? []), ...(a.modes ?? [])].filter(Boolean).join(' · ') ||
    undefined
  );
}
export function calendarEventView(
  e: CalendarEvent & { projectedDueAt?: number; cronLabel?: string },
  locale: string,
  t: typeof translate,
) {
  return {
    id: e.id,
    title: e.title,
    prompt:
      e.prompt ??
      (e.workflow
        ? t('calendar.event.workflow', 'Runs workflow {workflow}', { workflow: e.workflow.key })
        : t('calendar.event.action', 'Runs {action}', {
            action: e.action?.launcherId ?? t('calendar.event.fallbackAction', 'an action'),
          })),
    time: new Date(e.projectedDueAt ?? e.nextDueAt ?? e.updatedAt).toLocaleTimeString(locale, {
      hour: '2-digit',
      minute: '2-digit',
    }),
    // Cards and details read the server's timezone-aware cronLabel; raw cron stays in the Custom editor only.
    schedule:
      (e.schedule.kind === 'interval'
        ? describeIntervalSeconds(e.schedule.seconds, locale, t) ||
          t('calendar.interval.seconds', 'Every {count} seconds', {
            count: new Intl.NumberFormat(locale).format(e.schedule.seconds),
          })
        : e.schedule.kind === 'cron'
          ? (e.cronLabel ?? t('calendar.event.customRecurrence', 'Custom recurrence'))
          : t('calendar.label.once', 'Once')) +
      (e.schedule.randomDelaySeconds
        ? t('calendar.event.delay', ', up to {count} seconds late', {
            count: new Intl.NumberFormat(locale).format(e.schedule.randomDelaySeconds),
          })
        : ''),
    target: e.target.kind === 'existingSession' ? e.target.sessionId : t('calendar.label.newsession', 'New session'),
    // A host-level event belongs to every workspace on its computer; the computer itself is named where it runs.
    owner: `${e.owner.level === 'global' ? t('calendar.ui.allWorkspaces', 'All workspaces') : calendarLabel(e.owner.level === 'workspace' ? 'Workspace' : 'Session', t)}${e.id.startsWith(`${e.homeHostId}/`) ? ` · ${e.homeHostId}` : ''}`,
    source: e.source?.packageName,
    execution: e.workflow
      ? t('calendar.event.workflowDetail', 'Workflow: {workflow}', { workflow: e.workflow.key })
      : e.action
        ? t('calendar.event.actionDetail', 'Action: {action}', { action: e.action.launcherId })
        : undefined,
    executionId: e.workflow?.key ?? e.action?.launcherId,
    assignment: assignmentText(e.assignment, false),
    profile: e.assignment?.profile,
    status: e.status === 'active' ? 'Scheduled' : e.status,
    pauseReason: e.status === 'paused' ? e.pauseReason : undefined,
  };
}
/** The readable labels an event card shows: recurrence, owner, run destination and workflow name. */
export function compactCalendarEvent(
  event: CalendarListView['events'][number],
  targets: CalendarTargetsView | undefined,
  sessionId: string,
  locale: string,
  t: typeof translate,
): NonNullable<CalendarPanelData['events'][number]['compact']> {
  const { owner, target, schedule } = event;
  const sameId = (left: string, right: string) =>
    qualifyCalendarId(left, sessionId) === qualifyCalendarId(right, sessionId);
  const local = (hostId?: string) => !hostId || hostId === event.homeHostId;
  const nameOf = (name: string | undefined, id: string) => {
    const trimmed = name?.trim();
    return trimmed && !sameId(trimmed, id) ? trimmed : undefined;
  };
  const sessionName = (id: string) => nameOf(targets?.sessions.find((entry) => sameId(entry.sessionId, id))?.name, id);
  const workspaceName = (id: string) => nameOf(targets?.workspaces.find((entry) => sameId(entry.id, id))?.name, id);
  const ownerLabel =
    owner.level === 'global'
      ? t('calendar.ui.allWorkspaces', 'All workspaces')
      : local(owner.hostId)
        ? workspaceName(owner.workspaceId)
        : undefined;
  const ownerSession = owner.level === 'session' && local(owner.hostId) ? sessionName(owner.sessionId) : undefined;
  const cadence =
    schedule.kind === 'cron'
      ? (event.cronLabel ?? t('calendar.event.customRecurrence', 'Custom recurrence'))
      : schedule.kind === 'interval'
        ? describeIntervalSeconds(schedule.seconds, locale, t) ||
          t('calendar.interval.seconds', 'Every {count} seconds', {
            count: new Intl.NumberFormat(locale).format(schedule.seconds),
          })
        : t('calendar.label.once', 'Once');
  const delay = schedule.randomDelaySeconds
    ? t('calendar.event.delay', ', up to {count} seconds late', {
        count: new Intl.NumberFormat(locale).format(schedule.randomDelaySeconds),
      })
    : '';
  const workflow = event.workflow?.key
    .split('/')
    .at(-1)
    ?.replace(/(?:\.workflow)?\.ya?ml$/i, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\p{L}/gu, (letter) => letter.toUpperCase())
    .trim();
  return {
    owner:
      owner.level === 'session'
        ? [ownerSession ?? t('calendar.event.sessionNameUnavailable', 'Session name unavailable'), ownerLabel]
            .filter(Boolean)
            .join(' · ')
        : (ownerLabel ?? t('calendar.event.workspaceNameUnavailable', 'Workspace name unavailable')),
    target:
      target.kind === 'newSession'
        ? t('calendar.label.newsession', 'New session')
        : ((local(target.hostId) ? sessionName(target.sessionId) : undefined) ??
          t('calendar.event.sessionNameUnavailable', 'Session name unavailable')),
    schedule: `${event.status === 'cancelled' && schedule.kind !== 'once' ? t('calendar.event.was', 'Was {schedule}', { schedule: `${cadence[0]?.toLowerCase()}${cadence.slice(1)}` }) : cadence}${delay}`,
    ...(workflow ? { workflow } : {}),
  };
}

/**
 * `panel` reads one day at the session's levels; `page` reads every upcoming event at the global level, or
 * the selected day when `pageDays` is set (the across-host page, whose own client picks the owner), or
 * `range` when given, which with `tz` also lists each event's run on every local day. The server applies
 * `filters` and pages the result; `more` loads the next page. `revision` is the pushed calendar revision
 * (`useCalendarRevision` from the caller's own platform file, since a shared module cannot pick one); each
 * change reads again. `pageWorkspaceId` makes a read-only workspace tile use that workspace's API,
 * whose backend resolves its own workspace owner instead of the global or personal Home join.
 */
export function useCalendar(
  api: Client,
  sessionId: string,
  presentation: { locale: string; t: typeof translate },
  view: 'panel' | 'page' = 'panel',
  range?: { from: number; to: number; tz?: string },
  filters?: CalendarListFilters,
  revision = 0,
  destinationHostId?: string,
  initialScope = 'Session',
  now: () => number = Date.now,
  pageDays = false,
  pageWorkspaceId?: string,
) {
  const { locale, t } = presentation;
  const translateRef = useRef(t);
  useEffect(() => {
    translateRef.current = t;
  }, [t]);
  const { from, to, tz } = range ?? {};
  // A string, so a fresh filters object with the same values does not refetch.
  const filterKey = JSON.stringify(filters ?? {});
  const [scope, setScope] = useState(view === 'page' ? 'Everything' : initialScope);
  const [week, setWeek] = useState(() => startOfWeek(now()));
  const [day, setDay] = useState(() => (new Date(now()).getDay() + 6) % 7);
  const [events, setEvents] = useState<CalendarListView['events']>([]);
  const [targets, setTargets] = useState<CalendarTargetsView>();
  const [counts, setCounts] = useState({ total: 0, matched: 0, more: false });
  // Pages loaded for the current query, so a refresh keeps what the person paged through.
  const pages = useRef({ key: '', count: 1 });
  const nextPage = useRef<() => Promise<void>>(undefined);
  const [state, setState] = useState<'loading' | 'error' | 'denied' | 'populated'>('loading');
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const [busy, setBusy] = useState(false);
  /** A reload over a list already shown: the old list stays visible, marked busy, until the new one lands. */
  const [refreshing, setRefreshing] = useState(false);
  const lock = useRef(false);
  const [editing, setEditing] = useState<CalendarEvent | 'new'>();
  const [fields, setFields] = useState<CalendarFields>();
  /** Cancel is final (a cancelled event never runs again), so it waits for the person to confirm. */
  const [cancelling, setCancelling] = useState<CalendarEvent>();
  const [history, setHistory] = useState<{
    event: CalendarEvent;
    items: CalendarOccurrence[];
    cursor?: string;
  }>();
  const [sessionTargets, setSessionTargets] = useState<CalendarTargetsView>();
  const sessionOwner = sessionTargets?.owner;
  const currentOwner: CalendarOwner | undefined =
    pageWorkspaceId !== undefined
      ? { level: 'workspace', workspaceId: pageWorkspaceId }
      : view === 'page' || scope === 'Everything'
        ? { level: 'global' }
        : scope === 'Workspace' && sessionOwner && sessionOwner.level !== 'global'
          ? { level: 'workspace', workspaceId: sessionOwner.workspaceId }
          : sessionOwner;
  useEffect(() => {
    const t = translateRef.current;
    let alive = true;
    void (async () => {
      const own = view === 'page' || pageWorkspaceId !== undefined ? undefined : await api.session(sessionId).targets();
      if (own && !own.ok)
        throw new CalendarReadError({
          message: t('calendar.event.calendarCouldNotLoad', 'Calendar could not load.'),
          status: own.status,
        });
      if (!alive) return;
      if (own) setSessionTargets(own.data);
      const owner: CalendarOwner =
        pageWorkspaceId !== undefined
          ? { level: 'workspace', workspaceId: pageWorkspaceId }
          : !own || scope === 'Everything'
            ? { level: 'global' }
            : scope === 'Workspace' && own.data.owner.level !== 'global'
              ? { level: 'workspace', workspaceId: own.data.owner.workspaceId }
              : own.data.owner;
      const listed =
        from !== undefined && to !== undefined
          ? { from, to, ...(tz ? { tz } : {}) }
          : view !== 'page' || pageDays
            ? calendarDayRange(week, day)
            : calendarUpcomingRange(now());
      const client = calendarOwnerClient(api, owner, sessionId);
      const options = await client.targets();
      if (!options.ok)
        throw new CalendarReadError({
          message: t('calendar.event.targetsCouldNotLoad', 'Targets could not load.'),
          status: options.status,
        });
      const query = {
        ...listed,
        ...(JSON.parse(filterKey) as CalendarListFilters),
      };
      const fetchPage = async (cursor?: string) => {
        const result = await client.list({
          query: { ...query, ...(cursor ? { cursor } : {}) },
        });
        if (!result.ok)
          throw new CalendarReadError({
            message: t('calendar.event.calendarCouldNotLoad', 'Calendar could not load.'),
            status: result.status,
          });
        return result.data;
      };
      const serve = (page: CalendarListView) => {
        setCounts({
          total: page.total,
          matched: page.matched,
          more: page.cursor !== undefined,
        });
        const cursor = page.cursor;
        nextPage.current = cursor
          ? async () => {
              const next = await fetchPage(cursor);
              if (!alive) return;
              pages.current.count += 1;
              setEvents((current) => [...current, ...next.events]);
              serve(next);
            }
          : undefined;
      };
      const key = JSON.stringify([owner, query]);
      if (pages.current.key !== key) pages.current = { key, count: 1 };
      let page = await fetchPage();
      const all = [...page.events];
      // The dock panel shows one day with no room to page, so it reads the day whole; the page re-reads
      // only as many pages as the person loaded.
      for (let n = 1; (view === 'panel' || n < pages.current.count) && page.cursor && alive; n++) {
        const cursor = page.cursor;
        page = await fetchPage(cursor);
        if (page.cursor === cursor)
          throw new CalendarReadError({
            message: t('calendar.event.calendarReturnedAnInvalidPage', 'Calendar returned an invalid page.'),
            status: 0,
          });
        all.push(...page.events);
      }
      if (alive) {
        setEvents(all);
        setTargets(options.data);
        serve(page);
        setState('populated');
        setRefreshing(false);
      }
    })().catch((e: unknown) => {
      if (alive) {
        // Server text stays out of the panel: people see the plain sentence for what failed.
        const read = e instanceof CalendarReadError ? e : undefined;
        setError(read?.message ?? t('calendar.event.calendarCouldNotLoad', 'Calendar could not load.'));
        setState(read && (read.status === 401 || read.status === 403) ? 'denied' : 'error');
        setRefreshing(false);
      }
    });
    return () => {
      alive = false;
    };
  }, [
    api,
    sessionId,
    view,
    scope,
    week,
    day,
    attempt,
    revision,
    from,
    to,
    tz,
    filterKey,
    pageDays,
    now,
    pageWorkspaceId,
  ]);
  async function perform(work: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      lock.current = false;
      setBusy(false);
    }
  }
  function edit(event?: CalendarEvent, initialDate?: string) {
    if (event?.source) return;
    setHistory(undefined);
    setError(undefined);
    setEditing(event ?? 'new');
    const schedule = event?.schedule;
    const defaultDate = dateFields(
      schedule?.kind === 'once' ? schedule.at : Date.now() + 3600000,
      schedule?.kind === 'once' ? schedule.tz : undefined,
    );
    const todayDate = dateFields(now()).date;
    const prefilled =
      !event && initialDate && initialDate !== todayDate ? { date: initialDate, time: '09:00' } : defaultDate;
    setFields({
      title: event?.title ?? '',
      prompt: event?.prompt ?? '',
      executionKind: 'Prompt',
      workflowKey: '',
      kind: schedule?.kind === 'interval' ? 'Interval' : schedule?.kind === 'cron' ? 'Cron' : 'Once',
      ...prefilled,
      seconds: schedule?.kind === 'interval' ? String(schedule.seconds) : '300',
      delay: String(schedule?.randomDelaySeconds ?? 0),
      expr: schedule?.kind === 'cron' ? schedule.expr : '0 9 * * 1-5',
      tz: schedule && schedule.kind !== 'interval' ? schedule.tz : Intl.DateTimeFormat().resolvedOptions().timeZone,
      targetKind: event?.target.kind === 'existingSession' ? 'Existing session' : 'New session',
      targetId: event?.target.kind === 'existingSession' ? event.target.sessionId : (event?.target.workspaceId ?? ''),
    });
  }
  // Changing day, week or scope keeps the current list on screen, marked busy, so nothing blanks and jumps.
  function reset() {
    setRefreshing(true);
    setError(undefined);
    setEditing(undefined);
    setHistory(undefined);
  }
  const actions: CalendarPanelActions = {
    busy: busy || refreshing || state === 'loading',
    scope: (value) => {
      if (value === scope) return;
      reset();
      setScope(value);
    },
    day: (value) => {
      if (value !== day) reset();
      setDay(value);
    },
    week: (offset) => {
      reset();
      setWeek((w) => {
        const d = new Date(w);
        d.setDate(d.getDate() + offset * 7);
        return d.getTime();
      });
    },
    today: () => {
      reset();
      setWeek(startOfWeek(now()));
      setDay((new Date(now()).getDay() + 6) % 7);
      setAttempt((v) => v + 1);
    },
    create: (date?: string) => edit(undefined, date),
    retry: () => {
      // A failed load has no list to keep, so Try again shows the loading state.
      setState('loading');
      reset();
      setAttempt((v) => v + 1);
    },
    event(action, id) {
      const event = events.find((e) => e.id === id);
      if (!event) return;
      if (action === 'cancel') {
        setCancelling(event);
        return;
      }
      if (action === 'confirmCancel') setCancelling(undefined);
      if (action === 'edit') {
        edit(event);
        return;
      }
      void perform(async () => {
        const client = calendarOwnerClient(
          api,
          currentOwner && currentOwner.level !== 'session' ? currentOwner : event.owner,
          sessionId,
        );
        // Reads go through the level that listed the event: its owner session may be gone.
        const readHistory = async () => {
          const r = await calendarOwnerClient(api, currentOwner ?? event.owner, sessionId).history({ params: { id } });
          if (!r.ok) throw new Error(t('calendar.event.runsCouldNotLoad', 'Runs could not load. Try again.'));
          setHistory({
            event,
            items: r.data.occurrences,
            cursor: r.data.cursor,
          });
        };
        if (action === 'history') {
          await readHistory();
          return;
        }
        const name =
          action === 'pause' && event.status === 'paused'
            ? 'resume'
            : action === 'confirmCancel'
              ? 'cancel'
              : (action as 'pause' | 'resume' | 'runNow');
        const r = await client[name]({ params: { id } });
        if (!r.ok)
          throw new Error(
            t('calendar.event.thisEventCouldNotBeChanged', 'This event could not be changed. Try again.'),
          );
        const showing = history?.event.id === id;
        setRefreshing(true);
        setAttempt((v) => v + 1);
        // Open details keep showing this event's runs, now with the one the action added.
        if (showing) await readHistory();
      });
    },
  };
  // Every committed calendar write raises the revision, so open runs follow a run from requested to finished.
  const historyId = history?.event.id;
  useEffect(() => {
    if (!historyId || !revision) return;
    const event = events.find((e) => e.id === historyId);
    if (!event) return;
    let alive = true;
    void calendarOwnerClient(api, currentOwner ?? event.owner, sessionId)
      .history({ params: { id: historyId } })
      .then((r) => {
        if (!alive || !r.ok) return;
        setHistory((h) => {
          if (h?.event.id !== historyId) return h;
          // Pages the person already loaded stay: the fresh first page replaces only the runs it covers.
          const fresh = new Set(r.data.occurrences.map((o) => o.id));
          const older = h.items.slice(r.data.occurrences.length).filter((o) => !fresh.has(o.id));
          return older.length
            ? { ...h, items: [...r.data.occurrences, ...older] }
            : { ...h, items: r.data.occurrences, cursor: r.data.cursor };
        });
      })
      // A missed refresh leaves the last runs shown; the next revision tries again.
      .catch(() => undefined);
    return () => {
      alive = false;
    };
    // Keyed on the pushed revision alone: it is the signal that runs changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revision]);
  // Stable between renders, so callers can key effects on it without refetching in a loop. Pages arrive in
  // the server's next-run order; the sort only orders events without a projected run.
  const sorted = useMemo(
    () =>
      [...events].sort(
        (a, b) => (a.projectedDueAt ?? a.nextDueAt ?? a.updatedAt) - (b.projectedDueAt ?? b.nextDueAt ?? b.updatedAt),
      ),
    [events],
  );
  const workspace = sessionTargets?.workspaces.find(
    (entry) => sessionOwner?.level !== 'global' && entry.id === sessionOwner?.workspaceId,
  );
  const session = sessionTargets?.sessions.find((entry) => qualifyCalendarId(entry.sessionId, sessionId) === sessionId);
  const workspaceName = workspace?.name.trim();
  const sessionName = session?.name.trim();
  const data: CalendarPanelData = {
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    workspace:
      workspaceName && workspaceName !== workspace?.id
        ? workspaceName
        : t('calendar.event.thisWorkspace', 'This workspace'),
    session:
      sessionName && sessionName !== session?.sessionId && sessionName !== sessionId
        ? sessionName
        : t('calendar.event.thisSession', 'This session'),
    days: Array.from({ length: 7 }, (_, i) => {
      const d = new Date(week);
      d.setDate(d.getDate() + i);
      return `${d.toLocaleDateString(locale, { weekday: 'short' })} ${d.getDate()}`;
    }),
    dayLabels: Array.from({ length: 7 }, (_, i) => {
      const d = new Date(week);
      d.setDate(d.getDate() + i);
      const full = d.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' });
      const today = new Date(now());
      const isToday =
        d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
      return isToday ? t('calendar.event.todayHeading', 'Today · {date}', { date: full }) : full;
    }),
    selectedDay: day,
    range: new Date(week).toLocaleDateString(locale, {
      month: 'long',
      year: 'numeric',
    }),
    events: sorted.map((event) => ({
      ...calendarEventView(event, locale, t),
      ...(view === 'panel' ? { compact: compactCalendarEvent(event, targets, sessionId, locale, t) } : {}),
    })),
  };
  const writeOwner = editing && editing !== 'new' ? editing.owner : currentOwner;
  const allowedTargets =
    targets && writeOwner
      ? {
          ...targets,
          workspaces: targets.workspaces.filter(
            (w) => writeOwner.level === 'global' || w.id === writeOwner.workspaceId,
          ),
          sessions: targets.sessions.filter(
            (s) =>
              writeOwner.level === 'global' ||
              (writeOwner.level === 'session'
                ? s.sessionId === writeOwner.sessionId
                : s.workspaceId === writeOwner.workspaceId),
          ),
        }
      : undefined;
  const editor: CalendarEditor | undefined =
    editing && fields && allowedTargets
      ? {
          fields,
          execution:
            editing !== 'new'
              ? editing.workflow
                ? t('calendar.event.workflowDetail', 'Workflow: {workflow}', { workflow: editing.workflow.key })
                : editing.action
                  ? t('calendar.event.actionDetail', 'Action: {action}', { action: editing.action.launcherId })
                  : undefined
              : undefined,
          assignment: editing !== 'new' ? assignmentText(editing.assignment) : undefined,
          busy,
          error,
          owner:
            editing !== 'new'
              ? editing.owner.level === 'global'
                ? 'Global'
                : editing.owner.level === 'workspace'
                  ? 'Workspace'
                  : 'Session'
              : currentOwner?.level === 'global'
                ? 'Global'
                : scope,
          choices:
            fields.targetKind === 'New session'
              ? allowedTargets.workspaces.filter((w) => w.active).map((w) => ({ id: w.id, name: w.name }))
              : allowedTargets.sessions.map((s) => ({
                  id: s.sessionId,
                  name: s.asleep ? t('calendar.event.asleep', '{name} (asleep)', { name: s.name }) : s.name,
                })),
          set: (field, value) =>
            setFields((f) =>
              f
                ? {
                    ...f,
                    [field]: value,
                    ...(field === 'targetKind' ? { targetId: '' } : {}),
                  }
                : f,
            ),
          close: () => setEditing(undefined),
          save: () => {
            void perform(async () => {
              if (!currentOwner) return;
              const input = calendarInput(fields, allowedTargets, t, editing === 'new' ? undefined : editing);
              const client = calendarOwnerClient(
                api,
                editing === 'new' || currentOwner.level !== 'session' ? currentOwner : editing.owner,
                sessionId,
              );
              const result =
                editing === 'new'
                  ? await client.create({
                      body: {
                        ...input,
                        ...(destinationHostId ? { destinationHostId } : {}),
                      },
                    })
                  : await client.update({
                      params: { id: editing.id },
                      body: input,
                    });
              // Validation failures (400, 422) are written for people; anything else gets the plain sentence.
              if (!result.ok)
                throw new Error(
                  (result.status === 400 || result.status === 422) && result.error
                    ? result.error
                    : t('calendar.event.thisEventCouldNotBeSaved', 'This event could not be saved. Try again.'),
                );
              setEditing(undefined);
              reset();
              setAttempt((v) => v + 1);
            });
          },
        }
      : undefined;
  return {
    data,
    owner: currentOwner,
    events: sorted,
    /** Events in range before filters, and those the filters keep, across every page. */
    total: counts.total,
    matched: counts.matched,
    more: counts.more ? () => void perform(async () => await nextPage.current?.()) : undefined,
    targets,
    actions,
    state,
    error,
    editor,
    editing,
    history,
    busy,
    /** True while a reload runs over a list still on screen. */
    refreshing,
    closeHistory: () => setHistory(undefined),
    /** The event waiting on a Cancel confirmation; confirm with `actions.event('confirmCancel', id)`. */
    cancelling,
    dismissCancel: () => setCancelling(undefined),
    /** Asks Po, in a new session, to change an event; resolves with that session's id. */
    ask: async (id: string, request: string) => {
      const event = events.find((e) => e.id === id);
      if (!event) throw new Error(t('calendar.event.thisEventIsNoLongerListed', 'This event is no longer listed.'));
      // Through the level that listed the event, as history reads are.
      const r = await calendarOwnerClient(api, currentOwner ?? event.owner, sessionId).ask({
        params: { id },
        body: { request },
      });
      if (!r.ok)
        throw new Error(
          t('calendar.event.poCouldNotStartTheChangeTryAgain', 'Po could not start the change. Try again.'),
        );
      return r.data.sessionId;
    },
    moreHistory: () => {
      void perform(async () => {
        if (!history?.cursor) return;
        const r = await calendarOwnerClient(api, currentOwner ?? history.event.owner, sessionId).history({
          params: { id: history.event.id },
          query: { cursor: history.cursor },
        });
        if (!r.ok) throw new Error(t('calendar.event.runsCouldNotLoad', 'Runs could not load. Try again.'));
        setHistory({
          ...history,
          items: [...history.items, ...r.data.occurrences],
          cursor: r.data.cursor,
        });
      });
    },
  };
}
