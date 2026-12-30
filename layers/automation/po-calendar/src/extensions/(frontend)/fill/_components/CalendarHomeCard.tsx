import { useLocale } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Badge, Button, CalendarIcon, ChevronRightIcon, EmptyState, Panel } from '@agimon-ai/po-web-components';
import { useState } from 'react';

import { api } from '../../../../../generated/client';
import { useCalendarRevision } from '../../../workspaces/sessions/(frontend)/_lib/calendarRevision';
import { calendarOwnerTag } from '../../../workspaces/sessions/(frontend)/_lib/calendarSearch';
import { useCalendar } from '../../../workspaces/sessions/(frontend)/_lib/useCalendar';
import { calendarDueAt, calendarDueLabel } from './calendarDue';

/** Home has room for a few more events than the phone card. */
const CARD_EVENTS = 3;

export interface CalendarHomeCardRow {
  id: string;
  /** Time, with the weekday when not today. */
  at: string;
  title: string;
  /** Where the event runs, such as a workspace name. */
  owner: string;
}

/** The web Home card, drawn from plain rows so stories render it without a host. */
export function CalendarHomeCardView({
  dueToday,
  rows,
  state,
  onOpen,
  onRetry,
  bodyOnly = false,
}: {
  dueToday: number;
  rows: readonly CalendarHomeCardRow[];
  state: 'loading' | 'error' | 'denied' | 'populated';
  onOpen?: () => void;
  /** Loads again after a failed read. */
  onRetry?: () => void;
  bodyOnly?: boolean;
}) {
  const t = useT();
  // Inside Home's "Calendar" tile: compact rows, a quiet empty line, and one quiet action.
  if (bodyOnly)
    return (
      <div className="flex flex-col gap-2">
        {dueToday > 0 ? (
          <Badge tone="blue" className="self-start">
            {t('calendar.ui.dueToday', '{count} today', { count: dueToday })}
          </Badge>
        ) : null}
        {state === 'loading' ? (
          <p className="text-sm text-po-dim">{t('calendar.ui.loadingEvents', 'Loading events…')}</p>
        ) : null}
        {state === 'error' || state === 'denied' ? (
          <p className="flex items-center gap-2 text-sm text-po-dim">
            {t('calendar.ui.couldNotLoadEvents', 'Could not load events')}
            {onRetry ? (
              <Button variant="link" size="xs" className="px-0" onClick={onRetry}>
                {t('calendar.ui.tryAgain', 'Try again')}
              </Button>
            ) : null}
          </p>
        ) : null}
        {state === 'populated' && rows.length === 0 ? (
          <p className="text-base text-po-dim">{t('calendar.ui.nothingScheduledText', 'Nothing scheduled.')}</p>
        ) : null}
        {rows.length > 0 ? (
          <ul className="space-y-2">
            {rows.map((row) => (
              <li key={row.id} className="flex gap-3 text-base">
                <span className="w-16 shrink-0 text-sm text-po-dim tabular-nums">{row.at}</span>
                <span className="flex min-w-0 flex-col">
                  <span className="break-words text-po-text">{row.title}</span>
                  {row.owner ? <span className="truncate text-sm text-po-dim">{row.owner}</span> : null}
                </span>
              </li>
            ))}
          </ul>
        ) : null}
        {onOpen ? (
          <Button variant="ghost" size="sm" onClick={onOpen} className="-ml-2.5 self-start">
            {t('calendar.ui.openCalendar', 'Open Calendar')}
          </Button>
        ) : null}
      </div>
    );
  const body =
    state === 'populated' && rows.length === 0 ? (
      <EmptyState
        title={t('calendar.ui.nothingScheduled', 'Nothing scheduled')}
        description={t(
          'calendar.ui.scheduledPromptsAndWorkflowsWillAppearHere',
          'Scheduled prompts and workflows will appear here.',
        )}
      />
    ) : (
      <ul className="divide-y divide-po-border-soft">
        {state === 'loading' ? (
          <li className="px-4 py-3 text-sm text-po-dim">{t('calendar.ui.loadingEvents', 'Loading events…')}</li>
        ) : null}
        {state === 'error' || state === 'denied' ? (
          <li className="flex items-center gap-2 px-4 py-3 text-sm text-po-dim">
            {t('calendar.ui.couldNotLoadEvents', 'Could not load events')}
            {onRetry ? (
              <Button variant="link" size="xs" className="px-0" onClick={onRetry}>
                {t('calendar.ui.tryAgain', 'Try again')}
              </Button>
            ) : null}
          </li>
        ) : null}
        {rows.map((row) => (
          <li key={row.id} className="flex flex-col gap-0.5 px-4 py-2.5">
            <span className="truncate text-base text-po-text">{`${row.at} · ${row.title}`}</span>
            {row.owner ? <span className="truncate text-sm text-po-dim">{row.owner}</span> : null}
          </li>
        ))}
      </ul>
    );
  return (
    <Panel data-testid="calendar-home-card" className="overflow-hidden">
      <button
        type="button"
        onClick={onOpen}
        disabled={onOpen === undefined}
        aria-label={t('calendar.ui.openCalendar', 'Open Calendar')}
        className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-po-selected/40 disabled:cursor-default"
      >
        <CalendarIcon aria-hidden="true" className="size-5 text-po-dim" />
        <span className="flex-1 text-base font-semibold text-po-hi">{t('calendar.ui.calendar', 'Calendar')}</span>
        {dueToday > 0 ? (
          <Badge tone="blue">{t('calendar.ui.dueToday', '{count} today', { count: dueToday })}</Badge>
        ) : null}
        <ChevronRightIcon aria-hidden="true" className="size-4 text-po-faint" />
      </button>
      <div className="border-t border-po-border-soft">{body}</div>
    </Panel>
  );
}

/** Home's Calendar card: today's count and the next events on this host; it opens the Calendar page. */
export function CalendarHomeCard(props: WebPluginSlotProps & { bodyOnly?: boolean }) {
  // A scope switch must not retain the previous workspace's rows while its request loads.
  return <CalendarHomeContent key={props.workspaceId ?? 'home'} {...props} />;
}

function CalendarHomeContent({ openPage, workspaceId, bodyOnly = false }: WebPluginSlotProps & { bodyOnly?: boolean }) {
  const t = useT();
  const locale = useLocale();
  const model = useCalendar(
    api,
    '',
    { locale, t },
    'page',
    undefined,
    { status: 'active' },
    useCalendarRevision(),
    undefined,
    undefined,
    undefined,
    undefined,
    workspaceId,
  );
  // ponytail: "today" is fixed when Home mounts; a card left open past midnight keeps yesterday's count until Home remounts.
  const [today] = useState(() => new Date().toDateString());
  return (
    <CalendarHomeCardView
      bodyOnly={bodyOnly}
      dueToday={model.events.filter((event) => new Date(calendarDueAt(event)).toDateString() === today).length}
      rows={model.events.slice(0, CARD_EVENTS).map((event) => ({
        id: event.id,
        at: calendarDueLabel(calendarDueAt(event), today, locale),
        title: event.title,
        owner: calendarOwnerTag(event, t, model.targets),
      }))}
      state={model.state}
      onRetry={() => model.actions.retry()}
      {...(openPage ? { onOpen: () => openPage('calendar') } : {})}
    />
  );
}
