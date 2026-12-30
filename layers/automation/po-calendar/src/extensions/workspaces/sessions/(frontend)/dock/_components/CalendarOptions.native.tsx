import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  CheckIcon,
  ChevronRightIcon,
  ListRow,
  Sheet,
  SheetContent,
  SheetList,
} from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { calendarStyles as s } from '../../_lib/calendarStyles.native';
import { calendarLabel } from '../../_lib/calendarView';

const ALL_COMPUTERS = 'All computers';
const SHOW_EVENTS = 'Show events';

export type CalendarOptionsPage = 'menu' | 'scope' | 'Workspace' | 'Session' | 'hosts' | 'create';
export interface CalendarOptionsChoice {
  id: string;
  label: string;
  description?: string;
  disabled?: boolean;
}
export interface CalendarOptionsProps {
  scope: string;
  workspace: string;
  session: string;
  timezone: string;
  hosts?: readonly { id: string; label: string; connected: boolean }[];
  selectedHost?: string;
  createHost?: string;
  workspaces?: readonly CalendarOptionsChoice[];
  sessions?: readonly CalendarOptionsChoice[];
  selectedChoice?: string;
  onScope: (scope: string, choiceId?: string) => void;
  onHost?: (hostId: string) => void;
  onCreateHost?: (hostId: string) => void;
  /** Absent when this calendar cannot create events, so the sheet offers no New event row. */
  onCreate?: () => void;
  createDisabled?: boolean;
}
interface OptionRow {
  id: string;
  label: string;
  description?: string;
  value?: string;
  group?: string;
  selected?: boolean;
  disabled?: boolean;
  disclosure?: boolean;
  onPress?: () => void;
}

/** One entry point for scope, computers, and new events, so the screen keeps no separate strips. */
export function CalendarOptions(props: CalendarOptionsProps) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<CalendarOptionsPage>('menu');
  return (
    <>
      <Button
        variant="outline"
        onPress={() => {
          setPage('menu');
          setOpen(true);
        }}
        accessibilityLabel={t('calendar.ui.calendarOptions', 'Calendar options')}
      >
        {t('calendar.ui.options', 'Options')}
      </Button>
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent scrollable={false}>
          <CalendarOptionsContent {...props} page={page} onPage={setPage} onClose={() => setOpen(false)} />
        </SheetContent>
      </Sheet>
    </>
  );
}

