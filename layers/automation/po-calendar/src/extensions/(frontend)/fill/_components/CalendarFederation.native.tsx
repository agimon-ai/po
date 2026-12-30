import { useLocale } from '@agimon-ai/po-core/native';
import { useT } from '@agimon-ai/po-core/native';
import { Button, ListRow } from '@agimon-ai/po-native-components';
import { Text, View } from 'react-native';

import type { CalendarEvent } from '../../../../types/calendar';
import { calendarStyles as s } from '../../../workspaces/sessions/(frontend)/_lib/calendarStyles.native';
import type {
  CalendarPanelData,
  CalendarPanelActions,
} from '../../../workspaces/sessions/(frontend)/_lib/calendarView';
import { calendarEventView } from '../../../workspaces/sessions/(frontend)/_lib/useCalendar';
import type { CalendarOptionsProps } from '../../../workspaces/sessions/(frontend)/dock/_components/CalendarOptions.native';
import { CalendarTarget } from '../../../workspaces/sessions/(frontend)/dock/_components/CalendarPanelView.native';
import { calendarReference, type CalendarHost, type CalendarPartial } from './calendarFederation';

/** Provenance remains visible even when a provider cannot answer. */
export function CalendarProviderRows({
  results,
  hosts = [],
  includeAvailable = false,
}: {
  results: readonly CalendarPartial[];
  hosts?: readonly CalendarHost[];
  includeAvailable?: boolean;
}) {
  const t = useT();
  return (
    <View style={s.stack}>
      {results
        .filter((result) => includeAvailable || result.status !== 'ok')
        .map((result) => (
          <ListRow
            key={result.hostId}
            title={`${hosts.find((host) => host.hostId === result.hostId)?.label || result.hostId} · ${result.status === 'ok' ? t('calendar.provider.available', 'Available') : result.status === 'denied' ? t('calendar.provider.notShared', 'Not shared') : t('calendar.provider.unavailable', 'Unavailable')}`}
            description={
              result.status === 'ok'
                ? t('calendar.provider.eventsAreStoredOnThisHost', 'Events are stored on this host.')
                : result.status === 'denied'
                  ? t(
                      'calendar.provider.thisProviderHasNotSharedTheseEventsWithYou',
                      'This provider has not shared these events with you.',
                    )
                  : t(
                      'calendar.provider.yourSavedEventsAreUnchangedTryAgainWhenTheHostIsReachable',
                      'Your saved events are unchanged. Try again when the host is reachable.',
                    )
            }
          />
        ))}
    </View>
  );
}

export function CalendarFederationView({
  events,
  results,
  hosts,
  loading = false,
  workspace,
  onHost,
  onRetry,
  data,
  actions,
  onOpenEvent,
  selectedHost = '',
  scope = 'Everything',
  createHost,
  onCreateHost,
  options,
}: {
  events: readonly CalendarEvent[];
  results: readonly CalendarPartial[];
  hosts: readonly CalendarHost[];
  loading?: boolean;
  workspace?: string;
  onHost?: (hostId: string) => void;
  onRetry?: () => void;
  data?: CalendarPanelData;
  actions?: CalendarPanelActions;
  onOpenEvent?: (id: string) => void;
  selectedHost?: string;
  scope?: string;
  /** Where a new event goes while every computer is shown; asked only when more than one is online. */
  createHost?: string;
  onCreateHost?: (hostId: string) => void;
  options?: CalendarOptionsProps;
}) {
  const locale = useLocale();
  const t = useT();
  const fixture: CalendarPanelData = {
    timezone: 'UTC',
    workspace: workspace ?? 'Workspace',
    session: 'Session',
    days: ['Mon 19', 'Tue 20', 'Wed 21', 'Thu 22', 'Fri 23', 'Sat 24', 'Sun 25'],
    selectedDay: 3,
    range: 'October 2026',
    ...data,
    events: events.map((event) => ({
      ...calendarEventView(event, locale, t),
      id: calendarReference(event),
      hostLabel:
        hosts.length > 1
          ? (hosts.find((host) => host.hostId === event.homeHostId)?.label ?? event.homeHostId)
          : undefined,
      readOnly: !results.some(
        (result) =>
          result.status === 'ok' && result.items.some((item) => calendarReference(item) === calendarReference(event)),
      ),
    })),
  };
  return (
    <CalendarTarget
      fixture={fixture}
      actions={actions}
      initialScope="Everything"
      scopeValue={options?.scope ?? scope}
      state={loading ? 'loading' : 'populated'}
      allowCreate={!!actions}
      onOpenEvent={onOpenEvent}
      options={
        options ?? {
          scope,
          workspace: fixture.workspace,
          session: fixture.session,
          timezone: fixture.timezone,
          hosts: hosts.map((host) => ({ id: host.hostId, label: host.label, connected: host.connected })),
          selectedHost,
          createHost,
          onHost,
          onCreateHost,
          onScope: (value) => actions?.scope(value),
        }
      }
    >
      <CalendarProviderRows results={results} hosts={hosts} />
      {onRetry && results.some((result) => result.status !== 'ok') ? (
        <Button variant="secondary" onPress={onRetry}>
          {t('calendar.ui.tryAgain', 'Try again')}
        </Button>
      ) : null}
      {results.some((result) => result.lastKnown?.length) ? (
        <Text style={s.meta}>
          {t('calendar.ui.offlineEventsAreLastKnownAndReadOnly', 'Offline events are last known and read-only.')}
        </Text>
      ) : null}
    </CalendarTarget>
  );
}
