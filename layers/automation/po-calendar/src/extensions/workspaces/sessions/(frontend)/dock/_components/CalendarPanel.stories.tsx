import { builtinTheme, themeCssText } from '@agimon-ai/po-theme';

import { CALENDAR_DESIGN as fixture } from '../../../../../../constants/calendarDesign';
import { CalendarCancelDialog } from './CalendarDialogs';
import { CalendarEventSheet } from './CalendarEventSheet';
import { CalendarCompactCard, CalendarTarget } from './CalendarPanelView';

export const meta = {
  title: 'Calendar/CalendarPanel',
  component: CalendarTarget,
  tags: ['style-system', 'mockup', 'web'],
};
export default meta;
export const Playground = { render: () => <CalendarTarget fixture={fixture} /> };
export const Workspace = { render: () => <CalendarTarget fixture={fixture} initialScope="Workspace" /> };
export const Everything = { render: () => <CalendarTarget fixture={fixture} initialScope="Everything" /> };
export const Empty = { render: () => <CalendarTarget fixture={fixture} state="empty" /> };
export const Loading = { render: () => <CalendarTarget fixture={fixture} state="loading" /> };
export const Error = { render: () => <CalendarTarget fixture={fixture} state="error" /> };
export const PermissionDenied = { render: () => <CalendarTarget fixture={fixture} state="denied" /> };
/** Phase 1 target: a denied level says why, and offers the calendar the person can still see. */
function DeniedTarget({ dark = false }: { dark?: boolean }) {
  return (
    <>
      <style>{themeCssText(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!)}</style>
      <CalendarTarget fixture={fixture} state="denied" initialScope="Workspace" />
    </>
  );
}
export const PermissionDeniedTarget = { render: () => <DeniedTarget /> };
export const PermissionDeniedTargetDark = { render: () => <DeniedTarget dark /> };
export const EventDetail = { render: () => <CalendarTarget fixture={fixture} detail /> };
/** Phase 2 target (A1): Cancel asks first and offers Pause, which keeps the event resumable. */
function CancelConfirm({ dark = false }: { dark?: boolean }) {
  const noop = () => undefined;
  return (
    <>
      <style>{themeCssText(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!)}</style>
      <CalendarTarget fixture={fixture} />
      <CalendarCancelDialog title="Morning review" paused={false} onConfirm={noop} onPause={noop} onDismiss={noop} />
    </>
  );
}
export const CancelConfirmTarget = { render: () => <CancelConfirm /> };
export const CancelConfirmTargetDark = { render: () => <CancelConfirm dark /> };

export const PluginManaged = {
  render: () => (
    <CalendarTarget
      fixture={{
        ...fixture,
        events: fixture.events.map((event) => ({
          ...event,
          source: '@example/sync',
          prompt: 'Runs action sync.refresh',
          profile: 'careful',
        })),
      }}
      detail
    />
  ),
};

const readableEvents = [
  {
    title: 'Agiflow daily Content Briefs workflow',
    time: '3:00 am',
    status: 'Scheduled',
    workflow: 'Content Briefs',
    schedule: 'Daily at 11:00 am New York time',
    owner: 'ceo · Agiflow',
    target: 'New session',
  },
  {
    title: 'Agiflow daily content brief',
    time: '10:00 am',
    status: 'Cancelled',
    schedule: 'Was daily at 10:00 am Sydney time',
    owner: 'ceo · Agiflow',
    target: 'ceo',
  },
];

function ReadableCalendarCards({ dark = true, missingSession = false }: { dark?: boolean; missingSession?: boolean }) {
  return (
    <section
      aria-label="Calendar events"
      className="mx-auto flex w-screen max-w-lg flex-col gap-4 bg-po-rail p-4 font-sans text-po-text"
    >
      <style>{themeCssText(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!)}</style>
      <header>
        <h2 className="font-semibold text-po-hi">Tuesday 24 November</h2>
        <p className="mt-1 text-sm text-po-dim">Times on the left are in Sydney</p>
      </header>
      <ol className="flex flex-col gap-3">
        {readableEvents.map((event) => (
          <CalendarCompactCard
            key={event.title}
            event={event}
            labels={{
              ...event,
              target: missingSession && event.status === 'Cancelled' ? 'Session name unavailable' : event.target,
            }}
          />
        ))}
      </ol>
    </section>
  );
}

export const ReadableCards = { render: () => <ReadableCalendarCards /> };
export const ReadableCardsLight = { render: () => <ReadableCalendarCards dark={false} /> };
export const ReadableCardsMissingSession = { render: () => <ReadableCalendarCards missingSession /> };

const sheetRuns = {
  eventId: 'briefs',
  items: [
    { id: 'r3', dueAt: Date.UTC(2026, 10, 23, 16), state: 'succeeded' as const, skippedCount: 0 },
    { id: 'r2', dueAt: Date.UTC(2026, 10, 22, 16), state: 'succeeded' as const, skippedCount: 0 },
    {
      id: 'r1',
      dueAt: Date.UTC(2026, 10, 21, 16),
      state: 'failed' as const,
      skippedCount: 0,
      error: 'The workflow could not reach the content source.',
    },
  ],
  more: () => {},
};

function EventDetailsSheet({
  dark = true,
  cancelled = false,
  autoPaused = false,
  error,
}: {
  dark?: boolean;
  cancelled?: boolean;
  autoPaused?: boolean;
  error?: string;
}) {
  const event = readableEvents[cancelled ? 1 : 0]!;
  return (
    <>
      <ReadableCalendarCards dark={dark} />
      <CalendarEventSheet
        event={{
          ...fixture.events[0]!,
          id: 'briefs',
          title: event.title,
          time: event.time,
          status: cancelled ? 'cancelled' : autoPaused ? 'paused' : 'Scheduled',
          ...(autoPaused ? { pauseReason: 'target-missing' } : {}),
          prompt: 'Prepare today\u2019s content briefs.',
          execution: cancelled ? undefined : 'Workflow: automations/marketing-workflows/content-briefs.workflow.yml',
        }}
        labels={event}
        status={autoPaused ? 'Paused' : event.status}
        tone="neutral"
        day="Tue 24"
        runs={sheetRuns}
        error={error}
        onClose={() => {}}
      />
    </>
  );
}

export const DetailsSheet = { render: () => <EventDetailsSheet /> };
export const DetailsSheetLight = { render: () => <EventDetailsSheet dark={false} /> };
export const DetailsSheetCancelled = { render: () => <EventDetailsSheet cancelled /> };
/** Phase 1 target: a failed action is said inside the open details, where the person acted. */
export const DetailsSheetError = {
  render: () => <EventDetailsSheet error="This event could not be paused. Try again." />,
};
export const DetailsSheetErrorLight = {
  render: () => <EventDetailsSheet dark={false} error="This event could not be paused. Try again." />,
};
/** Phase 2 target: Po paused the event itself and says why; failed runs read as errors. */
export const AutoPausedTarget = { render: () => <EventDetailsSheet dark={false} autoPaused /> };
export const AutoPausedTargetDark = { render: () => <EventDetailsSheet autoPaused /> };
