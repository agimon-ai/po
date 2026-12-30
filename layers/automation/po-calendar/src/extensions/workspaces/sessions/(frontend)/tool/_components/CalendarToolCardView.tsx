import { useT } from '@agimon-ai/po-core/web';
import {
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  MessageLines,
  StatusBadge,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import type { CalendarCardEvent, CalendarCardRun, CalendarCardSummary } from '../_lib/calendarToolView';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3">
      <dt className="w-12 shrink-0 pt-px text-sm text-po-dim">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-base text-po-text">{children}</dd>
    </div>
  );
}

function When({ event }: { event: CalendarCardEvent }) {
  return (
    <>
      {event.cron ? <code className="font-mono text-po-text">{event.when}</code> : event.when}
      {event.zone ? <span className="text-sm text-po-dim"> · {event.zone}</span> : null}
    </>
  );
}

function EventDetail({ event }: { event: CalendarCardEvent }) {
  const t = useT();
  return (
    <div className="flex flex-col gap-3">
      <dl className="flex flex-col gap-1.5">
        <Row label={t('calendar.ui.when', 'When')}>
          <When event={event} />
        </Row>
        {event.next ? <Row label={t('calendar.ui.next', 'Next')}>{event.next}</Row> : null}
        <Row label={t('calendar.ui.runs', 'Runs')}>{event.runs}</Row>
      </dl>
      {event.prompt ? (
        <p className="line-clamp-3 border-l-2 border-po-border-soft pl-3 text-base break-words text-po-text">
          {event.prompt}
        </p>
      ) : null}
    </div>
  );
}

function EventRow({ event }: { event: CalendarCardEvent }) {
  const t = useT();
  return (
    <li className="flex items-start justify-between gap-3 py-2 first:pt-0 last:pb-0">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="truncate text-base font-semibold text-po-hi">{event.title}</span>
        <span className="text-sm break-words text-po-dim">
          <When event={event} />
          {event.next ? t('calendar.ui.nextCaption', ' · Next {time}', { time: event.next }) : null}
        </span>
      </div>
      {event.status ? <StatusBadge tone={event.status.tone}>{event.status.label}</StatusBadge> : null}
    </li>
  );
}

function RunRow({ run }: { run: CalendarCardRun }) {
  return (
    <li className="flex items-start justify-between gap-3 py-2 first:pt-0 last:pb-0">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-base text-po-text">{run.when}</span>
        {run.note ? <span className="text-sm break-words text-po-dim">{run.note}</span> : null}
      </div>
      <StatusBadge tone={run.tone}>{run.label}</StatusBadge>
    </li>
  );
}

/** A Calendar call in the transcript: what changed, when it runs in its own timezone, and the raw result on request. */
export function CalendarToolCardView({
  toolName,
  fixture,
  defaultExpanded = false,
}: {
  toolName: string;
  fixture: CalendarCardSummary;
  defaultExpanded?: boolean;
}) {
  const t = useT();
  const lines = fixture.details.split('\n').map((text) => ({ text, tone: 'text' as const }));
  return (
    <MessageItem tone={fixture.tone} expandable={fixture.details !== ''} defaultExpanded={defaultExpanded}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={toolName} badge={fixture.outcome}>
            <span className="min-w-0 truncate text-po-text">{fixture.summary}</span>
          </MessageItemHeader>
          <MessageItemBody className="flex flex-col gap-3">
            {fixture.failure ? (
              <div className="flex flex-col gap-1">
                <p className="text-base font-semibold text-po-red">{fixture.failure.heading}</p>
                <p className="text-sm break-words text-po-dim">{fixture.failure.detail}</p>
              </div>
            ) : null}
            {fixture.event ? <EventDetail event={fixture.event} /> : null}
            {fixture.events?.length ? (
              <ol className="flex flex-col divide-y divide-po-border-soft">
                {fixture.events.map((event) => (
                  <EventRow key={`${event.title}-${event.when}`} event={event} />
                ))}
              </ol>
            ) : null}
            {fixture.runs?.length ? (
              <ol className="flex flex-col divide-y divide-po-border-soft">
                {fixture.runs.map((run) => (
                  <RunRow key={run.when} run={run} />
                ))}
              </ol>
            ) : null}
            {fixture.empty ? <p className="text-base text-po-dim">{fixture.empty}</p> : null}
            {fixture.tone === 'running' ? (
              <MessageItemStatus tone="running">
                {t('calendar.ui.savingToYourCalendar', 'Saving to your calendar')}
              </MessageItemStatus>
            ) : null}
            {fixture.note ? <p className="text-sm text-po-dim">{fixture.note}</p> : null}
            {fixture.details ? (
              <div className="flex flex-col gap-3 border-t border-po-border-soft pt-3">
                <MessageItemStatus expands glyph={expanded ? '⌄' : '›'} className="text-sm text-po-dim">
                  {expanded
                    ? t('calendar.ui.hideDetails', 'Hide details')
                    : t('calendar.ui.showDetails', 'Show details')}
                </MessageItemStatus>
                {expanded ? <MessageLines lines={lines} /> : null}
              </div>
            ) : null}
          </MessageItemBody>
        </>
      )}
    </MessageItem>
  );
}
