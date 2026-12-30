import { useT } from '@agimon-ai/po-core/native';
import {
  HostTag,
  Button,
  CalendarIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  EmptyState,
  LockIcon,
  StatusBadge,
} from '@agimon-ai/po-native-components';
import { useState } from 'react';
import type { ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';

import { calendarStyles as s } from '../../_lib/calendarStyles.native';
import { calendarLabel } from '../../_lib/calendarView';
import type { CalendarPanelData, CalendarPanelActions } from '../../_lib/calendarView';
import { CalendarOptions, type CalendarOptionsProps } from './CalendarOptions.native';

const DEFAULT_DAY = 'Thu 22';

type ViewState = 'populated' | 'empty' | 'loading' | 'error' | 'denied';
export function CalendarTarget({
  fixture,
  actions,
  children,
  initialScope = 'Workspace',
  state = 'populated',
  onMore,
  header,
  onOpenEvent,
  scopeValue,
  allowCreate = true,
  options,
}: {
  fixture: CalendarPanelData;
  actions?: CalendarPanelActions;
  children?: ReactNode;
  initialScope?: string;
  state?: ViewState;
  /** Loads the next page of events; absent when every page is loaded. */
  onMore?: () => void;
  header?: ReactNode;
  /** Opens an event's details; absent in stories, where the cards are inert. */
  onOpenEvent?: (id: string) => void;
  scopeValue?: string;
  allowCreate?: boolean;
  options?: CalendarOptionsProps;
}) {
  const t = useT();
  const [localScope, setScope] = useState(initialScope);
  const scope = scopeValue ?? localScope;
  const [chosenDay, setDay] = useState(DEFAULT_DAY);
  const day = actions ? fixture.days[fixture.selectedDay ?? 0] : chosenDay;
  const events = fixture.events.filter(
    (event) =>
      actions ||
      scope === 'Everything' ||
      event.owner === 'Session' ||
      (scope === 'Workspace' && event.owner === 'Workspace'),
  );
  const nothingScheduled =
    !['loading', 'error', 'denied'].includes(state) &&
    (state === 'empty' || (actions && events.length === 0) || (!actions && day !== DEFAULT_DAY));
  // An empty day offers New event in its card, so the header keeps one primary.
  const canCreate = allowCreate && actions !== undefined;
  // A level the session may not read has no week to page through: say why and offer what it can still see.
  if (state === 'denied')
    return (
      <View style={s.scroll}>
        {header}
        <EmptyState
          icon={<LockIcon size={20} />}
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
      </View>
    );
  return (
    <View style={s.scroll}>
      <ScrollView style={s.scroll} contentContainerStyle={s.content}>
        {/* The screen header already names Calendar; Options holds scope, computers, and New event. */}
        <View style={s.row}>
          <Text style={[s.strong, s.grow]}>
            {fixture.range ?? t('calendar.ui.exampleWeekRange', '19–25 October 2026')}
          </Text>
          {actions ? (
            <Button
              variant="ghost"
              size="icon-md"
              accessibilityLabel={t('calendar.ui.previousWeek', 'Previous week')}
              onPress={() => actions.week(-1)}
            >
              <ChevronLeftIcon size={16} />
            </Button>
          ) : null}
          <Button
            variant="ghost"
            onPress={() => {
              setDay(DEFAULT_DAY);
              actions?.today();
            }}
          >
            {t('calendar.ui.today', 'Today')}
          </Button>
          {actions ? (
            <Button
              variant="ghost"
              size="icon-md"
              accessibilityLabel={t('calendar.ui.nextWeek', 'Next week')}
              onPress={() => actions.week(1)}
            >
              <ChevronRightIcon size={16} />
            </Button>
          ) : null}
          {canCreate && !nothingScheduled ? (
            <Button
              size="sm"
              variant="primary"
              accessibilityLabel={t('calendar.ui.newEvent', 'New event')}
              disabled={actions.busy}
              onPress={() => actions.create()}
            >
              {t('calendar.ui.new', 'New')}
            </Button>
          ) : null}
          {/* A live calendar shows New in its header; a story without actions keeps it in Options. */}
          <CalendarOptions
            {...(options ?? {
              scope,
              workspace: fixture.workspace,
              session: fixture.session,
              timezone: fixture.timezone,
              onScope: (value) => {
                setScope(value);
                actions?.scope(value);
              },
            })}
            {...(allowCreate && !actions ? { onCreate: () => undefined } : {})}
          />
        </View>
        {header}
        <View style={s.days}>
          {fixture.days.map((date) => (
            <Button
              key={date}
              style={s.day}
              size="xs"
              variant={day === date ? 'primary' : 'ghost'}
              accessibilityLabel={date}
              accessibilityState={{ selected: day === date }}
              onPress={() => {
                setDay(date);
                actions?.day(fixture.days.indexOf(date));
              }}
            >
              {date.replace(' ', '\n')}
            </Button>
          ))}
        </View>
        <View style={s.stack}>
          <Text accessibilityRole="header" style={s.strong}>
            {actions
              ? (fixture.dayLabels?.[fixture.selectedDay ?? 0] ?? day)
              : day === DEFAULT_DAY
                ? t('calendar.ui.exampleToday', 'Today · Thursday 22 October')
                : t('calendar.ui.exampleOctoberDay', '{day} October', { day })}
          </Text>
          <Text style={s.meta}>
            {t('calendar.ui.timezoneCaption', 'Times in {timezone}', { timezone: fixture.timezone })}
          </Text>
        </View>
        {children}
        {state === 'loading' ? (
          <Text accessibilityRole="progressbar" style={s.meta}>
            {t('calendar.ui.loadingYourSchedule', 'Loading your schedule…')}
          </Text>
        ) : state === 'error' ? (
          <View style={s.card}>
            <Text accessibilityRole="alert" style={[s.strong, s.red]}>
              {t('calendar.ui.calendarCouldNotLoad', 'Calendar could not load.')}
            </Text>
            <Text style={s.meta}>
              {t(
                'calendar.ui.yourSavedEventsAreUnchangedTryAgainWhenTheHostIsReachable',
                'Your saved events are unchanged. Try again when the host is reachable.',
              )}
            </Text>
            <Button onPress={() => actions?.retry()}>{t('calendar.ui.tryAgain', 'Try again')}</Button>
          </View>
        ) : nothingScheduled ? (
          <EmptyState
            icon={<CalendarIcon size={20} />}
            title={t('calendar.ui.nothingScheduled', 'Nothing scheduled')}
            description={t(
              'calendar.ui.leaveAPromptOrWorkflowForLaterPoWillTakeItFromHere',
              'Leave a prompt or workflow for later. Po will take it from here.',
            )}
            {...(canCreate && actions
              ? {
                  action: {
                    label: t('calendar.ui.newEvent', 'New event'),
                    onAction: () => actions.create(),
                    disabled: actions.busy,
                  },
                }
              : {})}
          />
        ) : (
          <View style={s.stack}>
            {events.map((event) => (
              <View key={event.id} style={s.row}>
                <Text style={[s.meta, s.time]}>{event.time}</Text>
                <Button size="card" style={s.grow} onPress={() => onOpenEvent?.(event.id)}>
                  <View style={s.row}>
                    <Text style={[s.strong, s.grow]}>{event.title}</Text>
                    <StatusBadge size="sm" tone={event.status.toLowerCase() === 'failed' ? 'error' : 'neutral'}>
                      {calendarLabel(event.status, t)}
                    </StatusBadge>
                  </View>
                  {event.hostLabel ? <HostTag label={event.hostLabel} /> : null}
                  {event.readOnly ? (
                    <Text style={s.meta}>{t('calendar.ui.lastKnownReadOnly', 'Last known · Read-only')}</Text>
                  ) : null}
                  {event.compact?.workflow ? (
                    <Text style={s.body}>
                      {t('calendar.ui.runsWorkflow', 'Runs {workflow}', { workflow: event.compact.workflow })}
                    </Text>
                  ) : null}
                  <Text style={s.meta}>{event.compact?.schedule ?? event.schedule}</Text>
                  <Text style={s.meta}>
                    {t('calendar.ui.ownedByRunsIn', 'Owned by {owner} · Runs in {target}', {
                      owner: event.compact?.owner ?? event.owner,
                      target: event.compact?.target ?? event.target,
                    })}
                  </Text>
                </Button>
              </View>
            ))}
            {onMore ? (
              <Button variant="secondary" disabled={actions?.busy} onPress={onMore}>
                {t('calendar.ui.loadMore', 'Load more')}
              </Button>
            ) : null}
          </View>
        )}
        <Text style={s.meta}>
          {t(
            'calendar.ui.sleepingSessionsWakeForTheirEventMissedRunsAreSkipped',
            'Sleeping sessions wake for their event. Missed runs are skipped.',
          )}
        </Text>
      </ScrollView>
    </View>
  );
}
