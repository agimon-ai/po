import { useLocale, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronUpIcon,
  CopyIcon,
  CtaCard,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  SendIcon,
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
  StatusBadge,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useState, type FormEvent } from 'react';

import type { CalendarOccurrence } from '../../../../../../types/calendar';
import { calendarLabel, calendarRunNowStatus, calendarStopReason } from '../../_lib/calendarView';
import type { CalendarPanelActions, CalendarPanelData } from '../../_lib/calendarView';

type PanelEvent = CalendarPanelData['events'][number];

/** The runs an open event shows: its first history page, with more on request, or why they could not load. */
export interface CalendarSheetRuns {
  eventId: string;
  items: readonly Pick<
    CalendarOccurrence,
    'id' | 'dueAt' | 'state' | 'error' | 'summary' | 'sessionId' | 'skippedCount'
  >[];
  more?: () => void;
  error?: string;
  open?: (sessionId: string) => void;
}

/**
 * An event's full details from the left edge, opened by choosing its card, shared by the dock and the
 * Calendar page. Opening it changes nothing. The primary action follows the state: Resume when paused,
 * Run now when a plugin manages the event, otherwise Edit event with Run now beside it. The rest sit in
 * More actions. Finished events show no actions. `onAsk` adds a request for Po to change the event.
 */