/** Controlled content keeps the same sheet mounted while its selection page changes. */
export function CalendarOptionsContent({
  page,
  onPage,
  onClose,
  hosts = [],
  selectedHost = '',
  ...props
}: CalendarOptionsProps & {
  page: CalendarOptionsPage;
  onPage: (page: CalendarOptionsPage) => void;
  onClose: () => void;
}) {
  const t = useT();
  const online = hosts.filter((host) => host.connected);
  const pickScope = (scope: string, id?: string) => {
    props.onScope(scope, id);
    onPage('menu');
  };
  const hostLabel = hosts.find((host) => host.id === selectedHost)?.label ?? calendarLabel(ALL_COMPUTERS, t);
  const creationHost = online.find((host) => host.id === props.createHost) ?? online[0];
  let rows: OptionRow[];
  let description: string | undefined;
  if (page === 'menu') {
    rows = [];
    if (props.onCreate)
      rows.push({
        id: 'new',
        group: t('calendar.ui.newEvents', 'New events'),
        label: t('calendar.ui.newEvent', 'New event'),
        disabled: props.createDisabled,
        onPress: () => {
          onClose();
          props.onCreate?.();
        },
      });
    rows.push({
      id: 'scope',
      group: calendarLabel(SHOW_EVENTS, t),
      label: t('calendar.ui.scope', 'Scope'),
      value: calendarLabel(props.scope, t),
      disclosure: true,
      onPress: () => onPage('scope'),
    });
    if (props.scope !== 'Everything') {
      const scope = props.scope === 'Workspace' ? 'Workspace' : 'Session';
      const choices = scope === 'Workspace' ? props.workspaces : props.sessions;
      if (choices !== undefined)
        rows.push({
          id: 'choice',
          group: calendarLabel(SHOW_EVENTS, t),
          label: calendarLabel(scope, t),
          value: scope === 'Workspace' ? props.workspace : props.session,
          disclosure: true,
          onPress: () => onPage(scope),
        });
    }
    if (hosts.length > 1 && props.onHost)
      rows.push({
        id: 'hosts',
        group: calendarLabel(SHOW_EVENTS, t),
        label: t('calendar.ui.computers', 'Computers'),
        value: hostLabel,
        disclosure: true,
        onPress: () => onPage('hosts'),
      });
    if (props.scope === 'Everything' && !selectedHost && online.length > 1 && props.onCreateHost) {
      // Keep the destination beside New event rather than after the view filters.
      const at = rows.findIndex((row) => row.id === 'new') + 1;
      rows.splice(at > 0 ? at : rows.length, 0, {
        id: 'create',
        group: t('calendar.ui.newEvents', 'New events'),
        label: t('calendar.ui.createOn', 'Create on'),
        value: creationHost?.label,
        disclosure: true,
        onPress: () => onPage('create'),
      });
    }
  } else if (page === 'scope') {
    rows = [
      {
        id: 'Everything',
        label: t('calendar.ui.everything', 'All'),
        description: t('calendar.ui.allWorkspacesAndSessions', 'All workspaces and sessions'),
        selected: props.scope === 'Everything',
        onPress: () => pickScope('Everything'),
      },
      ...(['Workspace', 'Session'] as const).map((scope) => {
        const choices = scope === 'Workspace' ? props.workspaces : props.sessions;
        return {
          id: scope,
          label: calendarLabel(scope, t),
          description:
            scope === 'Workspace'
              ? t('calendar.ui.chooseAWorkspaceAndItsSessions', 'Choose a workspace and its sessions')
              : t('calendar.ui.chooseOneSession', 'Choose one session'),
          selected: choices === undefined && props.scope === scope,
          disclosure: choices !== undefined,
          onPress: () => (choices === undefined ? pickScope(scope) : onPage(scope)),
        };
      }),
    ];
  } else if (page === 'Workspace' || page === 'Session') {
    rows =
      (page === 'Workspace' ? props.workspaces : props.sessions)?.map((choice) => ({
        ...choice,
        selected: props.scope === page && props.selectedChoice === choice.id,
        onPress: () => pickScope(page, choice.id),
      })) ?? [];
  } else {
    const creating = page === 'create';
    description = creating
      ? t('calendar.ui.thisComputerStoresAndRunsNewEvents', 'This computer stores and runs new events.')
      : t('calendar.ui.changesWhatYouSeeNotWhereNewEventsGo', 'Changes what you see, not where new events go.');
    rows = hosts.map((host) => ({
      id: host.id,
      label: host.label,
      description: host.connected
        ? t('calendar.ui.connected', 'Connected')
        : creating
          ? t('calendar.ui.offlineReconnectToCreateEvents', 'Offline, reconnect to create events')
          : t('calendar.ui.offlineLastKnownEventsAreReadOnly', 'Offline, last known events are read-only'),
      selected: host.id === (creating ? creationHost?.id : selectedHost),
      disabled: creating && !host.connected,
      onPress: () => {
        (creating ? props.onCreateHost : props.onHost)?.(host.id);
        onPage('menu');
      },
    }));
    if (!creating)
      rows.unshift({
        id: 'all',
        label: calendarLabel(ALL_COMPUTERS, t),
        description: t('calendar.ui.combineEventsInOneCalendar', 'Combine events in one calendar'),
        selected: !selectedHost,
        onPress: () => {
          props.onHost?.('');
          onPage('menu');
        },
      });
  }
  if (rows.length === 0)
    rows = [
      {
        id: 'empty',
        label:
          page === 'Session'
            ? t('calendar.ui.noAvailableSessions', 'No available sessions.')
            : t('calendar.ui.noAvailableWorkspaces', 'No available workspaces.'),
      },
    ];
  const title = {
    menu: t('calendar.ui.calendarOptions', 'Calendar options'),
    scope: SHOW_EVENTS,
    Workspace: 'Workspace',
    Session: 'Session',
    hosts: t('calendar.ui.showEventsFrom', 'Show events from'),
    create: t('calendar.ui.newEventsOn', 'New events on'),
  }[page];
  const parent = page === 'Workspace' || page === 'Session' ? 'scope' : 'menu';
  return (
    <SheetList
      embedded
      listKey={page}
      data={rows}
      keyExtractor={(row) => row.id}
      contentContainerStyle={styles.content}
      ListHeaderComponent={
        <>
          <View style={styles.head}>
            {page === 'menu' ? (
              <View style={styles.back} />
            ) : (
              <Button
                variant="ghost"
                size="icon"
                accessibilityLabel={
                  parent === 'scope'
                    ? t('calendar.ui.backToShowEvents', 'Back to show events')
                    : t('calendar.ui.backToCalendarOptions', 'Back to calendar options')
                }
                onPress={() => onPage(parent)}
                style={styles.back}
              >
                <View style={styles.flip}>
                  <ChevronRightIcon size={18} color="hi" />
                </View>
              </Button>
            )}
            <Text accessibilityRole="header" style={[s.title, styles.title]}>
              {calendarLabel(title, t)}
            </Text>
            <Button variant="ghost" onPress={onClose}>
              {t('calendar.ui.done', 'Done')}
            </Button>
          </View>
          {description ? <Text style={[s.meta, styles.help]}>{description}</Text> : null}
        </>
      }
      renderItem={({ item, index }) => {
        const first = index === 0 || item.group !== rows[index - 1]?.group;
        const last = index === rows.length - 1 || item.group !== rows[index + 1]?.group;
        return (
          <View>
            {first && item.group ? <Text style={[s.meta, styles.group]}>{item.group}</Text> : null}
            <ListRow
              title={<Text style={s.body}>{item.label}</Text>}
              description={item.description}
              trailing={
                item.value ? (
                  <Text style={[s.meta, styles.value]}>{item.value}</Text>
                ) : item.selected ? (
                  <CheckIcon size={18} color="green" />
                ) : undefined
              }
              disclosure={item.disclosure ?? false}
              selected={item.selected}
              disabled={item.disabled}
              accessibilityLabel={[item.label, item.value, item.description].filter(Boolean).join(', ')}
              onPress={item.onPress}
              style={styles.row(first, last)}
            />
          </View>
        );
      }}
      ListFooterComponent={
        page === 'menu' ? (
          <Text style={[s.meta, styles.help]}>
            {t('calendar.ui.timezoneCaption', 'Times in {timezone}', { timezone: props.timezone })}
          </Text>
        ) : undefined
      }
    />
  );
}

