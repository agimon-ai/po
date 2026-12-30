import { useLocale } from '@agimon-ai/po-core/web';
import { useT } from '@agimon-ai/po-core/web';
import { createApiClient, PO_CLOUD_HOST_ID, sessionApiAddress, type WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { EmptyState } from '@agimon-ai/po-web-components';
import { browserTransportForHost } from '@agimon-ai/po-web-security/browser';
import { useEffect, useMemo, useState } from 'react';

import { api, apiScopes } from '../../../../../generated/client';
import { routes } from '../../../../types/apiRoutes';
import type { CalendarOccurrence } from '../../../../types/calendar';
import type { CalendarListView } from '../../../../types/calendarApi';
import {
  calendarGrid,
  calendarShift,
  type CalendarPageMode,
} from '../../../workspaces/sessions/(frontend)/_lib/calendarDates';
import { useCalendarRevision } from '../../../workspaces/sessions/(frontend)/_lib/calendarRevision';
import {
  CALENDAR_FILTERS,
  calendarDayGroups,
  calendarGridGroups,
  calendarListFilters,
  calendarOwnerTag,
  calendarWorkspaceOptions,
} from '../../../workspaces/sessions/(frontend)/_lib/calendarSearch';
import {
  calendarEventView,
  compactCalendarEvent,
  useCalendar,
} from '../../../workspaces/sessions/(frontend)/_lib/useCalendar';
import { CalendarDialogs } from '../../../workspaces/sessions/(frontend)/dock/_components/CalendarDialogs';
import { cloudFirstEvents, joinCalendarActions, type CalendarPlace } from './calendarFederation';
import { GlobalCalendarView } from './GlobalCalendarView';

/** The open event's loaded runs, and the cursor to the next page of its history. */
interface OpenRuns {
  eventId: string;
  items: CalendarOccurrence[];
  cursor?: string;
  error?: string;
}
/** Po Cloud's Calendar, over the cloud's own browser transport. Signed out, it asks nothing. */
function cloudCalendarApi(signedIn: boolean): typeof api {
  return createApiClient(routes, {
    scopes: apiScopes,
    basePath: 'calendar',
    transport: (input, init) =>
      signedIn
        ? browserTransportForHost(PO_CLOUD_HOST_ID).fetch(input, init)
        : Promise.reject(new Error('This Po is not signed in to Po Cloud.')),
    sessionAddress: sessionApiAddress,
  });
}

/**
 * The Calendar page at `/page/calendar`: every event on this host, by month, week or upcoming day. While this
 * Po is signed in to Po Cloud, Po Cloud's events join it, each event names where it lives, and new events
 * are saved to Po Cloud.
 */
export function CalendarPage({ openSession, poCloud, renderPageHeader }: WebPluginSlotProps) {
  const locale = useLocale();
  const t = useT();
  // The route mounts the page on every visit, so day labels start from that moment.
  const [now] = useState(Date.now);
  const [mode, setMode] = useState<CalendarPageMode>('month');
  const [anchor, setAnchor] = useState(now);
  const grid = mode === 'agenda' ? undefined : calendarGrid(mode, anchor);
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const [filters, setFilters] = useState(CALENDAR_FILTERS);
  // The server filters, so typing waits for a pause before it asks again.
  const [sent, setSent] = useState(filters);
  useEffect(() => {
    const timer = setTimeout(() => setSent(filters), 250);
    return () => clearTimeout(timer);
  }, [filters]);
  const range = grid && { from: grid.from, to: grid.to, tz: timezone };
  const revision = useCalendarRevision();
  // The global level lives on this host, so ids need no host qualification.
  const model = useCalendar(api, '', { locale, t }, 'page', range, calendarListFilters(sent), revision);
  const signedIn = poCloud !== undefined;
  const cloudApi = useMemo(() => cloudCalendarApi(signedIn), [signedIn]);
  // ponytail: Po Cloud pushes no revision to this Po, so its events refresh on this page's own changes and visits.
  const cloud = useCalendar(cloudApi, '', { locale, t }, 'page', range, calendarListFilters(sent), revision);
  const joined = signedIn && cloud.state === 'populated';
  // Central creation must not silently become a second local schedule when Cloud is unavailable.
  const toCloud = signedIn;
  const events = joined
    ? cloudFirstEvents(cloud.events, model.events)
    : model.events.map((event) => ({ ...event, place: 'local' as CalendarPlace }));
  const owns = (id: string) => (joined && cloud.events.some((event) => event.id === id) ? cloud : model);
  const apiFor = (id: string) => (owns(id) === cloud ? cloudApi : api);
  const [opened, setOpened] = useState('');
  const [runs, setRuns] = useState<OpenRuns>();
  const fromCloud = (id: string) => joined && cloud.events.some((event) => event.id === id);
  // Reloads with the list, so a run started from the details shows up.
  useEffect(() => {
    if (!opened) return;
    let alive = true;
    void (joined && cloud.events.some((event) => event.id === opened) ? cloudApi : api).host
      .history({ params: { id: opened } })
      .then((r): OpenRuns => {
        if (!r.ok) throw new Error(r.error || 'Runs could not load.');
        return { eventId: opened, items: r.data.occurrences, cursor: r.data.cursor };
      })
      .catch((e: unknown) => ({ eventId: opened, items: [], error: e instanceof Error ? e.message : String(e) }))
      .then((loaded) => alive && setRuns(loaded));
    return () => {
      alive = false;
    };
  }, [opened, model.events, cloud.events, joined, cloudApi]);
  const moreRuns = (shown: OpenRuns) => {
    void (fromCloud(shown.eventId) ? cloudApi : api).host
      .history({ params: { id: shown.eventId }, query: { cursor: shown.cursor! } })
      .then((r) => {
        if (!r.ok) throw new Error(r.error || 'More runs could not load.');
        setRuns((current) =>
          current?.eventId === shown.eventId
            ? { ...current, items: [...current.items, ...r.data.occurrences], cursor: r.data.cursor }
            : current,
        );
      })
      .catch((e: unknown) =>
        setRuns((current) =>
          current?.eventId === shown.eventId
            ? { ...current, cursor: undefined, error: e instanceof Error ? e.message : String(e) }
            : current,
        ),
      );
  };
  // Without a way to open the new session the person could not follow the change, so the ask stays hidden.
  const ask =
    openSession &&
    (async (id: string, request: string) => {
      const fromCloud = owns(id) === cloud;
      const r = await apiFor(id).host.ask({ params: { id }, body: { request } });
      // The sheet shows plain words; the reason stays on the rejection for logs.
      if (!r.ok) throw new Error(r.error || 'Po could not start the change.');
      openSession(fromCloud ? `${PO_CLOUD_HOST_ID}/${r.data.sessionId}` : r.data.sessionId);
    });
  const view = (event: CalendarListView['events'][number] & { place: CalendarPlace }) => {
    const shown = calendarEventView(event, locale, t);
    const targets = event.place === 'cloud' ? cloud.targets : model.targets;
    const session = event.target.kind === 'existingSession' ? event.target.sessionId : undefined;
    const name = targets?.sessions.find((s) => s.sessionId === session)?.name;
    const tag = calendarOwnerTag(event, t, targets);
    const place = event.place === 'cloud' ? poCloud?.label : t('calendar.ui.thisComputer', 'This computer');
    const compact = compactCalendarEvent(event, targets, '', locale, t);
    return {
      ...shown,
      target: name ?? shown.target,
      owner: joined ? `${place} · ${tag}` : tag,
      compact: joined ? { ...compact, owner: `${place} · ${compact.owner}` } : compact,
    };
  };
  const actions = toCloud
    ? joinCalendarActions(model.actions, cloud.actions, (id) => owns(id) === cloud)
    : model.actions;
  const more =
    joined && (model.more || cloud.more)
      ? () => {
          model.more?.();
          cloud.more?.();
        }
      : model.more;
  const date = (at: number, options: Intl.DateTimeFormatOptions) => new Date(at).toLocaleDateString(locale, options);
  const cells = grid
    ? calendarGridGroups(events, grid.days, grid.to).map((runs, index) => {
        const start = grid.days[index]!;
        const local = new Date(start);
        const isoDate = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
        return {
          key: String(start),
          isoDate,
          day: local.getDate(),
          label: date(start, { weekday: 'long', day: 'numeric', month: 'long' }),
          weekday: date(start, { weekday: 'short' }),
          outside: mode === 'month' && local.getMonth() !== new Date(anchor).getMonth(),
          today: start <= now && now < (grid.days[index + 1] ?? grid.to),
          past: (grid.days[index + 1] ?? grid.to) <= now,
          events: runs.map(view),
        };
      })
    : undefined;
  const period = !grid
    ? undefined
    : mode === 'month'
      ? date(anchor, { month: 'long', year: 'numeric' })
      : t('calendar.ui.dateRange', '{from} to {to}', {
          from: date(grid.from, { day: 'numeric', month: 'short' }),
          to: date(grid.days.at(-1)!, { day: 'numeric', month: 'short', year: 'numeric' }),
        });
  return (
    <GlobalCalendarView
      renderPageHeader={renderPageHeader}
      days={
        grid
          ? []
          : calendarDayGroups(events, now, locale, t).map((day) => ({ label: day.label, events: day.events.map(view) }))
      }
      total={model.total + (joined ? cloud.total : 0)}
      matched={model.matched + (joined ? cloud.matched : 0)}
      onMore={more}
      filters={filters}
      workspaces={[
        ...(joined ? calendarWorkspaceOptions(cloud.targets) : []),
        ...calendarWorkspaceOptions(model.targets),
      ]}
      timezone={model.data.timezone}
      // This computer's failure leaves Po Cloud's events on screen; its alert still shows below.
      state={joined && (model.state === 'error' || model.state === 'denied') ? 'populated' : model.state}
      // New events save to Po Cloud, so they wait while it is unreachable instead of failing on save.
      creating={!(signedIn && cloud.state !== 'populated' && cloud.state !== 'loading')}
      // A failed load has its own view with Try again; this is the last action's failure.
      error={
        opened
          ? owns(opened).error
          : [model, ...(toCloud ? [cloud] : [])].find((m) => m.error && m.state === 'populated')?.error
      }
      mode={mode}
      period={period}
      cells={cells}
      actions={actions}
      runs={
        runs && {
          ...runs,
          more: runs.cursor ? () => moreRuns(runs) : undefined,
          open: openSession && ((id) => openSession(fromCloud(runs.eventId) ? `${PO_CLOUD_HOST_ID}/${id}` : id)),
        }
      }
      onOpen={setOpened}
      onAsk={ask}
      onFilters={setFilters}
      onMode={setMode}
      onMove={(offset) => mode !== 'agenda' && setAnchor(calendarShift(mode, anchor, offset, Date.now()))}
    >
      <CalendarDialogs model={model} />
      {toCloud ? <CalendarDialogs model={cloud} /> : null}
      {signedIn && (cloud.state === 'error' || cloud.state === 'denied') ? (
        <div className="px-4 pt-3">
          <EmptyState
            size="compact"
            tone="error"
            title={t('calendar.ui.poCloudIsNotReachable', 'Po Cloud is not reachable')}
            description={t(
              'calendar.ui.eventsOnThisComputerStillWorkNewEventsSaveToPoCloud',
              'Events on this computer still work. New events save to Po Cloud, so try again when it is back.',
            )}
            action={{ label: t('calendar.ui.tryAgain', 'Try again'), onAction: () => cloud.actions.retry() }}
          />
        </div>
      ) : null}
    </GlobalCalendarView>
  );
}