export function CalendarEventSheet({
  event,
  labels,
  status,
  tone,
  day,
  actions,
  runs,
  error,
  onAsk,
  onClose,
}: {
  event: PanelEvent;
  labels: NonNullable<PanelEvent['compact']>;
  status: string;
  tone: 'neutral' | 'ok' | 'error';
  day: string;
  actions?: CalendarPanelActions;
  runs?: CalendarSheetRuns;
  error?: string;
  /** Asks Po, in a new session, to change the event. */
  onAsk?: (id: string, request: string) => Promise<void>;
  onClose: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  // The sheet has no trigger of its own, so focus returns to the card that opened it. An action reloads the
  // list and replaces that card, so the current card for this event stands in for it.
  const [opener] = useState(() =>
    typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null),
  );
  const [request, setRequest] = useState('');
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState('');
  const [asked, setAsked] = useState(false);
  // The runs listed when Run now was pressed; the first one not among them is the run it started.
  const [runsBefore, setRunsBefore] = useState<ReadonlySet<string>>();
  const [copy, setCopy] = useState('Copy event id');
  const copyId = () => {
    // Some browsers block the clipboard outside secure contexts; the id stays selectable beside the button.
    void (navigator.clipboard?.writeText(event.id) ?? Promise.reject(new Error('No clipboard'))).then(
      () => setCopy('Event id copied'),
      () => setCopy('Copy failed, select the id instead'),
    );
  };
  const ask = (form: FormEvent) => {
    form.preventDefault();
    if (!onAsk || !request.trim() || asking) return;
    setAsking(true);
    setAskError('');
    setAsked(false);
    onAsk(event.id, request.trim())
      .then(
        () => {
          setRequest('');
          setAsked(true);
        },
        // The raw reason stays with the caller's logs; the person gets a plain next step.
        () =>
          setAskError(
            t('calendar.event.poCouldNotStartTheChangeTryAgain', 'Po could not start the change. Try again.'),
          ),
      )
      .finally(() => setAsking(false));
  };
  const finished = event.status === 'cancelled' || event.status === 'done';
  const paused = event.status === 'paused';
  const busy = actions?.busy;
  const runNow = () => {
    setRunsBefore(new Set(runs?.items.map((run) => run.id)));
    actions?.event('runNow', event.id);
  };
  const runStatus = calendarRunNowStatus(runsBefore, runs?.items, !!error, t);
  // The editor opens over the Calendar, so the details step aside for it.
  const edit = () => {
    onClose();
    actions?.event('edit', event.id);
  };
  const workflowPath = event.executionId ?? event.execution?.replace(/^Workflow: /, '');
  const latestRun = finished && runs?.items[0] ? new Date(runs.items[0].dueAt).toLocaleString(locale) : undefined;
  const stopReason = calendarStopReason(event.pauseReason, t);
  const facts = [
    [
      finished ? t('calendar.ui.lastRun', 'Last run') : t('calendar.ui.nextRun', 'Next run'),
      latestRun ?? t('calendar.ui.dayTime', '{day} at {time}', { day, time: event.time }),
    ],
    [t('calendar.detail.repeats', 'Repeats'), labels.schedule],
    [t('calendar.detail.ownedby', 'Owned by'), labels.owner],
    [t('calendar.detail.runsin', 'Runs in'), labels.target],
    [t('calendar.detail.agent', 'Agent'), event.profile],
    [t('calendar.detail.managedby', 'Managed by'), event.source],
  ] as const;
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="left"
        width="md"
        aria-describedby={undefined}
        onCloseAutoFocus={(focus) => {
          focus.preventDefault();
          (opener?.isConnected
            ? opener
            : [...document.querySelectorAll<HTMLElement>('[data-event-id]')].find(
                (card) => card.dataset.eventId === event.id,
              )
          )?.focus();
        }}
      >
        <SheetHeader
          closeLabel={t('calendar.ui.closeEventDetails', 'Close event details')}
          className="h-auto min-h-11 items-start py-3"
        >
          <div className="flex min-w-0 flex-1 flex-col items-start gap-1.5">
            <SheetTitle className="text-clip break-words">{event.title}</SheetTitle>
            <StatusBadge tone={tone}>{calendarLabel(status, t)}</StatusBadge>
          </div>
        </SheetHeader>
        <SheetBody className="gap-5 py-4 text-sm">
          {error ? (
            <p role="alert" className="text-po-red">
              {error}
            </p>
          ) : null}
          {stopReason && event.source ? <p className="text-po-text">{stopReason}</p> : null}
          {stopReason && !event.source ? (
            <CtaCard
              title={t('calendar.reason.title', 'Po paused this event')}
              description={stopReason}
              action={t('calendar.ui.editEvent', 'Edit event')}
              onAction={edit}
            />
          ) : null}
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
            {facts.map(([label, value]) =>
              value ? (
                <div key={label} className="contents">
                  <dt className="text-po-dim">{label}</dt>
                  <dd className="min-w-0 break-words text-po-text">{value}</dd>
                </div>
              ) : null,
            )}
          </dl>
          <div className="-mt-3 flex min-w-0 items-center gap-2 text-po-dim">
            {t('calendar.ui.eventIdDetail', 'Event id')}
            <code className="min-w-0 truncate rounded bg-po-panel px-1.5 py-0.5 font-mono text-xs text-po-text">
              {event.id}
            </code>
            <Button
              variant="ghost"
              size="icon"
              aria-label={
                copy === 'Copy event id'
                  ? t('calendar.ui.copyEventId', 'Copy event id')
                  : copy === 'Event id copied'
                    ? t('calendar.ui.eventIdCopied', 'Event id copied')
                    : t('calendar.ui.copyEventIdFailed', 'Copy failed, select the id instead')
              }
              title={
                copy === 'Copy event id'
                  ? t('calendar.ui.copyEventId', 'Copy event id')
                  : copy === 'Event id copied'
                    ? t('calendar.ui.eventIdCopied', 'Event id copied')
                    : t('calendar.ui.copyEventIdFailed', 'Copy failed, select the id instead')
              }
              onClick={copyId}
            >
              <CopyIcon className="size-4" aria-hidden="true" />
            </Button>
          </div>
          {labels.workflow || event.execution ? (
            <section
              aria-label={t('calendar.ui.workflow', 'Workflow')}
              className="flex flex-col gap-1 border-t border-po-border-soft pt-4"
            >
              <h3 className="font-semibold text-po-hi">
                {labels.workflow ? t('calendar.ui.workflow', 'Workflow') : t('calendar.ui.action', 'Action')}
              </h3>
              {labels.workflow ? <p className="text-po-text">{labels.workflow}</p> : null}
              {workflowPath ? <code className="font-mono text-xs break-all text-po-dim">{workflowPath}</code> : null}
            </section>
          ) : (
            <section
              aria-label={t('calendar.ui.prompt', 'Prompt')}
              className="flex flex-col gap-1 border-t border-po-border-soft pt-4"
            >
              <h3 className="font-semibold text-po-hi">{t('calendar.ui.prompt', 'Prompt')}</h3>
              <p className="whitespace-pre-wrap text-po-text">{event.prompt}</p>
            </section>
          )}
          {event.assignment ? (
            <p className="break-words text-po-dim">
              {t('calendar.ui.agentAssignment', 'Agent setup: {assignment}', { assignment: event.assignment })}
            </p>
          ) : null}
          <section
            aria-label={t('calendar.ui.recentRuns', 'Recent runs')}
            className="flex flex-col gap-2 border-t border-po-border-soft pt-4"
          >
            <h3 className="font-semibold text-po-hi">{t('calendar.ui.recentRuns', 'Recent runs')}</h3>
            {!runs ? (
              <p className="text-po-dim">
                {error
                  ? t('calendar.ui.runsCouldNotLoad', 'Runs could not load.')
                  : t('calendar.ui.loadingRuns', 'Loading runs…')}
              </p>
            ) : runs.error ? (
              <p className="text-po-dim">{t('calendar.event.runsCouldNotLoad', 'Runs could not load. Try again.')}</p>
            ) : runs.items.length === 0 ? (
              <p className="text-po-dim">{t('calendar.ui.noRunsYetText', 'No runs yet')}</p>
            ) : (
              <ul className="flex flex-col">
                {runs.items.map((run) => (
                  <li key={run.id} className="flex flex-col gap-1 border-b border-po-border-soft py-2 last:border-b-0">
                    <span className="flex items-baseline justify-between gap-3">
                      <span className="text-po-text">
                        {new Date(run.dueAt).toLocaleString(locale, {
                          weekday: 'short',
                          day: 'numeric',
                          month: 'short',
                          hour: '2-digit',
                          minute: '2-digit',
                        })}
                      </span>
                      <StatusBadge
                        className="shrink-0"
                        tone={run.state === 'failed' ? 'error' : run.state === 'succeeded' ? 'ok' : 'neutral'}
                      >
                        {calendarLabel(run.state, t)}
                      </StatusBadge>
                    </span>
                    {run.error || run.summary || run.skippedCount ? (
                      <span className="break-words text-po-dim">
                        {(run.error ? (calendarStopReason(run.error, t) ?? run.error) : undefined) ??
                          run.summary ??
                          t('calendar.ui.skippedCount', '{count} skipped', { count: run.skippedCount })}
                      </span>
                    ) : null}
                    {run.sessionId && runs.open ? (
                      <Button
                        size="xs"
                        variant="link"
                        className="self-start px-0"
                        onClick={() => runs.open?.(run.sessionId!)}
                      >
                        {t('calendar.ui.openRunSession', 'Open run session')}
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>
            )}
            {runs?.more ? (
              <Button size="sm" variant="ghost" className="self-start" disabled={busy} onClick={runs.more}>
                {t('calendar.ui.moreHistory', 'More history')}
              </Button>
            ) : null}
          </section>
          {onAsk && !finished && !event.source ? (
            <form onSubmit={ask} className="flex flex-col gap-2 border-t border-po-border-soft pt-4">
              <label htmlFor={`ask-${event.id}`} className="font-semibold text-po-hi">
                {t('calendar.ui.askPoToChangeThisEvent', 'Ask Po to change this event')}
              </label>
              <div className="relative">
                <Textarea
                  id={`ask-${event.id}`}
                  rows={3}
                  maxLength={2000}
                  className="w-full pr-10"
                  placeholder={t(
                    'calendar.ui.eGMoveThisTo1000AndSkipFridays',
                    'e.g. Move this to 10:00 and skip Fridays',
                  )}
                  value={request}
                  disabled={asking}
                  onChange={(e) => setRequest(e.target.value)}
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="icon-md"
                  aria-label={t('calendar.ui.askPo', 'Ask Po')}
                  className="absolute right-1.5 bottom-1.5 rounded-full"
                  disabled={busy || asking || !request.trim()}
                >
                  <SendIcon className="size-4" aria-hidden="true" />
                </Button>
              </div>
              <p className="text-po-dim" role={askError ? 'alert' : undefined}>
                {askError ||
                  (asking
                    ? t('calendar.ui.startingASession', 'Starting a session…')
                    : asked
                      ? t('calendar.ui.askHandedOff', 'Po opened a new session to make the change.')
                      : t(
                          'calendar.ui.poChangesThisEventInANewSessionAndOpensItForYou',
                          'Po changes this event in a new session and opens it for you.',
                        ))}
              </p>
            </form>
          ) : null}
        </SheetBody>
        {finished ? null : (
          <SheetFooter className="justify-start py-3">
            {paused ? (
              <Button variant="primary" disabled={busy} onClick={() => actions?.event('pause', event.id)}>
                {t('calendar.ui.resume', 'Resume')}
              </Button>
            ) : event.source ? (
              <Button variant="primary" disabled={busy} onClick={runNow}>
                {t('calendar.ui.runNow', 'Run now')}
              </Button>
            ) : (
              <>
                <Button variant="primary" disabled={busy} onClick={edit}>
                  {t('calendar.ui.editEvent', 'Edit event')}
                </Button>
                <Button variant="outline" disabled={busy} onClick={runNow}>
                  {t('calendar.ui.runNow', 'Run now')}
                </Button>
              </>
            )}
            {runStatus ? <output className="ml-auto self-center text-po-dim">{runStatus}</output> : null}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" disabled={busy} className={runStatus ? undefined : 'ml-auto'}>
                  {t('calendar.ui.moreActions', 'More actions')}
                  <ChevronUpIcon className="size-3" aria-hidden="true" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent side="top" align="end">
                {paused && !event.source ? (
                  <DropdownMenuItem onSelect={edit}>{t('calendar.ui.editEvent', 'Edit event')}</DropdownMenuItem>
                ) : null}
                {paused ? (
                  <DropdownMenuItem onSelect={runNow}>{t('calendar.ui.runNow', 'Run now')}</DropdownMenuItem>
                ) : (
                  <DropdownMenuItem onSelect={() => actions?.event('pause', event.id)}>
                    {t('calendar.ui.pause', 'Pause')}
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => actions?.event('cancel', event.id)}>
                  {t('calendar.ui.cancelEvent', 'Cancel event')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}
