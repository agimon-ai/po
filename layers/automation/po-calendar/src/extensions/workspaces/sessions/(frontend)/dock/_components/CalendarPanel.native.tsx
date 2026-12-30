import { useLocale, useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { Button, Sheet, SheetContent } from '@agimon-ai/po-native-components';
import { useMemo, useState } from 'react';
import { Text, View } from 'react-native';

import {
  CalendarCancelDialog,
  CalendarEventDetail,
} from '../../../../../(frontend)/fill/_components/CalendarEventDetail.native';
import type { CalendarPartial } from '../../../../../(frontend)/fill/_components/calendarFederation';
import { CalendarProviderRows } from '../../../../../(frontend)/fill/_components/CalendarFederation.native';
import { calendarWorkspaceClient } from '../../../../../(frontend)/fill/_components/calendarWorkspace.native';
import {
  calendarTransportForHost,
  nativeCalendarTargets,
} from '../../../../../(frontend)/fill/_components/nativeCalendarClient.native';
import { api } from '../../../../../../../generated/client.native';
import { useCalendarRevision } from '../../_lib/calendarRevision.native';
import { calendarStyles as s } from '../../_lib/calendarStyles.native';
import { qualifyCalendarId, useCalendar } from '../../_lib/useCalendar';
import { CalendarTarget } from './CalendarPanelView.native';
import { EventSheetActions, EventSheetTarget } from './EventSheetView.native';
export function CalendarPanel(props: WebPluginSlotProps & { initialScope?: string }) {
  if (!props.sessionId) return null;
  return (
    <CalendarView
      key={props.sessionId}
      sessionId={props.sessionId}
      openSession={props.openSession}
      initialScope={props.initialScope}
    />
  );
}
/** The Calendar page pushed from Home: every upcoming event on this host. */
export function CalendarGlobalPage(props: WebPluginSlotProps & { calendarApi?: typeof api }) {
  return <CalendarView sessionId="" view="page" openSession={props.openSession} calendarApi={props.calendarApi} />;
}
function CalendarView({
  sessionId,
  view = 'panel',
  openSession,
  calendarApi = api,
  initialScope,
}: { sessionId: string; view?: 'panel' | 'page'; calendarApi?: typeof api; initialScope?: string } & Pick<
  WebPluginSlotProps,
  'openSession'
>) {
  const locale = useLocale();
  const t = useT();
  const [providers, setProviders] = useState<CalendarPartial[]>([]);
  const [destination, setDestination] = useState<string>();
  const scopedApi = useMemo(() => {
    const slash = sessionId.indexOf('/');
    if (slash < 0) return calendarApi;
    const hostId = sessionId.slice(0, slash);
    const clients = new Map<string, ReturnType<typeof api.workspace>>();
    return {
      ...calendarApi,
      session: (id: string) => {
        const client = calendarApi.session(id);
        return { ...client, targets: Object.assign(() => nativeCalendarTargets(id), client.targets) };
      },
      workspace: (workspaceId: string) => {
        const local = workspaceId.startsWith(`${hostId}/`) ? workspaceId.slice(hostId.length + 1) : workspaceId;
        let client = clients.get(local);
        if (!client) {
          const original = calendarApi.workspace(workspaceId);
          client = calendarWorkspaceClient(
            { ...original, targets: Object.assign(() => nativeCalendarTargets(sessionId, true), original.targets) },
            local,
            calendarTransportForHost(hostId),
            setProviders,
          );
          clients.set(local, client);
        }
        return client;
      },
    };
  }, [calendarApi, sessionId]);
  const model = useCalendar(
    scopedApi,
    sessionId,
    { locale, t },
    view,
    undefined,
    undefined,
    useCalendarRevision(),
    destination,
    initialScope,
  );
  // The event whose details replace the list; its runs load with it.
  const [detailId, setDetailId] = useState<string>();
  const detail = detailId === undefined ? undefined : model.events.find((event) => event.id === detailId);
  const editor = model.editor ? (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !model.busy) model.editor?.close();
      }}
    >
      {/* An open editor holds unsaved work or a save in flight, so a question arriving leaves it open. */}
      <SheetContent keep footer={<EventSheetActions editor={model.editor} edit={model.editing !== 'new'} />}>
        {model.editing === 'new' && model.owner?.level === 'workspace' && providers.length > 0 ? (
          <View style={s.stack}>
            <Text style={s.meta}>{t('calendar.ui.saveOnAHost', 'Save on a host')}</Text>
            <Text style={s.meta}>
              {t(
                'calendar.ui.savingOnAnotherHostLetsItWakeTheTargetSessionForThisEventForUpTo30DaysAdmissionMeansThePromptWasReceivedNotThatTheWorkFinished',
                'Saving on another host lets it wake the target session for this event for up to 30 days. Admission means the prompt was received, not that the work finished.',
              )}
            </Text>
            <View style={s.row}>
              {providers
                .filter((provider) => provider.status === 'ok')
                .map((provider) => (
                  <Button
                    key={provider.hostId}
                    variant={destination === provider.hostId ? 'primary' : 'outline'}
                    accessibilityState={{ selected: destination === provider.hostId }}
                    onPress={() => setDestination(provider.hostId)}
                  >
                    {/* ponytail: slot props carry no host roster, so this shows the host id. Thread connectedHosts
                        labels into CalendarPanel (host contract follow-up I10) and render them here. */}
                    {provider.hostId}
                  </Button>
                ))}
            </View>
          </View>
        ) : null}
        <EventSheetTarget fixture={model.data} editor={model.editor} edit={model.editing !== 'new'} pinnedActions />
      </SheetContent>
    </Sheet>
  ) : null;
  const cancel = model.cancelling ? (
    <CalendarCancelDialog
      title={model.cancelling.title}
      paused={model.cancelling.status === 'paused'}
      busy={model.busy}
      onConfirm={() => model.actions.event('confirmCancel', model.cancelling!.id)}
      onPause={() => {
        model.actions.event('pause', model.cancelling!.id);
        model.dismissCancel();
      }}
      onDismiss={model.dismissCancel}
    />
  ) : null;
  if (detail)
    return (
      <CalendarEventDetail
        event={detail}
        history={
          model.history?.event.id === detail.id
            ? { occurrences: model.history.items, cursor: model.history.cursor }
            : undefined
        }
        busy={model.busy}
        error={model.error}
        onMoreHistory={model.moreHistory}
        onBack={() => {
          setDetailId(undefined);
          model.closeHistory();
        }}
        onAction={(action) => model.actions.event(action, detail.id)}
        {...(openSession
          ? {
              onOpenRun: (runSession: string) => openSession(qualifyCalendarId(runSession, sessionId)),
              onAsk: async (request: string) =>
                openSession(qualifyCalendarId(await model.ask(detail.id, request), sessionId)),
            }
          : {})}
      >
        {editor}
        {cancel}
      </CalendarEventDetail>
    );
  return (
    <CalendarTarget
      fixture={model.data}
      actions={model.actions}
      state={model.state}
      onMore={model.more}
      initialScope={view === 'page' ? 'Everything' : (initialScope ?? 'Session')}
      onOpenEvent={(id) => {
        setDetailId(id);
        model.actions.event('history', id);
      }}
    >
      {model.owner?.level === 'workspace' ? <CalendarProviderRows results={providers} includeAvailable /> : null}
      {/* A failed load has its own card with Try again; this line is for actions. */}
      {model.error && model.state === 'populated' ? (
        <Text accessibilityRole="alert" style={s.red}>
          {model.error}
        </Text>
      ) : null}
      {editor}
      {cancel}
    </CalendarTarget>
  );
}
