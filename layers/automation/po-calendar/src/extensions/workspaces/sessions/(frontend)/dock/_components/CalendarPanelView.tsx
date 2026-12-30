import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronRightIcon,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
  EmptyState,
  LockIcon,
  Panel,
  SlidersIcon,
  StatusBadge,
} from '@agimon-ai/po-web-components';
import { useState } from 'react';
import type { ReactNode } from 'react';

import { calendarLabel } from '../../_lib/calendarView';
import type { CalendarPanelData, CalendarPanelActions } from '../../_lib/calendarView';
import { CalendarEventSheet, type CalendarSheetRuns } from './CalendarEventSheet';

type ViewState = 'populated' | 'empty' | 'loading' | 'error' | 'denied';

export function CalendarCompactCard({
  event,
  labels,
  tone = 'neutral',
  expanded = false,
  onToggle,
  children,
}: {
  event: Pick<CalendarPanelData['events'][number], 'title' | 'time' | 'status'> & { id?: string };
  labels: NonNullable<CalendarPanelData['events'][number]['compact']>;
  tone?: 'neutral' | 'ok' | 'error';
  expanded?: boolean;
  onToggle?: () => void;
  children?: ReactNode;
}) {
  const t = useT();
  const content = (
    <>
      <span className="inline-flex items-center justify-between gap-2">
        <span className="min-w-0 flex-1 truncate font-semibold text-po-hi" title={event.title}>
          {event.title}
        </span>
        <StatusBadge tone={tone} className="shrink-0 whitespace-nowrap">
          {calendarLabel(event.status, t)}
        </StatusBadge>
      </span>
      <span className="block text-sm text-po-dim">
        {labels.workflow ? (
          <span className="block font-medium text-po-text">
            {t('calendar.ui.runsWorkflow', 'Runs {workflow}', { workflow: labels.workflow })}
          </span>
        ) : null}
        {labels.schedule}
      </span>
      <span className="flex flex-col gap-1 border-t border-po-border-soft pt-2 text-sm text-po-text">
        <span className="flex items-baseline gap-2">
          <span className="w-14 shrink-0 text-po-dim">{t('calendar.ui.ownedBy', 'Owned by')}</span>
          <span>{labels.owner}</span>
        </span>
        <span className="flex items-baseline gap-2">
          <span className="w-14 shrink-0 text-po-dim">{t('calendar.ui.runsIn', 'Runs in')}</span>
          <span>{labels.target}</span>
        </span>
      </span>
    </>
  );
  return (
    <li className="flex items-start gap-3">
      <span className="w-14 shrink-0 pt-3 text-sm whitespace-nowrap text-po-dim tabular-nums">{event.time}</span>
      <div className="min-w-0 flex-1">
        {onToggle ? (
          <Button
            size="card"
            variant="outline"
            className="gap-2 bg-po-panel p-3 font-normal text-po-text aria-expanded:border-po-green"
            aria-expanded={expanded}
            data-event-id={event.id}
            onClick={onToggle}
          >
            {content}
          </Button>
        ) : (
          <Panel className="flex min-w-0 flex-col gap-2 p-3">{content}</Panel>
        )}
        {children}
      </div>
    </li>
  );
}
export function CalendarTarget({
  fixture,
  actions,
  children,
  initialScope = 'Session',
  state = 'populated',
  detail = false,
  runs,
  error,
  onAsk,
}: {
  fixture: CalendarPanelData;
  actions?: CalendarPanelActions;
  children?: ReactNode;
  initialScope?: string;
  state?: ViewState;
  detail?: boolean;
  /** The open event's runs, from its history. */
  runs?: CalendarSheetRuns;
  /** The last action's failure: in the open event's details, or above the list when none is open. */
  error?: string;
  /** Asks Po, in a new session, to change the open event. */
  onAsk?: (id: string, request: string) => Promise<void>;
}) {
  const t = useT();
  const [scope, setScope] = useState(initialScope);
  const [chosenDay, setDay] = useState('Thu 22');
  const day = actions ? fixture.days[fixture.selectedDay ?? 0] : chosenDay;
  const [selected, setSelected] = useState(detail ? 'reviews' : '');
  // An action reloads the list; the open details keep the event they showed only until it returns, then close
  // if it is no longer listed, rather than show a stale event.
  const [shown, setShown] = useState<CalendarPanelData['events'][number]>();
  const events = fixture.events.filter(
    (event) =>
      actions ||
      scope === 'Everything' ||
      event.owner === 'Session' ||
      (scope === 'Workspace' && event.owner === 'Workspace'),
  );
  const cardView = (event: CalendarPanelData['events'][number]) => {
    const status =
      event.status === 'Scheduled'
        ? 'Scheduled'
        : actions
          ? event.status.charAt(0).toUpperCase() + event.status.slice(1)
          : 'Handled';
    return {
      status,
      // Finished is neutral: green would claim success even after failed runs.
      tone: status === 'Failed' ? ('error' as const) : ('neutral' as const),
      labels: event.compact ?? {
        schedule: event.schedule,
        target: event.target,
        owner: event.owner === 'Global' ? event.owner : `${event.owner} · ${fixture.workspace}`,
      },
    };
  };
  const open =
    events.find((event) => event.id === selected) ??
    (shown?.id === selected && state === 'loading' ? shown : undefined);
  const openView = open && cardView(open);
  const frame = `mx-auto flex w-full max-w-lg flex-col gap-4 border-x border-po-border bg-po-rail p-4 font-sans text-base text-po-text ${actions ? 'min-h-0 flex-1 overflow-y-auto' : 'min-h-screen'}`;
  // A level the session may not read has no week to page through: say why and offer what it can still see.
  if (state === 'denied')
    return (
      <section aria-label={t('calendar.ui.calendar', 'Calendar')} className={frame}>
        <h1 className="text-lg font-semibold text-po-hi">{t('calendar.ui.calendar', 'Calendar')}</h1>
        <EmptyState
          icon={<LockIcon />}
          title={t('calendar.ui.thisCalendarIsNotAvailable', 'This calendar is not available')}
          description={t(
            'calendar.ui.youDoNotHavePermissionToViewThisLevelYourSessionCalendarIsStillAvailable',
            'You do not have permission to view this level. Your session calendar is still available.',
          )}
          action={
            scope === 'Session'
              ? { label: t('calendar.ui.tryAgain', 'Try again'), onAction: () => actions?.retry() }
              : {
                  label: t('calendar.ui.showThisSession', 'Show this session'),
                  onAction: () => {
                    setScope('Session');
                    actions?.scope('Session');
                  },
                }
          }
        />
      </section>
    );
  return (
    <section aria-label={t('calendar.ui.calendar', 'Calendar')} className={frame}>
      <header className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold text-po-hi">{t('calendar.ui.calendar', 'Calendar')}</h1>
          <p className="truncate text-sm text-po-dim">
            {scope === 'Session'
              ? t('calendar.ui.sessionCaption', 'This session · {session}', { session: fixture.session })
              : scope === 'Workspace'
                ? t('calendar.ui.workspaceSessionsCaption', '{workspace} and its sessions', {
                    workspace: fixture.workspace,
                  })
                : t('calendar.ui.allWorkspacesAndSessionsOnThisHost', 'All workspaces and sessions on this host')}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-md"
                aria-label={t('calendar.ui.showEventsFrom', 'Show events from')}
                title={t('calendar.ui.showEventsFrom', 'Show events from')}
              >
                <SlidersIcon className="size-4" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>{t('calendar.ui.showEventsFrom', 'Show events from')}</DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={scope}
                onValueChange={(value) => {
                  setScope(value);
                  actions?.scope(value);
                }}
              >
                <DropdownMenuRadioItem value="Session">
                  {t('calendar.ui.thisSession', 'This session')}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="Workspace">
                  {t('calendar.label.workspace', 'Workspace')}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="Everything">{t('calendar.ui.everything', 'All')}</DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          <Button variant="outline" disabled={actions?.busy} onClick={() => actions?.create()}>
            {t('calendar.ui.newEvent', 'New event')}
          </Button>
        </div>
      </header>
      <div className="flex items-center justify-between gap-2">
        <h2 className="truncate text-sm font-semibold text-po-hi">
          {fixture.range ?? t('calendar.ui.exampleWeekRange', '19–25 October 2026')}
        </h2>
        <div className="flex shrink-0 items-center gap-0.5">
          {actions ? (
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('calendar.ui.previousWeek', 'Previous week')}
              onClick={() => actions.week(-1)}
            >
              <ChevronRightIcon className="size-4 rotate-180" aria-hidden="true" />
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setDay('Thu 22');
              actions?.today();
            }}
          >
            {t('calendar.ui.today', 'Today')}
          </Button>
          {actions ? (
            <Button
              size="icon"
              variant="ghost"
              aria-label={t('calendar.ui.nextWeek', 'Next week')}
              onClick={() => actions.week(1)}
            >
              <ChevronRightIcon className="size-4" aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>
      <div className="grid grid-cols-7 gap-1" aria-label={t('calendar.ui.daysThisWeek', 'Days this week')}>
        {fixture.days.map((date, index) => {
          const [weekday, num] = date.split(' ');
          const active = day === date;
          return (
            <Button
              key={date}
              aria-pressed={active}
              variant={active ? 'primary' : 'ghost'}
              className="h-auto flex-col gap-0.5 px-1 py-1.5"
              onClick={() => {
                setDay(date);
                actions?.day(index);
                setSelected('');
              }}
            >
              <span className={`text-xs ${active ? 'opacity-90' : 'text-po-dim'}`}>{weekday}</span>
              <span className="text-sm font-semibold tabular-nums">{num}</span>
            </Button>
          );
        })}
      </div>
      <div className="flex items-baseline justify-between gap-2 border-b border-po-border-soft pb-2">
        <h2 className="text-sm font-semibold text-po-hi">
          {actions
            ? (fixture.dayLabels?.[fixture.selectedDay ?? 0] ?? day)
            : day === 'Thu 22'
              ? t('calendar.ui.exampleToday', 'Today · Thursday 22 October')
              : t('calendar.ui.exampleOctoberDay', '{day} October', { day })}
        </h2>
        <p className="shrink-0 text-xs text-po-dim">{fixture.timezone}</p>
      </div>
      {children}
      {error && state === 'populated' && !(open && openView) ? (
        <p role="alert" className="text-po-red">
          {error}
        </p>
      ) : null}
      {state === 'loading' ? (
        <output className="py-6 text-po-dim">{t('calendar.ui.loadingYourSchedule', 'Loading your schedule…')}</output>
      ) : state === 'error' ? (
        <EmptyState
          tone="error"
          title={t('calendar.ui.calendarCouldNotLoad', 'Calendar could not load.')}
          description={t(
            'calendar.ui.yourSavedEventsAreUnchangedTryAgainWhenTheHostIsReachable',
            'Your saved events are unchanged. Try again when the host is reachable.',
          )}
          action={{ label: t('calendar.ui.tryAgain', 'Try again'), onAction: () => actions?.retry() }}
        />
      ) : state === 'empty' || (actions && events.length === 0) || (!actions && day !== 'Thu 22') ? (
        <EmptyState
          title={t('calendar.ui.nothingScheduled', 'Nothing scheduled')}
          description={t(
            'calendar.ui.leaveAPromptOrWorkflowForLaterPoWillTakeItFromHere',
            'Leave a prompt or workflow for later. Po will take it from here.',
          )}
        />
      ) : (
        <ol className="flex flex-col gap-3">
          {events.map((event) => {
            const view = cardView(event);
            return (
              <CalendarCompactCard
                key={event.id}
                event={{ ...event, status: view.status }}
                labels={view.labels}
                tone={view.tone}
                expanded={selected === event.id}
                onToggle={() => {
                  setSelected(event.id);
                  setShown(event);
                  actions?.event('history', event.id);
                }}
              />
            );
          })}
        </ol>
      )}
      <footer className="mt-auto border-t border-po-border pt-3 text-sm text-po-dim">
        {t(
          'calendar.ui.sleepingSessionsWakeForTheirEventMissedRunsAreSkipped',
          'Sleeping sessions wake for their event. Missed runs are skipped.',
        )}
      </footer>
      {open && openView ? (
        <CalendarEventSheet
          event={open}
          labels={openView.labels}
          status={openView.status}
          tone={openView.tone}
          day={day ?? ''}
          actions={actions}
          runs={runs?.eventId === open.id ? runs : undefined}
          error={error}
          onAsk={onAsk}
          onClose={() => setSelected('')}
        />
      ) : null}
    </section>
  );
}