const styles = StyleSheet.create((theme) => ({
  content: { paddingHorizontal: theme.spacing(4), paddingBottom: theme.spacing(4) },
  head: { flexDirection: 'row', alignItems: 'center', paddingBottom: theme.spacing(3) },
  title: { flex: 1, textAlign: 'center' },
  back: { width: 44, height: 44 },
  flip: { transform: [{ rotate: '180deg' }] },
  group: { marginTop: theme.spacing(3), marginBottom: theme.spacing(2) },
  help: { paddingVertical: theme.spacing(3) },
  value: { maxWidth: '55%', flexShrink: 1, textAlign: 'right' },
  row: (first: boolean, last: boolean) => ({
    minHeight: 52,
    borderColor: theme.colors['border-soft'],
    borderLeftWidth: 1,
    borderRightWidth: 1,
    borderTopWidth: first ? 1 : StyleSheet.hairlineWidth,
    borderBottomWidth: last ? 1 : 0,
    borderTopLeftRadius: first ? theme.borderRadius.lg : 0,
    borderTopRightRadius: first ? theme.borderRadius.lg : 0,
    borderBottomLeftRadius: last ? theme.borderRadius.lg : 0,
    borderBottomRightRadius: last ? theme.borderRadius.lg : 0,
  }),
}));
