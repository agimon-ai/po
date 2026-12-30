import { useLocale } from '@agimon-ai/po-core/native';
import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Badge, Button, CalendarIcon, EmptyState, ListRow, Panel } from '@agimon-ai/po-native-components';
import { useState } from 'react';

import { api } from '../../../../../generated/client.native';
import { useCalendarRevision } from '../../../workspaces/sessions/(frontend)/_lib/calendarRevision.native';
import { calendarOwnerTag } from '../../../workspaces/sessions/(frontend)/_lib/calendarSearch';
import { useCalendar } from '../../../workspaces/sessions/(frontend)/_lib/useCalendar';
import { calendarDueAt, calendarDueLabel } from './calendarDue';
import {
  calendarAudience,
  usePersonalCalendar,
  type CalendarFederationPageProps,
} from './CalendarFederationPage.native';

const CARD_EVENTS = 2;

export interface CalendarHomeCardRow {
  id: string;
  /** Time (and weekday when not today), then the event title. */
  label: string;
  /** Where the event runs, such as a workspace name. */
  owner: string;
}

/** The card itself, drawn from plain rows so stories render it without a host. */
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
  const openAction =
    bodyOnly && onOpen ? (
      <Button variant="outline" onPress={onOpen} style={{ alignSelf: 'center' }}>
        {t('calendar.ui.openCalendar', 'Open Calendar')}
      </Button>
    ) : null;
  const body =
    state === 'populated' && rows.length === 0 ? (
      <EmptyState
        size="compact"
        surface="plain"
        icon={<CalendarIcon size={16} />}
        title={t('calendar.ui.nothingScheduled', 'Nothing scheduled')}
        description={t(
          'calendar.ui.scheduledPromptsAndWorkflowsWillAppearHere',
          'Scheduled prompts and workflows will appear here.',
        )}
        {...(bodyOnly && onOpen
          ? { action: { label: t('calendar.ui.openCalendar', 'Open Calendar'), onAction: onOpen } }
          : {})}
      />
    ) : (
      <>
        {bodyOnly && dueToday > 0 ? (
          <Badge tone="blue">{t('calendar.ui.dueToday', '{count} today', { count: dueToday })}</Badge>
        ) : null}
        {state === 'loading' ? <ListRow title={t('calendar.ui.loadingEvents', 'Loading events…')} /> : null}
        {state === 'error' || state === 'denied' ? (
          <ListRow
            title={t('calendar.ui.couldNotLoadEvents', 'Could not load events')}
            trailing={
              onRetry ? (
                <Button variant="outline" onPress={onRetry}>
                  {t('calendar.ui.tryAgain', 'Try again')}
                </Button>
              ) : undefined
            }
          />
        ) : null}
        {rows.map((row) => (
          <ListRow key={row.id} title={row.label} description={row.owner} />
        ))}
        {openAction}
      </>
    );
  if (bodyOnly) return body;
  return (
    <Panel>
      <ListRow
        leading={<CalendarIcon size={18} color="hi" />}
        title={t('calendar.ui.calendar', 'Calendar')}
        {...(onOpen ? { onPress: onOpen } : {})}
        trailing={
          dueToday > 0 ? (
            <Badge tone="blue">{t('calendar.ui.dueToday', '{count} today', { count: dueToday })}</Badge>
          ) : undefined
        }
        disclosure
        accessibilityLabel={t('calendar.ui.openCalendar', 'Open Calendar')}
      />
      {body}
    </Panel>
  );
}

/**
 * Home's Calendar card: today's count and the next events; tapping opens the Calendar page. With
 * several paired computers it reads the page's own join, so both show the same computers' events.
 */
type CalendarHomeProps = WebPluginSlotProps & CalendarFederationPageProps & { bodyOnly?: boolean };

export function CalendarHomeCard(props: CalendarHomeProps) {
  // A scope switch must not retain the previous workspace's rows while its request loads.
  return <CalendarHomeContent key={props.workspaceId ?? 'home'} {...props} />;
}

function CalendarHomeContent(props: CalendarHomeProps) {
  const t = useT();
  const locale = useLocale();
  const { openPage, workspaceId, bodyOnly = false } = props;
  const audience = calendarAudience(props);
  // A workspace tile belongs to one host, never the cross-computer Home join.
  if (workspaceId !== undefined) audience.combined = false;
  const personal = usePersonalCalendar(props, audience);
  const single = useCalendarRevision();
  const model = useCalendar(
    personal.api ?? api,
    '',
    { locale, t },
    'page',
    undefined,
    { status: 'active' },
    personal.api ? personal.revision : single,
    undefined,
    undefined,
    undefined,
    undefined,
    workspaceId,
  );
  const hostLabel = (event: (typeof model.events)[number]) =>
    personal.hosts.length > 1 ? personal.hosts.find((host) => host.hostId === event.homeHostId)?.label : undefined;
  // ponytail: "today" is fixed when Home mounts; a card left open past midnight keeps yesterday's count until Home remounts.
  const [today] = useState(() => new Date().toDateString());
  const next = model.events;
  return (
    <CalendarHomeCardView
      bodyOnly={bodyOnly}
      dueToday={next.filter((event) => new Date(calendarDueAt(event)).toDateString() === today).length}
      rows={next.slice(0, CARD_EVENTS).map((event) => ({
        id: event.id,
        label: `${calendarDueLabel(calendarDueAt(event), today, locale)} · ${event.title}`,
        owner: [hostLabel(event), calendarOwnerTag(event, t, model.targets)].filter(Boolean).join(' · '),
      }))}
      state={model.state}
      onRetry={() => model.actions.retry()}
      {...(openPage ? { onOpen: () => openPage('calendar') } : {})}
    />
  );
}
