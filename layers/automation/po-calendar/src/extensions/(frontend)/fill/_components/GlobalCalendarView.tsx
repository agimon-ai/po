import { useT, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  AgentAvatar,
  Button,
  ChevronRightIcon,
  CloseIcon,
  EmptyState,
  Input,
  PlusIcon,
  SearchIcon,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useState, type ReactNode } from 'react';

import type { CalendarPageMode } from '../../../workspaces/sessions/(frontend)/_lib/calendarDates';
import { CALENDAR_FILTERS, type CalendarFilters } from '../../../workspaces/sessions/(frontend)/_lib/calendarSearch';
import { calendarLabel } from '../../../workspaces/sessions/(frontend)/_lib/calendarView';
import type {
  CalendarPanelActions,
  CalendarPanelData,
} from '../../../workspaces/sessions/(frontend)/_lib/calendarView';
import {
  CalendarEventSheet,
  type CalendarSheetRuns,
} from '../../../workspaces/sessions/(frontend)/dock/_components/CalendarEventSheet';
import { CalendarCompactCard } from '../../../workspaces/sessions/(frontend)/dock/_components/CalendarPanelView';

type Event = CalendarPanelData['events'][number];
/** One local day of a month or week grid, with that day's runs. */
export interface CalendarGridCell {
  key: string;
  /** Local ISO date (YYYY-MM-DD) used to prefill click-to-create. */
  isoDate?: string;
  day: number;
  /** The full date, such as "Thursday, 22 October". */
  label: string;
  /** In the month before or after the one shown. */
  outside: boolean;
  /** The short weekday, such as "Thu". */
  weekday: string;
  today: boolean;
  /** Over before now, so nothing new can be scheduled on it. */
  past?: boolean;
  events: readonly Event[];
}

const STATUSES = [
  ['open', 'Active or paused'],
  ['active', 'Active'],
  ['paused', 'Paused'],
  ['done', 'Done'],
  ['cancelled', 'Cancelled'],
  ['all', 'Any status'],
] as const;
const KINDS = [
  ['all', 'Any schedule'],
  ['once', 'Once'],
  ['interval', 'Interval'],
  ['cron', 'Cron'],
] as const;
const MODES = [
  ['month', 'Month'],
  ['week', 'Week'],
  ['agenda', 'Agenda'],
] as const;
/** Runs a month cell lists before folding the rest into "more". */
const MONTH_CELL_RUNS = 3;
/** Runs a week column lists; a busy agent day folds the rest into "more" and the day panel. */
const WEEK_CELL_RUNS = 8;

function FilterSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: readonly (readonly [string, string])[];
  onChange: (value: string) => void;
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger aria-label={label} className="h-8 w-full min-w-0 sm:w-36">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(([option, text]) => (
          <SelectItem key={option} value={option}>
            {text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const statusText = (status: string) => status.charAt(0).toUpperCase() + status.slice(1);

/** An event as the dock shows it, which opens its details on the left. */
function EventCard({ event, open, onOpen }: { event: Event; open: boolean; onOpen: () => void }) {
  const t = useT();
  return (
    <CalendarCompactCard
      event={{ ...event, status: calendarLabel(statusText(event.status), t) }}
      labels={labelsOf(event)}
      expanded={open}
      onToggle={onOpen}
    />
  );
}

const labelsOf = (event: Event) =>
  event.compact ?? { schedule: event.schedule, owner: event.owner, target: event.target };

/**
 * Manual pauses are dim, not rose: rose is kept for auto-pauses that need the person.
 * Paused is a hollow ring so the shape, not only the colour, tells it apart.
 */
const statusDotClass = (status: string) => {
  const normalized = status.toLowerCase();
  if (normalized === 'scheduled' || normalized === 'active') return 'bg-po-green';
  if (normalized === 'paused') return 'border border-po-dim';
  if (normalized === 'failed') return 'bg-po-red';
  return 'bg-po-faint';
};

/** Month or week days, with the selected day's events beside them. */
function CalendarGrid({
  mode,
  cells,
  open,
  onOpen,
  selected,
  onSelect,
  onCreate,
  busy,
}: {
  mode: 'month' | 'week';
  cells: readonly CalendarGridCell[];
  open: string;
  /** Opens an event's details for the day it was chosen on; no event closes them. */
  onOpen: (event?: Event, day?: string) => void;
  /** The chosen day's key. The page keeps it, so a reload after an action stays on that day. */
  selected: string;
  onSelect: (key: string) => void;
  onCreate?: (date?: string) => void;
  busy?: boolean;
}) {
  const t = useT();
  const day =
    cells.find((cell) => cell.key === selected) ??
    cells.find((cell) => cell.today) ??
    cells.find((cell) => !cell.outside) ??
    cells[0];
  const select = (cell: CalendarGridCell, event?: Event) => {
    onSelect(cell.key);
    onOpen(event, cell.label);
  };
  return (
    // Below lg the grid and the day panel scroll as one, so the panel never squeezes the grid.
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto lg:flex-row lg:overflow-hidden">
      <div className="shrink-0 lg:min-h-0 lg:flex-1 lg:shrink lg:overflow-y-auto">
        {mode === 'month' ? (
          <div
            className="sticky top-0 z-10 grid grid-cols-7 border-b border-po-border-soft bg-po-rail"
            aria-hidden="true"
          >
            {cells.slice(0, 7).map((cell) => (
              <span
                key={cell.key}
                className="py-1.5 text-center text-xs font-medium tracking-wide text-po-dim uppercase"
              >
                {cell.weekday}
              </span>
            ))}
          </div>
        ) : null}
        <div className="grid grid-cols-7">
          {cells.map((cell) => {
            const shown = cell.events.slice(0, mode === 'month' ? MONTH_CELL_RUNS : WEEK_CELL_RUNS);
            const more = cell.events.length - shown.length;
            const isSelected = cell.key === day?.key;
            return (
              <section
                key={cell.key}
                aria-label={cell.label}
                className={`group flex min-w-0 flex-col gap-1 border-r border-b border-po-border-soft p-1.5 transition-colors ${
                  mode === 'week' ? 'min-h-[420px]' : 'min-h-28'
                } ${isSelected ? 'bg-po-deep/50' : 'hover:bg-po-deep/20'}`}
              >
                <div
                  className={`flex items-center justify-between gap-1 ${
                    mode === 'week' ? 'mb-1 h-7 border-b border-po-border-soft pb-1.5' : 'h-6'
                  }`}
                >
                  <button
                    type="button"
                    aria-label={cell.label}
                    aria-pressed={isSelected}
                    onClick={() => select(cell)}
                    className={`flex cursor-pointer items-center justify-center gap-1 rounded-full outline-none focus-visible:ring-2 focus-visible:ring-po-green/70 ${
                      mode === 'week' ? 'px-1.5 py-0.5 text-xs' : 'size-6 text-xs'
                    } ${
                      cell.today
                        ? 'bg-po-green font-semibold text-po-rail'
                        : cell.outside
                          ? 'text-po-faint hover:bg-po-panel'
                          : 'font-medium text-po-hi hover:bg-po-panel'
                    }`}
                  >
                    {mode === 'week' ? (
                      <span className={cell.today ? 'opacity-90' : 'text-po-dim'}>{cell.weekday}</span>
                    ) : null}
                    <span className="tabular-nums">{cell.day}</span>
                  </button>
                  {onCreate && !cell.past ? (
                    <Button
                      type="button"
                      size="icon"
                      variant="ghost"
                      disabled={busy}
                      aria-label={t('calendar.ui.newEventOn', 'New event on {date}', { date: cell.label })}
                      title={t('calendar.ui.newEventOn', 'New event on {date}', { date: cell.label })}
                      className="size-6 text-po-faint transition-colors pointer-coarse:size-11 group-hover:text-po-hi hover:text-po-hi focus-visible:text-po-hi"
                      onClick={(event) => {
                        event.stopPropagation();
                        onSelect(cell.key);
                        onCreate(cell.isoDate);
                      }}
                    >
                      <PlusIcon className="size-3.5" aria-hidden="true" />
                    </Button>
                  ) : null}
                </div>
                {mode === 'month'
                  ? shown.map((run) => {
                      const active = isSelected && run.id === open;
                      return (
                        <button
                          key={run.id}
                          type="button"
                          aria-pressed={active}
                          title={`${run.time} ${run.title} (${calendarLabel(statusText(run.status), t)})`}
                          onClick={() => select(cell, run)}
                          className={`flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded px-1.5 py-0.5 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-po-green/70 ${
                            active
                              ? 'bg-po-green/15 text-po-hi ring-1 ring-po-green/50'
                              : 'bg-po-panel text-po-text hover:bg-po-panel/80'
                          }`}
                        >
                          <span
                            className={`size-1.5 shrink-0 rounded-full ${statusDotClass(run.status)}`}
                            aria-hidden="true"
                          />
                          <span className="shrink-0 font-mono text-po-dim tabular-nums">{run.time}</span>
                          <span className="min-w-0 flex-1 truncate font-medium text-po-hi">{run.title}</span>
                          {/* Month chips are narrow: only Failed earns a word, the dot shape covers Paused. */}
                          {run.status.toLowerCase() === 'failed' ? (
                            <span className="shrink-0 text-po-dim">{calendarLabel(statusText(run.status), t)}</span>
                          ) : null}
                        </button>
                      );
                    })
                  : shown.map((run) => {
                      const active = isSelected && run.id === open;
                      return (
                        <Button
                          key={run.id}
                          size="card"
                          variant="subtle"
                          aria-pressed={active}
                          className={`gap-1 border px-2 py-1.5 text-xs ${
                            active ? 'border-po-green bg-po-green/10' : 'border-po-border-soft bg-po-panel'
                          }`}
                          onClick={() => select(cell, run)}
                        >
                          <span className="flex w-full min-w-0 items-center justify-between gap-1">
                            <span className="flex items-center gap-1.5 font-mono text-po-dim tabular-nums">
                              <span
                                className={`size-1.5 shrink-0 rounded-full ${statusDotClass(run.status)}`}
                                aria-hidden="true"
                              />
                              {run.time}
                            </span>
                            {run.status === 'Scheduled' ? null : (
                              <span className="shrink-0 text-po-dim">{calendarLabel(statusText(run.status), t)}</span>
                            )}
                          </span>
                          <span className="line-clamp-2 font-medium break-words text-po-hi">{run.title}</span>
                          <span className="flex min-w-0 items-center gap-1 text-po-dim">
                            {run.profile ? <AgentAvatar name={run.profile} size="sm" /> : null}
                            <span className="truncate">{labelsOf(run).owner.split(' · ').at(-1)}</span>
                          </span>
                        </Button>
                      );
                    })}
                {more > 0 ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    className="h-5 self-start px-1.5 text-xs text-po-dim"
                    onClick={() => select(cell)}
                  >
                    {t('calendar.ui.moreCount', '+{count} more', { count: more })}
                  </Button>
                ) : null}
              </section>
            );
          })}
        </div>
      </div>
      {day ? (
        <aside
          aria-label={day.label}
          className="flex shrink-0 flex-col gap-3 border-t border-po-border-soft px-4 py-3 lg:min-h-0 lg:w-88 lg:shrink lg:overflow-y-auto lg:border-t-0 lg:border-l"
        >
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-base font-semibold text-po-hi">{day.label}</h2>
              <p className="text-sm text-po-dim">
                {day.events.length === 0
                  ? t('calendar.ui.nothingScheduled', 'Nothing scheduled')
                  : day.events.length === 1
                    ? t('calendar.ui.scheduledEventCount', '{count} scheduled event', { count: day.events.length })
                    : t('calendar.ui.scheduledEventsCount', '{count} scheduled events', { count: day.events.length })}
              </p>
            </div>
            {onCreate && !day.past ? (
              <Button
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() => onCreate(day.isoDate)}
                aria-label={t('calendar.ui.scheduleOn', 'Schedule on {date}', { date: day.label })}
              >
                <PlusIcon className="size-3" aria-hidden="true" />
                {t('calendar.ui.add', 'Add')}
              </Button>
            ) : null}
          </div>
          {day.events.length === 0 ? (
            <EmptyState
              title={t('calendar.ui.freeDay', 'Free day')}
              description={t('calendar.ui.noScheduledEventsOnThisDay', 'No scheduled events on this day.')}
              className="py-8"
            />
          ) : (
            <ol className="flex flex-col gap-3">
              {day.events.map((run) => (
                <EventCard key={run.id} event={run} open={run.id === open} onOpen={() => onOpen(run, day.label)} />
              ))}
            </ol>
          )}
        </aside>
      ) : null}
    </div>
  );
}

/** The Calendar page: every event on this host, searched and filtered, by month, week or upcoming day. */
export function GlobalCalendarView({
  renderPageHeader,
  days,
  total,
  matched = total,
  onMore,
  filters,
  workspaces,
  timezone,
  state = 'populated',
  mode = 'agenda',
  period,
  cells = [],
  actions,
  creating = true,
  error,
  runs,
  onAsk,
  onOpen,
  onFilters,
  onMode,
  onMove,
  onClose,
  initialOpen = '',
  children,
}: {
  /** Agenda days. */
  days: readonly { label: string; events: readonly Event[] }[];
  /** Events in range before filters. */
  total: number;
  /** Events the filters keep, loaded or not. */
  matched?: number;
  /** Loads the next page; absent when every match is loaded. */
  onMore?: () => void;
  filters: CalendarFilters;
  workspaces: readonly { id: string; name: string }[];
  timezone: string;
  /** Denied reads like an error here: the global page has no lower level to fall back to. */
  state?: 'loading' | 'error' | 'denied' | 'populated';
  mode?: CalendarPageMode;
  /** The month or week shown, such as "October 2026". */
  period?: string;
  cells?: readonly CalendarGridCell[];
  actions?: CalendarPanelActions;
  /** False while new events have nowhere to be saved, such as Po Cloud being unreachable. */
  creating?: boolean;
  /** The last action failure, as plain words: in the open event's details, or above the calendar when none is open. */
  error?: string;
  runs?: CalendarSheetRuns;
  /** Asks Po, in a new session, to change the event. */
  onAsk?: (id: string, request: string) => Promise<void>;
  /** Called when an event's detail opens, to load its runs. */
  onOpen?: (id: string) => void;
  onFilters?: (filters: CalendarFilters) => void;
  onMode?: (mode: CalendarPageMode) => void;
  /** Months or weeks to move by; 0 returns to today. */
  onMove?: (offset: number) => void;
  onClose?: () => void;
  initialOpen?: string;
  renderPageHeader?: WebPluginSlotProps['renderPageHeader'];
  children?: ReactNode;
}) {
  const t = useT();
  // The clicked day names the run; the event itself is read fresh while listed, and kept only while the list
  // reloads after an action, so the details stay open. Reloaded without it (cancelled under a filter that
  // hides finished events, say), the details close rather than show a stale event.
  const [open, setOpen] = useState<{ id: string; day?: string; event?: Event }>({ id: initialOpen });
  // The grid unmounts while the list reloads, so the chosen day lives here, for the period it was chosen in.
  const [chosen, setChosen] = useState<{ period?: string; key: string }>({ key: '' });
  const show = (event?: Event, day?: string) => {
    setOpen(event ? { id: event.id, day, event } : { id: '' });
    if (event) onOpen?.(event.id);
  };
  const listed = open.id
    ? [
        ...days.flatMap((day) => day.events.map((event) => [event, day.label] as const)),
        ...cells.flatMap((cell) => cell.events.map((event) => [event, cell.label] as const)),
      ].find(([event]) => event.id === open.id)
    : undefined;
  const openEvent = listed?.[0] ?? (state === 'loading' ? open.event : undefined);
  const openDay = open.day ?? listed?.[1];
  const shown =
    mode === 'agenda'
      ? days.reduce((count, day) => count + day.events.length, 0)
      : new Set(cells.flatMap((cell) => cell.events.map((event) => event.id))).size;
  const filtered =
    filters.query !== CALENDAR_FILTERS.query ||
    filters.workspace !== CALENDAR_FILTERS.workspace ||
    filters.status !== CALENDAR_FILTERS.status ||
    filters.kind !== CALENDAR_FILTERS.kind;
  const set = (patch: Partial<CalendarFilters>) => onFilters?.({ ...filters, ...patch });
  const pageActions = (
    <div className="flex shrink-0 items-center gap-1.5">
      <Button size="sm" variant="primary" disabled={actions?.busy || !creating} onClick={() => actions?.create()}>
        <PlusIcon className="size-3.5" aria-hidden="true" />
        {t('calendar.ui.newEvent', 'New event')}
      </Button>
      {onClose ? (
        <Button
          variant="ghost"
          size="icon"
          aria-label={t('calendar.ui.closeCalendar', 'Close calendar')}
          onClick={onClose}
        >
          <CloseIcon className="size-4" />
        </Button>
      ) : null}
    </div>
  );
  const dates = (
    <>
      {' '}
      {mode === 'agenda' ? null : (
        <div className="flex items-center gap-1">
          <Button size="sm" variant="outline" onClick={() => onMove?.(0)}>
            {t('calendar.ui.today', 'Today')}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={
              mode === 'month'
                ? t('calendar.ui.previousMonth', 'Previous month')
                : t('calendar.ui.previousWeek', 'Previous week')
            }
            onClick={() => onMove?.(-1)}
          >
            <ChevronRightIcon className="size-4 rotate-180" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            aria-label={
              mode === 'month' ? t('calendar.ui.nextMonth', 'Next month') : t('calendar.ui.nextWeek', 'Next week')
            }
            onClick={() => onMove?.(1)}
          >
            <ChevronRightIcon className="size-4" />
          </Button>
          <h2 aria-live="polite" className="ml-1 text-base font-semibold text-po-hi">
            {period}
          </h2>
        </div>
      )}
    </>
  );
  const results = (
    <>
      {' '}
      <output className="text-xs text-po-dim">
        {matched === 1
          ? t('calendar.ui.eventShown', '{shown} of {total} event', { shown, total: matched })
          : t('calendar.ui.eventsShown', '{shown} of {total} events', { shown, total: matched })}
      </output>
      {onMore ? (
        <Button size="xs" variant="subtle" disabled={actions?.busy} onClick={onMore}>
          {t('calendar.ui.loadMore', 'Load more')}
        </Button>
      ) : null}
      {filtered ? (
        <Button size="xs" variant="ghost" onClick={() => onFilters?.(CALENDAR_FILTERS)}>
          {t('calendar.ui.clearFilters', 'Clear filters')}
        </Button>
      ) : matched < total ? (
        <Button size="xs" variant="ghost" onClick={() => set({ status: 'all' })}>
          {t('calendar.ui.showFinishedEvents', 'Show finished events')}
        </Button>
      ) : null}
    </>
  );
  const views = (
    <TabsList aria-label={t('calendar.ui.calendarView', 'Calendar view')} className="ml-auto">
      {MODES.map(([value, label]) => (
        <TabsTrigger key={value} value={value}>
          {calendarLabel(label, t)}
        </TabsTrigger>
      ))}
    </TabsList>
  );
  return (
    <section
      aria-label={t('calendar.ui.calendar', 'Calendar')}
      className="flex h-full min-h-0 w-full flex-col bg-po-rail font-sans text-base text-po-text"
    >
      <Tabs
        value={mode}
        onValueChange={(value) => onMode?.(value as CalendarPageMode)}
        className="flex min-h-0 flex-1 flex-col"
      >
        {renderPageHeader ? (
          renderPageHeader({
            title: t('calendar.ui.calendar', 'Calendar'),
            navigation: dates,
            actions: (
              <>
                {views}
                {pageActions}
              </>
            ),
          })
        ) : (
          <header className="flex items-center justify-between gap-3 border-b border-po-border px-4 py-2.5">
            <div className="min-w-0">
              <h1 className="text-lg font-semibold text-po-hi">{t('calendar.ui.calendar', 'Calendar')}</h1>
              <p className="truncate text-xs text-po-dim">
                {t('calendar.ui.allTimezoneCaption', 'All workspaces · Times in {timezone}', { timezone: timezone })}
              </p>
            </div>
            {pageActions}
          </header>
        )}
        <div className="flex flex-wrap items-center gap-2 border-b border-po-border-soft px-4 py-2">
          <div className="relative min-w-44 flex-1">
            <SearchIcon
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-po-faint"
            />
            <Input
              type="search"
              aria-label={t('calendar.ui.searchEvents', 'Search events')}
              className="h-8 w-full pl-8"
              placeholder={t('calendar.ui.searchEvents', 'Search events')}
              value={filters.query}
              onChange={(event) => set({ query: event.target.value })}
            />
          </div>
          <div className="grid w-full grid-cols-3 gap-1.5 sm:flex sm:w-auto sm:flex-wrap sm:items-center">
            <FilterSelect
              label={t('calendar.ui.workspace', 'Workspace')}
              value={filters.workspace}
              options={[
                ['all', t('calendar.ui.allWorkspaces', 'All workspaces')],
                ...workspaces.map((w) => [w.id, w.name] as const),
              ]}
              onChange={(workspace) => set({ workspace })}
            />
            <FilterSelect
              label={t('calendar.ui.status', 'Status')}
              value={filters.status}
              options={STATUSES.map(([id, label]) => [id, calendarLabel(label, t)] as const)}
              onChange={(status) => set({ status })}
            />
            <FilterSelect
              label={t('calendar.ui.schedule', 'Schedule')}
              value={filters.kind}
              options={KINDS.map(([id, label]) => [id, calendarLabel(label, t)] as const)}
              onChange={(kind) => set({ kind })}
            />
          </div>
          {renderPageHeader && results}
        </div>
        {!renderPageHeader && (
          <div className="flex flex-wrap items-center gap-2 border-b border-po-border-soft px-4 py-2">
            {dates}
            {results}
            {views}
          </div>
        )}
        <TabsContent value={mode} className="flex min-h-0 flex-col">
          {children}
          {error && !openEvent ? (
            <p role="alert" className="px-4 pt-3 text-po-red">
              {error}
            </p>
          ) : null}
          {state === 'populated' && mode !== 'agenda' ? (
            <CalendarGrid
              key={period}
              mode={mode}
              cells={cells}
              open={open.id}
              onOpen={show}
              selected={chosen.period === period ? chosen.key : ''}
              onSelect={(key) => setChosen({ period, key })}
              onCreate={actions ? (date) => actions.create(date) : undefined}
              busy={actions?.busy || !creating}
            />
          ) : (
            <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
              <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto px-4 py-3">
                {state === 'loading' ? (
                  <output className="py-6 text-po-dim">
                    {t('calendar.ui.loadingYourSchedule', 'Loading your schedule…')}
                  </output>
                ) : state === 'error' || state === 'denied' ? (
                  <EmptyState
                    tone="error"
                    title={t('calendar.ui.calendarCouldNotLoad', 'Calendar could not load.')}
                    description={t(
                      'calendar.ui.yourSavedEventsAreUnchangedTryAgainWhenTheHostIsReachable',
                      'Your saved events are unchanged. Try again when the host is reachable.',
                    )}
                    action={{ label: t('calendar.ui.tryAgain', 'Try again'), onAction: () => actions?.retry() }}
                  />
                ) : total === 0 ? (
                  <EmptyState
                    title={t('calendar.ui.nothingScheduled', 'Nothing scheduled')}
                    description={t(
                      'calendar.ui.leaveAPromptOrWorkflowForLaterPoWillTakeItFromHere',
                      'Leave a prompt or workflow for later. Po will take it from here.',
                    )}
                  />
                ) : days.length === 0 ? (
                  <EmptyState
                    title={t('calendar.ui.noEventsMatch', 'No events match')}
                    description={
                      filtered
                        ? t(
                            'calendar.ui.tryAnotherSearchOrClearTheFilters',
                            'Try another search, or clear the filters.',
                          )
                        : t(
                            'calendar.ui.nothingIsActiveOrPausedFinishedAndCancelledEventsAreHidden',
                            'Nothing is active or paused. Finished and cancelled events are hidden.',
                          )
                    }
                  >
                    {filtered ? (
                      <Button size="sm" variant="outline" onClick={() => onFilters?.(CALENDAR_FILTERS)}>
                        {t('calendar.ui.clearFilters', 'Clear filters')}
                      </Button>
                    ) : matched < total ? (
                      <Button size="sm" variant="outline" onClick={() => set({ status: 'all' })}>
                        {t('calendar.ui.showFinishedEvents', 'Show finished events')}
                      </Button>
                    ) : null}
                  </EmptyState>
                ) : (
                  days.map((day) => (
                    <section key={day.label} aria-label={day.label} className="flex flex-col gap-2">
                      <h2 className="text-sm font-semibold text-po-hi">{day.label}</h2>
                      <ol className="flex flex-col gap-3">
                        {day.events.map((event) => (
                          <EventCard
                            key={event.id}
                            event={event}
                            open={open.id === event.id}
                            onOpen={() => show(event, day.label)}
                          />
                        ))}
                      </ol>
                    </section>
                  ))
                )}
              </div>
            </div>
          )}
        </TabsContent>
      </Tabs>
      {openEvent && openDay ? (
        <CalendarEventSheet
          key={openEvent.id}
          event={openEvent}
          labels={labelsOf(openEvent)}
          status={calendarLabel(statusText(openEvent.status), t)}
          tone="neutral"
          day={openDay}
          actions={actions}
          error={error}
          runs={runs?.eventId === openEvent.id ? runs : undefined}
          onAsk={onAsk}
          onClose={() => show()}
        />
      ) : null}
      <footer className="border-t border-po-border px-4 py-2 text-sm text-po-dim">
        {renderPageHeader && <span className="mr-3">{timezone}</span>}
        {t(
          'calendar.ui.sleepingSessionsWakeForTheirEventMissedRunsAreSkipped',
          'Sleeping sessions wake for their event. Missed runs are skipped.',
        )}
      </footer>
    </section>
  );
}
