import { useLocale, useT, type ToolMessageRenderProps } from '@agimon-ai/po-core/native';
import {
  CodeBlock,
  fontOf,
  MessageItem,
  MessageItemBody,
  MessageItemHeader,
  MessageItemStatus,
  StatusBadge,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { calendarCardSummary, type CalendarCardEvent, type CalendarCardRun } from '../_lib/calendarToolView';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={styles.row}>
      <Text style={[styles.sans, styles.dim, styles.label]}>{label}</Text>
      <Text style={[styles.sans, styles.text, styles.grow]}>{children}</Text>
    </View>
  );
}

function When({ event }: { event: CalendarCardEvent }) {
  return (
    <>
      {event.cron ? <Text style={styles.mono}>{event.when}</Text> : event.when}
      {event.zone ? <Text style={styles.dim}> · {event.zone}</Text> : null}
    </>
  );
}

function EventDetail({ event }: { event: CalendarCardEvent }) {
  const t = useT();
  return (
    <View style={styles.body}>
      <View style={styles.rows}>
        <Row label={t('calendar.ui.when', 'When')}>
          <When event={event} />
        </Row>
        {event.next ? <Row label={t('calendar.ui.next', 'Next')}>{event.next}</Row> : null}
        <Row label={t('calendar.ui.runs', 'Runs')}>{event.runs}</Row>
      </View>
      {event.prompt ? (
        <Text numberOfLines={3} style={[styles.sans, styles.text, styles.quote]}>
          {event.prompt}
        </Text>
      ) : null}
    </View>
  );
}

function EventRow({ event, first }: { event: CalendarCardEvent; first: boolean }) {
  const t = useT();
  return (
    <View style={[styles.item, first ? null : styles.divided]}>
      <View style={styles.grow}>
        <Text numberOfLines={1} style={[styles.sans, styles.heading]}>
          {event.title}
        </Text>
        <Text style={[styles.sans, styles.small, styles.dim]}>
          <When event={event} />
          {event.next ? t('calendar.ui.nextCaption', ' · Next {time}', { time: event.next }) : null}
        </Text>
      </View>
      {event.status ? <StatusBadge tone={event.status.tone}>{event.status.label}</StatusBadge> : null}
    </View>
  );
}

function RunRow({ run, first }: { run: CalendarCardRun; first: boolean }) {
  return (
    <View style={[styles.item, first ? null : styles.divided]}>
      <View style={styles.grow}>
        <Text style={[styles.sans, styles.text]}>{run.when}</Text>
        {run.note ? <Text style={[styles.sans, styles.small, styles.dim]}>{run.note}</Text> : null}
      </View>
      <StatusBadge tone={run.tone}>{run.label}</StatusBadge>
    </View>
  );
}

/**
 * A Calendar call in the phone transcript, as the web's CalendarToolCardView: what changed, when it runs in its
 * own timezone, and the raw result on request.
 */
export function CalendarToolCard(props: ToolMessageRenderProps) {
  const locale = useLocale();
  const t = useT();
  const fixture = calendarCardSummary(props, locale, t);
  return (
    <MessageItem tone={fixture.tone} expandable={fixture.details !== ''} defaultExpanded={false}>
      {({ expanded }) => (
        <>
          <MessageItemHeader title={props.toolName} badge={fixture.outcome}>
            <Text numberOfLines={1} style={[styles.sans, styles.text, styles.shrink]}>
              {fixture.summary}
            </Text>
          </MessageItemHeader>
          <MessageItemBody style={styles.body}>
            {fixture.failure ? (
              <View style={styles.block}>
                <Text style={[styles.sans, styles.failure]}>{fixture.failure.heading}</Text>
                <Text style={[styles.sans, styles.small, styles.dim]}>{fixture.failure.detail}</Text>
              </View>
            ) : null}
            {fixture.event ? <EventDetail event={fixture.event} /> : null}
            {fixture.events?.length ? (
              <View>
                {fixture.events.map((event, index) => (
                  <EventRow key={`${event.title}-${event.when}`} event={event} first={index === 0} />
                ))}
              </View>
            ) : null}
            {fixture.runs?.length ? (
              <View>
                {fixture.runs.map((run, index) => (
                  <RunRow key={`${run.when}-${String(index)}`} run={run} first={index === 0} />
                ))}
              </View>
            ) : null}
            {fixture.empty ? <Text style={[styles.sans, styles.dim]}>{fixture.empty}</Text> : null}
            {fixture.tone === 'running' ? (
              <MessageItemStatus tone="running">
                {t('calendar.ui.savingToYourCalendar', 'Saving to your calendar')}
              </MessageItemStatus>
            ) : null}
            {fixture.note ? <Text style={[styles.sans, styles.small, styles.dim]}>{fixture.note}</Text> : null}
            {fixture.details ? (
              <View style={[styles.body, styles.divided]}>
                <MessageItemStatus expands glyph={expanded ? '⌄' : '›'}>
                  {expanded
                    ? t('calendar.ui.hideDetails', 'Hide details')
                    : t('calendar.ui.showDetails', 'Show details')}
                </MessageItemStatus>
                {expanded ? <CodeBlock text={fixture.details} language="json" /> : null}
              </View>
            ) : null}
          </MessageItemBody>
        </>
      )}
    </MessageItem>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  body: { gap: theme.spacing(3) },
  block: { gap: theme.spacing(1) },
  rows: { gap: theme.spacing(1.5) },
  row: { flexDirection: 'row', gap: theme.spacing(3) },
  label: { width: theme.spacing(12), fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.base },
  item: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: theme.spacing(3),
    paddingVertical: theme.spacing(2),
  },
  divided: { paddingTop: theme.spacing(3), borderTopWidth: 1, borderColor: theme.colors['border-soft'] },
  quote: { borderLeftWidth: 2, borderColor: theme.colors['border-soft'], paddingLeft: theme.spacing(3) },
  sans: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  small: { fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
  mono: { fontFamily: fontOf(theme.fontFamily.mono), color: theme.colors.text },
  heading: { color: theme.colors.hi, fontWeight: theme.fontWeight.semibold },
  failure: { color: theme.colors.red, fontWeight: theme.fontWeight.semibold },
  text: { color: theme.colors.text },
  dim: { color: theme.colors.dim },
  grow: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
}));
