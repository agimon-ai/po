import { useLocale, useT } from '@agimon-ai/po-core/native';
import {
  Button,
  ChevronLeftIcon,
  CopyButton,
  CtaCard,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  HostTag,
  ListRow,
  Panel,
  SectionLabel,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  StatusBadge,
  Textarea,
} from '@agimon-ai/po-native-components';
import { useState, type ReactNode } from 'react';
import { ScrollView, Text, View } from 'react-native';

import type { CalendarEvent } from '../../../../types/calendar';
import type { CalendarHistoryView } from '../../../../types/calendarApi';
import { calendarStyles as s } from '../../../workspaces/sessions/(frontend)/_lib/calendarStyles.native';
import {
  calendarLabel,
  calendarRunNowStatus,
  calendarStopReason,
} from '../../../workspaces/sessions/(frontend)/_lib/calendarView';
import { calendarEventView } from '../../../workspaces/sessions/(frontend)/_lib/useCalendar';

type DetailAction = 'runNow' | 'edit' | 'pause' | 'cancel';

/**
 * Record presentation with one state-aware primary action; the rest sit in an action sheet.
 * All mutations remain explicit, live-authorized actions.
 */
export function CalendarEventDetail({
  event,
  hostLabel,
  readOnly = false,
  history,
  busy = false,
  error,
  onAction,
  onAsk,
  onMoreHistory,
  onOpenRun,
  onBack,
  children,
}: {
  event: CalendarEvent;
  /** The computer the event runs on; absent where only one computer is in view. */
  hostLabel?: string;
  readOnly?: boolean;
  history?: CalendarHistoryView;
  busy?: boolean;
  error?: string;
  onAction?: (action: DetailAction) => void;
  onAsk?: (request: string) => Promise<void>;
  onMoreHistory?: () => void;
  /** Opens the session a run used. */
  onOpenRun?: (sessionId: string) => void;
  /** Returns to the event list; absent when the navigator's own back control does it. */
  onBack?: () => void;
  children?: ReactNode;
}) {
  const locale = useLocale();
  const t = useT();
  const [request, setRequest] = useState('');
  const [asking, setAsking] = useState(false);
  const [askError, setAskError] = useState('');
  const [asked, setAsked] = useState(false);
  const [menu, setMenu] = useState(false);
  const [runsBefore, setRunsBefore] = useState<ReadonlySet<string>>();
  const view = calendarEventView(event, locale, t);
  const finished = event.status === 'cancelled' || event.status === 'done';
  const paused = event.status === 'paused';
  const managed = !!event.source;
  const workspace =
    event.owner.level !== 'global'
      ? event.owner.workspaceId
      : event.target.kind === 'newSession'
        ? event.target.workspaceId
        : undefined;
  const latestRun =
    finished && history?.occurrences[0] ? new Date(history.occurrences[0].dueAt).toLocaleString(locale) : undefined;
  const stopReason = paused ? calendarStopReason(event.pauseReason, t) : undefined;
  const runStatus = calendarRunNowStatus(runsBefore, history?.occurrences, !!error, t);
  const act = (action: DetailAction) => {
    setMenu(false);
    if (action === 'runNow') setRunsBefore(new Set(history?.occurrences.map((run) => run.id)));
    onAction?.(action);
  };
  const submitAsk = () => {
    if (!onAsk || !request.trim() || asking) return;
    setAsking(true);
    setAskError('');
    setAsked(false);
    void onAsk(request.trim())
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
  // Paused events resume first; a plugin's event cannot be edited, so it runs; otherwise editing leads.
  const primary: { action: DetailAction; label: string } = paused
    ? { action: 'pause', label: t('calendar.ui.resume', 'Resume') }
    : managed
      ? { action: 'runNow', label: t('calendar.ui.runNow', 'Run now') }
      : { action: 'edit', label: t('calendar.ui.editEvent', 'Edit event') };
  const disabled = readOnly || busy || !onAction;
  return (
    <ScrollView
      style={s.scroll}
      contentContainerStyle={s.content}
      keyboardShouldPersistTaps="handled"
      automaticallyAdjustKeyboardInsets
    >
      {onBack ? (
        <View style={s.row}>
          <Button
            variant="ghost"
            size="sm"
            accessibilityLabel={t('calendar.ui.backToCalendar', 'Back to calendar')}
            onPress={onBack}
          >
            <ChevronLeftIcon size={16} />
            <Text style={s.body}>{t('calendar.ui.calendar', 'Calendar')}</Text>
          </Button>
        </View>
      ) : null}
      <View style={s.row}>
        <Text accessibilityRole="header" style={[s.title, s.grow]}>
          {event.title}
        </Text>
        <StatusBadge size="sm" tone="neutral">
          {calendarLabel(view.status, t)}
        </StatusBadge>
      </View>
      {hostLabel ? <HostTag label={hostLabel} /> : null}
      {readOnly ? (
        <Text style={s.meta}>
          {t(
            'calendar.ui.lastKnownThisHostIsOfflineEventsAreReadOnly',
            'Last known · This host is offline. Events are read-only.',
          )}
        </Text>
      ) : null}
      {stopReason && (readOnly || managed || !onAction) ? <Text style={s.body}>{stopReason}</Text> : null}
      {stopReason && !readOnly && !managed && onAction ? (
        <CtaCard
          title={t('calendar.reason.title', 'Po paused this event')}
          description={stopReason}
          action={t('calendar.ui.editEvent', 'Edit event')}
          onAction={() => act('edit')}
        />
      ) : null}
      {finished ? null : (
        <View style={s.row}>
          <Button variant="primary" style={s.grow} disabled={disabled} onPress={() => act(primary.action)}>
            {primary.label}
          </Button>
          <Button variant="outline" disabled={disabled} onPress={() => setMenu(true)}>
            {t('calendar.ui.moreActions', 'More actions')}
          </Button>
        </View>
      )}
      {runStatus ? (
        <Text accessibilityLiveRegion="polite" style={s.meta}>
          {runStatus}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" style={s.red}>
          {error}
        </Text>
      ) : null}
      <Panel>
        {hostLabel ? <ListRow title={t('calendar.ui.runsOn', 'Runs on')} description={hostLabel} /> : null}
        <ListRow title={t('calendar.ui.ownedBy', 'Owned by')} description={workspace ?? view.owner} />
        <ListRow title={t('calendar.ui.runsIn', 'Runs in')} description={view.target} />
        {view.profile ? <ListRow title={t('calendar.ui.agent', 'Agent')} description={view.profile} /> : null}
        {view.source ? <ListRow title={t('calendar.ui.managedBy', 'Managed by')} description={view.source} /> : null}
        {event.workflow ? (
          <ListRow title={t('calendar.ui.workflow', 'Workflow')} description={event.workflow.key} />
        ) : null}
        <ListRow title={t('calendar.ui.repeats', 'Repeats')} description={view.schedule} />
        <ListRow
          title={finished ? t('calendar.ui.lastRun', 'Last run') : t('calendar.ui.nextRun', 'Next run')}
          description={
            latestRun ??
            (event.nextDueAt == null
              ? t('calendar.ui.notScheduled', 'Not scheduled')
              : new Date(event.nextDueAt).toLocaleString(locale))
          }
        />
        <ListRow
          title={t('calendar.ui.eventId', 'Event ID')}
          description={event.id}
          trailing={<CopyButton text={event.id} label={t('calendar.ui.eventId', 'Event ID')} />}
        />
      </Panel>
      {event.workflow ? null : <Text style={s.body}>{view.prompt}</Text>}
      <SectionLabel>{t('calendar.ui.recentRuns', 'Recent runs')}</SectionLabel>
      {readOnly ? (
        <Text style={s.meta}>{t('calendar.ui.reconnectToLoadRecentRuns', 'Reconnect to load recent runs.')}</Text>
      ) : history ? (
        <Panel>
          {history.occurrences.length === 0 ? (
            <Text style={s.meta}>{t('calendar.ui.noRunsYet', 'No runs yet.')}</Text>
          ) : null}
          {history.occurrences.map((run) => {
            const open = run.sessionId && onOpenRun ? run.sessionId : undefined;
            return (
              <ListRow
                key={run.id}
                title={new Date(run.dueAt).toLocaleString(locale)}
                description={
                  (run.error ? (calendarStopReason(run.error, t) ?? run.error) : undefined) ??
                  run.summary ??
                  (open ? t('calendar.ui.openRunSession', 'Open run session') : undefined)
                }
                trailing={
                  <StatusBadge
                    size="sm"
                    tone={run.state === 'failed' ? 'error' : run.state === 'succeeded' ? 'ok' : 'neutral'}
                  >
                    {calendarLabel(run.state, t)}
                  </StatusBadge>
                }
                {...(open
                  ? {
                      onPress: () => onOpenRun?.(open),
                      accessibilityLabel: t('calendar.ui.openRunSession', 'Open run session'),
                    }
                  : {})}
              />
            );
          })}
        </Panel>
      ) : (
        <Text style={s.meta}>{t('calendar.ui.loadingRecentRuns', 'Loading recent runs…')}</Text>
      )}
      {!readOnly && history?.cursor ? (
        <Button disabled={busy} onPress={onMoreHistory}>
          {t('calendar.ui.moreHistory', 'More history')}
        </Button>
      ) : null}
      {onAsk && !finished && !readOnly && !managed ? (
        <View style={s.stack}>
          <SectionLabel>{t('calendar.ui.askPoToChangeThisEvent', 'Ask Po to change this event')}</SectionLabel>
          <Textarea
            accessibilityLabel={t('calendar.ui.askPoToChangeThisEvent', 'Ask Po to change this event')}
            placeholder={t('calendar.ui.eGMoveThisTo1000AndSkipFridays', 'e.g. Move this to 10:00 and skip Fridays')}
            value={request}
            onChangeText={setRequest}
          />
          {askError ? (
            <Text accessibilityRole="alert" style={s.red}>
              {askError}
            </Text>
          ) : null}
          {asked ? (
            <Text accessibilityLiveRegion="polite" style={s.meta}>
              {t('calendar.ui.askHandedOff', 'Po opened a new session to make the change.')}
            </Text>
          ) : null}
          <Button variant="secondary" disabled={busy || asking || !request.trim()} onPress={submitAsk}>
            {asking ? t('calendar.ui.startingASession', 'Starting a session…') : t('calendar.ui.askPo', 'Ask Po')}
          </Button>
        </View>
      ) : null}
      <Sheet open={menu} onOpenChange={setMenu}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>{event.title}</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <View style={s.stack}>
              {paused && !managed ? (
                <Button variant="outline" disabled={disabled} onPress={() => act('edit')}>
                  {t('calendar.ui.editEvent', 'Edit event')}
                </Button>
              ) : null}
              {primary.action === 'runNow' ? null : (
                <Button variant="outline" disabled={disabled} onPress={() => act('runNow')}>
                  {t('calendar.ui.runNow', 'Run now')}
                </Button>
              )}
              {paused ? null : (
                <Button variant="outline" disabled={disabled} onPress={() => act('pause')}>
                  {t('calendar.ui.pause', 'Pause')}
                </Button>
              )}
              <Button variant="danger-outline" disabled={disabled} onPress={() => act('cancel')}>
                {t('calendar.ui.cancelEvent', 'Cancel event')}
              </Button>
            </View>
          </SheetBody>
        </SheetContent>
      </Sheet>
      {children}
    </ScrollView>
  );
}

/**
 * Cancel is final, so it asks first and offers Pause, which keeps the event resumable.
 * `paused` hides Pause instead: the event is already stopped. Buttons stack to fit a phone width.
 */
export function CalendarCancelDialog({
  title,
  paused,
  busy,
  onConfirm,
  onPause,
  onDismiss,
}: {
  title: string;
  paused: boolean;
  busy?: boolean;
  onConfirm: () => void;
  onPause: () => void;
  onDismiss: () => void;
}) {
  const t = useT();
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onDismiss();
      }}
    >
      <DialogContent width="sm">
        <DialogHeader>
          <DialogTitle>{t('calendar.ui.cancelEventTitle', 'Cancel "{title}"?', { title })}</DialogTitle>
        </DialogHeader>
        <DialogBody>
          <DialogDescription>
            {paused
              ? t(
                  'calendar.ui.cancelPausedEventDescription',
                  'It will never run again and this cannot be undone. Past runs stay in its history.',
                )
              : t(
                  'calendar.ui.cancelEventDescription',
                  'It will never run again and this cannot be undone. Past runs stay in its history. Pause it instead to stop runs and keep the option to resume.',
                )}
          </DialogDescription>
          <View style={s.stack}>
            <Button variant="danger" disabled={busy} onPress={onConfirm}>
              {t('calendar.ui.cancelEvent', 'Cancel event')}
            </Button>
            {paused ? null : (
              <Button variant="outline" disabled={busy} onPress={onPause}>
                {t('calendar.ui.pauseInstead', 'Pause instead')}
              </Button>
            )}
            <Button variant="ghost" disabled={busy} onPress={onDismiss}>
              {t('calendar.ui.keepEvent', 'Keep event')}
            </Button>
          </View>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}
